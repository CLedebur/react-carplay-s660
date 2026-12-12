// node --test hardware/path-b/s660-drives.test.js
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { summarise, createDrives, clockCorrection } = require('./s660-drives')

// A made-up 20 s recording: 0x1D0 wheels at 36 km/h, 0x1DC rpm 2000, and one AHA in 0x1A4 from 5 to 7 s.
const wheels = kmh => {
  const w = BigInt(Math.round(kmh * 100))
  return ((w << 49n) | (w << 34n) | (w << 19n) | (w << 4n)).toString(16).padStart(16, '0').toUpperCase()
}
const fakeLog = file => {
  const lines = []
  for (let ms = 0; ms <= 20000; ms += 20) {
    const t = (1000 + ms / 1000).toFixed(6)
    lines.push(`(${t}) can0 1D0#${wheels(36)}`, `(${t}) can0 1DC#0007D000`, `(${t}) can0 1A4#006A0000${ms >= 5000 && ms < 7000 ? '80' : '00'}000027`)
  }
  fs.writeFileSync(file, lines.join('\n') + '\n')
}

test('a recording is summed up: distance, peaks, interventions, a 1 s trace', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's660-drives-'))
  const log = path.join(dir, 'x.log')
  fakeLog(log)
  const s = await summarise(log, path.join(dir, 'none.jsonl'))
  assert.ok(Math.abs(s.distanceKm - 0.2) < 0.005, `distance ${s.distanceKm}`) // 36 km/h for 20 s = 200 m
  assert.strictEqual(s.max.rpm, 2000)
  assert.deepStrictEqual(s.events, { agile: 1, active: 0, abs: 0 })
  assert.strictEqual(s.series.length, 21)
  assert.strictEqual(s.requests, null) // a listen-only recording has no request log
})

test('a clock jump mid-drive is taken out, and the drive is placed at its real time', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's660-drives-'))
  const log = path.join(dir, 'x.log')
  const DAY = 86400
  const lines = []
  // 10 s on the old clock, then the time server moves it a day on, then 10 s more
  for (let ms = 0; ms <= 20000; ms += 20) {
    const t = (1000 + ms / 1000 + (ms > 10000 ? DAY : 0)).toFixed(6)
    lines.push(`(${t}) can0 1D0#${wheels(36)}`, `(${t}) can0 1DC#0007D000`)
  }
  fs.writeFileSync(log, lines.join('\n') + '\n')
  const s = await summarise(log, null)
  assert.strictEqual(s.clockJumpS, DAY)
  assert.ok(Math.abs((s.end - s.start) / 1000 - 20) < 0.1, `length ${(s.end - s.start) / 1000} s`)
  assert.strictEqual(s.end, (1000 + 20 + DAY) * 1000) // the end, on the corrected clock
  assert.ok(Math.abs(s.distanceKm - 0.2) < 0.005, `distance ${s.distanceKm}`)
  assert.ok(s.series.length <= 22, `trace ${s.series.length} points`)
})

test("the boot's clock log moves a recording made before the clock was corrected", async () => {
  // Booted on a saved time a day behind; the time server corrected it 600 s after boot, after the drive had ended.
  const DAY = 86400
  const clock = [{ mono: 5, off: 1000 }, { mono: 600, off: 1000 + DAY }]
  assert.strictEqual(clockCorrection(clock, (1000 + 100) * 1000), DAY * 1000) // 100 s after boot: before the fix
  assert.strictEqual(clockCorrection(clock, (1000 + DAY + 700) * 1000), 0) // after it: already right
  assert.strictEqual(clockCorrection([{ mono: 5, off: 1000 }], 1100 * 1000), 0) // never corrected: left alone

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's660-drives-'))
  const log = path.join(dir, '2026-12-04-115810-abcd-listen.log')
  const lines = []
  for (let ms = 0; ms <= 20000; ms += 20) {
    const t = (1000 + 100 + ms / 1000).toFixed(6) // 100 to 120 s after boot, on the old clock
    lines.push(`(${t}) can0 1D0#${wheels(36)}`, `(${t}) can0 1DC#0007D000`)
  }
  fs.writeFileSync(log, lines.join('\n') + '\n')
  fs.writeFileSync(path.join(dir, 'clock-abcd.jsonl'), clock.map(r => JSON.stringify(r)).join('\n') + '\n')
  const s = await summarise(log, null)
  assert.strictEqual(s.clockJumpS, DAY)
  assert.strictEqual(s.start, (1000 + DAY + 100) * 1000)
  assert.ok(Math.abs((s.end - s.start) / 1000 - 20) < 0.1)
})

test('the list reads names, newest first, and refuses anything else', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's660-drives-'))
  for (const f of ['2026-11-03-113640-4a12-engine.log', '2026-11-02-111500-abcd-listen.log', 'notes.txt', '../x.log']) {
    if (!f.includes('/')) fs.writeFileSync(path.join(dir, f), '')
  }
  process.env.S660_DRIVES_DIR = dir
  delete require.cache[require.resolve('./s660-drives')]
  const d = require('./s660-drives').createDrives()
  const names = d.list().map(x => x.name)
  assert.deepStrictEqual(names, ['2026-11-03-113640-4a12-engine', '2026-11-02-111500-abcd-listen'])
  assert.strictEqual(d.get('../../etc/passwd'), null)
})

// The hourly test drives: 20 s from 13:59:50 UTC, so ten seconds fall on each side of 14:00. Coolant 80 °C before
// 14:00, then 90 for 5 s and 92 after; outside 12 °C; fuel 50 % then 49 %; odometer 12345 km then 12346.
const hex = bytes => bytes.map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase()
const HOUR_START = Date.UTC(2026, 11, 12, 14) / 1000
const hourlyLines = (wallSec, ms) => {
  const t = wallSec.toFixed(6)
  const after = ms >= 10000
  const coolant = !after ? 80 : ms < 15000 ? 90 : 92
  return [
    `(${t}) can0 324#${hex([coolant + 40, 60, 0, 0, 0, 0, 0, 0])}`,
    `(${t}) can0 21E#${hex([0, 0, 0, 12 + 40, 0, 0, 0, 0])}`,
    `(${t}) can0 1A6#${hex([0, 0, 0, (after ? 49 : 50) + 5, 0, 0, 0, 0])}`,
    `(${t}) can0 294#${hex([0, 0, 0, 0, 0x30, after ? 0x3a : 0x39, 0, 0])}`, // 0x3039 = 12345
    `(${t}) can0 1D0#${wheels(36)}`,
  ]
}
// Step counts can be one out: the first step comes before every frame has been seen, and a clock jump takes out the
// gap it was in (one 20 ms frame spacing) along with the jump.
const near = (b, min, max, mean, n) => {
  assert.strictEqual(b.min, min)
  assert.strictEqual(b.max, max)
  assert.ok(Math.abs(b.mean - mean) < 0.05, `mean ${b.mean}, not ${mean}`)
  assert.ok(Math.abs(b.n - n) <= 1, `n ${b.n}, not ${n}`)
}
const checkHourly = h => {
  assert.deepStrictEqual(Object.keys(h).sort(), ['2026-12-12T13:00:00Z', '2026-12-12T14:00:00Z'])
  const a = h['2026-12-12T13:00:00Z']
  const b = h['2026-12-12T14:00:00Z']
  near(a.coolantC, 80, 80, 80, 50) // 13:59:50.0 to 13:59:59.8, every 200 ms
  near(b.coolantC, 90, 92, 91.02, 51) // 25 at 90, 26 at 92
  near(a.outsideC, 12, 12, 12, 50)
  near(b.outsideC, 12, 12, 12, 51)
  assert.strictEqual(a.fuelPct, 50)
  assert.strictEqual(b.fuelPct, 49)
  assert.strictEqual(a.odometerKm, 12345)
  assert.strictEqual(b.odometerKm, 12346)
}

test('hourly buckets split a drive at the hour, in UTC', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's660-drives-'))
  const log = path.join(dir, 'x.log')
  const lines = []
  for (let ms = 0; ms <= 20000; ms += 20) lines.push(...hourlyLines(HOUR_START - 10 + ms / 1000, ms))
  fs.writeFileSync(log, lines.join('\n') + '\n')
  const s = await summarise(log, null)
  assert.strictEqual(s.v, 4)
  checkHourly(s.hourly)
})

test('hourly buckets use the corrected clock when the clock jumps mid-drive', async () => {
  // The first 10 s were written on a clock a day behind; the time server then put it right.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's660-drives-'))
  const log = path.join(dir, 'x.log')
  const DAY = 86400
  const lines = []
  for (let ms = 0; ms <= 20000; ms += 20) lines.push(...hourlyLines(HOUR_START - 10 + ms / 1000 - (ms < 10000 ? DAY : 0), ms))
  fs.writeFileSync(log, lines.join('\n') + '\n')
  const s = await summarise(log, null)
  assert.strictEqual(s.clockJumpS, DAY)
  checkHourly(s.hourly) // nothing lands on the day before
})

test('prune keeps what keep(name) asks for, and only that', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's660-drives-'))
  const sums = fs.mkdtempSync(path.join(os.tmpdir(), 's660-summaries-'))
  process.env.S660_DRIVES_DIR = dir
  process.env.S660_SUMMARY_DIR = sums
  delete require.cache[require.resolve('./s660-drives')]
  const d = require('./s660-drives').createDrives()
  const files = () => fs.readdirSync(sums).sort()
  for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(sums, `${n}.json`), '{}')
  d.prune(new Set(['a']), n => n === 'b')
  assert.deepStrictEqual(files(), ['a.json', 'b.json'])
  d.prune(new Set(['a'])) // by default only the present ones stay
  assert.deepStrictEqual(files(), ['a.json'])
})
