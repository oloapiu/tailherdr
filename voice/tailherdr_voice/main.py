"""Start the voice service: the Pipecat runner with this package's bot.

The runner serves call setup for WebRTC, which tailherdr passes on from the
page, and a plain test page at /client for trying a call without tailherdr.
It has no access checks of its own, so it listens on loopback.
"""

from __future__ import annotations

import sys

from pipecat.runner.run import main as run_main

from . import config
from .bot import bot  # noqa: F401  (the runner looks for `bot` in the main module)


def main() -> None:
    try:
        config.load()
    except config.ConfigError as err:
        print(f"tailherdr-voice: {err}", file=sys.stderr)
        raise SystemExit(1) from None
    # Options go to the Pipecat runner; with none, the address tailherdr expects.
    if len(sys.argv) == 1:
        sys.argv += ["--host", "127.0.0.1", "--port", "7870", "--transport", "webrtc"]
    # The runner finds the bot function on the module that was started.
    sys.modules["__main__"].bot = bot  # type: ignore[attr-defined]
    run_main()


if __name__ == "__main__":
    main()
