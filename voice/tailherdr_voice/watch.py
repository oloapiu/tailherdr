"""Notices when an agent finishes or starts waiting, so the call can say so unasked.

After "Sent to notes." a caller with no screen has no way to know what happens
next. The service looks at herdr's agent list every second or so and, when an
agent stops working or needs a decision, has the model read that agent and
tell the user. It waits for a quiet moment and says one thing at a time.
"""

from __future__ import annotations

import time
from dataclasses import dataclass

from .herdr import Agent

POLL_SECS = 1.5

# How long a new status must hold before it is announced. An agent that pauses
# between two steps looks idle for a moment; it has not finished.
SETTLE_SECS = {"finished": 3.0, "blocked": 1.0}

# Nobody has spoken and nothing was on its way for this long.
QUIET_SECS = 2.5
# A model run that never got as far as speech stops counting as busy after this.
RUN_LIMIT_SECS = 20.0

FINISHED_STATES = frozenset({"idle", "done"})

# Starts a message that the service, not the user, put into the conversation.
EVENT = "[System event]"


@dataclass
class Event:
    kind: str  # "finished" or "blocked"
    agent: Agent
    since: float


def event_text(event: Event, waiting_for: str = "") -> str:
    """What the model is told. `waiting_for` names the agent a read-back message
    was waiting for when the news came: the user is told what became of it."""
    name = event.agent.name
    if event.kind == "blocked":
        dropped = (
            f" Before the question, say: I dropped your message for {waiting_for}." if waiting_for else ""
        )
        return (
            f"{EVENT} The agent {name} has stopped and is waiting for the user's decision. The user has not asked "
            f"anything. Call read_agent with agent {name!r} without saying anything first, then tell the user what it asks. "
            f"Start with: {name} needs you.{dropped}"
        )
    kept = (
        f" The user's message for {waiting_for} was read back before and still waits for their yes or no."
        f" End with: Your message for {waiting_for} is still waiting."
        if waiting_for
        else ""
    )
    return (
        f"{EVENT} The agent {name} has just finished its task. The user has not asked anything. "
        f"Call read_agent with agent {name!r} without saying anything first, then tell the user in one or two sentences what it did, and what it asks "
        f"the user if its message ends with a question. Start with: {name} finished.{kept}"
    )


def picked_text(name: str) -> str:
    return f"{EVENT} The user picked the agent {name} on their screen. It is the current agent now. Say nothing about this."


def pressed_text(button: str) -> str:
    """A button on the page did what a tool would have done."""
    done = {
        "send": "pressed Send on their screen. The waiting message has been sent",
        "drop": "pressed Drop on their screen. The waiting message is dropped",
        "answer": "answered the agent's question with a button on their screen",
    }[button]
    return f"{EVENT} The user {done}. Nothing waits for an answer now, so call no tool for it. Say nothing about this."


def is_event(message) -> bool:
    return isinstance(message, dict) and isinstance(message.get("content"), str) and message["content"].startswith(EVENT)


class Watch:
    """Turns successive agent lists into things worth saying."""

    def __init__(self) -> None:
        self._status: dict[str, str] = {}
        self._queue: dict[str, Event] = {}

    def update(self, agents: list[Agent], now: float) -> None:
        present = {agent.pane_id for agent in agents}
        for pane_id in [p for p in self._status if p not in present]:
            del self._status[pane_id]
            self._queue.pop(pane_id, None)
        for agent in agents:
            before = self._status.get(agent.pane_id)
            self._status[agent.pane_id] = agent.status
            if before is None or before == agent.status:
                # First sight is not news: the greeting covers how things stand.
                continue
            if agent.status == "blocked":
                self._queue[agent.pane_id] = Event("blocked", agent, now)
            elif before == "working" and agent.status in FINISHED_STATES:
                self._queue[agent.pane_id] = Event("finished", agent, now)
            else:
                # Back to work, or a decision the user gave elsewhere: nothing to say any more.
                self._queue.pop(agent.pane_id, None)

    def sent(self, pane_id: str) -> None:
        """A message has just gone to this agent. It counts as working from
        now on: a reply that comes and goes between two looks is still news."""
        self._status[pane_id] = "working"
        self._queue.pop(pane_id, None)

    def looked(self, pane_id: str) -> None:
        """The user has just been told about this agent."""
        self._queue.pop(pane_id, None)

    def ready(self, now: float) -> Event | None:
        """The oldest event whose status has held long enough, removed from the queue."""
        due = [e for e in self._queue.values() if now - e.since >= SETTLE_SECS[e.kind]]
        if not due:
            return None
        event = min(due, key=lambda e: e.since)
        del self._queue[event.agent.pane_id]
        return event


class Activity:
    """Whether the call is in the middle of something."""

    def __init__(self) -> None:
        self.user_speaking = False
        self.bot_speaking = False
        self._run_started: float | None = None
        self._last = time.monotonic()

    def touch(self) -> None:
        self._last = time.monotonic()

    def run_started(self) -> None:
        self._run_started = self._last = time.monotonic()

    def run_over(self) -> None:
        self._run_started = None
        self.touch()

    def idle_secs(self, now: float) -> float:
        """How long nobody has spoken and nothing was on its way; zero while something is."""
        running = self._run_started is not None and now - self._run_started < RUN_LIMIT_SECS
        return 0.0 if self.user_speaking or self.bot_speaking or running else max(0.0, now - self._last)

    def quiet(self, now: float) -> bool:
        return self.idle_secs(now) >= QUIET_SECS
