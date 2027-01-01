import asyncio

import pytest

from tailherdr_voice import herdr, session
from tailherdr_voice.config import Config
from tailherdr_voice.herdr import Agent
from tailherdr_voice.session import (
    AUTO_SEND_SECS,
    Dialog,
    Draft,
    Refused,
    Session,
    clean_prompt,
    dialog_text,
    parse_dialog,
    plain_yes,
    with_note,
    without_note,
)

CLAUDE_DIALOG = """\
● I need to run the database migration.

  Bash command
    npm run migrate -- --env staging
  Do you want to proceed?
  ❯ 1. Yes
    2. Yes, and don't ask again for npm run commands
    3. No, and tell Claude what to do differently
"""
NOTE = "Voice message: I am away. End with a summary."


def test_parse_dialog():
    assert parse_dialog(CLAUDE_DIALOG) == (
        (1, "Yes"),
        (2, "Yes, and don't ask again for npm run commands"),
        (3, "No, and tell Claude what to do differently"),
    )


def test_parse_dialog_ignores_other_numbered_text():
    assert parse_dialog("Steps taken:\n 2. ran tests\n 3. fixed lint\n") == ()
    assert parse_dialog("1. only one option\n") == ()
    assert parse_dialog("all done, nothing to ask\n") == ()
    # An earlier list does not join the dialog that follows it.
    assert parse_dialog("1. first\n2. second\n3. third\nDo it?\n 1. Yes\n 2. No\n") == ((1, "Yes"), (2, "No"))


def test_yes_is_the_narrowest_yes():
    assert plain_yes(parse_dialog(CLAUDE_DIALOG)) == (1, "Yes")
    assert plain_yes(((1, "Yes, allow all edits during this session"), (2, "No"))) is None


def test_clean_prompt():
    assert clean_prompt("  add a\tfield\nto the   cart \x07 page ") == "add a field to the cart page"


def test_the_note_is_taken_out_of_what_is_read():
    shown = "> [Voice message: I am away. End\n  with a summary.] Add a coupon field\n\n● Done.\n  Summary: added."
    assert without_note(NOTE, shown) == "> Add a coupon field\n\n● Done.\n  Summary: added."
    assert without_note(NOTE, with_note(NOTE, "Run the tests")) == "Run the tests"
    assert without_note("", shown) == shown
    assert with_note("", "Run the tests") == "Run the tests"


def test_a_slash_command_goes_out_without_the_note():
    assert with_note(NOTE, "/compact") == "/compact"
    assert with_note(NOTE, "Run /compact later") == f"[{NOTE}] Run /compact later"


@pytest.fixture
def world(monkeypatch):
    """A herdr with two agents that records what is sent to it."""
    state = {
        "agents": [
            Agent("webshop", "w1:p1", "claude", "idle", "webshop", ""),
            Agent("billing-api", "w2:p1", "claude", "blocked", "billing-api", ""),
        ],
        "output": CLAUDE_DIALOG,
        "sent": [],
    }

    async def list_agents(_cfg):
        return state["agents"]

    async def read_agent(_cfg, _agent):
        return state["output"]

    async def send_prompt(_cfg, agent, text):
        state["sent"].append(("prompt", agent.pane_id, text))

    async def send_key(_cfg, agent, key):
        state["sent"].append(("key", agent.pane_id, key))
        if key == "esc":  # declining frees the agent
            state["agents"] = [Agent(a.name, a.pane_id, a.kind, "idle", a.workspace, a.cwd) if a.pane_id == agent.pane_id else a for a in state["agents"]]

    async def no_sleep(_secs):
        return None

    for name, fn in [("list_agents", list_agents), ("read_agent", read_agent), ("send_prompt", send_prompt), ("send_key", send_key)]:
        monkeypatch.setattr(herdr, name, fn)
    monkeypatch.setattr(session.asyncio, "sleep", no_sleep)
    return state


WEBSHOP = Agent("webshop", "w1:p1", "claude", "idle", "webshop", "")
BILLING = Agent("billing-api", "w2:p1", "claude", "blocked", "billing-api", "")
DRAFT = Draft("webshop", "w1:p1", "Add a coupon field")
DIALOG = Dialog("billing-api", "w2:p1", parse_dialog(CLAUDE_DIALOG), dialog_text(CLAUDE_DIALOG))


def run(coro):
    return asyncio.run(coro)


def refused(coro) -> str:
    with pytest.raises(Refused) as why:
        asyncio.run(coro)
    return str(why.value)


def new(note: str = "") -> Session:
    s = Session(Config(agent_note=note))
    s.user_spoke()
    return s


# --- a new instruction: draft, read-back, send


def test_read_back_is_the_draft_word_for_word(world):
    assert new().hold_draft(DRAFT) == "Message for webshop: Add a coupon field. Send it?"


def test_a_draft_is_sent_only_after_the_user_has_spoken(world):
    s = new()
    assert "No message is waiting" in refused(s.send())
    s.hold_draft(DRAFT)
    assert "has not answered" in refused(s.send())  # same model run as the draft
    assert world["sent"] == []
    s.user_spoke()
    assert run(s.send()) == "Sent to webshop. I'll tell you when it answers."
    assert world["sent"] == [("prompt", "w1:p1", "Add a coupon field")]
    assert "No message is waiting" in refused(s.send())  # sent once


def test_the_note_goes_in_front_of_what_is_sent(world):
    s = new(NOTE)
    s.hold_draft(DRAFT)
    s.user_spoke()
    run(s.send())
    assert world["sent"] == [("prompt", "w1:p1", f"[{NOTE}] Add a coupon field")]


def test_a_draft_is_not_sent_to_an_agent_that_became_blocked_or_left(world):
    s = new()
    s.hold_draft(Draft("billing-api", "w2:p1", "Run it"))
    s.user_spoke()
    assert "waiting for a decision" in refused(s.send())
    s.hold_draft(Draft("gone", "w9:p1", "Run it"))
    s.user_spoke()
    assert "is gone" in refused(s.send())
    assert world["sent"] == []


def test_news_that_asks_something_drops_the_message_that_was_waiting(world):
    s = new()
    s.hold_draft(DRAFT)
    assert s.waiting(session.time.monotonic())
    assert s.before_news(blocked=True) == DRAFT.agent
    s.user_spoke()
    assert "No message is waiting" in refused(s.send())


def test_a_waiting_message_survives_news_of_finished_work(world):
    s = new()
    read_blocked(s)
    s.hold_draft(DRAFT)
    assert s.before_news(blocked=False) == DRAFT.agent
    # The older question is gone, the message is not.
    assert s.screen()["question"] is None and s.screen()["draft"]["text"] == DRAFT.text
    s.user_spoke()
    assert run(s.send()).startswith(f"Sent to {DRAFT.agent}.")
    assert s.before_news(blocked=False) == ""


def test_sent_says_whose_move_it_is(world):
    s = new()
    s.hold_draft(DRAFT)
    s.user_spoke()
    told = []
    s.on_sent = told.append
    assert run(s.send()) == f"Sent to {DRAFT.agent}. I'll tell you when it answers."
    assert told == [DRAFT.pane_id]  # the watcher expects an answer from this pane
    # A command makes no news, and neither does a service that does not announce.
    s.hold_draft(Draft(DRAFT.agent, DRAFT.pane_id, "/compact"))
    s.user_spoke()
    assert run(s.send()) == f"Sent to {DRAFT.agent}."
    assert told == [DRAFT.pane_id]
    quiet = Session(Config(announce=False))
    quiet.hold_draft(DRAFT)
    quiet.user_spoke()
    assert run(quiet.send()) == f"Sent to {DRAFT.agent}."


# --- answering a blocked agent


def read_blocked(s: Session) -> None:
    s.was_read(BILLING, DIALOG)


def test_a_question_is_answered_only_after_the_user_has_spoken(world):
    s = new()
    assert "Read billing-api first" in refused(s.answer("billing-api", "yes", ""))
    read_blocked(s)
    assert "has not answered" in refused(s.answer("billing-api", "yes", ""))  # same run as the read
    assert world["sent"] == []
    s.user_spoke()
    assert run(s.answer("billing api", "yes", "")) == "Allowed."
    assert world["sent"] == [("key", "w2:p1", "1")]


def test_no_declines(world):
    s = new()
    read_blocked(s)
    s.user_spoke()
    assert run(s.answer("billing-api", "no", "")) == "Declined."
    assert world["sent"] == [("key", "w2:p1", "esc")]


def test_no_with_a_message_declines_and_passes_it_on(world):
    s = new(NOTE)
    read_blocked(s)
    s.user_spoke()
    said = run(s.answer("billing-api", "no", "Give me a way to test it as a user would"))
    assert said == "Declined, and told billing-api: Give me a way to test it as a user would"
    assert world["sent"] == [("key", "w2:p1", "esc"), ("prompt", "w2:p1", f"[{NOTE}] Give me a way to test it as a user would")]


def test_an_option_can_be_chosen_by_number(world):
    s = new()
    read_blocked(s)
    s.user_spoke()
    assert run(s.answer("billing-api", "2", "")) == "Chose option 2, Yes, and don't ask again for npm run commands."
    assert world["sent"] == [("key", "w2:p1", "2")]


def test_bad_choices_are_refused_without_pressing_anything(world):
    s = new()
    read_blocked(s)
    s.user_spoke()
    assert "The options are" in refused(s.answer("billing-api", "7", ""))
    read_blocked(s)
    s.user_spoke()
    assert "only go with choice no" in refused(s.answer("billing-api", "yes", "and also deploy"))
    assert "No single agent" in refused(s.answer("frontend", "yes", ""))
    assert world["sent"] == []


def test_nothing_is_answered_when_the_question_changed_or_ended(world):
    s = new()
    read_blocked(s)
    s.user_spoke()
    # Same options, another command: not the question the user heard.
    world["output"] = CLAUDE_DIALOG.replace("npm run migrate -- --env staging", "rm -rf build")
    assert "has changed" in refused(s.answer("billing-api", "yes", ""))
    # A question is good for one answer.
    world["output"] = CLAUDE_DIALOG
    assert "something new" in refused(s.answer("billing-api", "yes", ""))
    assert world["sent"] == []


# --- replying to a question an agent asked in its message


def test_a_reply_to_a_plain_question_is_sent_at_once(world):
    s = new(NOTE)
    assert "Read webshop first" in refused(s.answer("webshop", "", "Use the blue one"))
    s.was_read(WEBSHOP, None)
    assert "has not answered" in refused(s.answer("webshop", "", "Use the blue one"))
    s.user_spoke()
    assert run(s.answer("web shop", "", "Use the blue one")) == "Told webshop: Use the blue one"
    assert world["sent"] == [("prompt", "w1:p1", f"[{NOTE}] Use the blue one")]
    assert "Give the user's reply as the message" in refused(s.answer("webshop", "yes", ""))


# --- the page's call bar


def test_the_screen_shows_what_is_waiting_and_buttons_need_no_later_turn(world):
    s = new()
    seen = []
    s.on_change = lambda: seen.append(s.screen())
    s.hold_draft(DRAFT)
    assert seen[-1]["draft"] == {"agent": "webshop", "pane_id": "w1:p1", "text": "Add a coupon field", "countdown": None}
    assert seen[-1]["focus"] == {"agent": "webshop", "pane_id": "w1:p1", "number": None}
    assert run(s.send(by_user=True)) == "Sent to webshop. I'll tell you when it answers."  # same turn: the user pressed Send
    assert seen[-1]["draft"] is None

    s.was_read(BILLING, DIALOG)
    assert seen[-1]["question"]["plain_yes"] == 1 and len(seen[-1]["question"]["options"]) == 3
    assert run(s.answer("billing-api", "yes", "", by_user=True)) == "Allowed."
    assert seen[-1]["question"] is None and seen[-1]["focus"]["agent"] == "billing-api"
    assert world["sent"] == [("prompt", "w1:p1", "Add a coupon field"), ("key", "w2:p1", "1")]


def test_drop_and_a_question_answered_elsewhere(world):
    s = new()
    assert "No message is waiting" in refused_now(s.drop_draft)
    s.hold_draft(DRAFT)
    assert s.drop_draft() == "Dropped." and s.screen()["draft"] is None
    s.was_read(BILLING, DIALOG)
    s.agents_now([WEBSHOP, BILLING])
    assert s.screen()["question"] is not None
    s.agents_now([WEBSHOP, Agent("billing-api", "w2:p1", "claude", "working", "billing-api", "")])
    assert s.screen()["question"] is None


def refused_now(fn) -> str:
    with pytest.raises(Refused) as why:
        fn()
    return str(why.value)


# --- the current agent, numbers, auto-send


def test_agents_keep_their_number_for_the_call(world):
    s = new()
    assert [(d["number"], d["name"]) for d in s.describe(world["agents"])] == [(1, "webshop"), (2, "billing-api")]
    docs = Agent("docs", "w3:p1", "codex", "idle", "docs", "")
    # webshop leaves and docs joins: billing-api is still two.
    assert [(d["number"], d["name"]) for d in s.describe([BILLING, docs])] == [(2, "billing-api"), (3, "docs")]
    assert s.find([BILLING, docs], "2") == BILLING
    assert s.find([BILLING, docs], "Number 3.") == docs
    assert s.find([BILLING, docs], "1") is None
    assert s.find([BILLING, docs], "billing") == BILLING


def test_no_name_means_the_current_agent(world):
    s = new()
    assert s.find(world["agents"], "") is None
    assert "not on an agent yet" in s.unknown(world["agents"], "") and "1: webshop" in s.unknown(world["agents"], "")
    s.numbered(world["agents"])
    s.turn_to(WEBSHOP)  # picked on the page
    assert s.find(world["agents"], " ") == WEBSHOP
    assert s.screen()["focus"] == {"agent": "webshop", "pane_id": "w1:p1", "number": 1}
    assert [d.get("current") for d in s.describe(world["agents"])] == [True, None]
    s.was_read(BILLING, DIALOG)  # reading another agent moves the call to it
    assert s.find(world["agents"], "") == BILLING


def test_auto_send_sends_the_draft_unheard_and_says_what_went_out(world):
    s = new(NOTE)
    assert not s.sends_unasked
    s.set_auto_send(True)
    assert s.sends_unasked and s.screen()["auto_send"] is True
    s.hold_draft(DRAFT)
    assert run(s.send(unheard=True)) == "Sent to webshop: Add a coupon field. I'll tell you when it answers."
    assert world["sent"] == [("prompt", "w1:p1", f"[{NOTE}] Add a coupon field")]
    # News from the service never sends anything, auto-send or not.
    s.service_spoke()
    assert not s.sends_unasked
    s.user_spoke()
    assert s.sends_unasked


def test_notes_change_only_on_the_users_own_words():
    s = Session(Config())
    assert not s.own_words()  # nobody has spoken yet
    s.user_spoke()
    assert s.own_words()
    s.was_read(Agent("notes", "p1", "claude", "idle", "w1", "/tmp"), None)
    assert not s.own_words()  # a terminal was read in this turn
    s.user_spoke()
    assert s.own_words()
    s.service_spoke()
    assert not s.own_words()  # the model runs on news, not on the user


# --- auto-send: the draft waits on the page and goes out after a countdown


def test_a_countdown_shows_on_the_page_and_belongs_to_one_draft(world):
    s = new()
    s.hold_draft(DRAFT)
    assert s.screen()["draft"]["countdown"] is None and not s.counting(DRAFT)
    s.count_down()
    assert s.screen()["draft"]["countdown"] == AUTO_SEND_SECS and s.counting(DRAFT)
    longer = Draft(DRAFT.agent, DRAFT.pane_id, "Add a coupon field and a test.")
    s.hold_draft(longer)  # drafted again: the old countdown is over, a new one has to be started
    assert not s.counting(DRAFT) and not s.counting(longer)
    assert s.screen()["draft"]["countdown"] is None


def test_speaking_again_stops_the_countdown_and_the_draft_waits(world):
    s, changes = new(), []
    s.hold_draft(DRAFT)
    s.count_down()
    s.on_change = lambda: changes.append(s.screen()["draft"]["countdown"])
    s.stop_countdown()
    s.stop_countdown()  # the page is told once
    assert changes == [None]
    assert not s.counting(DRAFT) and s.screen()["draft"]["text"] == DRAFT.text
    s.on_change = lambda: None
    s.user_spoke()
    assert "Sent to webshop" in run(s.send())  # their "yes" still sends it


def test_a_dropped_or_sent_draft_no_longer_counts(world):
    s = new()
    s.hold_draft(DRAFT)
    s.count_down()
    s.drop_draft()
    assert not s.counting(DRAFT)
    s.hold_draft(DRAFT)
    s.count_down()
    assert "Sent to webshop: Add a coupon field." in run(s.send(unheard=True))
    assert not s.counting(DRAFT) and world["sent"]


def tall_read(monkeypatch, rows_seen, screens):
    """Runs Session.read against a herdr that reports these pane heights and screens, in order."""
    monkeypatch.setattr(session, "TALL_STEP_SECS", 0)
    shown = []

    async def pane_rows(cfg, a):
        return rows_seen.pop(0) if len(rows_seen) > 1 else rows_seen[0]

    async def read_agent(cfg, a):
        return screens.pop(0) if len(screens) > 1 else screens[0]

    monkeypatch.setattr(herdr, "pane_rows", pane_rows)
    monkeypatch.setattr(herdr, "read_agent", read_agent)
    s = Session(Config())
    s.on_change = lambda: shown.append(s.screen()["tall"])
    text = asyncio.run(s.read(Agent("notes", "w2:p1", "claude", "idle", "notes", "/tmp/notes")))
    return text, shown


def test_an_agent_is_read_once_the_page_has_made_its_terminal_tall(monkeypatch):
    text, shown = tall_read(monkeypatch, [26, 26, 300], ["half drawn", "the whole reply", "the whole reply"])
    assert text == "the whole reply"
    assert shown == [Config().read_lines, None]  # the page is asked for a tall terminal, then released


def test_without_a_page_that_goes_tall_the_screen_is_read_as_it_is(monkeypatch):
    text, shown = tall_read(monkeypatch, [26], ["what fits now"])
    assert text == "what fits now"
    assert shown == [Config().read_lines, None]


def test_the_page_is_released_even_when_herdr_fails(monkeypatch):
    monkeypatch.setattr(session, "TALL_STEP_SECS", 0)

    async def pane_rows(cfg, a):
        return 26

    async def read_agent(cfg, a):
        raise herdr.HerdrError("pane_not_found", "gone")

    monkeypatch.setattr(herdr, "pane_rows", pane_rows)
    monkeypatch.setattr(herdr, "read_agent", read_agent)
    s = Session(Config())
    with pytest.raises(herdr.HerdrError):
        asyncio.run(s.read(Agent("notes", "w2:p1", "claude", "idle", "notes", "/tmp/notes")))
    assert s.screen()["tall"] is None
