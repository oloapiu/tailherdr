"""Last changes to a text before it is spoken."""

from __future__ import annotations

import re

# Characters the NVIDIA speech front end treats as markup: tags, emphasis
# asterisks, phoneme braces. A model writes them now and then; none is speech.
_TTS_RESERVED = re.compile(r"<(?=[A-Za-z/!])|[*{}`#]")

# A file path from the root or the home folder, two folders deep or more.
# Read aloud, "/tmp/build-1000/s/2117/app/notes" takes a quarter of a minute,
# digit by digit; its last name is the part a listener can use.
_PATH = re.compile(r"(?<![\w/.:~-])~?(?:/[\w.@+-]+){2,}/?")


def _last_name(match: re.Match) -> str:
    return match.group(0).rstrip("/").rsplit("/", 1)[-1]


def speakable(text: str) -> str:
    return _TTS_RESERVED.sub("", _PATH.sub(_last_name, text))
