"""Check an s660/backfill payload. Pure Python: no Home Assistant imports.

The tests load this file on its own, so keep it free of Home Assistant
imports and of relative imports.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import math
import re
from typing import Any

ID_PREFIX = "s660:"

# Same rule as Home Assistant's recorder (VALID_STATISTIC_ID in
# homeassistant/components/recorder/statistics.py). Checking it here gives
# the car a clear error instead of a recorder exception.
VALID_STATISTIC_ID = re.compile(
    r"^(?!.+__)(?!_)[\da-z_]+(?<!_):(?!_)[\da-z_]+(?<!_)$"
)

KINDS = ("mean", "state")

# Limits. A batch is one drive's gap, or a few days of them at most.
MAX_PAYLOAD_BYTES = 2_000_000
MAX_BATCH_LEN = 64
MAX_STATS = 32
MAX_ROWS = 24 * 400
MAX_TEXT_LEN = 100


class PayloadError(ValueError):
    """The payload breaks the contract. The message goes into the ack."""


@dataclass
class Stat:
    """One statistic of a batch, checked."""

    statistic_id: str
    name: str
    unit: str | None
    kind: str
    # Each row: {"start": aware UTC datetime, "mean"/"min"/"max" or "state": float}
    rows: list[dict[str, Any]] = field(default_factory=list)


@dataclass
class Batch:
    """A checked batch."""

    batch: str
    stats: list[Stat]


def batch_id_of(raw: str | bytes) -> str | None:
    """Return the batch id if it can be read at all, else None.

    Used to address the ack when the rest of the payload is bad.
    """
    try:
        data = json.loads(raw)
    except (ValueError, TypeError):
        return None
    if isinstance(data, dict):
        batch = data.get("batch")
        if isinstance(batch, str) and 0 < len(batch) <= MAX_BATCH_LEN:
            return batch
    return None


def _number(value: Any, where: str) -> float:
    # bool is a subclass of int; true/false is not a number here.
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise PayloadError(f"{where} is not a number")
    value = float(value)
    if not math.isfinite(value):
        raise PayloadError(f"{where} is not finite")
    return value


def _text(value: Any, where: str) -> str:
    if not isinstance(value, str) or not value or len(value) > MAX_TEXT_LEN:
        raise PayloadError(f"{where} must be a string of 1 to {MAX_TEXT_LEN} characters")
    return value


def _start(value: Any, where: str) -> datetime:
    if not isinstance(value, str):
        raise PayloadError(f"{where} is not a string")
    text = value
    # Python 3.10 fromisoformat does not take "Z".
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        start = datetime.fromisoformat(text)
    except ValueError as err:
        raise PayloadError(f"{where} is not an ISO 8601 time") from err
    if start.tzinfo is None or start.utcoffset() is None:
        raise PayloadError(f"{where} has no time zone")
    start = start.astimezone(timezone.utc)
    if start.minute or start.second or start.microsecond:
        raise PayloadError(f"{where} is not on the hour (UTC)")
    return start


def _row(raw: Any, kind: str, where: str) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise PayloadError(f"{where} is not an object")
    row: dict[str, Any] = {"start": _start(raw.get("start"), f"{where}.start")}
    if kind == "mean":
        for key in ("mean", "min", "max"):
            row[key] = _number(raw.get(key), f"{where}.{key}")
        if not row["min"] <= row["mean"] <= row["max"]:
            raise PayloadError(f"{where} needs min <= mean <= max")
    else:
        row["state"] = _number(raw.get("state"), f"{where}.state")
    return row


def _stat(raw: Any, where: str) -> Stat:
    if not isinstance(raw, dict):
        raise PayloadError(f"{where} is not an object")
    statistic_id = raw.get("id")
    if not isinstance(statistic_id, str) or not statistic_id.startswith(ID_PREFIX):
        raise PayloadError(f"{where}.id must start with {ID_PREFIX!r}")
    if not VALID_STATISTIC_ID.match(statistic_id):
        raise PayloadError(f"{where}.id {statistic_id!r} is not a valid statistic id")
    where = statistic_id
    name = _text(raw.get("name"), f"{where} name")
    unit = raw.get("unit")
    if unit is not None:
        unit = _text(unit, f"{where} unit")
    kind = raw.get("kind")
    if kind not in KINDS:
        raise PayloadError(f"{where} kind must be one of {', '.join(KINDS)}")
    rows_raw = raw.get("rows")
    if not isinstance(rows_raw, list) or not rows_raw:
        raise PayloadError(f"{where} rows must be a non-empty list")
    if len(rows_raw) > MAX_ROWS:
        raise PayloadError(f"{where} has more than {MAX_ROWS} rows")
    # One row per hour. If an hour comes twice, the last one wins,
    # which is also what the recorder does with a resent hour.
    by_start: dict[datetime, dict[str, Any]] = {}
    for index, row_raw in enumerate(rows_raw):
        row = _row(row_raw, kind, f"{where} rows[{index}]")
        by_start[row["start"]] = row
    rows = [by_start[start] for start in sorted(by_start)]
    return Stat(statistic_id=statistic_id, name=name, unit=unit, kind=kind, rows=rows)


def parse_payload(raw: str | bytes) -> Batch:
    """Check a whole payload. Raise PayloadError on the first fault.

    A batch is all or nothing: one bad statistic rejects the batch, so the
    car keeps it and nothing is half imported.
    """
    if len(raw) > MAX_PAYLOAD_BYTES:
        raise PayloadError("payload is too large")
    try:
        data = json.loads(raw)
    except (ValueError, TypeError) as err:
        raise PayloadError("payload is not JSON") from err
    if not isinstance(data, dict):
        raise PayloadError("payload is not a JSON object")
    batch = data.get("batch")
    if not isinstance(batch, str) or not 0 < len(batch) <= MAX_BATCH_LEN:
        raise PayloadError(f"batch must be a string of 1 to {MAX_BATCH_LEN} characters")
    stats_raw = data.get("stats")
    if not isinstance(stats_raw, list) or not stats_raw:
        raise PayloadError("stats must be a non-empty list")
    if len(stats_raw) > MAX_STATS:
        raise PayloadError(f"more than {MAX_STATS} stats")
    stats = [_stat(item, f"stats[{index}]") for index, item in enumerate(stats_raw)]
    ids = [stat.statistic_id for stat in stats]
    if len(set(ids)) != len(ids):
        raise PayloadError("a statistic id appears twice")
    return Batch(batch=batch, stats=stats)
