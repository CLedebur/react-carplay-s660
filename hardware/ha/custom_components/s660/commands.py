"""Checks for a shortcut press from the car. Plain Python, no Home Assistant imports, so it is unit-tested."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from .const import CMD_ACK_PREFIX, MAX_AGE_MS, SHORTCUTS


class CommandError(ValueError):
    """The press is not valid. The message is sent back to the car."""


@dataclass(frozen=True)
class Command:
    """One shortcut press."""

    id: str
    n: int


def shortcut_of_topic(topic: str) -> int | None:
    """s660/cmd/2 -> 2. Anything else (including s660/cmd/ack/...) -> None."""
    parts = topic.split("/")
    if len(parts) != 3 or parts[0] != "s660" or parts[1] != "cmd":
        return None
    try:
        n = int(parts[2])
    except ValueError:
        return None
    return n if 1 <= n <= SHORTCUTS and str(n) == parts[2] else None


def ack_topic(command_id: str) -> str:
    """Where the car waits for the answer."""
    return CMD_ACK_PREFIX + command_id


def parse_command(topic: str, raw: str | bytes, now_ms: float) -> Command:
    """Check one press. Raises CommandError with a short reason the car can show."""
    n = shortcut_of_topic(topic)
    if n is None:
        raise CommandError("not a shortcut topic")
    try:
        data: Any = json.loads(raw)
    except (TypeError, ValueError) as err:
        raise CommandError("not JSON") from err
    if not isinstance(data, dict):
        raise CommandError("not a JSON object")
    command_id = data.get("id")
    if not isinstance(command_id, str) or not command_id or len(command_id) > 64:
        raise CommandError("no id")
    if "/" in command_id or "+" in command_id or "#" in command_id:
        raise CommandError("bad id")
    ts = data.get("ts")
    if isinstance(ts, bool) or not isinstance(ts, (int, float)):
        raise CommandError("no time")
    # abs(): a press stamped in the future (a wrong car clock) fails too.
    if abs(now_ms - ts) > MAX_AGE_MS:
        raise CommandError("too old")
    if data.get("n", n) != n:
        raise CommandError("shortcut number does not match the topic")
    return Command(id=command_id, n=n)


def shortcuts_payload(names: list[tuple[str, str] | None]) -> str:
    """The retained s660/shortcuts message: {"1": {"entity_id", "name"} or null, ...}."""
    out: dict[str, Any] = {}
    for i, item in enumerate(names, start=1):
        out[str(i)] = None if item is None else {"entity_id": item[0], "name": item[1]}
    return json.dumps(out, separators=(",", ":"))
