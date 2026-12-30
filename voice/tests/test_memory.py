import pytest

from tailherdr_voice import config, prompt, tools
from tailherdr_voice.memory import MAX_NOTE_CHARS, MAX_NOTES, Memory, MemoryError_, clean_note


def test_no_file_means_no_notes(tmp_path):
    assert Memory(str(tmp_path / "none" / "memory.md")).notes() == []


def test_add_says_back_and_keeps_the_file_private(tmp_path):
    path = tmp_path / "deep" / "memory.md"
    m = Memory(str(path))
    assert m.add("  I call webshop\nthe shop ") == "I call webshop the shop"
    assert m.add("- Keep answers to one sentence.") == "Keep answers to one sentence."
    assert m.notes() == ["I call webshop the shop", "Keep answers to one sentence."]
    assert path.stat().st_mode & 0o777 == 0o600
    assert path.read_text().startswith("# ")


def test_the_same_note_is_saved_once(tmp_path):
    m = Memory(str(tmp_path / "m.md"))
    m.add("Say herdr as herder")
    m.add("say HERDR as herder")
    assert m.notes() == ["Say herdr as herder"]


def test_hand_edits_survive(tmp_path):
    path = tmp_path / "m.md"
    path.write_text("# Mine\n\nSome words of my own.\n- First note\n\n## More\n- Second note")
    m = Memory(str(path))
    assert m.notes() == ["First note", "Second note"]
    m.add("Third note")
    assert m.remove("first note") == "First note"
    text = path.read_text()
    assert "Some words of my own." in text and "## More" in text and "First note" not in text
    assert m.notes() == ["Second note", "Third note"]


def test_forget_needs_one_match(tmp_path):
    m = Memory(str(tmp_path / "m.md"))
    m.add("I call webshop the shop")
    m.add("I call docs the manual")
    assert m.remove("the manual") == "I call docs the manual"
    m.add("I call docs the manual")
    with pytest.raises(MemoryError_, match="More than one"):
        m.remove("I call")
    with pytest.raises(MemoryError_, match="No note matches"):
        m.remove("pytest")
    assert len(m.notes()) == 2


def test_limits(tmp_path):
    m = Memory(str(tmp_path / "m.md"))
    with pytest.raises(MemoryError_):
        m.add("   ")
    with pytest.raises(MemoryError_, match="Too long"):
        m.add("x" * (MAX_NOTE_CHARS + 1))
    for i in range(MAX_NOTES):
        m.add(f"note {i}")
    with pytest.raises(MemoryError_, match="full"):
        m.add("one more")


def test_a_note_is_one_plain_line():
    assert clean_note("a\n\nb\tc\x00d") == "a b c d"
    assert clean_note("- * note") == "note"


def test_instructions_carry_the_notes_only_with_a_memory():
    assert "Your memory" not in prompt.system("Spark")
    empty = prompt.system("Spark", [])
    assert "Your memory" in empty and "Nothing yet." in empty
    with_notes = prompt.system("", ["I call webshop the shop"])
    assert "- I call webshop the shop" in with_notes and "Your name" not in with_notes


def test_tools_only_with_a_memory():
    names = lambda s: [t.name for t in s.standard_tools]
    assert "remember" not in names(tools.schema(True)) and "forget" not in names(tools.schema(False))
    assert names(tools.schema(True, True))[-3:] == ["hold", "remember", "forget"]
    assert names(tools.schema(False, True))[-2:] == ["remember", "forget"]


def test_setting(monkeypatch, tmp_path):
    for key in ("MEMORY", "HERDR", "LLM_MODEL"):
        monkeypatch.delenv(config.PREFIX + key, raising=False)
    monkeypatch.setenv(config.PREFIX + "HERDR", "/bin/true")
    monkeypatch.setenv(config.PREFIX + "LLM_MODEL", "m")
    assert config.load().memory_file == ""
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    monkeypatch.setenv(config.PREFIX + "MEMORY", "on")
    assert config.load().memory_file == str(tmp_path / "tailherdr" / "voice-memory.md")
    monkeypatch.setenv(config.PREFIX + "MEMORY", str(tmp_path / "notes.md"))
    assert config.load().memory_file == str(tmp_path / "notes.md")
    monkeypatch.setenv(config.PREFIX + "MEMORY", "off")
    assert config.load().memory_file == ""
