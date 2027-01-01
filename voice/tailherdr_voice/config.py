"""Settings, read from the environment. Every variable starts with TAILHERDR_VOICE_."""

from __future__ import annotations

import json
import os
import shutil
from dataclasses import dataclass, field

PREFIX = "TAILHERDR_VOICE_"

# Put in front of every message the service sends to an agent. A coding agent
# cannot tell that the user is listening instead of reading; a message typed at
# the desk has no note, so nothing needs switching off afterwards.
DEFAULT_AGENT_NOTE = (
    "Voice mode: I am listening, not reading. Reply clearly and concisely, in plain sentences that can be read aloud."
)
MAX_NOTE_CHARS = 600


class ConfigError(ValueError):
    pass


def _env(name: str, default: str = "") -> str:
    return os.environ.get(PREFIX + name, default).strip()


def _int(name: str, default: int, low: int, high: int) -> int:
    raw = _env(name)
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        raise ConfigError(f"{PREFIX}{name} must be a whole number") from None
    if not low <= value <= high:
        raise ConfigError(f"{PREFIX}{name} must be between {low} and {high}")
    return value


@dataclass(frozen=True)
class Config:
    # Speech services: NVIDIA Riva-compatible gRPC endpoints (the NeMo-Speech.cpp container).
    asr_server: str = "localhost:50052"
    asr_model: str = "nemotron-speech-streaming-en-0.6b"
    tts_server: str = "localhost:50051"
    tts_model: str = "magpie-tts-multilingual"
    tts_voice: str = "John"
    # Any OpenAI-compatible chat endpoint with tool calling.
    llm_base_url: str = "http://localhost:8000/v1"
    llm_model: str = ""
    llm_api_key: str = "not-needed"
    # Extra fields for every chat request, for example {"reasoning_effort": "low"}.
    llm_extra: dict = field(default_factory=dict)
    # herdr. Unset, these follow tailherdr's own TAILHERDR_HERDR_BIN and TAILHERDR_SESSION.
    herdr_bin: str = "herdr"
    herdr_session: str = ""
    read_lines: int = 300
    # Speak up, unasked, when an agent finishes or needs a decision.
    announce: bool = True
    # Empty: messages go out as spoken, with nothing in front.
    agent_note: str = DEFAULT_AGENT_NOTE
    # What the user calls the service. With a name, the call goes on hold after
    # `hold_after` seconds of silence and "hey <name>" wakes it. Empty: it always listens.
    name: str = ""
    # Other ways the speech recognizer writes the name.
    name_also: tuple[str, ...] = ()
    hold_after: int = 15
    # Keep the computer from sleeping by itself while a call is open. Follows tailherdr's TAILHERDR_KEEP_AWAKE.
    keep_awake: bool = False
    # Also log the words that were dropped while on hold. For finding out why
    # the name did not wake the call; it writes down whatever is said in the room.
    log_unheard: bool = False
    # The file of notes the user asked the voice to remember (see memory.py). Empty: no memory.
    memory_file: str = ""

    @property
    def session_args(self) -> list[str]:
        return ["--session", self.herdr_session] if self.herdr_session else []


def load() -> Config:
    raw_extra = _env("LLM_EXTRA")
    try:
        llm_extra = json.loads(raw_extra) if raw_extra else {}
    except json.JSONDecodeError as err:
        raise ConfigError(f"{PREFIX}LLM_EXTRA is not valid JSON: {err}") from None
    if not isinstance(llm_extra, dict):
        raise ConfigError(f"{PREFIX}LLM_EXTRA must be a JSON object")

    if not _env("LLM_MODEL"):
        raise ConfigError(f"{PREFIX}LLM_MODEL is not set: the name of the chat model at {PREFIX}LLM_BASE_URL")

    herdr_bin = _env("HERDR") or os.environ.get("TAILHERDR_HERDR_BIN", "").strip() or "herdr"
    if not (os.path.isabs(herdr_bin) or shutil.which(herdr_bin)):
        raise ConfigError(f"herdr not found: {herdr_bin!r} (set {PREFIX}HERDR to its path)")

    # Unset means the default note; set but empty means no note.
    agent_note = " ".join(os.environ.get(PREFIX + "AGENT_NOTE", DEFAULT_AGENT_NOTE).split())
    if len(agent_note) > MAX_NOTE_CHARS or any(ord(c) < 32 or 127 <= ord(c) < 160 for c in agent_note):
        raise ConfigError(f"{PREFIX}AGENT_NOTE must be plain text of at most {MAX_NOTE_CHARS} characters")

    name = _env("NAME")
    name_also = tuple(w.strip() for w in _env("NAME_ALSO").split(",") if w.strip())
    if any(not w.replace(" ", "").isalpha() for w in (name, *name_also) if w):
        raise ConfigError(f"{PREFIX}NAME and {PREFIX}NAME_ALSO must be spoken words: letters only")

    # Off unless asked for: "on" means the usual place, anything else is a path.
    memory_file = _env("MEMORY")
    if memory_file.lower() in ("0", "off", "no", "false"):
        memory_file = ""
    elif memory_file.lower() in ("1", "on", "yes", "true"):
        home = os.environ.get("XDG_CONFIG_HOME", "").strip() or os.path.join(os.path.expanduser("~"), ".config")
        memory_file = os.path.join(home, "tailherdr", "voice-memory.md")
    elif memory_file:
        memory_file = os.path.abspath(os.path.expanduser(memory_file))

    defaults = Config()
    return Config(
        asr_server=_env("ASR_SERVER", defaults.asr_server),
        asr_model=_env("ASR_MODEL", defaults.asr_model),
        tts_server=_env("TTS_SERVER", defaults.tts_server),
        tts_model=_env("TTS_MODEL", defaults.tts_model),
        tts_voice=_env("TTS_VOICE", defaults.tts_voice),
        llm_base_url=_env("LLM_BASE_URL", defaults.llm_base_url),
        llm_model=_env("LLM_MODEL", defaults.llm_model),
        llm_api_key=_env("LLM_API_KEY", defaults.llm_api_key),
        llm_extra=llm_extra,
        herdr_bin=herdr_bin,
        herdr_session=_env("SESSION") or os.environ.get("TAILHERDR_SESSION", "").strip(),
        read_lines=_int("READ_LINES", defaults.read_lines, 10, 1000),
        announce=_env("ANNOUNCE", "1").lower() not in ("0", "off", "no", "false"),
        agent_note=agent_note,
        name=name,
        name_also=name_also if name else (),
        hold_after=_int("HOLD_AFTER", defaults.hold_after, 5, 3600),
        log_unheard=_env("LOG_UNHEARD").lower() in ("1", "on", "yes", "true"),
        memory_file=memory_file,
        keep_awake=os.environ.get("TAILHERDR_KEEP_AWAKE", "").strip().lower() in ("1", "on", "yes", "true"),
    )
