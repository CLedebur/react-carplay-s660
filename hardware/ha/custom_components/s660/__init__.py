"""S660 head unit: import backfilled drive statistics sent over MQTT.

The car holds no Home Assistant token. It publishes hourly statistics to
s660/backfill. This integration imports them as external statistics with
ids s660:*, and answers on s660/backfill/ack.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from homeassistant.components import mqtt
from homeassistant.components.recorder import get_instance
from homeassistant.components.recorder.models import StatisticMetaData
from homeassistant.components.recorder.statistics import (
    STATISTIC_UNIT_TO_UNIT_CONVERTER,
    async_add_external_statistics,
)
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryNotReady, HomeAssistantError

from .const import ACK_TOPIC, BACKFILL_TOPIC, COMMIT_WAIT_S, DOMAIN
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
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unsubscribe. async_on_unload does the work."""
    return True
