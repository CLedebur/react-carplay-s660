// What the unit does on its own depending on the network it is on (BUILD_NOTES §46). Loaded by s660-api.js
// (optional: without it the rules are simply never applied). No npm deps.
//
// Per saved Wi-Fi network, set on the web interface's Wi-Fi page:
//   stopCarplay  "Stop CarPlay while connected to this network": while the handbrake is on, CarPlay is held off,
//                the same as Settings > CarPlay > off, so the phone stays on the home Wi-Fi instead of joining the
//                dongle (an underground garage has no mobile signal). Releasing the handbrake starts it again.
//   webServer    "Always enable web server while connected to this network": the web interface stays on (no idle
//                time-out) while the unit is on that network, and goes off again when it leaves.
//   noVpn        "Do not connect to VPN while on this network": the chosen VPN stays down on it, whatever "Connect
//                when" says, so the unit never tunnels back into the network it is already on (home).
//
// WireGuard: NetworkManager's own WireGuard profiles (made on the web interface's VPN page). At most one is chosen,
// and it is brought up when the unit is online through the phone's Bluetooth tethering (or, if asked, through
// any link) and taken down otherwise. The profiles live in /etc/NetworkManager/system-connections, which is
// bind-mounted onto /persist, so they outlive the overlay.
//
// The rules file is /persist/ui/networks.json. Nothing here is kept anywhere else.
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFile } = require('child_process')

const RULES_FILE =
  process.env.S660_NETRULES_FILE ||
  (fs.existsSync('/persist/ui') ? '/persist/ui/networks.json' : path.join(os.homedir(), '.s660-networks.json'))
const STEP_MS = 3000
const HOLD_AFTER_MS = 3000 // the handbrake must be on this long before CarPlay is stopped: no flicker
const VPN_RETRY_MS = 60 * 1000 // after a failed VPN start, wait this long before trying again
const VPN_WHEN = ['tether', 'always']

const run = (cmd, args, timeout = 8000) =>
  new Promise(resolve =>
    execFile(cmd, args, { timeout, maxBuffer: 1 << 20 }, (err, out, errOut) =>
      resolve({ ok: !err, out: out || '', err: (errOut || (err && err.message) || '').trim() }),
    ),
  )

// ---- the rules file
const emptyRules = () => ({ wifi: {}, vpn: { active: null, when: 'tether' } })

const readRules = () => {
  const r = emptyRules()
  let saved = {}
  try {
    saved = JSON.parse(fs.readFileSync(RULES_FILE, 'utf8'))
  } catch {}
  if (saved && typeof saved.wifi === 'object' && saved.wifi) {
    for (const [name, v] of Object.entries(saved.wifi)) {
      if (v && typeof v === 'object') r.wifi[name] = { stopCarplay: v.stopCarplay === true, webServer: v.webServer === true, noVpn: v.noVpn === true }
    }
  }
  if (saved && saved.vpn && typeof saved.vpn === 'object') {
    if (typeof saved.vpn.active === 'string' && saved.vpn.active) r.vpn.active = saved.vpn.active
    if (VPN_WHEN.includes(saved.vpn.when)) r.vpn.when = saved.vpn.when
  }
  return r
}

const writeRules = rules => {
  const tmp = `${RULES_FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(rules, null, 2))
  fs.renameSync(tmp, RULES_FILE)
}

// The decision, pure so it is unit-tested: is CarPlay held off now? `since` is when the condition last became true.
const holdStep = (prev, { wifiName, stopCarplay, handbrake, now }) => {
  const want = !!wifiName && stopCarplay && handbrake === true
  if (!want) return { since: null, active: false, network: null }
  const since = prev.since ?? now
  return { since, active: now - since >= HOLD_AFTER_MS, network: wifiName }
}

// Should the chosen VPN be up? `links` is what is connected now; `noVpn` is the Wi-Fi network's own rule.
const vpnWanted = (vpn, { tether, wifi, ethernet }, noVpn = false) => {
  if (!vpn.active) return false
  if (wifi && noVpn) return false
  if (vpn.when === 'always') return tether || wifi || ethernet
  return tether
}

// ---- NetworkManager
const createNetRules = ({ vehicle, webAdmin, nmRows }) => {
  let hold = { since: null, active: false, network: null }
  let wifiName = null
  let links = { tether: false, wifi: false, ethernet: false }
  let vpnState = { name: null, up: false, error: null, retryAt: 0 }
  let busy = false
  let timer = null

  const wireguardProfiles = async () =>
    nmRows((await run('nmcli', ['-t', '-f', 'NAME,TYPE,DEVICE', 'con', 'show'])).out)
      .filter(([, type]) => type === 'wireguard')
      .map(([name, , device]) => ({ name, up: !!device }))

  const tick = async () => {
    if (busy) return
    busy = true
    try {
      const active = nmRows((await run('nmcli', ['-t', '-f', 'NAME,TYPE', 'con', 'show', '--active'])).out)
      const wifi = active.find(([, type]) => type === '802-11-wireless')
      wifiName = wifi ? wifi[0] : null
      links = {
        wifi: !!wifi,
        tether: active.some(([, type]) => type === 'bluetooth'),
        ethernet: active.some(([, type]) => type === '802-3-ethernet'),
      }
      const rules = readRules()
      const rule = (wifiName && rules.wifi[wifiName]) || { stopCarplay: false, webServer: false, noVpn: false }

      const snap = vehicle ? vehicle.snapshot() : null
      const handbrake = snap && snap.live ? snap.handbrake : null
      const before = hold.active
      hold = holdStep(hold, { wifiName, stopCarplay: rule.stopCarplay, handbrake, now: Date.now() })
      if (hold.active !== before) console.log(`s660-netrules: CarPlay ${hold.active ? `held off (handbrake on at "${wifiName}")` : 'released'}`)

      if (webAdmin) webAdmin.setAuto(rule.webServer ? wifiName : null)

      await applyVpn(rules.vpn, active, rule.noVpn)
    } catch (err) {
      console.error(`s660-netrules: ${err.message}`)
    } finally {
      busy = false
    }
  }

  const applyVpn = async (vpn, active, noVpn) => {
    const want = vpnWanted(vpn, links, noVpn)
    const upNow = active.filter(([, type]) => type === 'wireguard').map(([name]) => name)
    // Anything up that is not the chosen one, or the chosen one when it is not wanted, goes down.
    for (const name of upNow) {
      if (name !== vpn.active || !want) {
        console.log(`s660-netrules: VPN "${name}" down`)
        await run('sudo', ['-n', 'nmcli', 'con', 'down', 'id', name], 15000)
      }
    }
    if (vpnState.name !== vpn.active) vpnState = { name: vpn.active, up: false, error: null, retryAt: 0 }
    vpnState.up = want && upNow.includes(vpn.active)
    if (!want) {
      vpnState.error = null
      vpnState.retryAt = 0
      return
    }
    if (vpnState.up || Date.now() < vpnState.retryAt) return
    console.log(`s660-netrules: VPN "${vpn.active}" up`)
    const r = await run('sudo', ['-n', 'nmcli', '-w', '20', 'con', 'up', 'id', vpn.active], 25000)
    vpnState.up = r.ok
    vpnState.error = r.ok ? null : r.err.split('\n').pop() || 'could not connect'
    vpnState.retryAt = r.ok ? 0 : Date.now() + VPN_RETRY_MS
    if (!r.ok) console.error(`s660-netrules: VPN "${vpn.active}" failed: ${vpnState.error}`)
  }

  const start = () => {
    if (timer) return
    tick()
    timer = setInterval(tick, STEP_MS)
  }

  // A rule changed on the web interface: act on it now instead of within STEP_MS.
  const poke = () => {
    vpnState.retryAt = 0
    setTimeout(tick, 50)
  }

  const status = () => {
    const rules = readRules()
    const rule = wifiName ? rules.wifi[wifiName] || null : null
    return {
      hold: { active: hold.active, network: hold.active ? hold.network : null },
      wifi: wifiName,
      rule,
      vpn: { name: vpnState.name, up: vpnState.up, wanted: vpnWanted(rules.vpn, links, !!(rule && rule.noVpn)), error: vpnState.error, when: rules.vpn.when },
    }
  }

  return { start, poke, status, wireguardProfiles }
}

module.exports = { createNetRules, readRules, writeRules, holdStep, vpnWanted, HOLD_AFTER_MS, VPN_WHEN }
