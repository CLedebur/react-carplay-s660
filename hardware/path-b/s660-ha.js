// Home Assistant over MQTT (BUILD_NOTES §48). Loaded by s660-api.js; optional like s660-can.js: without this file, or
// without the `mqtt` package, the switcher simply has no shortcut row.
//
// The unit holds NO Home Assistant token. An HA token cannot be limited to some entities, and importing statistics
// needs an admin one, so a stolen NVMe would give away the whole house. Instead the unit holds an MQTT login that the
// broker's ACL limits to s660/# (plus HA's discovery topics), and a Cloudflare Access service token that lets it
// through the tunnel. Revoking that service token cuts the unit off at once.
//
//   s660/status            online / offline (retained; offline is also the will, sent by the broker if we vanish)
//   s660/state             the car's live values, JSON (retained), sent when they change, at most every 10 s
//   s660/cmd/<n>           a shortcut was held: {"id","ts","n"}. QoS 0, never retained, never queued (see sendCommand)
//   s660/cmd/ack/<id>      HA's automation answers here, so the screen can say "Sent"
//   homeassistant/...      MQTT discovery: the "S660" device, its sensors and three device triggers
//   s660/backfill          hourly statistics rebuilt from the drive recordings (QoS 1), for the hardware/ha integration
//   s660/backfill/ack      its answer: {"batch","ok"}; only then are those hours marked as sent
//   s660/shortcuts         from the HA integration (retained): which automation each shortcut runs, for the web page.
//                          The mapping lives in Home Assistant, never here: the car only says "shortcut n was held".
//
// Two ways to reach the broker (`route`):
//   cloudflare  MQTT over secure WebSockets (wss://) through Cloudflare Tunnel, so it works on any uplink with no VPN.
//               An Access service token goes in two request headers.
//   direct      straight to the broker's own address: over the WireGuard tunnel (s660-netrules.js), or on the home
//               network. mqtt://, mqtts://, ws:// or wss://. No Cloudflare headers.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const CONFIG_FILE =
  process.env.S660_HA_FILE || (fs.existsSync('/persist/ui') ? '/persist/ui/ha.json' : path.join(os.homedir(), '.s660-ha.json'))
const SHORTCUTS = 3
const RUNNING_RPM = 300 // the same as s660-drives.js: below this the engine is not running
const POLL_MS = 2000 // look at the car this often (this also keeps s660-can.js's candump running)
const STATE_MIN_MS = 10 * 1000 // at most one state message this often: tethering data costs money
const STATE_HEARTBEAT_MS = 5 * 60 * 1000 // and at least one this often, unchanged or not
const ACK_WAIT_MS = 5000 // how long the screen waits for HA's answer to a shortcut
const UNCHANGED = '(unchanged)' // what the web page shows instead of a stored secret
const SENT_FILE =
  process.env.S660_HA_SENT_FILE || (fs.existsSync('/persist/ui') ? '/persist/ui/ha-sent.json' : path.join(os.homedir(), '.s660-ha-sent.json'))
const BACKFILL_EVERY_MS = 5 * 60 * 1000 // look for unsent hours this often (and at every connect)
const BACKFILL_ACK_MS = 60 * 1000 // a batch with no answer by then is sent again at the next look
const BATCH_HOURS = 168 // a week of hours per message: well under the integration's limits

const TOPIC = {
  status: 's660/status',
  state: 's660/state',
  cmd: n => `s660/cmd/${n}`,
  ack: 's660/cmd/ack/+',
  ackPrefix: 's660/cmd/ack/',
  backfill: 's660/backfill',
  backfillAck: 's660/backfill/ack',
  shortcuts: 's660/shortcuts',
}

// ---- configuration: /persist/ui/ha.json, mode 600 (it holds the MQTT password and the service token's secret)
const defaults = () => ({
  enabled: false,
  route: 'cloudflare', // or 'direct' (WireGuard or the home network)
  url: '', // wss://mqtt.example.org, or for direct for example mqtt://192.168.1.10:1883
  username: '',
  password: '',
  cfId: '', // Cloudflare Access service token (route cloudflare only): client id ...
  cfSecret: '', // ... and secret
  cfExpires: null, // YYYY-MM-DD, shown on the web page so the token does not run out unnoticed
  labels: ['Shortcut 1', 'Shortcut 2', 'Shortcut 3'],
  holdMs: 3000, // how long the knob is held on a shortcut before it is sent (HOLD_CHOICES)
})

const readConfig = (file = CONFIG_FILE) => {
  try {
    const f = JSON.parse(fs.readFileSync(file, 'utf8'))
    const c = { ...defaults(), ...f }
    if (!ROUTES.includes(c.route)) c.route = 'cloudflare'
    c.labels = defaults().labels.map((l, i) => (Array.isArray(f.labels) && typeof f.labels[i] === 'string' && f.labels[i].trim()) || l)
    c.holdMs = holdOf(f.holdMs)
    return c
  } catch {
    return defaults()
  }
}

// The hold times the web page offers. 0 is "Instant": the push itself sends it.
const HOLD_CHOICES = [0, 1000, 1500, 2000, 2500, 3000]
// Only a real number (or the form's digits) counts: Number(null) and Number('') are 0, which would quietly mean Instant.
const holdOf = v => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN
  return HOLD_CHOICES.includes(n) ? n : defaults().holdMs
}

const SECRETS = ['password', 'cfSecret']
const ROUTES = ['cloudflare', 'direct']
// TLS on the address itself. Through Cloudflare it is always wss://; direct over WireGuard the tunnel encrypts anyway.
const isEncrypted = url => /^(mqtts|wss):\/\//i.test(url || '')
// Merges `changes` into the saved file. A secret sent back as "(unchanged)" or empty keeps the stored one.
const writeConfig = (changes, file = CONFIG_FILE) => {
  const old = readConfig(file)
  const next = { ...old, ...changes }
  for (const k of SECRETS) if (changes[k] === undefined || changes[k] === UNCHANGED || changes[k] === '') next[k] = old[k]
  if (!ROUTES.includes(next.route)) next.route = 'cloudflare'
  if (next.url && next.route === 'cloudflare' && !/^wss:\/\/[^\s/]+/i.test(next.url))
    throw new Error('Through Cloudflare the broker address must start with wss://')
  if (next.url && next.route === 'direct' && !/^(mqtts?|wss?):\/\/[^\s/]+/i.test(next.url))
    throw new Error('The broker address must start with mqtt://, mqtts://, ws:// or wss://')
  next.labels = defaults().labels.map((l, i) => String((next.labels || [])[i] || l).trim().slice(0, 24) || l)
  next.holdMs = changes.holdMs === undefined ? old.holdMs : holdOf(changes.holdMs) // left out: keep the saved one
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
  fs.renameSync(tmp, file)
  return next
}

// What the web page and the kiosk page may see: never the secrets themselves.
const publicConfig = c => {
  const out = { ...c }
  for (const k of SECRETS) out[k] = c[k] ? UNCHANGED : ''
  return out
}

const isConfigured = c => !!(c.enabled && c.url && c.username && c.password && (c.route === 'direct' || (c.cfId && c.cfSecret)))

// ---- MQTT discovery: what HA learns about the car
const DEVICE = { identifiers: ['s660'], name: 'S660', manufacturer: 'Honda', model: 'S660 head unit' }
const SENSORS = [
  { key: 'coolant', name: 'Coolant temperature', unit: '°C', deviceClass: 'temperature', stateClass: 'measurement' },
  { key: 'outside', name: 'Outside temperature', unit: '°C', deviceClass: 'temperature', stateClass: 'measurement' },
  { key: 'fuel', name: 'Fuel level', unit: '%', deviceClass: null, stateClass: 'measurement' },
  { key: 'odometer', name: 'Odometer', unit: 'km', deviceClass: 'distance', stateClass: 'total_increasing' },
]

const discoveryMessages = () => {
  const common = { state_topic: TOPIC.state, availability_topic: TOPIC.status, device: DEVICE }
  const out = SENSORS.map(s => ({
    topic: `homeassistant/sensor/s660/${s.key}/config`,
    payload: {
      ...common,
      name: s.name,
      unique_id: `s660_${s.key}`,
      // A null value renders as "None", which HA's MQTT sensor reads as "unknown" (not as a wrong number).
      value_template: `{{ value_json.${s.key} }}`,
      unit_of_measurement: s.unit,
      ...(s.deviceClass ? { device_class: s.deviceClass } : {}),
      state_class: s.stateClass,
    },
  }))
  out.push({
    topic: 'homeassistant/binary_sensor/s660/engine/config',
    payload: {
      ...common,
      name: 'Engine running',
      unique_id: 's660_engine',
      device_class: 'running',
      value_template: "{{ 'ON' if value_json.engine else 'OFF' }}",
    },
  })
  for (let n = 1; n <= SHORTCUTS; n++) {
    out.push({
      topic: `homeassistant/device_automation/s660/shortcut${n}/config`,
      payload: { automation_type: 'trigger', topic: TOPIC.cmd(n), type: 'button_long_press', subtype: `button_${n}`, device: DEVICE },
    })
  }
  return out
}

// ---- the car's live values, from s660-can.js's snapshot. Rounded, so noise does not count as a change.
const round = v => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null)
const engineRunning = snap => !!(snap && typeof snap.rpm === 'number' && snap.rpm >= RUNNING_RPM)
const stateFrom = snap => ({
  engine: engineRunning(snap),
  coolant: round(snap && snap.coolantC),
  outside: round(snap && snap.outsideC),
  fuel: round(snap && snap.fuelPct),
  odometer: round(snap && snap.odometerKm),
})
const sameState = (a, b) => !!a && !!b && Object.keys(b).every(k => a[k] === b[k])

// ---- backfill: Home Assistant's long-term statistics, rebuilt from the drive recordings (BUILD_NOTES §48)
//
// MQTT cannot back-date a value: HA stamps it with the time it arrives. So the complete record is kept apart from the
// live sensors, as external statistics s660:*, built ONLY from the drive summaries (s660-drives.js, `hourly`), and
// imported by the small integration in hardware/ha. Every hour of every finished drive is sent once HA can be
// reached; an hour is marked sent only when HA answers that it was written. Sending an hour again is harmless (it
// overwrites itself), so an answer lost in a dead zone just means it is sent again.
const STATS = [
  { id: 's660:coolant_temp', name: 'S660 coolant temperature', unit: '°C', kind: 'mean', field: 'coolantC' },
  { id: 's660:outside_temp', name: 'S660 outside temperature', unit: '°C', kind: 'mean', field: 'outsideC' },
  { id: 's660:fuel_level', name: 'S660 fuel level', unit: '%', kind: 'state', field: 'fuelPct' },
  { id: 's660:odometer', name: 'S660 odometer', unit: 'km', kind: 'state', field: 'odometerKm' },
]

// Two drives in the same hour make one hour: min/max over both, the mean weighted by samples, the later drive's last
// value. drives: [{ name, summary }] from s660-drives.js summaries().
const mergeHours = drives => {
  const hours = new Map()
  const ordered = [...drives].sort((a, b) => (a.summary.start ?? 0) - (b.summary.start ?? 0) || (a.name < b.name ? -1 : 1))
  for (const { summary } of ordered) {
    for (const [hour, h] of Object.entries(summary.hourly || {})) {
      const m = hours.get(hour) || {}
      for (const st of STATS) {
        const v = h[st.field]
        if (v === undefined || v === null) continue
        if (st.kind === 'state') m[st.field] = v
        else if (!m[st.field]) m[st.field] = { min: v.min, max: v.max, sum: v.mean * v.n, n: v.n }
        else {
          const b = m[st.field]
          m[st.field] = { min: Math.min(b.min, v.min), max: Math.max(b.max, v.max), sum: b.sum + v.mean * v.n, n: b.n + v.n }
        }
      }
      hours.set(hour, m)
    }
  }
  for (const m of hours.values()) {
    for (const st of STATS) {
      const b = m[st.field]
      if (st.kind === 'mean' && b) m[st.field] = { min: b.min, max: b.max, mean: Math.round((b.sum / b.n) * 100) / 100 }
    }
  }
  return hours
}

// What an hour looks like now. A summary worked out again (a clock correction) changes it, and it is sent again.
const fingerprint = m => crypto.createHash('sha1').update(JSON.stringify(m)).digest('hex').slice(0, 16)

const readSent = (file = SENT_FILE) => {
  try {
    const f = JSON.parse(fs.readFileSync(file, 'utf8'))
    return f && typeof f.hours === 'object' && f.hours ? f.hours : {}
  } catch {
    return {}
  }
}
const writeSent = (hours, file = SENT_FILE) => {
  try {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ hours }))
    fs.renameSync(`${file}.tmp`, file)
  } catch {}
}

// The hours HA does not have yet, oldest first: [{ hour, data, fp }]
const unsentHours = (drives, sent) =>
  [...mergeHours(drives)]
    .map(([hour, data]) => ({ hour, data, fp: fingerprint(data) }))
    .filter(h => sent[h.hour] !== h.fp)
    .sort((a, b) => (a.hour < b.hour ? -1 : 1))

// One s660/backfill message (the contract in hardware/ha/README.md).
const backfillPayload = (batch, hours) => ({
  batch,
  stats: STATS.map(st => ({
    id: st.id,
    name: st.name,
    unit: st.unit,
    kind: st.kind,
    rows: hours
      .filter(h => h.data[st.field] !== undefined)
      .map(h => (st.kind === 'mean' ? { start: h.hour, ...h.data[st.field] } : { start: h.hour, state: h.data[st.field] })),
  })).filter(st => st.rows.length),
})

// `connect` is mqtt.connect (injected by the tests). `drives` is s660-drives.js's createDrives(), or null. `vehicle` is s660-can.js's createVehicle(), or null.
const createHomeAssistant = ({ vehicle = null, drives = null, connect = null, clock = Date.now, configFile = CONFIG_FILE, sentFile = SENT_FILE } = {}) => {
  let client = null
  let connected = false
  let lastError = null
  let connectedSince = null
  let lastState = null
  let lastStateAt = -Infinity
  let poll = null
  const pending = new Map() // command id -> resolve
  let runs = null // what HA says each shortcut runs: [{ entityId, name } | null, x3], or null until HA has said
  let inFlight = null // { batch, hours: [{hour, fp}], at }: the backfill message waiting for its answer
  let backfillTimer = null
  const backfillInfo = { pendingHours: 0, lastError: null, lastSentAt: null }

  // Sends the oldest unsent hours, one batch at a time; the answer to each sends the next, so a long gap catches up
  // as fast as HA writes it.
  const backfill = () => {
    if (!drives || !client || !connected) return
    if (inFlight && clock() - inFlight.at < BACKFILL_ACK_MS) return
    inFlight = null
    const todo = unsentHours(drives.summaries(), readSent(sentFile))
    backfillInfo.pendingHours = todo.length
    if (!todo.length) return
    const hours = todo.slice(0, BATCH_HOURS)
    const batch = crypto.randomUUID()
    inFlight = { batch, hours: hours.map(h => ({ hour: h.hour, fp: h.fp })), at: clock() }
    client.publish(TOPIC.backfill, JSON.stringify(backfillPayload(batch, hours)), { qos: 1, retain: false })
  }

  const onBackfillAck = payload => {
    let ack = null
    try {
      ack = JSON.parse(String(payload))
    } catch {
      return
    }
    if (!inFlight || !ack || ack.batch !== inFlight.batch) return
    const done = inFlight
    inFlight = null
    if (ack.ok === false) {
      backfillInfo.lastError = String(ack.error || 'refused')
      return // tried again at the next look, not at once: the same data would fail the same way
    }
    const sent = readSent(sentFile)
    for (const h of done.hours) sent[h.hour] = h.fp
    writeSent(sent, sentFile)
    backfillInfo.lastError = null
    backfillInfo.lastSentAt = clock()
    backfill()
  }

  // For s660-drives.js's prune: a summary whose hours HA has not got yet stays, even once its log is gone.
  const keepDrive = name => {
    if (!drives) return false
    const all = drives.summaries()
    const mine = all.find(d => d.name === name)
    if (!mine || !mine.summary.hourly) return false
    const unsent = new Set(unsentHours(all, readSent(sentFile)).map(h => h.hour))
    return Object.keys(mine.summary.hourly).some(h => unsent.has(h))
  }

  const mqttConnect = () => {
    if (connect) return connect
    return require('mqtt').connect // a missing package throws here, and the caller treats HA as not installed
  }

  const publishState = force => {
    if (!client || !connected) return
    const now = clock()
    const st = stateFrom(vehicle ? vehicle.snapshot() : null)
    const changed = !sameState(lastState, st)
    if (!force && !(changed && now - lastStateAt >= STATE_MIN_MS) && now - lastStateAt < STATE_HEARTBEAT_MS) return
    client.publish(TOPIC.state, JSON.stringify(st), { qos: 1, retain: true })
    lastState = st
    lastStateAt = now
  }

  const disconnect = () => {
    if (client) client.end(true)
    client = null
    connected = false
    connectedSince = null
    for (const resolve of pending.values()) resolve('offline')
    pending.clear()
  }

  // (Re)reads the config and connects, or stays disconnected when HA is not set up. Called after every save.
  const reload = () => {
    disconnect()
    const cfg = readConfig(configFile)
    if (!isConfigured(cfg)) {
      lastError = null
      return
    }
    const headers = cfg.route === 'cloudflare' ? { 'CF-Access-Client-Id': cfg.cfId, 'CF-Access-Client-Secret': cfg.cfSecret } : {}
    const c = mqttConnect()(cfg.url, {
      username: cfg.username,
      password: cfg.password,
      clientId: `s660-${crypto.randomBytes(4).toString('hex')}`,
      clean: true,
      keepalive: 60,
      connectTimeout: 15 * 1000,
      reconnectPeriod: 10 * 1000,
      queueQoSZero: false, // a shortcut must never wait in a queue for the link to come back
      will: { topic: TOPIC.status, payload: 'offline', qos: 1, retain: true },
      wsOptions: { headers },
    })
    client = c
    c.on('connect', () => {
      if (client !== c) return
      connected = true
      connectedSince = clock()
      lastError = null
      c.publish(TOPIC.status, 'online', { qos: 1, retain: true })
      for (const m of discoveryMessages()) c.publish(m.topic, JSON.stringify(m.payload), { qos: 1, retain: true })
      c.subscribe(TOPIC.ack, { qos: 0 })
      c.subscribe(TOPIC.backfillAck, { qos: 1 })
      c.subscribe(TOPIC.shortcuts, { qos: 1 })
      inFlight = null
      publishState(true)
      backfill()
    })
    c.on('message', (topic, payload) => {
      if (topic === TOPIC.backfillAck) return onBackfillAck(payload)
      if (topic === TOPIC.shortcuts) {
        runs = parseShortcuts(payload)
        return
      }
      if (!topic.startsWith(TOPIC.ackPrefix)) return
      const resolve = pending.get(topic.slice(TOPIC.ackPrefix.length))
      if (!resolve) return
      let ok = true
      try {
        ok = JSON.parse(String(payload)).ok !== false
      } catch {}
      resolve(ok ? 'sent' : 'refused')
    })
    const down = () => {
      if (client !== c) return
      connected = false
      connectedSince = null
    }
    c.on('close', down)
    c.on('offline', down)
    c.on('error', err => {
      if (client !== c) return
      lastError = String((err && err.message) || err)
    })
  }

  // A shortcut was held for 3 s (and the gate in s660-api.js let it through). Resolves to
  //   'sent'     HA's automation answered
  //   'refused'  HA answered {"ok":false} (its own condition said no, or the command was too old)
  //   'no-ack'   published, but no answer in ACK_WAIT_MS (HA may still have run it)
  //   'offline'  not connected: nothing was sent
  // QoS 0 on purpose: with QoS 1 the client keeps an unacknowledged message and sends it again after a reconnect,
  // so a garage door could open minutes later. HA also ignores a command whose ts is more than 30 s off.
  const sendCommand = n => {
    if (!Number.isInteger(n) || n < 1 || n > SHORTCUTS) return Promise.reject(new Error('no such shortcut'))
    if (!client || !connected) return Promise.resolve('offline')
    const id = crypto.randomUUID()
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        pending.delete(id)
        resolve('no-ack')
      }, ACK_WAIT_MS)
      pending.set(id, result => {
        clearTimeout(timer)
        pending.delete(id)
        resolve(result)
      })
      client.publish(TOPIC.cmd(n), JSON.stringify({ id, ts: clock(), n }), { qos: 0, retain: false })
    })
  }

  const start = () => {
    reload()
    if (!poll) {
      poll = setInterval(() => publishState(false), POLL_MS)
      if (poll.unref) poll.unref()
    }
    if (!backfillTimer && drives) {
      backfillTimer = setInterval(backfill, BACKFILL_EVERY_MS)
      if (backfillTimer.unref) backfillTimer.unref()
    }
  }
  const stop = () => {
    if (poll) clearInterval(poll)
    poll = null
    if (backfillTimer) clearInterval(backfillTimer)
    backfillTimer = null
    disconnect()
  }

  const status = () => {
    const cfg = readConfig(configFile)
    return {
      configured: isConfigured(cfg),
      connected,
      connectedSince,
      lastError,
      labels: cfg.labels,
      holdMs: cfg.holdMs,
      runs,
      route: cfg.route,
      encrypted: isEncrypted(cfg.url),
      cfExpires: cfg.route === 'cloudflare' ? cfg.cfExpires : null,
      backfill: { ...backfillInfo, sending: !!inFlight },
    }
  }

  return { start, stop, reload, status, sendCommand, publishState, backfill, keepDrive }
}

// The integration's retained s660/shortcuts: {"1": {"entity_id","name"} | null, ...}. Anything odd reads as unknown.
const parseShortcuts = payload => {
  let d
  try {
    d = JSON.parse(String(payload))
  } catch {
    return null
  }
  if (!d || typeof d !== 'object') return null
  return Array.from({ length: SHORTCUTS }, (_, i) => {
    const v = d[String(i + 1)]
    if (!v || typeof v !== 'object' || typeof v.entity_id !== 'string') return null
    return { entityId: v.entity_id.slice(0, 255), name: String(v.name || v.entity_id).slice(0, 100) }
  })
}

// ---- the unlock gate: may the shortcuts be used right now? Decided here, on the server, never in the page.
//
// Unlocked when BOTH
//   - the engine is running (a fresh rpm from the CAN bus: the car's immobiliser only starts it with the fob), and
//   - Craig's phone is here: the phone's Bluetooth tethering link is (or was, within PHONE_KEEP_MS) up. That link
//     only comes up with the pairing key, so a device copying the phone's address cannot fake it. The phone is
//     normally NOT connected on Wi-Fi (s660-uplink only uses it as a fallback), so opening the switcher starts a
//     probe: the link is brought up for a moment, and taken down again if Wi-Fi is there.
// or the fixed PIN was entered (lost or flat phone). Requiring both signals is what stops a relay-attack thief: they
// have a running engine but not the phone.
//
// The PIN guard is kept on /persist, so pulling the fuse does not reset it: 5 wrong in a row lock it for a minute;
// 3 such lockouts block the PIN until the next unlock by engine + phone.
const PHONE_KEEP_MS = 2 * 60 * 1000 // a phone seen this recently still counts (and its probe link stays this long)
const PIN_UNLOCK_MAX_MS = 30 * 60 * 1000 // a PIN unlock ends at ignition off, or after this long at most
const MAX_BAD_PINS = 5
const PIN_LOCKOUT_MS = 60 * 1000
const MAX_PIN_LOCKOUTS = 3
const GATE_TICK_MS = 1000
const LOCK_FILE =
  process.env.S660_HA_LOCK_FILE || (fs.existsSync('/persist/ui') ? '/persist/ui/ha-pin-guard.json' : path.join(os.homedir(), '.s660-ha-pin-guard.json'))

const readGuard = file => {
  try {
    const g = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { bad: g.bad | 0, lockouts: g.lockouts | 0, lockedUntil: Number(g.lockedUntil) || 0, blocked: !!g.blocked }
  } catch {
    return { bad: 0, lockouts: 0, lockedUntil: 0, blocked: false }
  }
}
const writeGuard = (file, g) => {
  try {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(g), { mode: 0o600 })
    fs.renameSync(`${file}.tmp`, file)
  } catch {}
}

// phoneLink: { isUp: async () => bool, up: async () => void, down: async () => void } (s660-api.js gives nmcli ones).
// checkPin: (pin) => bool against the fixed PIN. pinFixed: () => bool.
const createGate = ({ vehicle = null, phoneLink, checkPin, pinFixed, clock = Date.now, lockFile = LOCK_FILE }) => {
  let phoneSeenAt = -Infinity
  let phoneError = null
  let probing = null
  let downTimer = null
  let pinAt = null // when the PIN unlocked it; null = not unlocked by PIN
  let wasLive = false
  let lastResult = null // { n, result, at }: what the screen shows after a shortcut
  let tick = null

  const snap = () => (vehicle ? vehicle.snapshot() : null)

  const guard = () => {
    const g = readGuard(lockFile)
    // The Pi has no battery clock: a lockout far in the future is the clock having moved back, not a real one.
    if (g.lockedUntil - clock() > PIN_LOCKOUT_MS) g.lockedUntil = clock() + PIN_LOCKOUT_MS
    return g
  }

  const signals = () => {
    const s = snap()
    return { engine: engineRunning(s), live: !!(s && s.live), phone: clock() - phoneSeenAt <= PHONE_KEEP_MS }
  }

  const step = () => {
    const { engine, live, phone } = signals()
    // A PIN unlock ends when the ignition goes off (the CAN bus goes quiet), or after PIN_UNLOCK_MAX_MS.
    if (pinAt !== null && ((wasLive && !live) || clock() - pinAt > PIN_UNLOCK_MAX_MS)) pinAt = null
    wasLive = live
    // The real owner is here: whatever the PIN guard says, start it afresh.
    if (engine && phone) {
      const g = readGuard(lockFile)
      if (g.bad || g.lockouts || g.blocked || g.lockedUntil) writeGuard(lockFile, { bad: 0, lockouts: 0, lockedUntil: 0, blocked: false })
    }
  }

  // Started when the switcher opens, so the check runs while the knob is turned up to the shortcut row.
  const probe = () => {
    if (probing) return probing
    probing = (async () => {
      try {
        if (!(await phoneLink.isUp())) {
          await phoneLink.up()
          if (downTimer) clearTimeout(downTimer)
          downTimer = setTimeout(() => {
            downTimer = null
            phoneLink.down().catch(() => {})
          }, PHONE_KEEP_MS)
          if (downTimer.unref) downTimer.unref()
        }
        phoneSeenAt = clock()
        phoneError = null
      } catch (err) {
        phoneError = String((err && err.message) || err)
      } finally {
        probing = null
      }
    })()
    return probing
  }

  const allowed = () => {
    step()
    const { engine, phone } = signals()
    return (engine && phone) || pinAt !== null
  }

  // Resolves to { ok } or { ok: false, error } with error one of
  //   'no-fixed-pin' (HA was set up without one: cannot happen through the web page), 'blocked', 'locked', 'wrong'.
  const unlockWithPin = pin => {
    if (!pinFixed()) return { ok: false, error: 'no-fixed-pin' }
    const g = guard()
    if (g.blocked) return { ok: false, error: 'blocked' }
    if (clock() < g.lockedUntil) return { ok: false, error: 'locked', seconds: Math.ceil((g.lockedUntil - clock()) / 1000) }
    if (checkPin(String(pin))) {
      writeGuard(lockFile, { bad: 0, lockouts: g.lockouts, lockedUntil: 0, blocked: false })
      pinAt = clock()
      wasLive = signals().live
      return { ok: true }
    }
    g.bad += 1
    if (g.bad >= MAX_BAD_PINS) {
      g.bad = 0
      g.lockouts += 1
      g.lockedUntil = clock() + PIN_LOCKOUT_MS
      if (g.lockouts >= MAX_PIN_LOCKOUTS) g.blocked = true
    }
    writeGuard(lockFile, g)
    return { ok: false, error: g.blocked ? 'blocked' : 'wrong' }
  }

  const noteResult = (n, result) => {
    lastResult = { n, result, at: clock() }
  }

  const state = () => {
    step()
    const { engine, phone } = signals()
    const g = guard()
    return {
      unlocked: (engine && phone) || pinAt !== null,
      engine,
      phone,
      pinUnlocked: pinAt !== null,
      probing: !!probing,
      phoneError,
      pinAvailable: pinFixed() && !g.blocked,
      pinBlocked: g.blocked,
      pinLockedSeconds: clock() < g.lockedUntil ? Math.ceil((g.lockedUntil - clock()) / 1000) : 0,
      lastResult,
    }
  }

  const start = () => {
    if (!tick) {
      // Only a PIN unlock needs watching (for ignition off); otherwise the gate is worked out when asked, so an
      // unused gate does not keep s660-can.js's candump running.
      tick = setInterval(() => {
        if (pinAt !== null) step()
      }, GATE_TICK_MS)
      if (tick.unref) tick.unref()
    }
  }
  const stop = () => {
    if (tick) clearInterval(tick)
    tick = null
    if (downTimer) clearTimeout(downTimer)
    downTimer = null
  }

  return { probe, allowed, unlockWithPin, state, noteResult, start, stop, step }
}

module.exports = {
  createHomeAssistant,
  createGate,
  PHONE_KEEP_MS,
  PIN_UNLOCK_MAX_MS,
  MAX_BAD_PINS,
  PIN_LOCKOUT_MS,
  MAX_PIN_LOCKOUTS,
  readConfig,
  writeConfig,
  publicConfig,
  isConfigured,
  isEncrypted,
  parseShortcuts,
  ROUTES,
  HOLD_CHOICES,
  discoveryMessages,
  stateFrom,
  mergeHours,
  unsentHours,
  backfillPayload,
  STATS,
  engineRunning,
  TOPIC,
  SHORTCUTS,
  RUNNING_RPM,
  ACK_WAIT_MS,
  UNCHANGED,
}
