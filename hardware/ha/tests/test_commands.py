"""Tests for the shortcut press check. No Home Assistant install needed.

Run from hardware/ha:  python3 -m pytest tests
"""

from __future__ import annotations

import importlib.util
import json
import sys
import types
from pathlib import Path

import pytest

# Load const.py and commands.py into a stand-in package, so the relative
# import works without importing __init__.py (which needs homeassistant).
_DIR = Path(__file__).parents[1] / "custom_components" / "s660"
_PKG = "s660_standalone"
sys.modules[_PKG] = types.ModuleType(_PKG)
sys.modules[_PKG].__path__ = [str(_DIR)]  # type: ignore[attr-defined]


def _load(name: str):
    spec = importlib.util.spec_from_file_location(f"{_PKG}.{name}", _DIR / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


const = _load("const")
commands = _load("commands")
CommandError = commands.CommandError
parse_command = commands.parse_command

NOW = 1_797_000_000_000.0
ID = "0b6c1f4e-2d1a-4a8e-9a55-3c2f1e0d9b7a"


def press(**over) -> str:
    body = {"id": ID, "ts": NOW, "n": 2}
    body.update(over)
    return json.dumps({k: v for k, v in body.items() if v is not ...})


def test_good_press():
    cmd = parse_command("s660/cmd/2", press(), NOW + 1500)
    assert (cmd.id, cmd.n) == (ID, 2)


def test_bytes_payload_and_no_n():
    cmd = parse_command("s660/cmd/3", press(n=...).encode(), NOW)
    assert cmd.n == 3


@pytest.mark.parametrize("age", [30_001, -30_001, 3_600_000])
def test_too_old_or_from_the_future(age):
    with pytest.raises(CommandError, match="too old"):
        parse_command("s660/cmd/2", press(), NOW + age)


def test_30_seconds_is_still_ok():
    assert parse_command("s660/cmd/2", press(), NOW + 30_000).n == 2


@pytest.mark.parametrize(
    "topic", ["s660/cmd/ack/x", "s660/cmd/0", "s660/cmd/4", "s660/cmd/02", "s660/cmd/a", "other/cmd/1"]
)
def test_not_a_shortcut_topic(topic):
    assert commands.shortcut_of_topic(topic) is None
    with pytest.raises(CommandError, match="not a shortcut topic"):
        parse_command(topic, press(), NOW)


@pytest.mark.parametrize(
    ("payload", "reason"),
    [
        ("not json", "not JSON"),
        ("[1,2]", "not a JSON object"),
        (press(id=...), "no id"),
        (press(id=""), "no id"),
        (press(id="x" * 65), "no id"),
        (press(id="a/b"), "bad id"),
        (press(id="a#"), "bad id"),
        (press(ts=...), "no time"),
        (press(ts="now"), "no time"),
        (press(ts=True), "no time"),
        (press(n=1), "does not match"),
    ],
)
def test_bad_press(payload, reason):
    with pytest.raises(CommandError, match=reason):
        parse_command("s660/cmd/2", payload, NOW)


def test_ack_topic():
    assert commands.ack_topic(ID) == f"s660/cmd/ack/{ID}"


def test_shortcuts_payload():
    out = json.loads(commands.shortcuts_payload([("automation.garage", "Open garage"), None, None]))
    assert out == {"1": {"entity_id": "automation.garage", "name": "Open garage"}, "2": None, "3": None}


def test_option_keys():
    assert [const.option_key(n) for n in range(1, const.SHORTCUTS + 1)] == [
        "shortcut_1",
        "shortcut_2",
        "shortcut_3",
    ]


@pytest.mark.parametrize(
    ("entity_id", "ok"),
    [
        ("automation.garage", True),
        ("script.arriving_home", True),
        ("light.porch", False),
        ("lock.front_door", False),
        ("script.", False),
        ("script", False),
        (None, False),
        (42, False),
    ],
)
def test_only_automations_and_scripts(entity_id, ok):
    assert commands.runnable(entity_id) is ok


@pytest.mark.parametrize(
    ("entity_id", "state", "reason"),
    [
        ("automation.garage", "on", None),
        ("automation.garage", "off", "automation is turned off"),
        ("automation.garage", None, "automation not found"),
        ("automation.garage", "unavailable", "automation unavailable"),
        # A script is "off" whenever it is not running: that must not refuse it.
        ("script.arriving_home", "off", None),
        ("script.arriving_home", "on", None),
        ("script.arriving_home", None, "script not found"),
        ("script.arriving_home", "unavailable", "script unavailable"),
    ],
)
def test_refusal(entity_id, state, reason):
    assert commands.refusal(entity_id, state) == reason


def test_run_call():
    assert commands.run_call("automation.garage") == (
        "automation",
        "trigger",
        {"entity_id": "automation.garage", "skip_condition": True},
    )
    assert commands.run_call("script.arriving_home") == (
        "script",
        "turn_on",
        {"entity_id": "script.arriving_home"},
    )
