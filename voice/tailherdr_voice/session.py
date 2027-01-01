"""What one call is waiting on, and the only code that sends anything to an agent.

The call is on one agent at a time, the current one: the agent last read or
messaged, or the one the user picked on the page. A tool that names no agent
means that one. An agent can also be named by its number, which it keeps for
the whole call.

The model decides what the user means. Three ways lead to an agent:

- A new instruction: `draft_prompt` stores a draft, which this code reads back
  word for word ("Message for notes: ... Send it?"); `send_message` then sends
  exactly that draft and `drop_message` forgets it. With auto-send switched on
  by the user on the page, the draft is sent at once and read out as sent.
- A reply to something the agent asked in its last message: `answer_agent`
  with a message sends it at once. It is an answer to a question the user has
  just heard, so there is no read-back.
- An answer to a question the agent is blocked on, with fixed options:
  `answer_agent` chooses an option, or declines and, if the user said what
  they want instead, passes that on as the next message.

Nothing is sent or answered in the model run that made the draft or read the
agent. The user has to speak in between, so text on an agent's terminal cannot
talk the model into sending or approving something in one go. A blocking
question is also not answered when it is no longer the one that was read.
Every message goes out with the settings' note in front, except a slash
command, which an agent only takes when it starts the line.

The page's call bar shows what is waiting (see `screen`) and has buttons for
it. A press is the user's own act, so it needs no later turn: `by_user`.
"""

from __future__ import annotations

import asyncio
import re
import time
from dataclasses import dataclass

from loguru import logger

from . import herdr
from .config import Config

MAX_PROMPT_CHARS = 2000

# While a "Send it?" is this fresh, the service does not speak up about other
# agents: the user's answer should stay about the message.
HOLD_QUIET_SECS = 30.0

# Auto-send: how long a message shows on the page before it goes out. The
# user's turn can end on a pause for thought; speaking again within this time
# stops the send, and the message waits like any other draft.
AUTO_SEND_SECS = 2.0
# Reading an agent: how often, and how many times, to look whether the page's terminal has grown.
TALL_STEP_SECS = 0.05
TALL_WAITS = 10

# After declining a question, how long to wait for the agent to take a message.
DECLINE_WAIT_SECS = 4.0

_OPTION_LINE = re.compile(r"^\s*(?:[❯>›▶→*]\s*)?(\d)[.)]\s+(\S.*?)\s*$")


@dataclass(frozen=True)
class Draft:
    agent: str
    pane_id: str
    text: str


@dataclass(frozen=True)
class Dialog:
    agent: str
    pane_id: str
    options: tuple[tuple[int, str], ...]
    # The question as it stood on screen when it was read: see `dialog_text`.
    shown: str


class Refused(Exception):
    """Why something was not done, in words for the model."""


def clean_prompt(text: str) -> str:
    """A prompt as one line of plain text."""
    text = re.sub(r"[\x00-\x1f\x7f-\x9f]+", " ", text)
    return re.sub(r" {2,}", " ", text).strip()[:MAX_PROMPT_CHARS]


def with_note(note: str, text: str) -> str:
    """The message as the agent gets it: the settings' note, then the user's words.
    A slash command goes out bare: with anything in front it is no command."""
    return f"[{note}] {text}" if note and not text.startswith("/") else text


def without_note(note: str, output: str) -> str:
    """Pane output without the note, however the terminal wrapped it. An agent
    shows the message it received, and the note is written as an instruction:
    the voice model should not meet it in what it reads."""
    if not note:
        return output
    words = r"\s+".join(re.escape(word) for word in note.split())
    return re.sub(r"(?:\[\s*)?" + words + r"(?:\s*\])?[ \t]*", "", output)


def parse_dialog(output: str) -> tuple[tuple[int, str], ...]:
    """The numbered options at the end of a pane's output: "1. Yes", "2. No, ...".

    Only a run that starts at 1, counts up and has at least two entries is a
    dialog; anything else gives nothing.
    """
    options: list[tuple[int, str]] = []
    for line in output.splitlines()[-20:]:
        match = _OPTION_LINE.match(line)
        if not match:
            continue
        number, label = int(match.group(1)), match.group(2)
        if number == 1:
            options = [(1, label)]
        elif options and number == options[-1][0] + 1:
            options.append((number, label))
    return tuple(options) if len(options) >= 2 else ()


# How much of the screen above the options belongs to the question.
DIALOG_LINES = 15


def dialog_text(output: str) -> str:
    """The question on screen: the options and the lines above them, which say
    what is being asked. Two reads show the same dialog only if this is equal,
    so the same Yes and No under another command is another dialog."""
    lines = [line.strip() for line in output.splitlines()]
    last = max((i for i, line in enumerate(lines) if _OPTION_LINE.match(line)), default=None)
    if last is None:
        return ""
    return "\n".join(line for line in lines[max(0, last - DIALOG_LINES) : last + 1] if line)


def plain_yes(options: tuple[tuple[int, str], ...]) -> tuple[int, str] | None:
    """The option that is a yes and nothing more: never a broader one such as
    "Yes, and don't ask again"."""
    for number, label in options:
        if re.fullmatch(r"(yes|allow|approve|proceed|continue|accept)\W*", label, re.IGNORECASE):
            return number, label
    return None


def _sentence(text: str) -> str:
    return text if text[-1] in ".!?" else text + "."


class Session:
    def __init__(self, cfg: Config):
        self._cfg = cfg
        self._draft: Draft | None = None
        self._dialog: Dialog | None = None
        # Counts the user's turns. A draft or a question remembers the turn it
        # came from and can only be acted on in a later one.
        self._turn = 0
        self._draft_turn = 0
        # The turn in which each agent was last read, by pane.
        self._read: dict[str, int] = {}
        self._held_at = 0.0
        # The current agent, as (name, pane).
        self._focus: tuple[str, str] | None = None
        # The number each agent got when the call first saw it, by pane.
        self._numbers: dict[str, int] = {}
        # False while the model runs on news from the service, not on the user's words.
        self._users_turn = False
        # Set by the user on the page: a draft is sent without asking.
        self.auto_send = False
        self._counting = False
        self._tall = False
        # Called whenever `screen` would give something else.
        self.on_change = lambda: None
        # Told the pane a message went to, so its answer is watched for.
        self.on_sent = lambda pane_id: None

    def screen(self) -> dict:
        """What the page's call bar shows: the agent in focus and what is waiting on the user."""
        draft, dialog = self._draft, self._dialog
        return {
            "auto_send": self.auto_send,
            "focus": {"agent": self._focus[0], "pane_id": self._focus[1], "number": self._numbers.get(self._focus[1])}
            if self._focus
            else None,
            "draft": {
                "agent": draft.agent,
                "pane_id": draft.pane_id,
                "text": draft.text,
                # Seconds until it is sent without being asked for, or None.
                "countdown": AUTO_SEND_SECS if self._counting else None,
            }
            if draft
            else None,
            # Rows the page's terminal should have while an agent is being read, or None.
            "tall": self._cfg.read_lines if self._tall else None,
            "question": {
                "agent": dialog.agent,
                "pane_id": dialog.pane_id,
                "options": [{"number": n, "label": label} for n, label in dialog.options],
                "plain_yes": (plain_yes(dialog.options) or (None,))[0],
            }
            if dialog
            else None,
        }

    async def read(self, agent: herdr.Agent) -> str:
        """An agent's terminal, read while the page keeps its terminal tall.

        A full-screen agent draws as many rows as the terminal has, so for the
        moment of the read the page asks for many: the whole reply is then on
        the screen. Without a page that does this, what fits now is read."""
        rows = await herdr.pane_rows(self._cfg, agent)
        self._tall = True
        self.on_change()
        try:
            grew = False
            for _ in range(TALL_WAITS):
                await asyncio.sleep(TALL_STEP_SECS)
                if await herdr.pane_rows(self._cfg, agent) > rows:
                    grew = True
                    break
            text = await herdr.read_agent(self._cfg, agent)
            # The agent redraws a little after its terminal grew: read until it holds still.
            for _ in range(TALL_WAITS if grew else 0):
                await asyncio.sleep(TALL_STEP_SECS)
                again = await herdr.read_agent(self._cfg, agent)
                if again == text:
                    break
                text = again
            return text
        finally:
            self._tall = False
            self.on_change()

    def _set(self, *, draft=..., dialog=..., focus=...) -> None:
        before = self.screen()
        if draft is not ...:
            self._draft, self._counting = draft, False
        if dialog is not ...:
            self._dialog = dialog
        if focus is not ...:
            self._focus = focus
        if self.screen() != before:
            self.on_change()

    def agents_now(self, agents: list[herdr.Agent]) -> None:
        """Forget a question that its agent no longer waits on, for example
        because it was answered at the terminal."""
        dialog = self._dialog
        if dialog is None:
            return
        agent = herdr.by_pane(agents, dialog.pane_id)
        if agent is None or agent.status != "blocked":
            self._set(dialog=None)

    def numbered(self, agents: list[herdr.Agent]) -> list[tuple[int, herdr.Agent]]:
        """Each agent with its number. A number is given once and kept, so
        "two" means the same agent all call long, whoever comes or goes."""
        for agent in agents:
            if agent.pane_id not in self._numbers:
                self._numbers[agent.pane_id] = max(self._numbers.values(), default=0) + 1
        return [(self._numbers[agent.pane_id], agent) for agent in agents]

    def describe(self, agents: list[herdr.Agent]) -> list[dict]:
        """The agents as the model is told about them."""
        current = self._focus[1] if self._focus else None
        return [
            {"number": n, "name": a.name, "kind": a.kind, "status": a.status, **({"current": True} if a.pane_id == current else {})}
            for n, a in self.numbered(agents)
        ]

    def find(self, agents: list[herdr.Agent], said: str) -> herdr.Agent | None:
        """The agent meant: the current one when none is named, else by number or name."""
        said = said.strip()
        if not said:
            return herdr.by_pane(agents, self._focus[1]) if self._focus else None
        number = re.fullmatch(r"(?:number|agent|#)?\s*(\d{1,2})\.?", said, re.IGNORECASE)
        if number:
            return next((a for n, a in self.numbered(agents) if n == int(number.group(1))), None)
        return herdr.find_agent(agents, said)

    def unknown(self, agents: list[herdr.Agent], said: str) -> str:
        """Why `find` gave nothing, in words for the model."""
        names = ", ".join(f"{n}: {a.name}" for n, a in self.numbered(agents)) or "none"
        if not said.strip():
            return f"The call is not on an agent yet. Ask the user which one. The agents are: {names}."
        return f"No single agent matches {said!r}. Ask the user which one. The agents are: {names}."

    def turn_to(self, agent: herdr.Agent) -> bool:
        """The user picked this agent on the page. True if the call was on another."""
        moved = self._focus is None or self._focus[1] != agent.pane_id
        self._set(focus=(agent.name, agent.pane_id))
        return moved

    def set_auto_send(self, on: bool) -> None:
        before, self.auto_send = self.auto_send, on
        if before != on:
            self.on_change()

    def user_spoke(self) -> None:
        self._turn += 1
        self._users_turn = True
    def own_words(self) -> bool:
        """True while the model runs on what the user just said and has read no
        agent's terminal in this turn. What is remembered becomes part of the
        instructions of every later call, so it must not come from a terminal."""
        return self._users_turn and self._turn not in self._read.values()

    def service_spoke(self) -> None:
        """The model is about to run on news from the service."""
        self._users_turn = False

    def waiting(self, now: float) -> bool:
        """True while a read-back is fresh and unanswered."""
        return self._draft is not None and now - self._held_at < HOLD_QUIET_SECS

    def before_news(self, blocked: bool) -> str:
        """Called before the service speaks up by itself. An older question is
        forgotten, so that a yes after the news cannot reach it. A message
        that waits for its yes stays through news of finished work, since the
        user may have been called away; it goes when the news is itself a
        question, so that their answer can mean only one thing. Returns the
        agent a message was waiting for, to tell the user what became of it."""
        waiting_for = self._draft.agent if self._draft else ""
        if blocked:
            self._set(draft=None, dialog=None)
        else:
            self._set(dialog=None)
        return waiting_for

    def drop_draft(self) -> str:
        """The user pressed Drop. Returns what to tell them."""
        if self._draft is None:
            raise Refused("No message is waiting.")
        self._set(draft=None)
        return "Dropped."

    def hold_draft(self, draft: Draft) -> str:
        """Keep a draft until the user has answered. Returns what to read out."""
        self._draft_turn, self._held_at = self._turn, time.monotonic()
        self._set(draft=draft, focus=(draft.agent, draft.pane_id))
        return f"Message for {draft.agent}: {_sentence(draft.text)} Send it?"

    def count_down(self) -> None:
        """Auto-send: the draft that waits goes out in AUTO_SEND_SECS."""
        self._counting = True
        self.on_change()

    def stop_countdown(self) -> None:
        """The user spoke again: the draft waits for their answer after all."""
        if self._counting:
            self._counting = False
            self.on_change()

    def counting(self, draft: Draft) -> bool:
        """True while this very draft still waits and its countdown runs."""
        return self._counting and self._draft is draft

    @property
    def sends_unasked(self) -> bool:
        """True when the user switched auto-send on and this turn is theirs:
        news from the service never sends anything."""
        return self.auto_send and self._users_turn

    def was_read(self, agent: herdr.Agent, dialog: Dialog | None) -> None:
        """The model has read this agent, and its blocking question if it has one."""
        self._read[agent.pane_id] = self._turn
        focus = (agent.name, agent.pane_id)
        if dialog is not None:
            self._set(dialog=dialog, focus=focus)
        elif self._dialog is not None and self._dialog.pane_id == agent.pane_id:
            self._set(dialog=None, focus=focus)
        else:
            self._set(focus=focus)

    async def send(self, by_user: bool = False, unheard: bool = False) -> str:
        """Send the draft. Returns what to tell the user. `unheard` is auto-send:
        the draft was not read back, so the outcome says what went out."""
        draft = self._draft
        if draft is None:
            raise Refused(
                "No message is waiting to be sent: the last one was already sent or dropped. If the user only said yes or okay, "
                "tell them in a few words that nothing was waiting. For a new message use draft_prompt first; it is read back to the user."
            )
        if self._draft_turn == self._turn and not (by_user or unheard):
            raise Refused("The user has not answered the read-back yet. Say nothing more and wait for their answer.")
        self._set(draft=None)
        agent = herdr.by_pane(await herdr.list_agents(self._cfg), draft.pane_id)
        if agent is None:
            raise Refused(f"Not sent: {draft.agent} is gone.")
        if agent.status == "blocked":
            raise Refused(f"Not sent: {agent.name} is now waiting for a decision. Read it to see what it asks.")
        await herdr.send_prompt(self._cfg, agent, with_note(self._cfg.agent_note, draft.text))
        logger.info(f"Prompt sent to {agent.name} ({len(draft.text)} chars)")
        if not draft.text.startswith("/"):
            self.on_sent(agent.pane_id)
        said = f"Sent to {agent.name}: {_sentence(draft.text)}" if unheard else f"Sent to {agent.name}."
        # A caller without a screen should know that the next move is the agent's.
        # A command is answered at once and makes no news.
        return said + " I'll tell you when it answers." if self._cfg.announce and not draft.text.startswith("/") else said

    async def answer(self, said: str, choice: str, message: str, by_user: bool = False) -> str:
        """Answer what an agent asked. Returns what to tell the user."""
        agents = await herdr.list_agents(self._cfg)
        agent = self.find(agents, said)
        if agent is None:
            raise Refused(self.unknown(agents, said))
        read_turn = self._read.get(agent.pane_id)
        if read_turn is None:
            raise Refused(f"Read {agent.name} first and tell the user what it asks.")
        if read_turn == self._turn and not by_user:
            raise Refused("The user has not answered yet. Tell them what the agent asks and wait for their answer.")
        choice = choice.strip().lower()

        if agent.status != "blocked":
            # The agent asked in its message and is not waiting on a choice: the reply is a message.
            if not message:
                raise Refused(f"{agent.name} is not waiting on a choice. Give the user's reply as the message.")
            await herdr.send_prompt(self._cfg, agent, with_note(self._cfg.agent_note, message))
            logger.info(f"Reply sent to {agent.name} ({len(message)} chars)")
            return f"Told {agent.name}: {message}"

        dialog = self._dialog if self._dialog and self._dialog.pane_id == agent.pane_id else None
        self._set(dialog=None)
        if dialog is None:
            raise Refused(f"{agent.name} is waiting on something new. Read it again and tell the user what it asks.")
        output = await herdr.read_agent(self._cfg, agent)
        if parse_dialog(output) != dialog.options or dialog_text(output) != dialog.shown:
            raise Refused(f"What {agent.name} asks has changed. Read it again and tell the user.")
        labels = "; ".join(f"{n}: {label}" for n, label in dialog.options)
        if choice == "no" or (message and not choice):
            # Esc declines every kind of question and leaves the agent ready for a message.
            await herdr.send_key(self._cfg, agent, "esc")
            logger.info(f"Question of {agent.name} declined")
            if not message:
                return "Declined."
            await self._send_after_decline(agent, message)
            return f"Declined, and told {agent.name}: {message}"
        if message:
            raise Refused("A message can only go with choice no: the agent takes it after the question is declined.")
        if choice == "yes":
            option = plain_yes(dialog.options)
            if option is None:
                raise Refused(f"No option is a plain yes. Ask the user which option they want: {labels}")
        else:
            option = next(((n, label) for n, label in dialog.options if str(n) == choice), None)
            if option is None:
                raise Refused(f"choice must be yes, no or an option number. The options are: {labels}")
        await herdr.send_key(self._cfg, agent, str(option[0]))
        logger.info(f"Question of {agent.name} answered with option {option[0]}")
        return "Allowed." if choice == "yes" else f"Chose option {option[0]}, {option[1]}."

    async def _send_after_decline(self, agent: herdr.Agent, message: str) -> None:
        deadline = time.monotonic() + DECLINE_WAIT_SECS
        while time.monotonic() < deadline:
            await asyncio.sleep(0.4)
            now = herdr.by_pane(await herdr.list_agents(self._cfg), agent.pane_id)
            if now is None:
                raise Refused(f"Declined, but {agent.name} is gone, so the message was not sent.")
            if now.status != "blocked":
                break
        else:
            raise Refused(f"Declined, but {agent.name} did not take a message afterwards. The message was not sent.")
        await herdr.send_prompt(self._cfg, agent, with_note(self._cfg.agent_note, message))
        logger.info(f"Prompt sent to {agent.name} after declining ({len(message)} chars)")
        self.on_sent(agent.pane_id)
