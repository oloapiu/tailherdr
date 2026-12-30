import pytest

from tailherdr_voice import config


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    import os

    for key in list(os.environ):
        if key.startswith(config.PREFIX) or key in ("TAILHERDR_SESSION", "TAILHERDR_HERDR_BIN", "TAILHERDR_KEEP_AWAKE"):
            monkeypatch.delenv(key)
    monkeypatch.setenv(config.PREFIX + "HERDR", "/bin/true")
    monkeypatch.setenv(config.PREFIX + "LLM_MODEL", "some-model")


def test_defaults():
    cfg = config.load()
    assert cfg.session_args == []
    assert cfg.llm_extra == {} and cfg.llm_model == "some-model" and cfg.announce


def test_session_and_overrides(monkeypatch):
    monkeypatch.setenv(config.PREFIX + "SESSION", "scratch")
    monkeypatch.setenv(config.PREFIX + "LLM_EXTRA", '{"reasoning_effort": "low"}')
    monkeypatch.setenv(config.PREFIX + "READ_LINES", "40")
    cfg = config.load()
    assert cfg.session_args == ["--session", "scratch"]
    assert cfg.llm_extra == {"reasoning_effort": "low"}
    assert cfg.read_lines == 40


@pytest.mark.parametrize(
    ("name", "value"),
    [("LLM_MODEL", ""), ("LLM_EXTRA", "{not json"), ("LLM_EXTRA", "[1]"), ("READ_LINES", "many"), ("READ_LINES", "5"), ("HERDR", "no-such-herdr-binary")],
)
def test_bad_values_are_refused(monkeypatch, name, value):
    monkeypatch.setenv(config.PREFIX + name, value)
    with pytest.raises(config.ConfigError):
        config.load()


def test_agent_note(monkeypatch):
    assert config.load().agent_note == config.DEFAULT_AGENT_NOTE
    monkeypatch.setenv(config.PREFIX + "AGENT_NOTE", "  Sent by voice.\n Keep it short. ")
    assert config.load().agent_note == "Sent by voice. Keep it short."
    monkeypatch.setenv(config.PREFIX + "AGENT_NOTE", "")
    assert config.load().agent_note == ""
    monkeypatch.setenv(config.PREFIX + "AGENT_NOTE", "x" * 601)
    with pytest.raises(config.ConfigError):
        config.load()


def test_herdr_settings_follow_tailherdr(monkeypatch):
    monkeypatch.setenv("TAILHERDR_SESSION", "work")
    monkeypatch.setenv("TAILHERDR_HERDR_BIN", "/bin/echo")
    monkeypatch.delenv(config.PREFIX + "HERDR", raising=False)
    cfg = config.load()
    assert cfg.herdr_session == "work" and cfg.herdr_bin == "/bin/echo"
    monkeypatch.setenv(config.PREFIX + "SESSION", "voice")
    assert config.load().herdr_session == "voice"


def test_a_name_makes_the_call_able_to_hold(monkeypatch):
    cfg = config.load()
    assert cfg.name == "" and cfg.hold_after == 15 and not cfg.keep_awake
    monkeypatch.setenv(config.PREFIX + "NAME", "Spark")
    monkeypatch.setenv(config.PREFIX + "HOLD_AFTER", "30")
    monkeypatch.setenv("TAILHERDR_KEEP_AWAKE", "1")
    cfg = config.load()
    assert cfg.name == "Spark" and cfg.hold_after == 30 and cfg.keep_awake and cfg.name_also == ()
    monkeypatch.setenv(config.PREFIX + "NAME_ALSO", "bark, sparc")
    assert config.load().name_also == ("bark", "sparc")
    monkeypatch.delenv(config.PREFIX + "NAME_ALSO")
    for bad in ("Sp4rk", "hey, you"):
        monkeypatch.setenv(config.PREFIX + "NAME", bad)
        with pytest.raises(config.ConfigError, match="NAME"):
            config.load()
    monkeypatch.setenv(config.PREFIX + "NAME", "Spark")
    monkeypatch.setenv(config.PREFIX + "HOLD_AFTER", "2")
    with pytest.raises(config.ConfigError, match="HOLD_AFTER"):
        config.load()
