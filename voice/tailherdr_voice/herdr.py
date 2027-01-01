"""The herdr command line, as the voice service uses it.

Every call is one `herdr` process with its arguments passed as a list, never
through a shell. The two functions that send input to an agent are called from
session.py only, after the user's own yes.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
from dataclasses import dataclass

from .config import Config

TIMEOUT_SECS = 15

# Control characters other than newline and tab: terminal output is passed on as
# plain text.
_CONTROL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")


class HerdrError(RuntimeError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class Agent:
    name: str  # what the user says to mean this agent; unique in the session
    pane_id: str
    kind: str  # claude, codex, ...
    status: str  # idle, working, blocked, done, unknown
    workspace: str
    cwd: str


def _child_env() -> dict[str, str]:
    # herdr refuses to run nested, and this service may have been started from
    # inside a herdr pane.
    return {k: v for k, v in os.environ.items() if not k.startswith(("HERDR_", "TAILHERDR_"))}


async def run(cfg: Config, args: list[str], *, text: bool = False):
    """Run one herdr command. JSON commands return their `result`; with `text`,
    the output comes back as it is and is never parsed."""
    proc = await asyncio.create_subprocess_exec(
        cfg.herdr_bin,
        *cfg.session_args,
        *args,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=_child_env(),
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), TIMEOUT_SECS)
    except TimeoutError:
        proc.kill()
        await proc.wait()
        raise HerdrError("timeout", "herdr did not answer in time") from None

    out, err = stdout.decode(errors="replace"), stderr.decode(errors="replace")
    if text and proc.returncode == 0:
        return out
    body = None
    for candidate in (out, err):
        try:
            body = json.loads(candidate)
            break
        except ValueError:
            continue
    if isinstance(body, dict) and body.get("error"):
        error = body["error"]
        raise HerdrError(str(error.get("code", "herdr_error")), str(error.get("message", "herdr error")))
    if proc.returncode != 0:
        first = (err or out).strip().splitlines()[:1]
        raise HerdrError("herdr_failed", first[0][:300] if first else "herdr failed")
    return body.get("result") if isinstance(body, dict) else None


def spoken_names(panes: list[dict]) -> list[str]:
    """A name to say for each agent pane: its workspace, numbered when a
    workspace holds several agents ("tailherdr", "tailherdr 2")."""
    seen: dict[str, int] = {}
    totals: dict[str, int] = {}
    for pane in panes:
        totals[pane["workspace"]] = totals.get(pane["workspace"], 0) + 1
    names = []
    for pane in panes:
        base = pane["workspace"]
        seen[base] = seen.get(base, 0) + 1
        names.append(base if totals[base] == 1 or seen[base] == 1 else f"{base} {seen[base]}")
    return names


async def list_agents(cfg: Config) -> list[Agent]:
    snap = (await run(cfg, ["api", "snapshot"]))["snapshot"]
    workspaces = {w["workspace_id"]: w for w in snap.get("workspaces", [])}
    panes = []
    for pane in snap.get("panes", []):
        if not pane.get("agent"):
            continue
        workspace = workspaces.get(pane.get("workspace_id"), {})
        panes.append({**pane, "workspace": str(workspace.get("label") or pane.get("workspace_id") or "agent")})
    return [
        Agent(
            name=name,
            pane_id=pane["pane_id"],
            kind=str(pane["agent"]),
            status=str(pane.get("agent_status") or "unknown"),
            workspace=pane["workspace"],
            cwd=str(pane.get("foreground_cwd") or pane.get("cwd") or ""),
        )
        for name, pane in zip(spoken_names(panes), panes, strict=True)
    ]


def _norm(text: str) -> str:
    # Letters and digits only: "Web shop." and "webshop" are the same name.
    return re.sub(r"[^a-z0-9]+", "", text.lower())


def find_agent(agents: list[Agent], said: str) -> Agent | None:
    """The agent a spoken name refers to, or None when it is unknown or could
    mean more than one. Speech recognition and the model both vary spelling, so
    the match ignores case and punctuation and accepts a unique partial name."""
    want = _norm(said)
    if not want:
        return None
    exact = [a for a in agents if _norm(a.name) == want]
    if len(exact) == 1:
        return exact[0]
    partial = [a for a in agents if want in _norm(a.name) or _norm(a.name) in want]
    return partial[0] if len(partial) == 1 else None


# Claude Code scrolls its own view, and herdr can only read what that view
# shows. While it is scrolled up it prints this hint; the key it names brings
# the view back to the latest output. herdr has no name for that key, so its
# terminal sequence is sent as it is.
SCROLLED_UP = "Jump to bottom (ctrl+end)"
CTRL_END = "\x1b[1;5F"


async def pane_rows(cfg: Config, agent: Agent) -> int:
    """How many rows of an agent's terminal are on screen."""
    got = await run(cfg, ["pane", "get", agent.pane_id]) or {}
    return int((got.get("pane") or {}).get("scroll", {}).get("viewport_rows") or 0)


async def read_agent(cfg: Config, agent: Agent) -> str:
    """What an agent's terminal shows, as plain text.

    Only the screen is read. An agent that runs full-screen keeps its history
    to itself, and herdr can only get at it by scrolling the agent's view."""
    read = ["pane", "read", agent.pane_id, "--source", "visible", "--format", "text"]
    out = await run(cfg, read, text=True)
    if SCROLLED_UP in out:
        await run(cfg, ["pane", "send-text", agent.pane_id, CTRL_END], text=True)
        await asyncio.sleep(0.3)
        out = await run(cfg, read, text=True)
    cleaned = [_CONTROL.sub("", line).rstrip() for line in out.splitlines()]
    return "\n".join(cleaned).strip("\n")


def by_pane(agents: list[Agent], pane_id: str) -> Agent | None:
    return next((a for a in agents if a.pane_id == pane_id), None)


async def send_prompt(cfg: Config, agent: Agent, text: str) -> None:
    """Submit a prompt to an agent, as if typed and entered."""
    # `herdr agent prompt` has no end-of-options marker, so a prompt that
    # starts with a dash would be parsed as a flag.
    await run(cfg, ["agent", "prompt", agent.pane_id, " " + text if text.startswith("-") else text])


# The keys an answer to a dialog may press.
ANSWER_KEYS = frozenset({"1", "2", "3", "4", "5", "6", "7", "8", "9", "esc"})


async def send_key(cfg: Config, agent: Agent, key: str) -> None:
    if key not in ANSWER_KEYS:
        raise HerdrError("bad_key", f"Not a key an answer may press: {key!r}")
    await run(cfg, ["pane", "send-keys", agent.pane_id, key])
