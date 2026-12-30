"""Whether the call is listening: awake, or on hold until it hears its name.

A call can stay open for hours in a room where other people talk. With a name
set, the call starts awake and goes on hold after a stretch of silence. On
hold, recognized words are dropped inside the speech service: they reach no
model, no caption and no log. "Hey <name>" wakes it, and whatever follows the
phrase is the user's first sentence. The service also wakes when it speaks up
by itself, and the page can wake it or put it on hold.

Waking is a plain match on the recognized text, not a judgment. The
recognizer often garbles the first syllable after a silence, so "hey spark"
also arrives as "a spark", "spark", "k spark" or "pay spark". The name
therefore also counts as the first or second word of an utterance, unless
the word before it shows that the sentence is about something called spark
("the spark is down"). Other spellings the recognizer produces, such as
"bark", can be added in the settings.
"""

from __future__ import annotations

import re
import time

from loguru import logger

_AFTER = " \t,.!?…:;-"

# A first word that makes the name the subject of a sentence, not a call.
_ABOUT = "the|my|your|our|his|her|their|this|that|is|of|on|in|to|and|but"

# The recognizer sends a growing sentence several times. For this long after
# the name woke the call, its clipped forms are still taken as the name.
SAME_SENTENCE_SECS = 4.0


class Attention:
    def __init__(self, name: str = "", hold_after: float = 15.0, also: tuple[str, ...] = ()):
        # No name: the call never goes on hold and everything is heard.
        # `also`: other ways the recognizer writes the name, such as "bark" for a clipped "spark".
        self.name = name.strip()
        self.hold_after = hold_after
        self.awake = True
        # Called when `awake` changes.
        self.on_change = lambda: None
        self._named_at = 0.0
        word = r"\w*(?:" + "|".join(re.escape(w) for w in (self.name, *also)) + ")s?"
        self._called = re.compile(rf"\b(?:hey|hay|hi)\W+{word}\b", re.IGNORECASE)
        self._clipped = re.compile(rf"^\W*(?:(?!(?:{_ABOUT})\b)\w+\W+)?{word}\b", re.IGNORECASE)

    @property
    def enabled(self) -> bool:
        return bool(self.name)

    @property
    def phrase(self) -> str:
        return f"Hey {self.name}" if self.name else ""

    def wake(self, why: str) -> bool:
        return self._set(True, why)

    def hold(self, why: str) -> bool:
        return self.enabled and self._set(False, why)

    def _set(self, awake: bool, why: str) -> bool:
        if self.awake == awake:
            return False
        self.awake = awake
        logger.info(f"{'Awake' if awake else 'On hold'} ({why})")
        self.on_change()
        return True

    def heard(self, text: str) -> str | None:
        """What to pass on of recognized words: all of them, the part after
        the wake phrase, or nothing."""
        if not self.enabled:
            return text
        if self.awake:
            # The name at the start is not part of the sentence: the rest of
            # the sentence that woke the call, or said out of habit.
            text = text.lstrip()
            match = self._called.match(text)
            if match is None and time.monotonic() - self._named_at < SAME_SENTENCE_SECS:
                match = self._clipped.match(text)
            return (text[match.end() :].lstrip(_AFTER) or None) if match else text
        match = self._clipped.search(text) or self._called.search(text)
        if match is None:
            return None
        self._named_at = time.monotonic()
        self.wake("name")
        return text[match.end() :].lstrip(_AFTER) or None
