"""Constants for the S660 integration."""

DOMAIN = "s660"

BACKFILL_TOPIC = "s660/backfill"
ACK_TOPIC = "s660/backfill/ack"

# How long to wait for the recorder to write a batch before acking.
COMMIT_WAIT_S = 30

# Shortcuts: the car publishes {"id","ts","n"} on s660/cmd/<n> when a shortcut is held.
CMD_TOPIC = "s660/cmd/+"
CMD_ACK_PREFIX = "s660/cmd/ack/"
# Retained: which automation or script each shortcut runs, so the car's web page can show it.
SHORTCUTS_TOPIC = "s660/shortcuts"
SHORTCUTS = 3
# A press older (or newer) than this is ignored: it must never run late.
MAX_AGE_MS = 30_000


def option_key(n: int) -> str:
    """The options key for shortcut n (1-based)."""
    return f"shortcut_{n}"

# What a shortcut may run.
RUNNABLE_DOMAINS = ("automation", "script")
