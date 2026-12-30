import pytest

from tailherdr_voice import attention
from tailherdr_voice.attention import Attention


def on_hold(name: str = "Spark") -> Attention:
    a = Attention(name)
    a.hold("test")
    return a


def test_without_a_name_everything_is_heard_and_nothing_holds():
    a = Attention("")
    assert not a.enabled and a.phrase == ""
    assert not a.hold("silence") and a.awake
    assert a.heard("hey spark, what's up") == "hey spark, what's up"


def test_a_call_starts_awake_and_hears_everything():
    a = Attention("Spark")
    assert a.awake and a.phrase == "Hey Spark"
    assert a.heard("the spark is down again") == "the spark is down again"


def test_on_hold_nothing_is_passed_on():
    a = on_hold()
    for text in [
        "Can you pass me the bottle",
        "the spark is down",
        "My Spark is running hot",
        "Did you restart the spark",
        "park the car",
        "Bark, what's the status",
        "hey there",
        "A sparkling water please",
    ]:
        assert a.heard(text) is None, text
    assert not a.awake


# What the recognizer wrote for "hey spark, ..." in tests, whole and with a clipped start.
@pytest.mark.parametrize(
    ("text", "rest"),
    [
        ("Hey Spark, what's the status", "what's the status"),
        ("Hey Spark send it", "send it"),
        ("A spark send it", "send it"),
        ("Spark, tell it to run the tests again", "tell it to run the tests again"),
        ("Hey Sparks. Send it.", "Send it."),
        ("K spark send it.", "send it."),
        ("Pay spark. Send it.", "Send it."),
        ("ASpark send it", "send it"),
        ("hay spark what did it do", "what did it do"),
        ("No not that one. Hey, Spark... switch to two", "switch to two"),
    ],
)
def test_the_name_wakes_it_and_the_rest_is_the_sentence(text, rest):
    a = on_hold()
    assert a.heard(text) == rest
    assert a.awake


def test_the_name_alone_wakes_it_and_passes_nothing():
    a = on_hold()
    assert a.heard("Hey Spark.") is None
    assert a.awake


def test_a_sentence_that_grows_loses_the_name_each_time(monkeypatch):
    """The recognizer sends "A spark", then "A spark send", then the whole sentence."""
    a = on_hold()
    assert a.heard("A spark") is None
    assert a.heard("A spark send") == "send"
    assert a.heard("A spark send it") == "send it"
    # Later the same words are ordinary speech.
    monkeypatch.setattr(attention.time, "monotonic", lambda: a._named_at + attention.SAME_SENTENCE_SECS + 1)
    assert a.heard("A spark plug is missing") == "A spark plug is missing"
    assert a.heard("Hey Spark, yes") == "yes"


def test_changes_are_reported_once():
    a, seen = Attention("Spark"), []
    a.on_change = lambda: seen.append(a.awake)
    assert a.hold("silence") and not a.hold("silence")
    assert a.wake("tap") and not a.wake("news")
    assert seen == [False, True]


def test_another_name():
    a = on_hold("Juno")
    assert a.heard("hey spark what's up") is None
    assert a.heard("Hey Juno, what's up") == "what's up"


def test_other_spellings_of_the_name():
    a = Attention("Spark", also=("bark",))
    a.hold("test")
    assert a.heard("park the car") is None
    assert a.heard("Bark, send it") == "send it"
    assert a.awake
    a.hold("test")
    assert a.heard("Basebark. Yes.") == "Yes."
