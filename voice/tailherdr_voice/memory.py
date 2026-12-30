"""What the user asked the voice to remember: one short file of notes.

Standing requests about how to speak, and words: nicknames, pronunciations,
names of people. The whole file goes into the model's instructions when a call
starts. A note is added only when the user asks for it and is said back to
them. The file is plain text and can be edited by hand: every line that starts
with "- " is a note, anything else is left alone.

Notes shape how the model speaks and what words mean to it. They cannot change
what the service itself enforces: the read-back, the approvals, Auto-send.
"""

from __future__ import annotations

import os
from pathlib import Path

MAX_NOTES = 30
MAX_NOTE_CHARS = 200
HEADER = "# What the voice remembers\n\nOne note per line, each starting with \"- \".\n\n"


class MemoryError_(Exception):
    """A note could not be saved or found. The message is for the model to pass on."""


def clean_note(text: str) -> str:
    """One plain line: no line breaks, no control characters, no leading dash."""
    text = "".join(c if c.isprintable() else " " for c in str(text))
    return " ".join(text.split()).lstrip("-*• ").strip()


class Memory:
    def __init__(self, path: str):
        self._path = Path(path)

    def notes(self) -> list[str]:
        try:
            lines = self._path.read_text(encoding="utf-8").splitlines()
        except (FileNotFoundError, NotADirectoryError):
            return []
        notes = [clean_note(line[2:])[:MAX_NOTE_CHARS] for line in lines if line.startswith("- ")]
        return [n for n in notes if n][:MAX_NOTES]

    def add(self, text: str) -> str:
        """Save a note. Returns it as saved."""
        note = clean_note(text)
        if not note:
            raise MemoryError_("There is nothing to remember. Ask the user what to remember.")
        if len(note) > MAX_NOTE_CHARS:
            raise MemoryError_(f"Too long for a note: at most {MAX_NOTE_CHARS} characters. Shorten it and try again.")
        notes = self.notes()
        if any(n.casefold() == note.casefold() for n in notes):
            return note
        if len(notes) >= MAX_NOTES:
            raise MemoryError_(f"The memory is full ({MAX_NOTES} notes). The user has to forget one first.")
        self._path.parent.mkdir(parents=True, exist_ok=True)
        try:
            before = self._path.read_text(encoding="utf-8")
        except FileNotFoundError:
            before = HEADER
        if before and not before.endswith("\n"):
            before += "\n"
        self._write(before + f"- {note}\n")
        return note

    def remove(self, text: str) -> str:
        """Forget the one note that `text` names: the note itself, or words that
        only one note contains. Returns the note that went."""
        said = clean_note(text).casefold()
        notes = self.notes()
        if not said:
            raise MemoryError_("Say which note to forget.")
        found = [n for n in notes if n.casefold() == said] or [n for n in notes if said in n.casefold()]
        if len(found) != 1:
            raise MemoryError_(
                ("No note matches that." if not found else "More than one note matches that.")
                + " Give the note word for word. The notes: "
                + ("; ".join(notes) or "none")
            )
        kept, gone = [], False
        for line in self._path.read_text(encoding="utf-8").splitlines(keepends=True):
            if not gone and line.startswith("- ") and clean_note(line[2:])[:MAX_NOTE_CHARS] == found[0]:
                gone = True
                continue
            kept.append(line)
        self._write("".join(kept))
        return found[0]

    def _write(self, content: str) -> None:
        tmp = self._path.with_name(self._path.name + ".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(content)
        os.replace(tmp, self._path)
