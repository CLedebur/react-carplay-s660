// node --test hardware/path-b/s660-ha.test.js
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const ha = require('./s660-ha')

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 's660-ha-')), 'ha.json')

// A stand-in for an mqtt.js client: records what was published, and lets the test play the broker.
const fakeMqtt = () => {
  const calls = { url: null, opts: null, published: [], subscribed: [] }
  let client = null
  const connect = (url, opts) => {
    calls.url = url
    calls.opts = opts
    client = new EventEmitter()
    client.publish = (topic, payload, o) => calls.published.push({ topic, payload, ...o })
    client.subscribe = topic => calls.subscribed.push(topic)
    client.end = () => {}
    return client
  }
  return { connect, calls, broker: () => client }
}

const configured = file =>
  ha.writeConfig({ enabled: true, url: 'wss://mqtt.example.org', username: 's660', password: 'pw', cfId: 'id.access', cfSecret: 'sec' }, file)

test('config: secrets survive "(unchanged)" and never reach the public view', () => {
  const file = tmpFile()
  configured(file)
  ha.writeConfig({ password: ha.UNCHANGED, cfSecret: '', labels: ['Garage', '', 'Gate'] }, file)
  const c = ha.readConfig(file)
  assert.strictEqual(c.password, 'pw')
  assert.strictEqual(c.cfSecret, 'sec')
  assert.deepStrictEqual(c.labels, ['Garage', 'Shortcut 2', 'Gate'])
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600)
  const p = ha.publicConfig(c)
  assert.strictEqual(p.password, ha.UNCHANGED)
  assert.strictEqual(p.cfSecret, ha.UNCHANGED)
  assert.throws(() => ha.writeConfig({ url: 'mqtt.example.org' }, file))
})

test('discovery: every topic is inside what the broker ACL allows', () => {
  for (const m of ha.discoveryMessages()) assert.match(m.topic, /^homeassistant\/[a-z_]+\/s660\//)
  const triggers = ha.discoveryMessages().filter(m => m.payload.automation_type === 'trigger')
  assert.deepStrictEqual(triggers.map(t => t.payload.topic), ['s660/cmd/1', 's660/cmd/2', 's660/cmd/3'])
})

test('state: the engine runs only with a fresh rpm at or above 300', () => {
  assert.strictEqual(ha.engineRunning({ rpm: 800 }), true)
  assert.strictEqual(ha.engineRunning({ rpm: 0 }), false)
  assert.strictEqual(ha.engineRunning({ rpm: null }), false) // stale: no
  assert.strictEqual(ha.engineRunning(null), false)
  assert.deepStrictEqual(ha.stateFrom({ rpm: 900, coolantC: 81.6, outsideC: null, fuelPct: 50.2, odometerKm: 12345 }), {
    engine: true, coolant: 82, outside: null, fuel: 50, odometer: 12345,
  })
})

test('connect: service-token headers, a will, and no queueing of QoS 0', () => {
  const file = tmpFile()
  configured(file)
  const m = fakeMqtt()
  const h = ha.createHomeAssistant({ connect: m.connect, configFile: file })
  h.reload()
  assert.strictEqual(m.calls.url, 'wss://mqtt.example.org')
  assert.deepStrictEqual(m.calls.opts.wsOptions.headers, { 'CF-Access-Client-Id': 'id.access', 'CF-Access-Client-Secret': 'sec' })
  assert.deepStrictEqual(m.calls.opts.will, { topic: 's660/status', payload: 'offline', qos: 1, retain: true })
  assert.strictEqual(m.calls.opts.queueQoSZero, false)
  m.broker().emit('connect')
  assert.ok(m.calls.published.some(p => p.topic === 's660/status' && p.payload === 'online' && p.retain))
  assert.ok(m.calls.published.some(p => p.topic === 's660/state'))
  assert.deepStrictEqual(m.calls.subscribed, ['s660/cmd/ack/+', 's660/backfill/ack', 's660/shortcuts'])
  h.stop()
})

test('route: Cloudflare is optional; direct (WireGuard or home) sends no Cloudflare headers', () => {
  const file = tmpFile()
  // An old file without `route` reads as Cloudflare, so an existing setup keeps working.
  configured(file)
  assert.strictEqual(ha.readConfig(file).route, 'cloudflare')
  // Through Cloudflare, the token is required and the address must be wss://.
  ha.writeConfig({ cfSecret: '', cfId: '' }, file)
  assert.strictEqual(ha.isConfigured({ ...ha.readConfig(file), cfId: '' }), false)
  assert.throws(() => ha.writeConfig({ url: 'mqtt://192.168.1.10:1883' }, file), /wss:/)
  // Direct: no token needed, plain mqtt:// allowed.
  ha.writeConfig({ route: 'direct', url: 'mqtt://192.168.1.10:1883', cfId: '' }, file)
  const c = ha.readConfig(file)
  assert.strictEqual(ha.isConfigured({ ...c, cfSecret: '' }), true)
  assert.strictEqual(ha.isEncrypted(c.url), false)
  assert.strictEqual(ha.isEncrypted('mqtts://ha.lan:8883'), true)
  assert.throws(() => ha.writeConfig({ url: 'http://192.168.1.10' }, file))
  const m = fakeMqtt()
  const h = ha.createHomeAssistant({ connect: m.connect, configFile: file })
  h.reload()
  assert.strictEqual(m.calls.url, 'mqtt://192.168.1.10:1883')
  assert.deepStrictEqual(m.calls.opts.wsOptions.headers, {})
  assert.strictEqual(h.status().route, 'direct')
  assert.strictEqual(h.status().cfExpires, null) // no token, no expiry warning
  h.stop()
})

test('shortcuts: the page shows what Home Assistant says each shortcut runs', () => {
  const file = tmpFile()
  configured(file)
  const m = fakeMqtt()
  const h = ha.createHomeAssistant({ connect: m.connect, configFile: file })
  h.reload()
  m.broker().emit('connect')
  assert.strictEqual(h.status().runs, null, 'unknown until HA says')
  const said = { 1: { entity_id: 'automation.garage_door', name: 'Garage door' }, 2: null, 3: null }
  m.broker().emit('message', 's660/shortcuts', Buffer.from(JSON.stringify(said)))
  assert.deepStrictEqual(h.status().runs, [{ entityId: 'automation.garage_door', name: 'Garage door' }, null, null])
  m.broker().emit('message', 's660/shortcuts', Buffer.from('not json'))
  assert.strictEqual(h.status().runs, null)
  h.stop()
})

test('shortcuts: odd messages are trimmed or read as nothing picked', () => {
  assert.strictEqual(ha.parseShortcuts('[]').length, 3)
  assert.deepStrictEqual(ha.parseShortcuts('{"1":{"name":"no id"},"2":"x","3":{"entity_id":"automation.a"}}'), [
    null,
    null,
    { entityId: 'automation.a', name: 'automation.a' },
  ])
  assert.strictEqual(ha.parseShortcuts(JSON.stringify({ 1: { entity_id: 'a', name: 'n'.repeat(500) } }))[0].name.length, 100)
})

test('hold time: only the offered choices are saved; anything else is 3 s', () => {
  const file = tmpFile()
  configured(file)
  assert.strictEqual(ha.readConfig(file).holdMs, 3000, 'default')
  for (const ms of ha.HOLD_CHOICES) assert.strictEqual(ha.writeConfig({ holdMs: ms }, file).holdMs, ms)
  assert.strictEqual(ha.readConfig(file).holdMs, 3000, 'the last choice, 3 s, is kept')
  ha.writeConfig({ holdMs: 0 }, file)
  assert.strictEqual(ha.readConfig(file).holdMs, 0, 'Instant is kept, not read as "missing"')
  for (const bad of [500, 10000, -1, NaN, 'x', null, '', ' ', '1e3', true]) assert.strictEqual(ha.writeConfig({ holdMs: bad }, file).holdMs, 3000)
  assert.strictEqual(ha.writeConfig({ holdMs: '1500' }, file).holdMs, 1500, "the form's digits")
  assert.strictEqual(ha.writeConfig({ labels: ['A'] }, file).holdMs, 1500, 'a save without it keeps it')
  const h = ha.createHomeAssistant({ connect: fakeMqtt().connect, configFile: file })
  assert.strictEqual(h.status().holdMs, 1500)
})

test('not configured: no connection at all', () => {
  const m = fakeMqtt()
  const h = ha.createHomeAssistant({ connect: m.connect, configFile: tmpFile() })
  h.reload()
  assert.strictEqual(m.calls.url, null)
  assert.strictEqual(h.status().configured, false)
})

test('command: offline sends nothing', async () => {
  const file = tmpFile()
  configured(file)
  const m = fakeMqtt()
  const h = ha.createHomeAssistant({ connect: m.connect, configFile: file })
  h.reload() // connecting, but not connected yet
  assert.strictEqual(await h.sendCommand(1), 'offline')
  assert.ok(!m.calls.published.some(p => p.topic.startsWith('s660/cmd/')))
  h.stop()
})

test('command: QoS 0, not retained, answered by HA', async () => {
  const file = tmpFile()
  configured(file)
  const m = fakeMqtt()
  const h = ha.createHomeAssistant({ connect: m.connect, configFile: file, clock: () => 1234 })
  h.reload()
  m.broker().emit('connect')
  const result = h.sendCommand(2)
  const sent = m.calls.published.find(p => p.topic === 's660/cmd/2')
  assert.strictEqual(sent.qos, 0)
  assert.strictEqual(sent.retain, false)
  const body = JSON.parse(sent.payload)
  assert.strictEqual(body.ts, 1234)
  m.broker().emit('message', `s660/cmd/ack/${body.id}`, Buffer.from('{"ok":true}'))
  assert.strictEqual(await result, 'sent')
  const refused = h.sendCommand(3)
  const id = JSON.parse(m.calls.published.find(p => p.topic === 's660/cmd/3').payload).id
  m.broker().emit('message', `s660/cmd/ack/${id}`, Buffer.from('{"ok":false}'))
  assert.strictEqual(await refused, 'refused')
  await assert.rejects(h.sendCommand(4))
  h.stop()
})

test('command: no answer in time is "no-ack"', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const file = tmpFile()
  configured(file)
  const m = fakeMqtt()
  const h = ha.createHomeAssistant({ connect: m.connect, configFile: file })
  h.reload()
  m.broker().emit('connect')
  const result = h.sendCommand(1)
  t.mock.timers.tick(ha.ACK_WAIT_MS)
  assert.strictEqual(await result, 'no-ack')
  h.stop()
})

// ---- the unlock gate
const gateFor = ({ rpm = 900, live = true, linkUp = false, upFails = false, pin = '123456', fixed = true } = {}) => {
  const car = { rpm, live }
  const link = { up: 0, down: 0, isUp: linkUp }
  let now = 1000000
  const gate = ha.createGate({
    vehicle: { snapshot: () => ({ rpm: car.rpm, live: car.live }) },
    phoneLink: {
      isUp: async () => link.isUp,
      up: async () => {
        if (upFails) throw new Error('could not connect through the phone')
        link.up++
      },
      down: async () => link.down++,
    },
    checkPin: p => p === pin,
    pinFixed: () => fixed,
    clock: () => now,
    lockFile: tmpFile(),
  })
  return { gate, car, link, advance: ms => (now += ms) }
}

test('gate: engine alone, or phone alone, is not enough', async () => {
  const a = gateFor({ rpm: 0 })
  await a.gate.probe()
  assert.strictEqual(a.gate.state().phone, true)
  assert.strictEqual(a.gate.allowed(), false) // phone, no engine
  const b = gateFor({ upFails: true })
  await b.gate.probe()
  assert.strictEqual(b.gate.state().phoneError, 'could not connect through the phone')
  assert.strictEqual(b.gate.allowed(), false) // engine, no phone
  a.gate.stop()
})

test('gate: engine and phone unlock; the phone counts for 2 minutes', async () => {
  const g = gateFor()
  assert.strictEqual(g.gate.allowed(), false) // not probed yet
  await g.gate.probe()
  assert.strictEqual(g.link.up, 1) // the link was brought up for the probe
  assert.strictEqual(g.gate.allowed(), true)
  g.advance(ha.PHONE_KEEP_MS + 1)
  assert.strictEqual(g.gate.allowed(), false)
  g.gate.stop()
})

test('gate: an already-up tethering link counts without bringing anything up', async () => {
  const g = gateFor({ linkUp: true })
  await g.gate.probe()
  assert.strictEqual(g.link.up, 0)
  assert.strictEqual(g.gate.allowed(), true)
})

test('gate: the PIN unlocks without phone or engine, and ends at ignition off', () => {
  const g = gateFor({ rpm: null })
  assert.deepStrictEqual(g.gate.unlockWithPin('123456'), { ok: true })
  assert.strictEqual(g.gate.allowed(), true)
  g.car.live = false // ignition off: the bus goes quiet
  assert.strictEqual(g.gate.allowed(), false)
})

test('gate: a PIN unlock lasts 30 minutes at most', () => {
  const g = gateFor({ rpm: null, live: false })
  g.gate.unlockWithPin('123456')
  g.advance(ha.PIN_UNLOCK_MAX_MS + 1)
  assert.strictEqual(g.gate.allowed(), false)
})

test('gate: no fixed PIN, no PIN fallback', () => {
  const g = gateFor({ fixed: false })
  assert.deepStrictEqual(g.gate.unlockWithPin('123456'), { ok: false, error: 'no-fixed-pin' })
  assert.strictEqual(g.gate.state().pinAvailable, false)
})

test('gate: wrong PINs lock, then block until engine + phone', async () => {
  const g = gateFor({ rpm: 0 })
  for (let i = 0; i < ha.MAX_BAD_PINS; i++) assert.strictEqual(g.gate.unlockWithPin('000000').ok, false)
  assert.strictEqual(g.gate.unlockWithPin('123456').error, 'locked') // even the right one, during a lockout
  for (let l = 1; l < ha.MAX_PIN_LOCKOUTS; l++) {
    g.advance(ha.PIN_LOCKOUT_MS + 1)
    for (let i = 0; i < ha.MAX_BAD_PINS; i++) g.gate.unlockWithPin('000000')
  }
  g.advance(ha.PIN_LOCKOUT_MS + 1)
  assert.strictEqual(g.gate.unlockWithPin('123456').error, 'blocked')
  assert.strictEqual(g.gate.state().pinAvailable, false)
  g.car.rpm = 900 // the owner starts the car with the phone in their pocket
  await g.gate.probe()
  g.gate.step()
  assert.strictEqual(g.gate.state().pinAvailable, true)
  g.gate.stop()
})

// ---- backfill
const drive = (name, start, hourly) => ({ name, summary: { start, hourly } })
const H1 = '2026-12-12T13:00:00Z'
const H2 = '2026-12-12T14:00:00Z'
const twoDrives = [
  drive('b', 2000, { [H1]: { coolantC: { min: 80, max: 90, mean: 85, n: 1 }, fuelPct: 40, odometerKm: 1010 } }),
  drive('a', 1000, {
    [H1]: { coolantC: { min: 40, max: 70, mean: 55, n: 3 }, outsideC: { min: 9, max: 9, mean: 9, n: 3 }, fuelPct: 42, odometerKm: 1000 },
    [H2]: { fuelPct: 39 },
  }),
]

test('backfill: two drives in one hour merge (weighted mean, later last value)', () => {
  const h = ha.mergeHours(twoDrives).get(H1)
  assert.deepStrictEqual(h.coolantC, { min: 40, max: 90, mean: 62.5 })
  assert.strictEqual(h.fuelPct, 40) // drive b started later
  assert.strictEqual(h.odometerKm, 1010)
})

test('backfill: the payload follows the integration contract', () => {
  const p = ha.backfillPayload('x', ha.unsentHours(twoDrives, {}))
  assert.strictEqual(p.batch, 'x')
  const coolant = p.stats.find(s => s.id === 's660:coolant_temp')
  assert.deepStrictEqual(coolant.rows, [{ start: H1, min: 40, max: 90, mean: 62.5 }])
  assert.deepStrictEqual(p.stats.find(s => s.id === 's660:fuel_level').rows, [{ start: H1, state: 40 }, { start: H2, state: 39 }])
  for (const s of p.stats) assert.match(s.id, /^s660:/)
})

test('backfill: sends oldest first, marks hours only on a good answer, then sends the rest', () => {
  const file = tmpFile()
  configured(file)
  const sentFile = tmpFile()
  const m = fakeMqtt()
  const h = ha.createHomeAssistant({ connect: m.connect, configFile: file, sentFile, drives: { summaries: () => twoDrives } })
  h.reload()
  m.broker().emit('connect')
  assert.ok(m.calls.subscribed.includes('s660/backfill/ack'))
  const first = m.calls.published.filter(p => p.topic === 's660/backfill')
  assert.strictEqual(first.length, 1)
  assert.strictEqual(first[0].qos, 1)
  const batch = JSON.parse(first[0].payload).batch
  m.broker().emit('message', 's660/backfill/ack', Buffer.from(JSON.stringify({ batch, ok: false, error: 'nope' })))
  assert.strictEqual(h.status().backfill.lastError, 'nope')
  assert.strictEqual(h.keepDrive('a'), true) // its hours are not in HA yet
  h.backfill()
  const again = m.calls.published.filter(p => p.topic === 's660/backfill')
  assert.strictEqual(again.length, 2) // refused: sent again at the next look
  const batch2 = JSON.parse(again[1].payload).batch
  m.broker().emit('message', 's660/backfill/ack', Buffer.from(JSON.stringify({ batch: batch2, ok: true })))
  assert.strictEqual(h.status().backfill.lastError, null)
  assert.strictEqual(h.keepDrive('a'), false)
  h.backfill()
  assert.strictEqual(m.calls.published.filter(p => p.topic === 's660/backfill').length, 2) // nothing left to send
  h.stop()
})

test('backfill: a changed hour (summary worked out again) is sent again', () => {
  const sent = {}
  for (const u of ha.unsentHours(twoDrives, {})) sent[u.hour] = u.fp
  assert.strictEqual(ha.unsentHours(twoDrives, sent).length, 0)
  const changed = [twoDrives[0], drive('a', 1000, { [H2]: { fuelPct: 38 } })]
  assert.deepStrictEqual(ha.unsentHours(changed, sent).map(u => u.hour), [H1, H2])
})
