"""Keeps the computer from going to sleep by itself while a call is open.

A call that is on hold looks idle to the computer, and asleep it would be
gone. The lock is held by a system helper that reads from a pipe this process
holds: closed at the end of the call, or with this process gone for any
reason, the lock goes with it. Closing the lid still puts it to sleep.
"""

from __future__ import annotations

import subprocess
import sys
from contextlib import contextmanager

from loguru import logger

HELPERS = {
    "linux": ["systemd-inhibit", "--what=sleep:idle", "--who=tailherdr", "--why=A voice call is open", "--mode=block", "cat"],
    "darwin": ["caffeinate", "-i", "cat"],
}


@contextmanager
def keep_awake(wanted: bool):
    helper = HELPERS.get(sys.platform) if wanted else None
    held = None
    if helper:
        try:
            held = subprocess.Popen(helper, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError as err:
            logger.warning(f"Keep awake is off: {helper[0]}: {err}")
    try:
        yield held is not None
    finally:
        if held is not None:
            try:
                held.stdin.close()
                held.wait(timeout=3)
            except (OSError, subprocess.TimeoutExpired):
                held.kill()
