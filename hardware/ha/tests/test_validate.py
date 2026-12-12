"""Tests for the backfill payload check. No Home Assistant install needed.

Run from hardware/ha:  python3 -m pytest tests
"""

from __future__ import annotations

from datetime import datetime, timezone
import importlib.util
import json
from pathlib import Path

import pytest

# Load validate.py on its own. Importing the package would import
# homeassistant through __init__.py.
_PATH = Path(__file__).parents[1] / "custom_components" / "s660" / "validate.py"
_SPEC = importlib.util.spec_from_file_location("s660_validate", _PATH)
validate = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(validate)

PayloadError = validate.PayloadError
parse_payload = validate.parse_payload
batch_id_of = validate.batch_id_of


def good() -> dict:
    return {
        "batch": "7f1c2a9e-4b3d-4c55-9a1e-2f6b8d0c1e3a",
        "stats": [
            {
                "id": "s660:coolant_temp",
                "name": "S660 coolant temperature",
                "unit": "°C",
                "kind": "mean",
                "rows": [
                    {"start": "2026-12-12T13:00:00Z", "mean": 82.1, "min": 40, "max": 95}
                ],
            },
            {
                "id": "s660:odometer",
                "name": "S660 odometer",
                "unit": "km",
                "kind": "state",
                "rows": [{"start": "2026-12-12T13:00:00Z", "state": 12345}],
            },
        ],
    }


def raw(payload: dict) -> str:
    return json.dumps(payload)


def test_contract_example_passes():
    batch = parse_payload(raw(good()))
    assert batch.batch == good()["batch"]
    coolant, odo = batch.stats
    assert coolant.kind == "mean"
    assert coolant.rows == [
        {
            "start": datetime(2026, 12, 12, 13, tzinfo=timezone.utc),
            "mean": 82.1,
            "min": 40.0,
            "max": 95.0,
        }
    ]
    assert odo.rows[0]["state"] == 12345.0


def test_bytes_payload_passes():
    assert parse_payload(raw(good()).encode()).batch == good()["batch"]


@pytest.mark.parametrize(
    "bad_id",
    [
        "sensor:coolant_temp",  # another domain
        "s661:coolant_temp",
        "sensor.s660_coolant",  # an entity id
        "s660_coolant_temp",
        "S660:coolant_temp",  # upper case
        "s660:Coolant",
        "s660:",
        "s660:_x",
        "s660:a__b",
        42,
        None,
    ],
)
def test_foreign_or_invalid_id_rejected(bad_id):
    payload = good()
    payload["stats"][0]["id"] = bad_id
    with pytest.raises(PayloadError):
        parse_payload(raw(payload))


def test_one_bad_stat_rejects_whole_batch():
    payload = good()
    payload["stats"][1]["id"] = "sensor:energy"
    with pytest.raises(PayloadError):
        parse_payload(raw(payload))


@pytest.mark.parametrize(
    "start",
    [
        "2026-12-12T13:30:00Z",  # not on the hour
        "2026-12-12T13:00:01Z",
        "2026-12-12T13:00:00.5Z",
        "2026-12-12T13:00:00",  # no time zone
        "yesterday",
        1765544400,
    ],
)
def test_bad_start_rejected(start):
    payload = good()
    payload["stats"][1]["rows"][0]["start"] = start
    with pytest.raises(PayloadError):
        parse_payload(raw(payload))


def test_offset_on_utc_hour_passes():
    payload = good()
    # 13:30 at +05:30 is 08:00 UTC: on the hour in UTC.
    payload["stats"][1]["rows"][0]["start"] = "2026-12-12T13:30:00+05:30"
    rows = parse_payload(raw(payload)).stats[1].rows
    assert rows[0]["start"] == datetime(2026, 12, 12, 8, tzinfo=timezone.utc)


def test_offset_not_on_utc_hour_rejected():
    payload = good()
    # 13:00 at +05:30 is 07:30 UTC.
    payload["stats"][1]["rows"][0]["start"] = "2026-12-12T13:00:00+05:30"
    with pytest.raises(PayloadError, match="on the hour"):
        parse_payload(raw(payload))


@pytest.mark.parametrize(
    "row",
    [
        {"start": "2026-12-12T13:00:00Z", "mean": 82.1, "min": 40},  # no max
        {"start": "2026-12-12T13:00:00Z", "mean": "82", "min": 40, "max": 95},
        {"start": "2026-12-12T13:00:00Z", "mean": True, "min": 40, "max": 95},
        {"start": "2026-12-12T13:00:00Z", "mean": 99, "min": 40, "max": 95},
        {"start": "2026-12-12T13:00:00Z", "state": 82},  # state row in a mean stat
    ],
)
def test_bad_mean_row_rejected(row):
    payload = good()
    payload["stats"][0]["rows"] = [row]
    with pytest.raises(PayloadError):
        parse_payload(raw(payload))


def test_nan_rejected():
    text = raw(good()).replace("12345", "NaN")
    with pytest.raises(PayloadError, match="finite"):
        parse_payload(text)


@pytest.mark.parametrize("kind", ["sum", "", None, "MEAN"])
def test_bad_kind_rejected(kind):
    payload = good()
    payload["stats"][0]["kind"] = kind
    with pytest.raises(PayloadError):
        parse_payload(raw(payload))


@pytest.mark.parametrize(
    "payload",
    [
        "not json",
        "[]",
        '{"stats": []}',
        '{"batch": "", "stats": [{}]}',
        '{"batch": "x", "stats": []}',
        '{"batch": "x"}',
    ],
)
def test_bad_envelope_rejected(payload):
    with pytest.raises(PayloadError):
        parse_payload(payload)


def test_duplicate_id_rejected():
    payload = good()
    payload["stats"].append(payload["stats"][0])
    with pytest.raises(PayloadError, match="twice"):
        parse_payload(raw(payload))


def test_rows_sorted_and_repeated_hour_last_wins():
    payload = good()
    payload["stats"][1]["rows"] = [
        {"start": "2026-12-12T14:00:00Z", "state": 2},
        {"start": "2026-12-12T13:00:00Z", "state": 1},
        {"start": "2026-12-12T14:00:00Z", "state": 3},
    ]
    rows = parse_payload(raw(payload)).stats[1].rows
    assert [row["state"] for row in rows] == [1.0, 3.0]


def test_batch_id_of_reads_bad_payloads():
    assert batch_id_of('{"batch": "abc", "stats": "nonsense"}') == "abc"
    assert batch_id_of("not json") is None
    assert batch_id_of('{"batch": 5}') is None
