"""Config flow: one entry. Options: which automation or script each of the three shortcuts runs."""

from __future__ import annotations

from typing import Any

import voluptuous as vol

from homeassistant.config_entries import ConfigEntry, ConfigFlow, ConfigFlowResult, OptionsFlow
from homeassistant.core import callback
from homeassistant.helpers import selector

from .const import DOMAIN, RUNNABLE_DOMAINS, SHORTCUTS, option_key


class S660ConfigFlow(ConfigFlow, domain=DOMAIN):
    """Add the S660 integration."""

    VERSION = 1

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Confirm and create the single entry."""
        if self._async_current_entries():
            return self.async_abort(reason="single_instance_allowed")
        if user_input is not None:
            return self.async_create_entry(title="S660", data={})
        return self.async_show_form(step_id="user")

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        """The Configure button: pick what the shortcuts run."""
        return S660OptionsFlow()


class S660OptionsFlow(OptionsFlow):
    """Pick an automation or a script for each shortcut (or none)."""

    async def async_step_init(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """One form with three pickers."""
        if user_input is not None:
            # A cleared picker is simply missing: that shortcut runs nothing from here.
            return self.async_create_entry(
                data={k: v for k, v in user_input.items() if v}
            )
        pick = selector.EntitySelector(
            selector.EntitySelectorConfig(domain=list(RUNNABLE_DOMAINS))
        )
        schema = vol.Schema(
            {vol.Optional(option_key(n)): pick for n in range(1, SHORTCUTS + 1)}
        )
        return self.async_show_form(
            step_id="init",
            data_schema=self.add_suggested_values_to_schema(
                schema, self.config_entry.options
            ),
        )
