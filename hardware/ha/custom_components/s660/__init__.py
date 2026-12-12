"""S660 head unit: drive statistics and the three shortcuts, over MQTT.

The car holds no Home Assistant token. It publishes hourly statistics to
s660/backfill. This integration imports them as external statistics with
ids s660:*, and answers on s660/backfill/ack.

Shortcuts: the car publishes s660/cmd/<n> when shortcut n is held. If an
automation is picked for n (Configure), this integration checks the press is
recent, runs that automation, and answers on s660/cmd/ack/<id>. The mapping
lives here, not in the car: a stolen car login can only say "button n was held".
It also publishes the mapping (retained) on s660/shortcuts for the car's page.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any

from homeassistant.components import mqtt
from homeassistant.components.recorder import get_instance
from homeassistant.components.recorder.models import StatisticMetaData
from homeassistant.components.recorder.statistics import (
    STATISTIC_UNIT_TO_UNIT_CONVERTER,
    async_add_external_statistics,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import ATTR_FRIENDLY_NAME, STATE_OFF
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryNotReady, HomeAssistantError
from homeassistant.helpers.start import async_at_started

from .commands import CommandError, ack_topic, parse_command, shortcuts_payload
from .const import (
    ACK_TOPIC,
    BACKFILL_TOPIC,
    CMD_TOPIC,
    COMMIT_WAIT_S,
    DOMAIN,
    SHORTCUTS,
    SHORTCUTS_TOPIC,
    option_key,
)
from .validate import Batch, PayloadError, Stat, batch_id_of, parse_payload

_LOGGER = logging.getLogger(__name__)

try:  # Home Assistant 2025.x and later.
    from homeassistant.components.recorder.models import StatisticMeanType
except ImportError:  # Older Home Assistant: only has_mean exists.
    StatisticMeanType = None  # type: ignore[assignment,misc]

# Which metadata keys this Home Assistant knows. Read from the recorder's own
# TypedDict, so the integration fills exactly the fields the running version
# expects: mean_type and unit_class on current versions, has_mean on old ones.
_META_KEYS = set(getattr(StatisticMetaData, "__required_keys__", ())) | set(
    getattr(StatisticMetaData, "__optional_keys__", ())
)
_USE_MEAN_TYPE = StatisticMeanType is not None and "mean_type" in _META_KEYS
_USE_UNIT_CLASS = "unit_class" in _META_KEYS


def build_metadata(stat: Stat) -> StatisticMetaData:
    """Make the recorder metadata for one statistic."""
    meta: dict[str, Any] = {
        "has_sum": False,
        "name": stat.name,
        "source": DOMAIN,
        "statistic_id": stat.statistic_id,
        "unit_of_measurement": stat.unit,
    }
    if _USE_MEAN_TYPE:
        meta["mean_type"] = (
            StatisticMeanType.ARITHMETIC
            if stat.kind == "mean"
            else StatisticMeanType.NONE
        )
    else:
        meta["has_mean"] = stat.kind == "mean"
    if _USE_UNIT_CLASS:
        # The same lookup the recorder uses when unit_class is missing.
        converter = STATISTIC_UNIT_TO_UNIT_CONVERTER.get(stat.unit)
        meta["unit_class"] = converter.UNIT_CLASS if converter else None
    return meta  # type: ignore[return-value]


async def _publish_ack(
    hass: HomeAssistant, batch: str | None, error: str | None
) -> None:
    ack: dict[str, Any] = {"batch": batch, "ok": error is None}
    if error is not None:
        ack["error"] = error
    try:
        await mqtt.async_publish(
            hass, ACK_TOPIC, json.dumps(ack, separators=(",", ":")), qos=1
        )
    except HomeAssistantError as err:
        _LOGGER.warning("Could not publish the ack for batch %s: %s", batch, err)


async def _import_batch(hass: HomeAssistant, batch: Batch) -> None:
    # Build every metadata first, so a fault stops the batch before any import.
    prepared = [(build_metadata(stat), stat.rows) for stat in batch.stats]
    for meta, rows in prepared:
        # Importing the same hour again overwrites it. A resent batch is harmless.
        async_add_external_statistics(hass, meta, rows)
    # Wait for the recorder to commit, so "ok" means "written", not "queued".
    try:
        async with asyncio.timeout(COMMIT_WAIT_S):
            await get_instance(hass).async_block_till_done()
    except TimeoutError:
        _LOGGER.warning(
            "Batch %s: recorder did not commit in %s s; acking anyway",
            batch.batch,
            COMMIT_WAIT_S,
        )


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Subscribe to s660/backfill."""
    if not await mqtt.async_wait_for_mqtt_client(hass):
        raise ConfigEntryNotReady("MQTT is not available")

    lock = asyncio.Lock()

    async def _on_backfill(msg: mqtt.ReceiveMessage) -> None:
        raw = msg.payload
        async with lock:
            try:
                batch = parse_payload(raw)
            except PayloadError as err:
                _LOGGER.warning("Rejected backfill batch: %s", err)
                await _publish_ack(hass, batch_id_of(raw), str(err))
                return
            try:
                await _import_batch(hass, batch)
            except HomeAssistantError as err:
                _LOGGER.warning("Backfill batch %s failed: %s", batch.batch, err)
                await _publish_ack(hass, batch.batch, str(err))
                return
            rows = sum(len(stat.rows) for stat in batch.stats)
            _LOGGER.info(
                "Imported backfill batch %s: %s statistics, %s rows",
                batch.batch,
                len(batch.stats),
                rows,
            )
            await _publish_ack(hass, batch.batch, None)

    entry.async_on_unload(
        await mqtt.async_subscribe(hass, BACKFILL_TOPIC, _on_backfill, qos=1)
    )
    await _setup_shortcuts(hass, entry)
    # Picking other automations (Configure) reloads the entry, which re-reads them.
    entry.async_on_unload(entry.add_update_listener(_reload))
    return True


async def _reload(hass: HomeAssistant, entry: ConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)


async def _answer(hass: HomeAssistant, command_id: str, error: str | None) -> None:
    body: dict[str, Any] = {"ok": error is None}
    if error is not None:
        body["error"] = error
    try:
        # QoS 0 like the press itself: an answer that arrives late is worthless.
        await mqtt.async_publish(
            hass, ack_topic(command_id), json.dumps(body, separators=(",", ":")), qos=0
        )
    except HomeAssistantError as err:
        _LOGGER.warning("Could not answer shortcut press %s: %s", command_id, err)


async def _setup_shortcuts(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Run the picked automation for each press, and tell the car what is picked."""

    def picked(n: int) -> str | None:
        value = entry.options.get(option_key(n))
        return value if isinstance(value, str) and value.startswith("automation.") else None

    async def publish_mapping(_hass: HomeAssistant | None = None) -> None:
        names: list[tuple[str, str] | None] = []
        for n in range(1, SHORTCUTS + 1):
            entity_id = picked(n)
            if entity_id is None:
                names.append(None)
                continue
            state = hass.states.get(entity_id)
            name = state.attributes.get(ATTR_FRIENDLY_NAME) if state else None
            names.append((entity_id, str(name or entity_id)))
        try:
            await mqtt.async_publish(
                hass, SHORTCUTS_TOPIC, shortcuts_payload(names), qos=1, retain=True
            )
        except HomeAssistantError as err:
            _LOGGER.warning("Could not publish the shortcut list: %s", err)

    async def _on_press(msg: mqtt.ReceiveMessage) -> None:
        try:
            command = parse_command(msg.topic, msg.payload, time.time() * 1000)
        except CommandError as err:
            if str(err) == "not a shortcut topic":
                return
            _LOGGER.warning("Ignored shortcut press on %s: %s", msg.topic, err)
            try:
                bad_id = json.loads(msg.payload).get("id")
            except (TypeError, ValueError, AttributeError):
                bad_id = None
            if isinstance(bad_id, str) and bad_id and not set("/+#") & set(bad_id):
                await _answer(hass, bad_id, str(err))
            return
        entity_id = picked(command.n)
        if entity_id is None:
            # Nothing picked here: stay quiet, so an automation of your own (the
            # device trigger route) can answer instead.
            return
        state = hass.states.get(entity_id)
        if state is None:
            await _answer(hass, command.id, "automation not found")
            return
        if state.state == STATE_OFF:
            await _answer(hass, command.id, "automation is turned off")
            return
        _LOGGER.info("Shortcut %s: running %s", command.n, entity_id)
        try:
            # Not blocking: "ok" means the automation started. Its actions may take
            # longer than the car waits for an answer (5 s).
            await hass.services.async_call(
                "automation",
                "trigger",
                {"entity_id": entity_id, "skip_condition": True},
                blocking=False,
            )
        except HomeAssistantError as err:
            await _answer(hass, command.id, str(err))
            return
        await _answer(hass, command.id, None)

    entry.async_on_unload(await mqtt.async_subscribe(hass, CMD_TOPIC, _on_press, qos=0))
    # At boot the automations may not be loaded yet, so wait until Home Assistant
    # has started before reading their names. Right away if it already has.
    entry.async_on_unload(async_at_started(hass, publish_mapping))


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unsubscribe. async_on_unload does the work."""
    return True
