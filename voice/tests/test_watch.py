from tailherdr_voice.herdr import Agent
from tailherdr_voice.watch import Activity, Event, Watch, event_text, is_event


def agent(status: str, pane: str = "w1:p1", name: str = "notes") -> Agent:
    return Agent(name, pane, "claude", status, name, "")


def test_first_sight_is_not_news():
    w = Watch()
    w.update([agent("blocked"), agent("idle", "w2:p1", "docs")], 0.0)
    assert w.ready(100.0) is None


def test_finishing_is_announced_once_it_has_held():
    w = Watch()
    w.update([agent("working")], 0.0)
    w.update([agent("idle")], 10.0)
    assert w.ready(11.0) is None  # could be a pause between two steps
    event = w.ready(13.5)
    assert (event.kind, event.agent.name) == ("finished", "notes")
    assert w.ready(20.0) is None  # said once


def test_a_reply_faster_than_two_looks_is_still_announced():
    w = Watch()
    w.update([agent("idle")], 0.0)
    w.sent("w1:p1")  # a message went out; the agent answered before the next look
    w.update([agent("idle")], 1.5)
    assert w.ready(2.0) is None
    event = w.ready(4.5)
    assert (event.kind, event.agent.name) == ("finished", "notes")


def test_an_agent_slow_to_start_on_a_message_has_not_finished():
    w = Watch()
    w.update([agent("idle")], 0.0)
    w.sent("w1:p1")
    w.update([agent("idle")], 1.5)  # not started yet
    w.update([agent("working")], 3.0)
    assert w.ready(30.0) is None


def test_a_pause_between_steps_is_not_finishing():
    w = Watch()
    w.update([agent("working")], 0.0)
    w.update([agent("idle")], 10.0)
    w.update([agent("working")], 11.5)
    assert w.ready(30.0) is None


def test_waiting_for_a_decision_is_announced():
    w = Watch()
    w.update([agent("working")], 0.0)
    w.update([agent("blocked")], 5.0)
    assert w.ready(5.5) is None
    assert w.ready(6.5).kind == "blocked"
    # Approved, back to work, then done.
    w.update([agent("working")], 8.0)
    w.update([agent("done")], 20.0)
    assert w.ready(24.0).kind == "finished"


def test_nothing_is_said_about_what_the_user_just_heard_or_what_is_gone():
    w = Watch()
    w.update([agent("working"), agent("working", "w2:p1", "docs")], 0.0)
    w.update([agent("blocked"), agent("idle", "w2:p1", "docs")], 5.0)
    w.looked("w1:p1")  # the user asked about notes themselves
    w.update([agent("blocked")], 6.5)  # docs was closed
    assert w.ready(60.0) is None


def test_a_declined_request_is_not_a_finished_task():
    w = Watch()
    w.update([agent("blocked")], 0.0)
    w.update([agent("idle")], 5.0)
    assert w.ready(60.0) is None


def test_the_oldest_event_goes_first():
    w = Watch()
    w.update([agent("working"), agent("working", "w2:p1", "docs")], 0.0)
    w.update([agent("working"), agent("idle", "w2:p1", "docs")], 5.0)
    w.update([agent("blocked"), agent("idle", "w2:p1", "docs")], 9.0)
    assert w.ready(30.0).agent.name == "docs"
    assert w.ready(30.0).agent.name == "notes"


def test_quiet_means_nobody_speaks_and_nothing_is_on_its_way(monkeypatch):
    clock = [100.0]
    monkeypatch.setattr("tailherdr_voice.watch.time.monotonic", lambda: clock[0])
    a = Activity()
    assert not a.quiet(101.0) and a.quiet(103.0)
    a.run_started()
    assert not a.quiet(110.0)  # a reply is being made
    assert a.quiet(125.0)  # a run that never spoke does not block for ever
    a.bot_speaking = True
    assert not a.quiet(200.0)
    a.bot_speaking = False
    clock[0] = 200.0
    a.run_over()
    assert not a.quiet(201.0) and a.quiet(203.0)
    a.user_speaking = True
    assert not a.quiet(300.0)


def test_an_event_is_marked_as_the_services_own():
    event = {"role": "user", "content": event_text(Event("finished", agent("idle"), 0.0))}
    assert is_event(event) and "notes finished." in event["content"]
    assert not is_event({"role": "user", "content": "wait what"})


def test_idle_time_counts_only_while_nothing_is_going_on():
    activity = Activity()
    activity._last = 100.0
    assert activity.idle_secs(112.0) == 12.0
    activity.user_speaking = True
    assert activity.idle_secs(112.0) == 0.0
    activity.user_speaking = False
    activity.bot_speaking = True
    assert activity.idle_secs(112.0) == 0.0


def test_news_says_what_became_of_a_waiting_message():
    agent = Agent("notes", "w1:p1", "claude", "idle", "notes", "")
    assert "still waiting" not in event_text(Event("finished", agent, 0.0))
    assert "Your message for webshop is still waiting." in event_text(Event("finished", agent, 0.0), "webshop")
    assert "I dropped your message for webshop." in event_text(Event("blocked", agent, 0.0), "webshop")


def test_a_button_press_is_told_as_an_event():
    from tailherdr_voice.watch import is_event, pressed_text

    for button, word in (("send", "sent"), ("drop", "dropped"), ("answer", "answered")):
        text = pressed_text(button)
        assert is_event({"role": "user", "content": text}) and word in text and "no tool" in text
