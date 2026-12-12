# Home Assistant support (MQTT only)

The car talks to Home Assistant through MQTT. It holds **no Home Assistant token**.
This is on purpose:

- A Home Assistant token cannot be limited. A stolen token is a full login.
- Importing statistics (`recorder/import_statistics`) needs an admin token.

So the car only gets an MQTT login, and the broker's ACL limits it to its own topics.
A small custom integration (`custom_components/s660/`) does the work that needs
Home Assistant's own rights.

## How it fits together

The car reaches the broker one of two ways (chosen on the unit's web page, Home Assistant):

- **Cloudflare Tunnel** (optional): `wss://` through Cloudflare with an Access service token. Works on any
  connection, with no VPN.
- **Directly**: over the unit's WireGuard tunnel (its VPN page) or on the home network, for example
  `mqtt://192.168.1.10:1883`. No Cloudflare.

The web page has the whole setup as numbered steps. This README is the same, with more detail.

```
car (Pi) --wss--> Cloudflare (Access: service token) --tunnel--> Mosquitto app :1884
car (Pi) --mqtt over WireGuard, or on the home network--------> Mosquitto app :1883
                                                                      |
                                                    Home Assistant MQTT integration
                                                                      |
                                       s660 integration (backfill)   automations (shortcuts)
```

| Topic | Direction | Use |
|---|---|---|
| `s660/backfill` | car → HA | Hourly statistics rebuilt from drive recordings |
| `s660/backfill/ack` | HA → car | `{"batch":"<uuid>","ok":true}` or `{"batch":...,"ok":false,"error":"..."}` |
| `s660/cmd/1` … `s660/cmd/3` | car → HA | Shortcut pressed: `{"id":"<id>","ts":<ms since 1970>}` |
| `s660/cmd/ack/<id>` | HA → car | `{"ok":true}` when the automation ran |
| `homeassistant/+/s660/#` | car → HA | MQTT discovery (the shortcut device triggers) |

## Setup checklist

Do these in order.

### 1. Mosquitto broker app: a user for the car

Home Assistant now calls add-ons **apps** (Settings > Apps).

1. Open **Settings > Apps > Mosquitto broker**, **Configuration** tab.
2. In the **Options** card, under **Logins**, select **Add**. Username `s660`, a long
   random password, **password_pre_hashed** off. Select **Add**.
3. In the same card, open **Customize**: switch **active** on, keep **folder** `mosquitto`.
4. Select **Save** at the bottom of the Options card. Do not restart yet.

The same options as YAML (⋮ menu of the Options card > **Edit in YAML**):

```yaml
logins:
  - username: s660
    password: <a long random password>
customize:
  active: true
  folder: mosquitto
```

Use this app login, **not** a Home Assistant user. The app's own documentation now
recommends a Home Assistant user (Settings > People > Users). For the car that is
wrong: a Home Assistant user can also log in to Home Assistant and control every
device. The app login can log in to MQTT only. `homeassistant` and `addons` are
reserved user names.

### 2. Mosquitto broker app: the ACL

1. Create `/share/mosquitto/acl.conf` with one line:

   ```text
   acl_file /share/mosquitto/accesscontrollist
   ```

2. Create `/share/mosquitto/accesscontrollist`:

   ```text
   user addons
   topic readwrite #

   user homeassistant
   topic readwrite #

   user s660
   topic write s660/#
   topic write homeassistant/+/s660/#
   topic read s660/cmd/ack/#
   topic read s660/backfill/ack
   ```

   The `addons` and `homeassistant` lines are required. Home Assistant expects full
   access for these two users. Without them, MQTT in Home Assistant stops working.
3. Once an ACL file exists, any user not in it gets no topics at all. If you have
   other MQTT clients (Zigbee2MQTT, ESPHome and so on), add a `user` block for each.
4. Restart the Mosquitto broker app (Info tab > Restart) and read its Log tab.
5. Check that your existing MQTT devices still update in Home Assistant.

The `/share` folder is reachable over the Samba share, or with the SSH app at `/share`.

### 3. Cloudflare Tunnel and Access (optional)

Skip this step if the car reaches Home Assistant over WireGuard instead: see "3b" below.

1. In **Cloudflare Zero Trust > Networks > Tunnels**, open your tunnel.
2. Add a public hostname:
   - Hostname: `mqtt.ledebur.pt`
   - Service type: `HTTP`
   - URL: `core-mosquitto:1884` if cloudflared runs as a Home Assistant app.
     Otherwise use `<Home Assistant IP>:1884`.

   Port 1884 is the app's WebSocket listener. Cloudflare passes WebSockets through
   on its own. TLS ends at Cloudflare, so the car uses `wss://mqtt.ledebur.pt`.
3. In **Access > Service credentials > Service Tokens**, create a token named `s660-car`.
   Copy the Client ID and Client Secret now. The secret is shown only once.
4. In **Access > Applications**, add a **Self-hosted** application for `mqtt.ledebur.pt`.
5. Give it one policy:
   - Action: **Service Auth**
   - Include: **Service Token** = `s660-car`

   Add no other policy. An "Allow" policy for e-mail logins would put a login page in
   front of the car.
6. The car sends the token on every connection as the headers
   `CF-Access-Client-Id` and `CF-Access-Client-Secret`.
7. Note the token's expiry date. Renew it before then, or the car loses MQTT.

Cloudflare closes a WebSocket that is idle for about 100 s. The car's MQTT keepalive
must be shorter than that.

### 3b. WireGuard instead of Cloudflare

1. On the unit's web interface, **VPN** page: add the WireGuard profile and choose it. Its `AllowedIPs`
   must include Home Assistant's address.
2. Choose when it connects. The default is only on the phone's Bluetooth tethering; choose
   **On any connection (Wi-Fi too)** to reach Home Assistant from other Wi-Fi networks as well.
3. At home the car reaches the broker without the VPN. You can mark the home Wi-Fi
   **Do not connect to VPN while on this network**.
4. On the Home Assistant page choose **Directly** and use `mqtt://<Home Assistant IP>:1883`.

`mqtt://` is not encrypted. Over WireGuard the tunnel encrypts it, and at home it stays on your own
network. If the broker has a TLS certificate, `mqtts://<address>:8883` is encrypted on its own.

### 4. Install the integration

1. Make sure the **MQTT** integration is already set up in Home Assistant.
2. Copy the folder `custom_components/s660` from this repo to
   `/config/custom_components/s660` on Home Assistant. Use the Samba share or the SSH app.
3. Restart Home Assistant.
4. Open **Settings > Devices & services > Add integration** and add **S660 head unit**.
   There is nothing to fill in.

## What the integration does

It subscribes to `s660/backfill`. For each batch it:

1. Checks the whole payload first (`validate.py`). One bad statistic rejects the whole
   batch, so nothing is half imported.
2. Accepts only ids that start with `s660:`. A stolen car login therefore cannot change
   any other statistic in Home Assistant.
3. Accepts only row `start` times on the hour, in UTC.
4. Imports each statistic with `async_add_external_statistics`.
5. Waits (up to 30 s) for the recorder to write it.
6. Publishes the ack on `s660/backfill/ack`.

Sending the same batch again is harmless. The import overwrites the same hours.

Known statistics:

| id | kind | unit |
|---|---|---|
| `s660:coolant_temp` | mean (mean, min, max) | °C |
| `s660:outside_temp` | mean (mean, min, max) | °C |
| `s660:fuel_level` | state | % |
| `s660:odometer` | state | km |

Other `s660:` ids are accepted too, so the car can add statistics without a change here.

**Metadata.** Home Assistant replaced `has_mean` with `mean_type` (see the developer
blog post "Recorder statistics API changes", 2025-10-16). Current versions also require
`unit_class`. The integration reads which fields the running Home Assistant expects:

- kind `mean` → `mean_type: ARITHMETIC`; kind `state` → `mean_type: NONE`.
- On older versions without `mean_type`, it sends `has_mean` instead.
- `unit_class` comes from the unit, with the recorder's own lookup table
  (°C → `temperature`, km → `distance`).
- `has_sum` is always false. `source` is `s660`.

To see the data: **Developer tools > Statistics**, or a **Statistics graph** card.
For `state` statistics, choose the "state" stat type in the card.

## Shortcut automations

The car shows three shortcuts. A press publishes `{"id":"<id>","ts":<ms>}` on
`s660/cmd/1`, `s660/cmd/2` or `s660/cmd/3`. The car also publishes MQTT discovery for
three device triggers, "S660 shortcut 1 pressed" to "S660 shortcut 3 pressed", on the
device **S660**.

Each automation must:

1. Trigger on the device trigger.
2. Ignore presses more than 30 s old. A message that waited in a queue must not open
   the garage an hour later.
3. Do the action.
4. Publish `{"ok":true}` to `s660/cmd/ack/<id>`. The car shows that the shortcut worked.
   If the action fails, the automation stops before the ack, and the car shows a failure.

Make the trigger in the editor: **Add trigger > Device > S660 > S660 shortcut 1 pressed**.
The editor fills in `device_id`, `type`, `subtype` and `discovery_id`. The values below
are placeholders; switch the editor to YAML to see the real ones.

The time check uses `abs`, so a time far in the future fails too. If the car's clock is
wrong, presses are ignored.

### Shortcut 1: open the garage

```yaml
alias: S660 shortcut 1 - open garage
mode: single
max_exceeded: silent
triggers:
  - trigger: device
    domain: mqtt
    device_id: REPLACE_WITH_S660_DEVICE_ID
    type: button_long_press
    subtype: button_1
    discovery_id: REPLACE_FROM_EDITOR
conditions:
  - condition: template
    value_template: >
      {{ trigger.payload_json is defined
         and trigger.payload_json.id is string
         and ((now().timestamp() * 1000) - (trigger.payload_json.ts | float(0))) | abs < 30000 }}
actions:
  - action: cover.open_cover
    target:
      entity_id: cover.garage_door
  - action: mqtt.publish
    data:
      topic: "s660/cmd/ack/{{ trigger.payload_json.id }}"
      payload: '{"ok":true}'
```

### Shortcut 2: porch light on

```yaml
alias: S660 shortcut 2 - porch light
mode: single
max_exceeded: silent
triggers:
  - trigger: device
    domain: mqtt
    device_id: REPLACE_WITH_S660_DEVICE_ID
    type: button_long_press
    subtype: button_2
    discovery_id: REPLACE_FROM_EDITOR
conditions:
  - condition: template
    value_template: >
      {{ trigger.payload_json is defined
         and trigger.payload_json.id is string
         and ((now().timestamp() * 1000) - (trigger.payload_json.ts | float(0))) | abs < 30000 }}
actions:
  - action: light.turn_on
    target:
      entity_id: light.porch
  - action: mqtt.publish
    data:
      topic: "s660/cmd/ack/{{ trigger.payload_json.id }}"
      payload: '{"ok":true}'
```

### Shortcut 3: run a script

```yaml
alias: S660 shortcut 3 - arriving home
mode: single
max_exceeded: silent
triggers:
  - trigger: device
    domain: mqtt
    device_id: REPLACE_WITH_S660_DEVICE_ID
    type: button_long_press
    subtype: button_3
    discovery_id: REPLACE_FROM_EDITOR
conditions:
  - condition: template
    value_template: >
      {{ trigger.payload_json is defined
         and trigger.payload_json.id is string
         and ((now().timestamp() * 1000) - (trigger.payload_json.ts | float(0))) | abs < 30000 }}
actions:
  - action: script.arriving_home
  - action: mqtt.publish
    data:
      topic: "s660/cmd/ack/{{ trigger.payload_json.id }}"
      payload: '{"ok":true}'
```

## Runbook: the unit is stolen

Do steps 1 and 2 at once. Each one alone is not enough: a revoked token stops new
connections, but a connection that is already open can stay up until the broker restarts.

1. **Revoke the Cloudflare service token** (if you use Cloudflare). Zero Trust > Access > Service credentials >
   Service Tokens > `s660-car` > Revoke (or Delete).
2. **Change the Mosquitto password.** Apps > Mosquitto broker > Configuration: give
   `s660` a new password. Save, then restart the app. The restart drops every open
   connection.
3. Optional: turn off the three shortcut automations until the new unit is set up.
4. Check what the thief could have changed. The ACL limits it to `s660/...` topics and
   `homeassistant/<component>/s660/...` discovery. The integration limits it to `s660:*`
   statistics. Look in **Developer tools > Statistics** for odd `s660:` values, and fix
   or delete them there.
5. Optional: delete the **S660** MQTT device. The new unit publishes it again.
6. For the new unit: make a new service token and use the new password.

Nothing else needs a change. The car never had a Home Assistant token.

## Testing

### Unit tests (no Home Assistant needed)

From `hardware/ha`:

```bash
python3 -m pytest tests
```

The tests load `validate.py` on its own, without Home Assistant.

### By hand, on the LAN

Send a test batch straight to the broker (port 1883 on the LAN) with the `s660` login:

```bash
mosquitto_sub -h <HA IP> -u s660 -P '<password>' -t s660/backfill/ack -v
```

```bash
mosquitto_pub -h <HA IP> -u s660 -P '<password>' -t s660/backfill -m '{"batch":"test-1","stats":[{"id":"s660:odometer","name":"S660 odometer","unit":"km","kind":"state","rows":[{"start":"2026-12-12T13:00:00Z","state":12345}]}]}'
```

The first window prints `{"batch":"test-1","ok":true}`. Then check
**Developer tools > Statistics** for `s660:odometer`.

## Not yet verified

- The integration has only been checked by the unit tests and by reading Home Assistant's
  recorder source (dev branch, 2027.1). It has not run on a live Home Assistant yet.
- The device trigger `type`/`subtype` values in the examples match the car's discovery
  (`s660-ha.js`: `button_long_press`, `button_1` to `button_3`); `device_id` and
  `discovery_id` still come from the editor.
