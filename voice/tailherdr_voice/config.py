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
    "Voice message: I am away from the screen and an assistant reads your reply to me aloud. "
    'End your reply with one line that starts with "Summary:" and says in at most two plain sentences '
    "what you did or found. If you need something from me, ask one short question there."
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
    read_lines: int = 120
    # Speak up, unasked, when an agent finishes or needs a decision.
    announce: bool = True
    # Empty: messages go out as spoken, with nothing in front.
    agent_note: str = DEFAULT_AGENT_NOTE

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
    )
