// Drive history for the web interface: the drive recorder's logs (hardware/can/s660-drive-log, BUILD_NOTES §40)
// listed newest first, each with a summary and a 1-second trace worked out from its bus recording. Loaded by
// web-admin.js (optional: without it the Drives page says so). No npm deps.
//
// A summary takes a pass over the whole candump log (tens to hundreds of MB), so it runs in its own `nice`
// process (`node s660-drives.js LOG [JSONL]`, which prints the JSON), one at a time, and is kept in
// SUMMARY_DIR so each log is read once. The decoding is s660-can.js's own, so the numbers match the panel.
// Finished drives are also summarised in the background (`background()`, started by s660-api.js), during a later
// drive too: the pass runs at the lowest CPU and disk priority, so CarPlay and the recorder come first.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const readline = require('readline')
const { execFile } = require('child_process')
const { decode, parseLine, dtcList, IDS } = require('./s660-can')

const DRIVES_DIR = process.env.S660_DRIVES_DIR || '/persist/can/drives'
const SUMMARY_DIR =
  process.env.S660_SUMMARY_DIR || (fs.existsSync('/persist/ui') ? '/persist/ui/drives' : path.join(os.homedir(), '.s660-drive-summaries'))
const VERSION = 4 // bump when the summary changes, so old ones are worked out again (2: clock jumps removed, 3: the boot's clock log, 4: hourly)
const NAME = /^(\d{4})-(\d\d)-(\d\d)-(\d\d)(\d\d)(\d\d)-[0-9a-f]{4}-(listen|engine)$/
const STEP_MS = 200 // the stats look at the bus this often
const SERIES_MS = 1000 // one trace point a second
const MOVING_KMH = 3
const ACTIVE_MS = 30 * 1000 // a log written to this recently is still being recorded
const G_AVERAGE = 5 // the peak G is of a 1 s average (5 steps), not of one noisy sample
const RUNNING_RPM = 300
const BACKGROUND_FIRST_MS = 2 * 60 * 1000 // the first background look, out of the way of the boot
const BACKGROUND_EVERY_MS = 5 * 60 * 1000
const STALL_MOVING_MS = 2000
// The Pi has no battery clock: it boots on the last saved time and jumps when it reaches a time server, often in the
// middle of a drive (2026-12-04: a day forward, so an 8-minute drive read 23 h 22 min). A recording only stays open
// while the bus is busy (the recorder ends it after 10 s of quiet), so a gap this long between two frames, or any step
// back, is the clock moving, not time passing: it is taken out, and the times are moved onto the corrected clock.
// The recorder also logs each boot's clock corrections against CLOCK_MONOTONIC (s660-drive-log, clock-<tag>.jsonl), so
// a recording made before the correction (one that ended before the Pi got online, say) is moved onto it as well.
const JUMP_MS = 30 * 1000
const BACK_MS = 2 * 1000 // an engine that stops within this long of the car moving stalled; a key-off comes later
const HOUR_MS = 3600 * 1000
const HOURLY_FIELDS = ['coolantC', 'outsideC'] // min, max, mean and count per hour
const HOURLY_LAST = ['fuelPct', 'odometerKm'] // the hour's last value

// The drive's values hour by hour (UTC), for Home Assistant's long-term statistics (s660-ha.js sends the hours it
// missed). samples: [t, coolantC, outsideC, fuelPct, odometerKm] at each step, t on the clock with the jumps taken out;
// offsetMs moves t onto the corrected clock, which is only known once the whole recording has been read.
const hourlyBuckets = (samples, offsetMs) => {
  const out = {}
  for (const [t, ...vals] of samples) {
    const key = new Date(Math.floor((t + offsetMs) / HOUR_MS) * HOUR_MS).toISOString().replace('.000Z', 'Z')
    const h = (out[key] ??= {})
    HOURLY_FIELDS.forEach((k, i) => {
      const v = vals[i]
      if (v === null) return
      const b = (h[k] ??= { min: v, max: v, sum: 0, n: 0 })
      b.min = Math.min(b.min, v)
      b.max = Math.max(b.max, v)
      b.sum += v
      b.n++
    })
    HOURLY_LAST.forEach((k, i) => {
      const v = vals[HOURLY_FIELDS.length + i]
      if (v !== null) h[k] = v
    })
  }
  for (const h of Object.values(out)) {
    for (const k of HOURLY_FIELDS) {
      if (!h[k]) continue
      const { min, max, sum, n } = h[k]
      h[k] = { min, max, mean: Math.round((sum / n) * 100) / 100, n }
    }
  }
  return out
}

const WANTED = new Set(IDS)

// The bus recording, read once: maxima, distance, time in each gear, interventions, and the trace.
const summariseLog = async logPath => {
  const frames = new Map()
  const s = {
    start: null, end: null, distanceKm: 0, movingS: 0,
    max: { speedKmh: 0, rpm: 0, boostBar: null, coolantC: null, intakeC: null, brakeMpa: 0, latG: 0, longG: 0, brakeG: 0 },
    odometer: { start: null, end: null }, fuelPct: { start: null, end: null }, outsideC: null,
    gearS: {}, events: { agile: 0, active: 0, abs: 0 }, stalls: 0,
  }
  const series = []
  const samples = [] // for the hourly buckets
  let atm = null
  let vsaBits = null
  let nextStep = null
  let nextPoint = null
  let lastStep = null
  let running = false
  let movedAt = -Infinity
  const gWindow = []

  const step = t => {
    const v = decode(frames, t, atm)
    if (!v.live) return
    const dt = lastStep === null ? 0 : (t - lastStep) / 1000
    lastStep = t
    const w = v.wheelKmh
    const kmh = w ? (w.fl + w.fr + w.rl + w.rr) / 4 : v.speedKmh
    if (kmh !== null) {
      s.distanceKm += (kmh * dt) / 3600
      if (kmh > MOVING_KMH) {
        s.movingS += dt
        movedAt = t
      }
    }
    const m = s.max
    if (v.speedKmh !== null) m.speedKmh = Math.max(m.speedKmh, v.speedKmh)
    if (v.rpm !== null) {
      m.rpm = Math.max(m.rpm, v.rpm)
      if (running && v.rpm < RUNNING_RPM && t - movedAt <= STALL_MOVING_MS) s.stalls++
      running = v.rpm >= RUNNING_RPM
    }
    if (v.boostBar !== null) m.boostBar = Math.max(m.boostBar ?? -Infinity, v.boostBar)
    if (v.coolantC !== null) m.coolantC = Math.max(m.coolantC ?? -Infinity, v.coolantC)
    if (v.intakeC !== null) m.intakeC = Math.max(m.intakeC ?? -Infinity, v.intakeC)
    if (v.brakeMpa !== null) m.brakeMpa = Math.max(m.brakeMpa, v.brakeMpa)
    gWindow.push([v.latG, v.longG])
    if (gWindow.length > G_AVERAGE) gWindow.shift()
    const mean = i => (gWindow.every(g => g[i] !== null) ? gWindow.reduce((a, g) => a + g[i], 0) / gWindow.length : null)
    const lat = mean(0)
    const long = mean(1)
    if (gWindow.length === G_AVERAGE && lat !== null) m.latG = Math.max(m.latG, Math.abs(lat))
    if (gWindow.length === G_AVERAGE && long !== null) {
      m.longG = Math.max(m.longG, long)
      m.brakeG = Math.max(m.brakeG, -long)
    }
    if (v.gear !== null) s.gearS[v.gear] = (s.gearS[v.gear] || 0) + dt
    if (v.odometerKm !== null) {
      s.odometer.start ??= v.odometerKm
      s.odometer.end = v.odometerKm
    }
    if (v.fuelPct !== null) {
      s.fuelPct.start ??= v.fuelPct
      s.fuelPct.end = v.fuelPct
    }
    if (v.outsideC !== null) s.outsideC ??= v.outsideC
    if (v.coolantC !== null || v.outsideC !== null || v.fuelPct !== null || v.odometerKm !== null) {
      samples.push([t, v.coolantC, v.outsideC, v.fuelPct, v.odometerKm])
    }
    if (t >= nextPoint) {
      nextPoint = t + SERIES_MS
      const r = x => (x === null || x === undefined ? null : Math.round(x * 100) / 100)
      series.push([Math.round((t - s.start) / 1000), r(v.speedKmh), v.rpm, r(v.boostBar), r(v.latG), r(v.longG), v.coolantC, r(v.throttlePct), v.gear])
    }
  }

  let shift = 0 // the clock's jumps so far; t is the raw time less this, so it runs on without them
  let prevRaw = null
  const lines = readline.createInterface({ input: fs.createReadStream(logPath), crlfDelay: Infinity })
  for await (const line of lines) {
    const close = line.indexOf(')')
    if (line[0] !== '(' || close < 0) continue
    const p = parseLine(line)
    if (!p || !WANTED.has(p[0])) continue
    const raw = parseFloat(line.slice(1, close)) * 1000
    if (prevRaw !== null && (raw - prevRaw > JUMP_MS || raw - prevRaw < -BACK_MS)) shift += raw - prevRaw
    prevRaw = raw
    const t = raw - shift
    if (s.start === null) {
      s.start = t
      nextStep = t
      nextPoint = t
    }
    s.end = t
    frames.set(p[0], { data: p[1], at: t })
    // As s660-can.js: the manifold reads the atmosphere while the engine is stopped (the zero for boost),
    // and each AHA / VSA / ABS intervention counts once, as it starts.
    if (p[0] === 0x18b) {
      const rpm = frames.get(0x1dc)
      if (rpm && t - rpm.at <= 1000 && ((rpm.data[1] << 8) | rpm.data[2]) === 0) atm = ((p[1][0] << 8) | p[1][1]) / 10
    }
    if (p[0] === 0x1a4) {
      const bits = { agile: (p[1][4] & 0x80) !== 0, active: (p[1][2] & 1) !== 0, abs: (p[1][2] & 2) !== 0 }
      if (vsaBits) for (const k in bits) if (bits[k] && !vsaBits[k]) s.events[k]++
      vsaBits = bits
    }
    while (t >= nextStep) {
      step(nextStep)
      nextStep += STEP_MS
    }
  }
  // Jumps inside the recording: the end is on the clock as it last read there, and the start moves with it. Then the
  // boot's clock log moves both onto the boot's corrected clock, if it was corrected later on.
  let later = 0
  if (s.start !== null) {
    s.start += shift
    s.end += shift
    const name = path.basename(logPath, '.log')
    if (NAME.test(name)) later = clockCorrection(readClock(clockPath(path.dirname(logPath), name)), s.end)
    s.start += later
    s.end += later
  }
  s.clockJumpS = Math.round((shift + later) / 1000)
  s.hourly = hourlyBuckets(samples, shift + later)
  for (const k of ['distanceKm', 'movingS']) s[k] = Math.round(s[k] * 100) / 100
  for (const g in s.gearS) s.gearS[g] = Math.round(s.gearS[g])
  for (const k in s.max) if (typeof s.max[k] === 'number') s.max[k] = Math.round(s.max[k] * 100) / 100
  return { ...s, series }
}

// The recorder's request log (engine-data drives only): fault codes and the battery.
const summariseRequests = async jsonlPath => {
  const out = { codes: [], batteryV: { min: null, max: null }, requests: 0 }
  if (!jsonlPath || !fs.existsSync(jsonlPath)) return null
  const codes = new Set()
  const lines = readline.createInterface({ input: fs.createReadStream(jsonlPath), crlfDelay: Infinity })
  for await (const line of lines) {
    let r
    try {
      r = JSON.parse(line)
    } catch {
      continue
    }
    if (r.kind !== 'obd' || !r.reply) continue
    out.requests++
    const b = r.reply.split(' ').map(h => parseInt(h, 16))
    if (r.req === '03' || r.req === '07') for (const c of dtcList(b)) codes.add(`${c}${r.req === '07' ? ' (pending)' : ''}`)
    if (r.req === '01 42' && b.length >= 4) {
      const v = ((b[2] << 8) | b[3]) / 1000
      if (v > 5) {
        out.batteryV.min = Math.min(out.batteryV.min ?? Infinity, v)
        out.batteryV.max = Math.max(out.batteryV.max ?? -Infinity, v)
      }
    }
  }
  out.codes = [...codes]
  return out
}

const summarise = async (logPath, jsonlPath) => ({
  v: VERSION,
  ...(await summariseLog(logPath)),
  requests: await summariseRequests(jsonlPath),
})

// A recording's boot tag, from its name (2026-12-04-115810-31da-engine -> 31da), and that boot's clock log.
const bootTag = name => name.split('-')[4]
const clockPath = (dir, name) => path.join(dir, `clock-${bootTag(name)}.jsonl`)
const clockSize = file => {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}
const readClock = file => {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => Number.isFinite(r.mono) && Number.isFinite(r.off))
  } catch {
    return []
  }
}
// How far (ms) to move a time read on that boot's clock at `wallMs` to put it on the boot's last, corrected clock.
// The stretch it belongs to is the one in which wall - off lands between that stretch's start and the next one's
// (each mark can be up to the recorder's 1 s tick late).
const clockCorrection = (records, wallMs) => {
  if (records.length < 2) return 0
  const last = records[records.length - 1].off
  let pick = null
  for (let k = 0; k < records.length; k++) {
    const mono = wallMs / 1000 - records[k].off
    const next = records[k + 1]
    if (mono >= records[k].mono - 1.5 && (!next || mono <= next.mono + 1.5)) pick = records[k]
  }
  return pick ? Math.round((last - pick.off) * 1000) : 0
}

// ---- the list and the cache, for web-admin.js
const two = n => String(n).padStart(2, '0')
const stamp = d => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`
// keep(name): a summary to hold on to after the recorder deletes its log (s660-ha.js: its hours are not in Home
// Assistant yet). By default nothing extra is kept.
const createDrives = ({ recordingFile = () => null, keep = () => false } = {}) => {
  let busy = null // the name being summarised
  const queue = []
  const failed = new Set() // logs whose summary failed: the background pass leaves them (a page visit still retries)
  const idleIo = fs.existsSync('/usr/bin/ionice')

  const cachePath = name => path.join(SUMMARY_DIR, `${name}.json`)
  const readCache = name => {
    try {
      const c = JSON.parse(fs.readFileSync(cachePath(name), 'utf8'))
      // A clock correction logged after the summary was made: worked out again.
      return c.v === VERSION && (c.clockBytes || 0) === clockSize(clockPath(DRIVES_DIR, name)) ? c : null
    } catch {
      return null
    }
  }

  const list = () => {
    let files = []
    try {
      files = fs.readdirSync(DRIVES_DIR)
    } catch {
      return null
    }
    const rec = recordingFile()
    return files
      .filter(f => f.endsWith('.log') && NAME.test(f.slice(0, -4)))
      .map(f => {
        const name = f.slice(0, -4)
        const [, y, mo, d, h, mi, se, mode] = NAME.exec(name)
        let st = null
        try {
          st = fs.statSync(path.join(DRIVES_DIR, f))
        } catch {}
        const recording = (rec && path.basename(rec) === f) || (st && Date.now() - st.mtimeMs < ACTIVE_MS)
        const summary = recording ? null : readCache(name)
        // The file name has the start as the clock read it; a summary that found a jump knows the real one.
        const fixed = summary && summary.clockJumpS && summary.start !== null ? new Date(summary.start) : null
        const when = fixed ? stamp(fixed) : `${y}-${mo}-${d} ${h}:${mi}:${se}`
        return { name, mode, when, at: when, clockJumpS: summary ? summary.clockJumpS || 0 : 0, bytes: st ? st.size : 0, recording: !!recording, summary }
      })
      .sort((a, b) => (a.at < b.at || (a.at === b.at && a.name < b.name) ? 1 : -1))
  }

  const pump = () => {
    if (busy || !queue.length) return
    const name = queue.shift()
    if (readCache(name)) return pump()
    busy = name
    const log = path.join(DRIVES_DIR, `${name}.log`)
    const jsonl = path.join(DRIVES_DIR, `${name}.jsonl`)
    // Lowest CPU priority, and (where ionice is) disk reads only when nothing else wants the disk.
    const clockAt = clockSize(clockPath(DRIVES_DIR, name)) // as the summary will read it
    const cmd = [...(idleIo ? ['ionice', '-c3'] : []), 'nice', '-n', '19', process.execPath, __filename, log, jsonl]
    execFile(cmd[0], cmd.slice(1), { timeout: 15 * 60 * 1000, maxBuffer: 64 << 20 }, (err, out) => {
      if (err) failed.add(name)
      if (!err) {
        try {
          fs.mkdirSync(SUMMARY_DIR, { recursive: true })
          const sum = JSON.parse(out) // only a complete summary is kept
          sum.clockBytes = clockAt
          fs.writeFileSync(`${cachePath(name)}.tmp`, JSON.stringify(sum))
          fs.renameSync(`${cachePath(name)}.tmp`, cachePath(name))
        } catch {}
      }
      busy = null
      pump()
    })
  }

  // Ask for the summaries a page needs; they arrive in the cache, and the page refreshes until they are there.
  const want = names => {
    for (const n of names) if (NAME.test(n) && n !== busy && !queue.includes(n)) queue.push(n)
    pump()
  }

  // Drop the summaries of logs the recorder has since deleted (it keeps the newest 20 GB). keep(name) says to hold on
  // to one anyway: a drive whose hours have not been sent to Home Assistant yet, say. By default nothing extra is kept.
  const prune = (present, keep = () => false) => {
    try {
      for (const f of fs.readdirSync(SUMMARY_DIR)) {
        const name = f.slice(0, -5)
        if (f.endsWith('.json') && !present.has(name) && !keep(name)) fs.unlinkSync(path.join(SUMMARY_DIR, f))
      }
    } catch {}
  }

  // Every few minutes: queue every finished drive that has no summary yet, newest first.
  let bgTimer = null
  const backgroundPass = () => {
    const all = list()
    if (!all) return
    prune(new Set(all.map(d => d.name)), keep)
    const todo = all.filter(d => !d.recording && !d.summary && !failed.has(d.name)).map(d => d.name)
    if (todo.length) want(todo)
  }
  const background = () => {
    if (bgTimer) return
    bgTimer = setTimeout(function again() {
      try {
        backgroundPass()
      } catch {}
      bgTimer = setTimeout(again, BACKGROUND_EVERY_MS)
      bgTimer.unref()
    }, BACKGROUND_FIRST_MS)
    bgTimer.unref()
  }

  const get = name => (NAME.test(name) ? (list() || []).find(d => d.name === name) || null : null)

  // Every saved summary of this VERSION, whether its log is still there or not: s660-ha.js sends their hours to Home
  // Assistant. (list() only shows drives whose log is still on the disk.)
  const summaries = () => {
    let files = []
    try {
      files = fs.readdirSync(SUMMARY_DIR)
    } catch {
      return []
    }
    return files
      .filter(f => f.endsWith('.json') && NAME.test(f.slice(0, -5)))
      .map(f => {
        try {
          const c = JSON.parse(fs.readFileSync(path.join(SUMMARY_DIR, f), 'utf8'))
          return c.v === VERSION ? { name: f.slice(0, -5), summary: c } : null
        } catch {
          return null
        }
      })
      .filter(Boolean)
  }

  return { list, want, prune, get, summaries, background, backgroundPass, working: () => busy, waiting: () => queue.length }
}

module.exports = { createDrives, summarise, NAME, clockCorrection }

if (require.main === module) {
  summarise(process.argv[2], process.argv[3]).then(
    s => process.stdout.write(JSON.stringify(s)),
    err => {
      console.error(err.message)
      process.exit(1)
    },
  )
}
