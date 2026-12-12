// Built-in web interface: plain HTML pages for the settings that are awkward to change with a knob
// (saved Wi-Fi networks, the same settings as on screen, logs, diagnostics, restart), the live vehicle
// data and the drive history. Loaded by s660-api.js; no npm deps.
//
// It is OFF until the Settings page turns it on, and off again after a reboot, 30 minutes without use,
// or too many wrong PINs. It also stays on by itself while the unit is on a Wi-Fi network marked "Always enable
// web server" (s660-netrules.js), with no idle time-out there.
//
// The login is a 6-digit PIN. Until a fixed PIN is set, each switch-on makes a fresh single-use PIN that only the
// head unit's screen shows. A fixed PIN (BUILD_NOTES §46) is set with the knob (Settings > Options > Web interface
// PIN, which first asks for the old one) or over SSH (`s660-web pin`, for a forgotten one); only its scrypt hash
// is kept, in /persist/ui/web-pin.json. It speaks plain HTTP on the local network (home Wi-Fi or the phone's
// tethering): do not forward it to the Internet.
'use strict'
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { execFile } = require('child_process')

const PORT = 8080
const IDLE_MS = 30 * 60 * 1000 // a session, and the whole server, expire after this long unused
const MAX_BAD_PINS = 5 // in a row, then a lockout
const LOCKOUT_MS = 60 * 1000
const MAX_LOCKOUTS = 3 // then the server turns itself off and must be re-enabled on the unit
const COOKIE = 's660s'
const PIN_RE = /^[0-9]{6}$/
const PIN_FILE =
  process.env.S660_PIN_FILE || (fs.existsSync('/persist/ui') ? '/persist/ui/web-pin.json' : path.join(os.homedir(), '.s660-web-pin.json'))

// ---- the fixed PIN: a salted scrypt hash. Read on every check, so `s660-web pin` takes effect without a restart.
const readFixedPin = () => {
  try {
    const f = JSON.parse(fs.readFileSync(PIN_FILE, 'utf8'))
    return typeof f.salt === 'string' && typeof f.hash === 'string' ? f : null
  } catch {
    return null
  }
}
const pinIsFixed = () => readFixedPin() !== null
const fixedPinMatches = given => {
  const f = readFixedPin()
  if (!f || !PIN_RE.test(String(given))) return false
  const a = crypto.scryptSync(String(given), Buffer.from(f.salt, 'hex'), 32)
  const b = Buffer.from(f.hash, 'hex')
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}
const setFixedPin = pin => {
  if (!PIN_RE.test(String(pin))) throw new Error('a PIN is 6 digits')
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(String(pin), salt, 32)
  const tmp = `${PIN_FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ salt: salt.toString('hex'), hash: hash.toString('hex'), set: new Date().toISOString() }), { mode: 0o600 })
  fs.renameSync(tmp, PIN_FILE)
}
const clearFixedPin = () => fs.rmSync(PIN_FILE, { force: true })

const LABELS = {
  carplayEnabled: 'Enable CarPlay',
  autoRunCarplay: 'Automatically run CarPlay when the car starts',
  units: 'Temperature units',
  distanceUnits: 'Speed and distance',
  clock: 'Clock',
  handDrive: 'Hand drive (CarPlay sidebar side)',
  fps: 'Video frame rate',
  wifiBand: 'Dongle Wi-Fi band',
  nightMode: 'CarPlay day/night mode',
  carplayShape: 'CarPlay picture',
  carplayWidth: 'CarPlay width (CarPlay restart required)',
  driveLog: 'Drive recording',
  gearPopup: 'Gear pop-up',
  vsaPopup: 'AHA / VSA pop-up',
  accent: 'Highlight colour',
  knobSensitivity: 'Knob sensitivity',
}
// The web Settings page, in groups (every setting with a list of values must be in one; glassAspect is a range, set on
// the unit's Display tab).
const SETTING_GROUPS = [
  ['CarPlay', ['carplayEnabled', 'autoRunCarplay', 'nightMode', 'handDrive', 'carplayShape', 'carplayWidth', 'fps', 'wifiBand']],
  ['Display and units', ['accent', 'units', 'distanceUnits', 'clock']],
  ['Pop-ups', ['gearPopup', 'vsaPopup']],
  ['Controls', ['knobSensitivity']],
  ['Drive recording', ['driveLog']],
]
// Values whose wording depends on the setting (the rest use VALUE_LABELS).
const KEY_VALUE_LABELS = {
  carplayEnabled: { true: 'Enabled', false: 'Disabled' },
  nightMode: { auto: 'Auto (night while the car\'s lights are on)', day: 'Day', night: 'Night' },
  gearPopup: { 0: 'Off' },
  vsaPopup: { 0: 'Off' },
}
const valueLabel = (k, v) => {
  const own = KEY_VALUE_LABELS[k] && KEY_VALUE_LABELS[k][v]
  if (own !== undefined) return own
  if (k === 'gearPopup' || k === 'vsaPopup') return `${v} second${v === 1 ? '' : 's'}`
  if (k === 'fps') return `${v} fps`
  return VALUE_LABELS[v] ?? String(v)
}
// The highlight colours, as carplay-web-app/src/accent.ts ACCENTS (same ids and order), for the picker's swatches.
const ACCENT_HEX = {
  admiralGray: '#4f4f4f', carnivalYellow2: '#ffd400', flameRed: '#e62e1f', starWhite: '#ffffff', mysticNight: '#3f2460',
  beachBlue: '#32a4eb', velvetMaroon: '#723918', hidaIvory: '#fef1ca', nightHawkBlack: '#000000', britishGreen: '#364a25',
  frenchBlue: '#1b66b3', alabasterSilver: '#d4d4d4', activeGreen: '#94c857', sonicGray: '#d5ddef',
}
const WIFI_RULE_LABELS = {
  stopCarplay: ['Stop CarPlay while connected to this network', 'only while the handbrake is on; releasing it starts CarPlay'],
  webServer: ['Always enable web server while connected to this network', 'on port 8080, no idle time-out'],
  noVpn: ['Do not connect to VPN while on this network', 'so the unit never tunnels back into the network it is on'],
}
const VALUE_LABELS = { km: 'km/h and km', mi: 'mph and miles', normal: 'Normal', low: 'Low (two clicks make one step)', true: 'On', false: 'Off', c: '°C', f: '°F', rhd: 'Right', lhd: 'Left', '5ghz': '5 GHz', '2.4ghz': '2.4 GHz', '24h': '24-hour', '12h': '12-hour', fill: 'Fill screen', exact: 'True shape (bar on the left)', off: 'Off', listen: 'Listen only', engine: 'Listen + engine data (sends requests)',
  admiralGray: 'Admiral Gray Metallic', carnivalYellow2: 'Carnival Yellow II', flameRed: 'Flame Red', starWhite: 'Premium Star White Pearl',
  mysticNight: 'Premium Mystic Night Pearl', beachBlue: 'Premium Beach Blue Pearl', velvetMaroon: 'Velvet Maroon Metallic',
  hidaIvory: 'Hida Maria Ivory Pearl', nightHawkBlack: 'Night Hawk Black Pearl', britishGreen: 'British Green Pearl',
  frenchBlue: 'French Blue Pearl', alabasterSilver: 'Alabaster Silver Metallic', activeGreen: 'Active Green Pearl', sonicGray: 'Sonic Gray Pearl' }

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

// ---- WireGuard profile editing (VPN page). NetworkManager keeps a profile as a keyfile; editing shows it again as a
// wg-quick .conf, with the secret keys replaced by KEPT so they never reach the page, and puts them back on save.
const KEPT = '(unchanged)'
const parseKeyfile = text => {
  const out = {}
  let sec = null
  for (const raw of String(text).split('\n')) {
    const line = raw.trim()
    const h = /^\[(.+)\]$/.exec(line)
    if (h) out[(sec = h[1])] = out[h[1]] || {}
    else if (sec && line && !line.startsWith('#') && line.includes('=')) out[sec][line.slice(0, line.indexOf('='))] = line.slice(line.indexOf('=') + 1)
  }
  return out
}
const list = v => (v || '').split(/[;,]/).map(x => x.trim()).filter(Boolean)
const keyfileToConf = text => {
  const k = parseKeyfile(text)
  const wg = k.wireguard || {}
  const v4 = k.ipv4 || {}
  const v6 = k.ipv6 || {}
  const addrs = [v4, v6].flatMap(s => Object.keys(s).filter(x => /^address\d+$/.test(x)).sort().map(x => s[x].split(',')[0]))
  const dns = [...list(v4.dns), ...list(v6.dns)]
  const lines = ['[Interface]', `PrivateKey = ${KEPT}`]
  if (addrs.length) lines.push(`Address = ${addrs.join(', ')}`)
  if (dns.length) lines.push(`DNS = ${dns.join(', ')}`)
  if (wg['listen-port']) lines.push(`ListenPort = ${wg['listen-port']}`)
  if (wg.mtu && wg.mtu !== '0') lines.push(`MTU = ${wg.mtu}`)
  for (const sec of Object.keys(k).filter(x => x.startsWith('wireguard-peer.'))) {
    const peer = k[sec]
    lines.push('', '[Peer]', `PublicKey = ${sec.slice('wireguard-peer.'.length)}`)
    if (peer['preshared-key']) lines.push(`PresharedKey = ${KEPT}`)
    if (peer.endpoint) lines.push(`Endpoint = ${peer.endpoint}`)
    const allowed = list(peer['allowed-ips'])
    if (allowed.length) lines.push(`AllowedIPs = ${allowed.join(', ')}`)
    if (peer['persistent-keepalive']) lines.push(`PersistentKeepalive = ${peer['persistent-keepalive']}`)
  }
  return lines.join('\n') + '\n'
}
// Puts the kept keys back: PrivateKey from the profile, and each PresharedKey from the peer with the same PublicKey.
// Returns the .conf text, or { error } when a KEPT key has nothing to come from.
const restoreKept = (conf, keyfileText) => {
  const k = parseKeyfile(keyfileText)
  let peerKey = null
  const out = []
  for (const line of String(conf).replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*\[/.test(line)) peerKey = null
    const m = /^\s*(\w+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m && m[1].toLowerCase() === 'publickey') peerKey = m[2]
    if (m && m[2] === KEPT) {
      const key = m[1].toLowerCase()
      const real = key === 'privatekey' ? (k.wireguard || {})['private-key'] : key === 'presharedkey' ? peerKey && (k[`wireguard-peer.${peerKey}`] || {})['preshared-key'] : null
      if (!real) return { error: `${m[1]} says ${KEPT}, but the profile has no such key${key === 'presharedkey' ? ' for that peer' : ''}. Paste the key itself.` }
      out.push(`${m[1]} = ${real}`)
    } else out.push(line)
  }
  return out.join('\n')
}

const run = (cmd, args, timeout = 8000) =>
  new Promise(resolve =>
    execFile(cmd, args, { timeout, maxBuffer: 1 << 20 }, (err, out, errOut) =>
      resolve({ ok: !err, out: out || '', err: (errOut || (err && err.message) || '').trim() }),
    ),
  )

const CSS = `
:root{color-scheme:dark light;--bg:#000;--fg:#fff;--dim:#b4b4b4;--line:#6e6e6e;--accent:#ffd400;--ok:#4dff88;--bad:#ff5252}
@media (prefers-color-scheme:light){:root{--bg:#fff;--fg:#000;--dim:#444;--line:#888;--accent:#7a5c00;--ok:#087a2f;--bad:#b00020}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:18px/1.4 -apple-system,Segoe UI,Roboto,sans-serif}
header{border-bottom:2px solid var(--line);padding:10px 16px;display:flex;flex-wrap:wrap;gap:6px 18px;align-items:center}
header b{font-size:20px;margin-right:auto}a{color:var(--accent);font-weight:700}main{padding:16px;max-width:760px;margin:0 auto}
h1{font-size:24px;margin:8px 0 12px}h2{font-size:16px;letter-spacing:.08em;text-transform:uppercase;color:var(--dim);margin:22px 0 6px}
table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid var(--line);padding:6px 4px;text-align:left;vertical-align:top}
td:first-child{color:var(--dim);width:45%}label{display:block;margin:12px 0 4px;font-weight:700}
input,select,button{font:inherit;padding:10px 12px;border:2px solid var(--line);background:var(--bg);color:var(--fg);border-radius:6px;max-width:100%}
input[type=text],input[type=password],input[type=number],select{width:100%}
button{cursor:pointer;font-weight:700;border-color:var(--fg)}button.danger{border-color:var(--bad);color:var(--bad)}
.msg{border:2px solid var(--accent);padding:8px 12px;margin:10px 0}.ok{color:var(--ok)}.bad{color:var(--bad)}.dim{color:var(--dim)}
.guide>summary{padding:8px 12px;font-size:19px}.guide .lead{font-size:19px}.guide li{margin:6px 0}.guide ol ol,.guide ol ul,.guide .note ul,.guide .note ol{margin:6px 0}
code{font:15px ui-monospace,monospace;background:rgba(127,127,127,.18);padding:1px 5px;border-radius:4px}
.guide .plan{border:2px dashed var(--line);border-radius:8px;padding:8px 14px;margin:10px 0}.guide .plan ol{margin:4px 0;columns:2;column-gap:28px}
.guide .step{border-left:4px solid var(--accent);padding:2px 0 6px 14px;margin:26px 0}
.guide .step h3{display:flex;align-items:center;gap:10px;font-size:21px;margin:4px 0 8px}
.guide .n{flex:none;display:inline-grid;place-items:center;width:32px;height:32px;border-radius:50%;background:var(--accent);color:var(--bg);font-size:18px}
.guide .why{border-radius:6px;padding:8px 12px;background:rgba(127,127,127,.13);margin:6px 0 10px}
.crumb{display:inline-flex;flex-wrap:wrap;align-items:center;gap:2px 6px;padding:1px 8px;border:1px solid var(--line);border-radius:999px;white-space:nowrap}.crumb i{font-style:normal;color:var(--dim)}
.guide .note{border-left:4px solid var(--ok);border-radius:6px;padding:8px 12px;margin:10px 0;background:rgba(127,127,127,.08)}.guide .note.warn{border-left-color:var(--bad)}
.guide .blk{border:2px solid var(--line);border-radius:8px;margin:10px 0;overflow:hidden}.guide .blk pre{margin:0;border:0;white-space:pre;font-size:14px}
.guide .bh{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 10px;font-weight:700;font-size:15px}
.guide .cmd{border-color:var(--accent)}.guide .cmd .bh{background:var(--accent);color:var(--bg)}.guide .file .bh{background:rgba(127,127,127,.2)}
.guide .cp{padding:3px 12px;font-size:14px;border-radius:999px}
.guide .opts{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px}.guide .opt{border:2px solid var(--line);border-radius:8px;padding:4px 12px}.guide .opt h4{margin:8px 0 2px;font-size:18px}
.sc{border-left:3px solid var(--line);padding:0 0 2px 12px;margin:12px 0}.sc .runs{margin:6px 0 0}
.guide table.map{border-collapse:collapse;margin:8px 0}.guide .map th,.guide .map td{border:1px solid var(--line);padding:5px 12px;text-align:left}.guide .map th{color:var(--dim);font-size:15px}
.guide details.more{margin:10px 0}.guide details.more>summary{padding:6px 10px;font-weight:400}
pre{background:#111;color:#ddd;padding:10px;overflow:auto;font-size:13px;line-height:1.35;border:1px solid var(--line)}
form.inline{display:inline}.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
ul.nets{list-style:none;margin:0;padding:0}li.net{border:2px solid var(--line);border-radius:8px;padding:10px 12px;margin:8px 0}
li.net .top{display:flex;gap:8px;flex-wrap:wrap;align-items:baseline}li.net .top b{font-size:20px;margin-right:auto;word-break:break-all}
.tag{border:1px solid var(--line);border-radius:12px;padding:0 8px;font-size:14px;color:var(--dim)}.tag.ok{color:var(--ok);border-color:var(--ok)}
.bars{letter-spacing:1px;font-size:16px}.acts{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;align-items:center}
.acts form{display:inline-flex;gap:6px;align-items:center;margin:0}.acts button,.acts summary{padding:6px 12px;font-size:16px}
summary{cursor:pointer;border:2px solid var(--line);border-radius:6px;font-weight:700;list-style:none}details[open]>summary{border-color:var(--accent)}button.on{border-color:var(--accent)}
details.cpick{position:relative}details.cpick>summary{display:flex;gap:10px;align-items:center;padding:10px 12px;font-weight:400}
details.cpick>summary::after{content:'▾';margin-left:auto}.copts{display:grid;gap:4px;margin-top:6px;padding:6px;border:2px solid var(--line);border-radius:6px;background:var(--bg)}
.copt{display:flex;gap:10px;align-items:center;text-align:left;font-weight:400;border-color:transparent;padding:8px 10px}.copt.on{border-color:var(--accent);font-weight:700}
.sw{flex:none;width:22px;height:22px;border-radius:4px;border:2px solid var(--line);display:inline-block}.vedit{margin-top:10px;border-top:1px solid var(--line);padding-top:4px}.vedit p{margin:8px 0}
details form{margin-top:8px;display:flex;gap:6px;flex-wrap:wrap}details input{width:auto;flex:1;min-width:10em}
.card{border:2px solid var(--line);border-radius:8px;padding:10px 12px;margin:8px 0}.card.focus{border-color:var(--accent)}
.toast{position:fixed;left:12px;right:12px;bottom:12px;background:var(--accent);color:var(--on-accent,#000);padding:10px 14px;border-radius:8px;font-weight:700;max-width:736px;margin:0 auto}
label.inline{display:flex;gap:8px;align-items:center;font-weight:400;margin:8px 0}label.inline input{width:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:0 24px}td.n{text-align:right;font-variant-numeric:tabular-nums}
main.wide{max-width:1100px}svg.chart{width:100%;height:auto;display:block;margin:2px 0 14px}svg.chart text{fill:var(--dim);font-size:12px}
svg.chart .ax{stroke:var(--line);stroke-width:1}svg.chart .ln{fill:none;stroke:var(--accent);stroke-width:1.6}svg.chart .ln2{fill:none;stroke:var(--fg);stroke-width:1.2;opacity:.6}
/* fill: main takes 90 % of the width and the rest of the viewport's height, and its pre scrolls inside it (Logs) */
body.fill{height:100vh;height:100dvh;display:flex;flex-direction:column}body.fill main{flex:1;min-height:0;display:flex;flex-direction:column;width:90%;max-width:none;padding:12px 0}
body.fill main pre{flex:1;min-height:0;margin:0}
form.rules{margin-top:8px;border-top:1px solid var(--line);padding-top:4px}form.rules label.inline{margin:6px 0;align-items:flex-start}
.gdot{width:180px;height:180px}.gdot circle.ring{fill:none;stroke:var(--line)}.gdot circle.dot{fill:var(--accent)}`

const CLIENT_JS = `
// VPN page: a chosen .conf file is read here, in the browser, into the paste box (and its file name into Name, if
// empty), so the import is the same checked path as a paste. Nothing is sent until Save profile.
// Settings page: the highlight colour list (a <details> styled like the unit's picker) fills its hidden input.
window.s660PickColour=function(b){
  var d=b.closest('details');var f=d.previousElementSibling;f.value=b.dataset.v;
  d.querySelector('summary').innerHTML=b.innerHTML;
  d.querySelectorAll('.copt').forEach(function(o){o.classList.toggle('on',o===b);o.setAttribute('aria-selected',o===b)});
  d.open=false;
};
window.s660LoadConf=function(input){
  var file=input.files&&input.files[0];if(!file)return;
  if(file.size>16000){alert('That file is too big for a WireGuard configuration.');input.value='';return}
  file.text().then(function(text){
    document.getElementById('conf').value=text;
    var n=document.getElementById('vname');
    if(!n.value)n.value=file.name.replace(/[.]conf$/i,'').replace(/^wg-/i,'').replace(/[^A-Za-z0-9_-]/g,'').slice(0,12);
  })
};
(function(){
  function toast(msg){var t=document.createElement('div');t.className='toast';t.textContent=msg;document.body.appendChild(t);setTimeout(function(){t.remove()},5000)}
  function swap(html){var d=new DOMParser().parseFromString(html,'text/html');var m=d.querySelector('main');if(m){document.querySelector('main').replaceWith(m);var f=m.querySelector('.msg');if(f){toast(f.textContent);f.remove()}bind()}}
  function bind(){
    document.querySelectorAll('form[data-ajax]').forEach(function(f){
      f.addEventListener('submit',function(e){
        e.preventDefault();
        if(f.dataset.confirm&&!confirm(f.dataset.confirm))return;
        var body=new URLSearchParams(new FormData(f));
        if(e.submitter&&e.submitter.name)body.set(e.submitter.name,e.submitter.value);
        var wait=parseInt(f.dataset.wait||'0',10)*1000;
        fetch(f.action,{method:'POST',body:body,credentials:'same-origin'}).then(function(r){return r.text()}).then(function(h){
          if(wait){toast('Scanning…');setTimeout(function(){fetch(location.pathname,{credentials:'same-origin'}).then(function(r){return r.text()}).then(swap)},wait)}else swap(h)
        }).catch(function(){toast('The unit stopped answering. If you changed network, reconnect and reload.')})
      })
    });
    document.querySelectorAll('[data-add]').forEach(function(b){
      b.addEventListener('click',function(){var s=document.getElementById('ssid');s.value=b.dataset.add;document.getElementById('addform').scrollIntoView({behavior:'smooth'});document.getElementById(b.dataset.open==='1'?'ssid':'psk').focus()})
    })
  }
  bind()
})();`

// The live Vehicle page polls /vehicle.json once a second and fills in the cells by key. The groups follow the
// unit's own Vehicle panel (carplay-web-app/src/VehicleTabs.tsx); a value the car is not sending shows "--".
const VEHICLE_JS = `
(function(){
  var F=window.S660_UNITS==='f',MI=window.S660_DIST==='mi',K=MI?1/1.609344:1,SU=MI?' mph':' km/h',DU=MI?' mi':' km';
  function n(v,d){return v===null||v===undefined?'--':(+v).toFixed(d)}
  function t(v){return v===null||v===undefined?'--':Math.round(F?v*9/5+32:v)+(F?' °F':' °C')}
  function yn(v,a,b){return v===null||v===undefined?'--':v?a:b}
  var LIGHTS=['Off','Parking','Low beam','High beam'],WIPERS=['Off','Interval','Low','High'];
  var V={
    speed:function(d){return d.speedKmh===null||d.speedKmh===undefined?'--':n(d.speedKmh*K,0)+SU},rpm:function(d){return n(d.rpm,0)+' rpm'},gear:function(d){return d.gear===null?'--':d.gear},
    throttle:function(d){return n(d.throttlePct,0)+' %'},brake:function(d){return n(d.brakeMpa,1)+' MPa'},boost:function(d){return n(d.boostBar,2)+' bar'},
    clutch:function(d){return yn(d.clutchUp,'Up','Pressed')},brakePedal:function(d){return yn(d.brakePedal,'Pressed','Released')},
    coolant:function(d){return t(d.coolantC)},intake:function(d){return t(d.intakeC)},outside:function(d){return t(d.outsideC)},catalyst:function(d){return t(d.catalystC)},
    timing:function(d){return n(d.timingDeg,1)+' °'},trims:function(d){return n(d.stftPct,1)+' % / '+n(d.ltftPct,1)+' %'},
    lambda:function(d){return n(d.lambda,2)+' / '+n(d.lambdaCmd,2)},load:function(d){return n(d.loadPct,0)+' % / '+n(d.absLoadPct,0)+' %'},
    plate:function(d){return n(d.throttlePlatePct,0)+' %'},battery:function(d){return n(d.batteryV,2)+' V'},
    latG:function(d){return n(d.latG,2)+' g'},longG:function(d){return n(d.longG,2)+' g'},yaw:function(d){return n(d.yawDegPerS,1)+' °/s'},
    steer:function(d){return n(d.steeringDeg,0)+' °'},
    wheels:function(d){var w=d.wheelKmh;return w?[w.fl,w.fr,w.rl,w.rr].map(function(x){return n(x*K,1)}).join(' · '):'--'},
    vsa:function(d){var v=d.vsa;return !v?'--':v.unavailable?'UNAVAILABLE':v.abs?'ABS acting':v.active?'VSA acting':v.agile?'AHA acting':v.lamp?'Lamp on':'Ready'},
    events:function(d){var e=d.vsaEvents;return e?e.agile+' / '+e.active+' / '+e.abs:'--'},
    fuel:function(d){return n(d.fuelPct,0)+' %'+(d.fuelL===null||d.fuelL===undefined?'':' · '+n(d.fuelL,1)+' L')},
    range:function(d){return d.rangeKm===null||d.rangeKm===undefined?'--':Math.round(d.rangeKm*K)+DU+' at '+(MI?n(d.rangeKmPerL*2.824809,1)+' mpg':n(d.rangeKmPerL,1)+' km/L')},
    odo:function(d){return d.odometerKm===null?'--':Math.round(d.odometerKm*K).toLocaleString()+DU},
    lights:function(d){return d.headlights===null?'--':LIGHTS[d.headlights]},wipers:function(d){return d.wipers===null?'--':WIPERS[d.wipers]},
    indicators:function(d){var i=d.indicators;return !i?'--':i.left&&i.right?'Hazards':i.left?'Left':i.right?'Right':'Off'},
    handbrake:function(d){return yn(d.handbrake,'On','Off')},reverse:function(d){return yn(d.reverse,'Engaged','No')},
    belts:function(d){var b=d.belts;return !b?'--':'Driver '+(b.driver?'buckled':'UNBUCKLED')+' · passenger '+(b.passenger?'buckled':'unbuckled')},
    lamps:function(d){var l=d.lamps;if(!l)return '--';var on=[];if(l.engine)on.push('engine');if(l.lampA||l.lampB)on.push('oil / charging');if(l.eps)on.push('EPS');return on.length?on.join(', '):'All off'},
    mil:function(d){return !d.mil?'--':d.mil.on?'ON ('+d.mil.count+' codes)':'Off'},
    codes:function(d){var s=d.dtcStored,p=d.dtcPending;if(!s&&!p)return '--';return ((s||[]).join(', ')||'none')+' / '+((p||[]).join(', ')||'none')},
    eps:function(d){return yn(d.epsDisabled,'DISABLED','Working')},hold:function(d){return yn(d.brakeError,'ERROR',yn(d.brakeHold,'Holding','Off'))}
  };
  function draw(d){
    document.getElementById('live').textContent=d.live?'Live':'No data: ignition off, or the CAN adapter is unplugged';
    document.getElementById('live').className=d.live?'ok':'bad';
    document.querySelectorAll('[data-k]').forEach(function(c){c.textContent=V[c.dataset.k](d)});
    var dot=document.getElementById('dot'),x=d.latG===null?0:Math.max(-1,Math.min(1,-d.latG)),y=d.longG===null?0:Math.max(-1,Math.min(1,d.longG));
    dot.setAttribute('cx',90+x*80);dot.setAttribute('cy',90-y*80);
  }
  function poll(){fetch('/vehicle.json',{credentials:'same-origin'}).then(function(r){if(r.redirected||!r.ok)throw 0;return r.json()}).then(draw).catch(function(){document.getElementById('live').textContent='The unit stopped answering';document.getElementById('live').className='bad'}).then(function(){setTimeout(poll,1000)})}
  poll();
})();`

// The web interface's accent follows the unit's highlight colour (Settings > Display and units). Links and outlines are
// drawn on the page's own background, black or white, so the paint is lightened (dark page) or darkened (light page)
// only as far as it takes to read at 4.5:1; text on an accent block is black or white, whichever reads better.
const lum = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrastOf = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}
const mix = (hex, to, t) =>
  '#' + [1, 3, 5].map(i => Math.round(parseInt(hex.slice(i, i + 2), 16) * (1 - t) + parseInt(to.slice(i, i + 2), 16) * t).toString(16).padStart(2, '0')).join('')
const readableOn = (hex, ground) => {
  const to = ground === '#000000' ? '#ffffff' : '#000000'
  for (let t = 0; t <= 1; t += 0.02) if (contrastOf(mix(hex, to, t), ground) >= 4.5) return mix(hex, to, t)
  return to
}
const accentCss = id => {
  const hex = ACCENT_HEX[id]
  if (!hex) return ''
  const vars = ground => {
    const a = readableOn(hex, ground)
    return `--accent:${a};--on-accent:${contrastOf(a, '#000000') >= contrastOf(a, '#ffffff') ? '#000' : '#fff'}`
  }
  return `:root{${vars('#000000')}}@media (prefers-color-scheme:light){:root{${vars('#ffffff')}}}`
}
let currentAccent = () => null // set by createWebAdmin from the saved settings

const page = (title, body, { nav = true, wide = false, fill = false } = {}) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · S660</title><style>${CSS}${accentCss(currentAccent())}</style></head><body${fill ? ' class="fill"' : ''}>
<header><b>S660 head unit</b>${nav ? '<a href="/">Status</a><a href="/vehicle">Vehicle</a><a href="/drives">Drives</a><a href="/settings">Settings</a><a href="/wifi">Wi-Fi</a><a href="/vpn">VPN</a><a href="/ha">Home Assistant</a><a href="/logs">Logs</a><a href="/diag">Diagnostics</a><a href="/power">Power</a><a href="/logout">Log out</a>' : ''}</header>
<main${wide ? ' class="wide"' : ''}>${body}</main><script>${CLIENT_JS}</script></body></html>`

const createWebAdmin = deps => {
  const { stats, network, readSettings, writeSettings, SETTINGS, nmRows, vehicleData, drives } = deps
  currentAccent = () => {
    try {
      return readSettings().accent
    } catch {
      return null
    }
  }
  let netRules = deps.netRules || null // s660-netrules.js: the module (rules file) and the running service
  let homeAssistant = deps.homeAssistant || null // s660-ha.js: { mod, service, gate }, or null when not installed
  let server = null
  let pin = null // the single-use PIN, used only while no fixed PIN is set
  let lastActivity = 0
  let idleTimer = null
  const sessions = new Map() // token -> { seen, ip }: a session only works from the address that logged in
  let badPins = 0
  let lockedUntil = 0
  let lockouts = 0
  let auto = null // the Wi-Fi network that keeps the server on ("Always enable web server"), or null
  let startedByAuto = false
  let autoOffByUser = false // switched off by hand on that network: stays off until the unit leaves it
  let autoBlocked = false // switched off after too many wrong PINs: auto-on waits until someone at the unit turns it on

  const addresses = () =>
    Object.entries(os.networkInterfaces())
      .filter(([name]) => /^(wlan|eth|bnep)/.test(name))
      .flatMap(([, list]) => list.filter(a => a.family === 'IPv4' && !a.internal).map(a => a.address))

  const status = () => {
    const fixed = pinIsFixed()
    return {
      enabled: !!server,
      port: PORT,
      pin: server && !fixed ? pin : null,
      pinFixed: fixed,
      auto: server && auto ? auto : null,
      urls: server ? addresses().map(ip => `http://${ip}:${PORT}`) : [],
    }
  }

  const stop = () => {
    if (idleTimer) clearInterval(idleTimer)
    idleTimer = null
    if (server) {
      server.close()
      server.closeAllConnections()
    }
    server = null
    pin = null
    sessions.clear()
    badPins = 0
    lockedUntil = 0
    lockouts = 0
    startedByAuto = false
  }

  const newPin = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0')

  const start = () => {
    if (server) return
    pin = newPin()
    lastActivity = Date.now()
    server = http.createServer((req, res) => {
      route(req, res).catch(err => (console.error('web-admin:', err), send(res, 500, page('Error', `<h1>Something broke</h1><p class="bad">Please try again.</p>`))))
    })
    server.on('error', () => stop()) // e.g. the port is taken: stay off rather than half on
    // One person on a phone needs a handful of connections; this stops a flood from starving the kiosk's own server.
    server.maxConnections = 20
    server.headersTimeout = 10 * 1000
    server.requestTimeout = 15 * 1000
    server.keepAliveTimeout = 2 * 1000
    server.listen(PORT, '0.0.0.0')
    idleTimer = setInterval(() => {
      if (!auto && Date.now() - lastActivity > IDLE_MS) stop() // on a trusted network it stays on
    }, 30 * 1000)
  }

  // By hand: the unit's own screen, or s660-web over SSH.
  const enable = () => {
    autoOffByUser = false
    autoBlocked = false
    start()
  }
  const disable = () => {
    if (auto) autoOffByUser = true
    stop()
  }
  const toggle = () => (server ? disable() : enable())

  // From s660-netrules.js every few seconds: the network that wants the server on, or null.
  const setAuto = name => {
    if (name !== auto) {
      if (!name && startedByAuto && server) stop() // left the trusted network: off again, unless switched on by hand
      auto = name || null
      autoOffByUser = false
    }
    if (auto && !server && !autoOffByUser && !autoBlocked) {
      start()
      startedByAuto = true
    }
  }

  // ---- helpers
  const send = (res, code, html, headers = {}) => {
    res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
    res.end(html)
  }
  const redirect = (res, to, msg, headers = {}) => {
    res.writeHead(303, { Location: msg ? `${to}?msg=${encodeURIComponent(msg)}` : to, ...headers })
    res.end()
  }
  const readForm = (req, limit = 4096) =>
    new Promise((resolve, reject) => {
      let body = ''
      req.on('data', c => {
        body += c
        if (body.length > limit) {
          req.destroy()
          reject(new Error('form too large'))
        }
      })
      req.on('end', () => resolve(new URLSearchParams(body)))
      req.on('error', reject)
    })
  const cookieToken = req => (/(?:^|;\s*)s660s=([0-9a-f]+)/.exec(req.headers.cookie || '') || [])[1]
  const clientIp = req => req.socket.remoteAddress
  const loggedIn = req => {
    const t = cookieToken(req)
    const session = t && sessions.get(t)
    if (!session || Date.now() - session.seen > IDLE_MS || session.ip !== clientIp(req)) return false
    session.seen = Date.now()
    lastActivity = Date.now()
    return true
  }
  const flash = url => (url.searchParams.get('msg') ? `<div class="msg">${esc(url.searchParams.get('msg'))}</div>` : '')
  const pinMatches = given => {
    if (pinIsFixed()) return fixedPinMatches(given)
    const a = Buffer.from(String(given))
    const b = Buffer.from(pin || '')
    return a.length === b.length && crypto.timingSafeEqual(a, b)
  }

  // ---- pages
  const loginPage = (note = '') =>
    page(
      'Log in',
      `<h1>Log in</h1><p>${pinIsFixed() ? 'Enter your 6-digit web interface PIN.' : 'Enter the 6-digit PIN shown on the head unit (Settings → Options).'}</p>${note}
<form method="post" action="/login"><label for="pin">PIN</label>
<input id="pin" name="pin" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="off" autofocus required>
<p><button>Log in</button></p></form>`,
      { nav: false },
    )

  const statusPage = async url => {
    const [s, n] = await Promise.all([stats(true), network()])
    const row = (k, v) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`
    const num = (v, unit = '') => (v === null || v === undefined ? '--' : `${v}${unit}`)
    const flags = s.power
    return page(
      'Status',
      `${flash(url)}<h1>Status</h1>
<h2>Computer</h2><table>
${row('CPU temperature', num(s.cpuTempC, ' °C'))}${row('NVMe temperature', num(s.nvmeTempC, ' °C'))}${row('CPU load', num(s.cpuLoadPct, ' %'))}
${row('Memory', s.memUsedMb === null ? '--' : `${s.memUsedMb} / ${s.memTotalMb} MB`)}
${row('Power supply', !flags ? '--' : flags.underVoltageNow ? 'LOW VOLTAGE' : flags.underVoltageEver ? 'Dipped earlier' : 'OK')}
${row('Throttled', !flags ? '--' : flags.throttledNow ? 'Yes' : flags.softTempLimitNow ? 'Soft limit' : 'No')}
${row('Up for', s.uptimeSec === null ? '--' : `${Math.floor(s.uptimeSec / 3600)} h ${Math.floor(s.uptimeSec / 60) % 60} min`)}
${row('Overlay disk', s.overlayRoot ? 'ON (changes are lost at power-off)' : 'OFF (changes are saved)')}
${row('/persist free', num(s.persistFreeGb, ' GB'))}</table>
<h2>CarPlay and controls</h2><table>
${row('Video decoder', s.videoDecoderBusy === null ? '--' : s.videoDecoderBusy ? 'Hardware (in use)' : 'Idle')}
${row('OPERA MITM (Pico)', s.mitmLinked ? 'Connected' : 'Not found')}</table>
<h2>Network</h2><table>
${row('Online via', n.via || 'nothing')}${row('Internet', n.internet ? 'Yes' : 'No')}${row('Saved Wi-Fi networks', n.savedWifi)}
${n.links.map(l => row(`${l.type}`, [l.state, l.name, l.ip, l.signal === null ? '' : `${l.signal}%`].filter(Boolean).join(' · '))).join('')}</table>`,
    )
  }

  const settingsPage = url => {
    const cur = readSettings()
    const field = k => {
      if (!SETTINGS[k] || !SETTINGS[k].allowed) return ''
      const label = `<label for="${k}">${esc(LABELS[k] || k)}</label>`
      // The highlight colour: a list with each paint's swatch, as on the unit (a native <select> cannot show colours).
      if (k === 'accent') {
        const sw = v => `<i class="sw" style="background:${ACCENT_HEX[v] || '#888'}"></i>`
        const items = SETTINGS[k].allowed
          .map(v => `<button type="button" role="option" class="copt${v === cur[k] ? ' on' : ''}" data-v="${esc(JSON.stringify(v))}" aria-selected="${v === cur[k]}" onclick="s660PickColour(this)">${sw(v)}<span>${esc(valueLabel(k, v))}</span></button>`)
          .join('')
        return `${label}<input type="hidden" id="${k}" name="${k}" value="${esc(JSON.stringify(cur[k]))}"><details class="cpick"><summary id="${k}-now">${sw(cur[k])}<span>${esc(valueLabel(k, cur[k]))}</span></summary><div class="copts" role="listbox">${items}</div></details>`
      }
      const opts = SETTINGS[k].allowed.map(v => `<option value="${esc(JSON.stringify(v))}"${v === cur[k] ? ' selected' : ''}>${esc(valueLabel(k, v))}</option>`).join('')
      return `${label}<select id="${k}" name="${k}">${opts}</select>`
    }
    const groups = SETTING_GROUPS.map(
      ([title, keys]) =>
        `<h2>${esc(title)}</h2><div class="card">${keys.map(field).join('')}${
          title === 'CarPlay' ? '<p class="dim">Hand drive, frame rate, Wi-Fi band and CarPlay width reach the dongle when CarPlay restarts: <a href="/power">Power → Restart CarPlay</a>.</p>' : ''
        }</div>`,
    ).join('')
    return page('Settings', `${flash(url)}<h1>Settings</h1><form method="post" action="/settings">${groups}<p><button>Save</button></p></form>`)
  }

  // ---- vehicle, live
  const VEHICLE_GROUPS = [
    ['Drive', [['Speed', 'speed'], ['Engine', 'rpm'], ['Gear (estimated)', 'gear'], ['Accelerator', 'throttle'], ['Brake pressure', 'brake'], ['Boost', 'boost'], ['Clutch', 'clutch'], ['Brake pedal', 'brakePedal']]],
    ['Dynamics', [['Lateral G', 'latG'], ['Longitudinal G', 'longG'], ['Yaw rate', 'yaw'], ['Steering', 'steer'], ['Wheels FL · FR · RL · RR', 'wheels'], ['VSA', 'vsa'], ['Since start: AHA / VSA / ABS', 'events']]],
    ['Engine', [['Coolant', 'coolant'], ['Intake air', 'intake'], ['Catalyst', 'catalyst'], ['Battery', 'battery'], ['Timing', 'timing'], ['Fuel trim short / long', 'trims'], ['Lambda actual / commanded', 'lambda'], ['Load / absolute load', 'load'], ['Throttle plate', 'plate']]],
    ['Body', [['Fuel', 'fuel'], ['Range', 'range'], ['Odometer', 'odo'], ['Outside', 'outside'], ['Lights', 'lights'], ['Indicators', 'indicators'], ['Wipers', 'wipers'], ['Handbrake', 'handbrake'], ['Reverse', 'reverse'], ['Seat belts', 'belts']]],
    ['Warnings', [['Warning lamps', 'lamps'], ['Check-engine lamp', 'mil'], ['Fault codes stored / pending', 'codes'], ['Power steering', 'eps'], ['Brake hold', 'hold']]],
  ]
  const vehiclePage = () => {
    const units = readSettings().units === 'f' ? 'f' : 'c'
    const groups = VEHICLE_GROUPS.map(([title, rows]) => `<div><h2>${esc(title)}</h2><table>${rows.map(([label, k]) => `<tr><td>${esc(label)}</td><td class="n" data-k="${k}">--</td></tr>`).join('')}</table></div>`).join('')
    return page(
      'Vehicle',
      `<h1>Vehicle <small id="live" class="dim">Waiting…</small></h1>
<div class="grid">${groups}<div><h2>G</h2><svg class="gdot" viewBox="0 0 180 180"><circle class="ring" cx="90" cy="90" r="80"/><circle class="ring" cx="90" cy="90" r="40"/><line class="ax" x1="10" y1="90" x2="170" y2="90" stroke="currentColor" opacity=".3"/><line x1="90" y1="10" x2="90" y2="170" stroke="currentColor" opacity=".3"/><circle id="dot" class="dot" cx="90" cy="90" r="7"/></svg><p class="dim">Rings at 0.5 g and 1 g. Up is accelerating, right is a right-hand turn.</p></div></div>
<p class="dim">Updated every second, read-only. Engine values (timing, trims, lambda, load, battery, fault codes) need Drive recording on "Listen + engine data".</p>
<script>window.S660_UNITS=${JSON.stringify(units)};window.S660_DIST=${JSON.stringify(readSettings().distanceUnits === 'mi' ? 'mi' : 'km')}</script><script>${VEHICLE_JS}</script>`,
      { wide: true },
    )
  }

  // ---- drive history
  const fmtDuration = s => (s === null || s === undefined ? '--' : s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor(s / 60) % 60} min` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`)
  const short = s => (s === null || s === undefined ? '--' : s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.floor(s / 60) % 60} min` : s >= 60 ? `${Math.round(s / 60)} min` : `${Math.round(s)} s`)
  const mmss = s => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`
  const fmtMb = b => `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB`
  const temp = (c, units) => (c === null || c === undefined ? '--' : units === 'f' ? `${Math.round((c * 9) / 5 + 32)} °F` : `${c} °C`)
  const parked = sm => sm && sm.distanceKm < 0.1
  // Speeds and distances as Settings > Speed and distance asks: km and km/h, or miles and mph.
  const distUnits = () => {
    const mi = readSettings().distanceUnits === 'mi'
    return { k: mi ? 1 / 1.609344 : 1, speed: mi ? 'mph' : 'km/h', dist: mi ? 'mi' : 'km' }
  }

  const drivesPage = url => {
    const U = distUnits()
    if (!drives) return page('Drives', '<h1>Drives</h1><p class="bad">The drive history is not installed on this unit (s660-drives.js).</p>')
    const list = drives.list()
    if (list === null) return page('Drives', '<h1>Drives</h1><p>No recordings yet. Switch on Settings → Options → Drive recording.</p>')
    drives.prune(new Set(list.map(d => d.name)))
    const showParked = url.searchParams.get('all') === '1'
    const missing = list.filter(d => !d.recording && !d.summary).map(d => d.name)
    drives.want(missing)
    const rows = list
      .filter(d => showParked || !parked(d.summary))
      .map(d => {
        const sm = d.summary
        const cells = d.recording
          ? `<td colspan="6" class="dim">Recording now</td>`
          : !sm
            ? `<td colspan="6" class="dim">Working it out…</td>`
            : `<td class="n">${short((sm.end - sm.start) / 1000)}</td><td class="n">${parked(sm) ? 'parked' : `${(sm.distanceKm * U.k).toFixed(1)} ${U.dist}`}</td><td class="n">${Math.round(sm.max.speedKmh * U.k)}</td><td class="n">${sm.max.rpm}</td><td class="n">${sm.events.agile}/${sm.events.active}/${sm.events.abs}</td><td>${sm.requests && sm.requests.codes.length ? `<span class="bad">${esc(sm.requests.codes.join(', '))}</span>` : sm.requests ? 'none' : '<span class="dim">not read</span>'}</td>`
        return `<tr><td><a href="/drives/${esc(d.name)}">${esc(d.when)}</a><br><span class="dim">${d.mode === 'engine' ? 'with engine data' : 'listen only'} · ${fmtMb(d.bytes)}</span></td>${cells}</tr>`
      })
      .join('')
    const hidden = list.filter(d => parked(d.summary)).length
    return page(
      'Drives',
      `${missing.length ? '<meta http-equiv="refresh" content="10">' : ''}<h1>Drives</h1>
<p class="dim">Every recording the drive recorder made, newest first. ${missing.length ? `Working out ${missing.length} summar${missing.length === 1 ? 'y' : 'ies'} (each log is read once); this page refreshes.` : ''}</p>
<table><tr><th>Started</th><th>Length</th><th>Distance</th><th>Top ${U.speed}</th><th>Top rpm</th><th>AHA/VSA/ABS</th><th>Fault codes</th></tr>${rows || '<tr><td colspan="7">None.</td></tr>'}</table>
<p>${showParked ? '<a href="/drives">Hide the parked recordings</a>' : hidden ? `<a href="/drives?all=1">Show ${hidden} parked recording${hidden === 1 ? '' : 's'}</a> (ignition on, car not moving)` : ''}</p>`,
      { wide: true },
    )
  }

  // A line chart of one trace column, drawn on the server as SVG (no scripts or libraries needed).
  const chart = (series, col, label, unit, { col2 = null, label2 = '', zero = false } = {}) => {
    const W = 1000, H = 170, L = 52, R = 8, T = 18, B = 22
    const pts = series.filter(r => r[col] !== null)
    if (pts.length < 2) return ''
    const vals = series.flatMap(r => [r[col], col2 === null ? null : r[col2]]).filter(v => v !== null)
    let lo = Math.min(...vals), hi = Math.max(...vals)
    if (zero) lo = Math.min(lo, 0)
    if (hi === lo) hi = lo + 1
    const tMax = series[series.length - 1][0] || 1
    const x = t => L + ((W - L - R) * t) / tMax
    const y = v => T + (H - T - B) * (1 - (v - lo) / (hi - lo))
    const path = c => series.filter(r => r[c] !== null).map((r, i) => `${i ? 'L' : 'M'}${x(r[0]).toFixed(1)} ${y(r[c]).toFixed(1)}`).join('')
    const ticks = [lo, (lo + hi) / 2, hi].map(v => `<text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${Math.abs(hi - lo) < 5 ? v.toFixed(2) : Math.round(v)}</text><line class="ax" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" opacity=".35"/>`).join('')
    const minutes = Array.from({ length: Math.floor(tMax / 300) + 1 }, (_, i) => i * 300).map(t => `<text x="${x(t)}" y="${H - 6}" text-anchor="middle">${t / 60} min</text>`).join('')
    return `<h2>${esc(label)} <span class="dim">(${esc(unit)})</span>${col2 !== null ? ` <span class="dim">· white: ${esc(label2)}</span>` : ''}</h2>
<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">${ticks}${minutes}${col2 !== null ? `<path class="ln2" d="${path(col2)}"/>` : ''}<path class="ln" d="${path(col)}"/></svg>`
  }

  const drivePage = name => {
    const d = drives && drives.get(name)
    if (!d) return null
    const units = readSettings().units
    const U = distUnits()
    const sm = d.summary
    if (!sm) {
      if (!d.recording) drives.want([name])
      return page('Drive', `<meta http-equiv="refresh" content="10"><h1>${esc(d.when)}</h1><p>${d.recording ? 'Still recording. The summary is worked out once it ends.' : 'Working out the summary (the whole log is read once). This page refreshes.'}</p>`)
    }
    const row = (k, v) => `<tr><td>${esc(k)}</td><td>${v}</td></tr>`
    const n = (v, dp, unit) => (v === null || v === undefined ? '--' : `${(+v).toFixed(dp)} ${unit}`)
    const m = sm.max
    const gears = Object.entries(sm.gearS).sort().map(([g, s]) => `${esc(g)} ${mmss(s)}`).join(' · ') || '--'
    const rq = sm.requests
    const S = sm.series.map(r => (r[1] === null ? r : [r[0], r[1] * U.k, ...r.slice(2)])) // speed in the chosen unit
    // series columns: t, speed, rpm, boost, latG, longG, coolant, throttle, gear
    return page(
      'Drive',
      `<h1>${esc(d.when)} <small class="dim">${d.mode === 'engine' ? 'with engine data' : 'listen only'}</small></h1>
${d.clockJumpS ? `<p class="dim">The unit's clock was corrected by ${esc(fmtDuration(Math.abs(d.clockJumpS)))} during this drive (it has no battery clock, so it starts on the last saved time). The date and the times here are corrected.</p>` : ''}
<p><a href="/drives">← All drives</a></p>
<div class="grid"><div><h2>Trip</h2><table>
${row('Length', fmtDuration((sm.end - sm.start) / 1000))}${row('Moving', fmtDuration(sm.movingS))}
${row('Distance', parked(sm) ? 'parked' : `${(sm.distanceKm * U.k).toFixed(1)} ${U.dist}`)}${row('Odometer', sm.odometer.start === null ? '--' : `${Math.round(sm.odometer.start * U.k).toLocaleString()} → ${Math.round(sm.odometer.end * U.k).toLocaleString()} ${U.dist}`)}
${row('Fuel', sm.fuelPct.start === null ? '--' : `${sm.fuelPct.start} → ${sm.fuelPct.end} %`)}${row('Outside', temp(sm.outsideC, units))}
${row('Time in each gear (m:ss)', gears)}${row('Stalls', sm.stalls)}</table></div>
<div><h2>Peaks</h2><table>
${row('Speed', n(m.speedKmh * U.k, 0, U.speed))}${row('Engine', `${m.rpm} rpm`)}${row('Boost', n(m.boostBar, 2, 'bar'))}
${row('Lateral G (1 s average)', n(m.latG, 2, 'g'))}${row('Accelerating', n(m.longG, 2, 'g'))}${row('Braking', `${n(m.brakeG, 2, 'g')} · ${n(m.brakeMpa, 1, 'MPa')}`)}
${row('Coolant', temp(m.coolantC, units))}${row('Intake air', temp(m.intakeC, units))}</table></div>
<div><h2>Safety systems and faults</h2><table>
${row('AHA (Agile Handling Assist)', sm.events.agile)}${row('VSA interventions', sm.events.active)}${row('ABS', sm.events.abs)}
${row('Fault codes', !rq ? '<span class="dim">not read (listen-only recording)</span>' : rq.codes.length ? `<span class="bad">${esc(rq.codes.join(', '))}</span>` : 'none')}
${row('Battery', !rq || rq.batteryV.min === null ? '--' : `${rq.batteryV.min.toFixed(2)} – ${rq.batteryV.max.toFixed(2)} V`)}</table></div></div>
${chart(S, 1, 'Speed', U.speed, { zero: true })}${chart(S, 2, 'Engine', 'rpm', { zero: true })}${chart(S, 3, 'Boost', 'bar')}
${chart(S, 4, 'Lateral G', 'g, + = turning left', { col2: 5, label2: 'longitudinal G' })}${chart(S, 7, 'Accelerator', '%', { zero: true })}${chart(S, 6, 'Coolant', '°C')}
<p class="dim">One point a second from the bus recording. Peaks are worked out five times a second.</p>`,
      { wide: true },
    )
  }

  const savedWifi = async () => {
    const out = await run('nmcli', ['-t', '-f', 'NAME,TYPE,AUTOCONNECT-PRIORITY', 'con', 'show'])
    return nmRows(out.out)
      .filter(([, type]) => type === '802-11-wireless')
      .map(([name, , priority]) => ({ name, priority: parseInt(priority, 10) || 0 }))
      .sort((x, y) => y.priority - x.priority || x.name.localeCompare(y.name))
  }
  const activeNames = async () => nmRows((await run('nmcli', ['-t', '-f', 'NAME', 'con', 'show', '--active'])).out).map(r => r[0])

  // Give the profiles priorities 10, 20, 30... in the given order (first = most preferred), so the page can talk
  // about "1st choice" and "2nd choice" and never show raw numbers.
  const applyOrder = async names => {
    for (const [i, name] of names.entries()) {
      await run('sudo', ['-n', 'nmcli', 'con', 'mod', 'id', name, 'connection.autoconnect-priority', String((names.length - i) * 10)])
    }
  }

  const bars = pct => (pct >= 75 ? '▂▄▆█' : pct >= 50 ? '▂▄▆' : pct >= 25 ? '▂▄' : '▂')
  const ordinal = n => `${n}${['th', 'st', 'nd', 'rd'][n % 100 > 10 && n % 100 < 14 ? 0 : n % 10 < 4 ? n % 10 : 0]}`

  const scanResults = async () => {
    const scan = await run('nmcli', ['-t', '-f', 'SSID,SIGNAL,SECURITY', 'dev', 'wifi', 'list', '--rescan', 'no'])
    const seen = new Map()
    for (const [ssid, signal, sec] of nmRows(scan.out)) {
      if (ssid && (!seen.has(ssid) || +signal > seen.get(ssid).signal)) seen.set(ssid, { signal: +signal, sec: sec || '' })
    }
    return seen
  }

  // The per-network toggles (s660-netrules.js). Each box saves as soon as it changes.
  const rulesForm = (name, rule) =>
    !netRules
      ? ''
      : `<form data-ajax method="post" action="/wifi/rules" class="rules"><input type="hidden" name="name" value="${esc(name)}">${Object.entries(WIFI_RULE_LABELS)
          .map(([k, [label, note]]) => `<label class="inline"><input type="checkbox" name="${k}" value="1"${rule && rule[k] ? ' checked' : ''} onchange="this.form.requestSubmit()"> <span>${esc(label)} <span class="dim">· ${esc(note)}</span></span></label>`)
          .join('')}</form>`

  const wifiPage = async url => {
    const [saved, active, nearby, net] = await Promise.all([savedWifi(), activeNames(), scanResults(), network()])
    const rules = netRules ? netRules.readRules().wifi : {}
    // NetworkManager stops scanning while connected, so the cache can be empty: ask for a scan and look again once.
    const rescanning = nearby.size === 0 && !url.searchParams.has('r')
    if (rescanning) run('sudo', ['-n', 'nmcli', 'dev', 'wifi', 'rescan'])
    const wifi = net.links.find(l => l.type === 'wifi' && l.state === 'connected')
    const phone = net.links.find(l => l.type === 'bluetooth')
    const hidden = (name, v) => `<input type="hidden" name="${name}" value="${esc(v)}">`

    const savedRows = saved
      .map(({ name }, i) => {
        const isActive = active.includes(name)
        const near = nearby.get(name)
        const tag = isActive ? '<span class="tag ok">● connected</span>' : near ? `<span class="tag">in range <span class="bars">${bars(near.signal)}</span> ${near.signal}%</span>` : '<span class="tag">not in range</span>'
        return `<li class="net"><div class="top"><b>${esc(name)}</b>${tag}<span class="tag">${ordinal(i + 1)} choice</span></div><div class="acts">
<form data-ajax method="post" action="/wifi/move">${hidden('name', name)}<button name="dir" value="up" title="Prefer this network more"${i === 0 ? ' disabled' : ''}>▲ Prefer</button><button name="dir" value="down" title="Prefer this network less"${i === saved.length - 1 ? ' disabled' : ''}>▼ Less</button></form>
${isActive ? '' : `<form data-ajax method="post" action="/wifi/connect">${hidden('name', name)}<button${near ? '' : ' disabled'}>Connect now</button></form>`}
<details><summary>Change password</summary><form data-ajax method="post" action="/wifi/password">${hidden('name', name)}<input name="psk" type="password" minlength="8" maxlength="63" placeholder="New password" required autocomplete="off"><button>Save</button></form></details>
${isActive ? '' : `<form data-ajax data-confirm="Delete ${esc(name)}?" method="post" action="/wifi/delete">${hidden('name', name)}<button class="danger">Delete</button></form>`}
</div>${rulesForm(name, rules[name])}</li>`
      })
      .join('')

    const nearbyRows = [...nearby.entries()]
      .filter(([ssid]) => !saved.some(c => c.name === ssid))
      .sort((x, y) => y[1].signal - x[1].signal)
      .map(([ssid, v]) => {
        const dongle = ssid.startsWith('AutoKit-') // the Carlinkit dongle's own network: never join it
        return `<li class="net"><div class="top"><b>${esc(ssid)}</b><span class="tag"><span class="bars">${bars(v.signal)}</span> ${v.signal}%</span><span class="tag">${dongle ? 'your CarPlay dongle' : v.sec ? '🔒 ' + esc(v.sec) : 'open'}</span></div>${
          dongle ? '' : `<div class="acts"><button type="button" data-add="${esc(ssid)}" data-open="${v.sec ? '0' : '1'}">Add…</button></div>`
        }</li>`
      })
      .join('')

    const headline = wifi ? `Connected to <b>${esc(wifi.name)}</b> · ${bars(wifi.signal ?? 0)} ${wifi.signal ?? '?'}% · ${esc(wifi.ip || '')}` : phone && phone.state === 'connected' ? `On your phone's Bluetooth tethering · ${esc(phone.ip || '')}` : 'Not connected'
    return page(
      'Wi-Fi',
      `${rescanning ? '<meta http-equiv="refresh" content="7;url=/wifi?r=1">' : ''}${flash(url)}<h1>Wi-Fi networks</h1>
<div class="card focus">${headline}<br><span class="dim">Internet: ${net.internet ? 'yes' : 'no'} · Phone tethering: ${net.bluetoothProfile ? (phone && phone.state === 'connected' ? 'connected' : 'ready, used when no Wi-Fi is in range') : 'not set up'}</span></div>
<h2>Your networks, in order of preference</h2>
<p class="dim">The unit joins the first one in range. If none is, it uses your phone's Bluetooth tethering. Connecting to another network from here ends this page's connection if you are on Wi-Fi: reconnect to the same network afterwards.</p>
<ul class="nets">${savedRows || '<li class="net">None saved yet. Add one below.</li>'}</ul>
<h2>Nearby <form class="inline" data-ajax data-wait="4" method="post" action="/wifi/rescan"><button>Rescan</button></form></h2>
<ul class="nets">${nearbyRows || '<li class="net dim">Nothing new in range. Try Rescan.</li>'}</ul>
<h2 id="add">Add a network</h2>
<form data-ajax method="post" action="/wifi/add" id="addform" class="card">
<label for="ssid">Network name (SSID)</label><input id="ssid" name="ssid" type="text" maxlength="32" required autocomplete="off" autocapitalize="off">
<label for="psk">Password <span class="dim">(leave empty for an open network)</span></label><input id="psk" name="psk" type="password" maxlength="63" autocomplete="off">
<label class="inline"><input type="checkbox" onchange="document.getElementById('psk').type=this.checked?'text':'password'"> Show password</label>
<label class="inline"><input type="checkbox" name="hidden" value="1"> This network is hidden (does not broadcast its name)</label>
<label for="place">Preference</label><select id="place" name="place"><option value="last">Last choice</option><option value="first">First choice</option></select>
<p><button>Save network</button> <span class="dim">Saving does not connect to it.</span></p></form>`,
    )
  }

  // The whole setup, start to finish, on the page itself: the person doing it is often not the one who wrote the code.
  // House rules for this text: say why before how; a command to paste and a file's contents never look alike
  // (each block is labelled, with a Copy button); every menu path is written as Settings › A › B, as Home Assistant
  // shows it (checked on 2026.12).
  const HA_REPO = 'https://github.com/CLedebur/react-carplay-s660/tree/main/hardware/ha'
  const HA_ACL = `user addons
topic readwrite #

user homeassistant
topic readwrite #

user s660
topic write s660/#
topic write homeassistant/+/s660/#
topic read s660/cmd/ack/#
topic read s660/backfill/ack
topic read s660/shortcuts`
  const HA_ACL_CMD = `mkdir -p /share/mosquitto
cat > /share/mosquitto/acl.conf <<'END'
acl_file /share/mosquitto/accesscontrollist
END
cat > /share/mosquitto/accesscontrollist <<'END'
${HA_ACL}
END
echo "Done. These two files are ready:" && ls -l /share/mosquitto`
  const HA_INSTALL_CMD = `D=/config; [ -f /homeassistant/configuration.yaml ] && D=/homeassistant
cd /tmp && rm -rf react-carplay-s660-main
curl -fsSL https://github.com/CLedebur/react-carplay-s660/archive/refs/heads/main.tar.gz | tar xz
mkdir -p "$D/custom_components" && rm -rf "$D/custom_components/s660"
cp -r react-carplay-s660-main/hardware/ha/custom_components/s660 "$D/custom_components/"
rm -rf react-carplay-s660-main
echo "Installed in $D/custom_components/s660:" && ls "$D/custom_components/s660"`
  const HA_AUTOMATION = `alias: S660 shortcut 1 - open garage
mode: single
max_exceeded: silent
triggers:
  - trigger: device          # keep the trigger the editor made for you
    domain: mqtt
    device_id: (filled in by the editor)
    type: button_long_press
    subtype: button_1
    discovery_id: (filled in by the editor)
conditions:
  # Only act on a press from the last 30 seconds
  - condition: template
    value_template: >
      {{ trigger.payload_json is defined
         and trigger.payload_json.id is string
         and ((now().timestamp() * 1000) - (trigger.payload_json.ts | float(0))) | abs < 30000 }}
actions:
  # 1. Do the thing (change this to whatever you want)
  - action: cover.open_cover
    target:
      entity_id: cover.garage_door
  # 2. Tell the car it worked (keep this last)
  - action: mqtt.publish
    data:
      topic: "s660/cmd/ack/{{ trigger.payload_json.id }}"
      payload: '{"ok":true}'`
  const crumb = (...parts) => `<span class="crumb">${parts.map(p => `<b>${p}</b>`).join('<i>›</i>')}</span>`
  const block = (kind, title, text) =>
    `<div class="blk ${kind}"><div class="bh"><span>${title}</span><button type="button" class="cp" onclick="haCopy(this)">Copy</button></div><pre>${esc(text)}</pre></div>`
  const paste = text => block('cmd', 'Paste this into the terminal, then press Enter', text)
  const fileBlock = (name, text) => block('file', `What goes inside <code>${name}</code>`, text)
  const why = t => `<p class="why"><b>Why?</b> ${t}</p>`
  const note = (kind, t) => `<div class="note ${kind}">${t}</div>`
  const step = (n, title, body) => `<section class="step"><h3><span class="n">${n}</span>${title}</h3>${body}</section>`
  const haGuide = (c, configured) => `<details class="card guide"${configured ? '' : ' open'}><summary>Step-by-step setup</summary>
<p class="lead">This connects the car to your Home Assistant. Set aside about half an hour. Work from top to bottom: each step builds on the one before.</p>
<div class="plan"><b>The plan</b><ol>
<li>Give the car its own MQTT login</li><li>Lock that login down to the car's own topics</li><li>Pick how the car reaches home (Cloudflare or WireGuard)</li>
<li>Install the small S660 integration</li><li>Fill in this page</li><li>Check that it's talking</li><li>Choose what each shortcut runs</li><li>Try it in the car</li></ol></div>
${note('tip', `<b>Before you start</b>, make sure Home Assistant has:<ul>
<li>the <b>Mosquitto broker</b> app, installed and running. Find it in ${crumb('Settings', 'Apps', 'Install app')}. (Older versions call apps "add-ons".)</li>
<li>the <b>MQTT</b> integration. Once Mosquitto runs, Home Assistant offers it at the top of ${crumb('Settings', 'Devices &amp; services')}: select it and submit.</li>
<li>a terminal app, for example <b>Advanced SSH &amp; Web Terminal</b> (also in ${crumb('Settings', 'Apps', 'Install app')}). You'll paste two commands into it.</li></ul>`)}

${step(1, "Give the car its own MQTT login", `
${why('The car needs a user name and password to talk to the broker. It gets its own, so you can cut it off later without touching anything else.')}
<ol><li>Go to ${crumb('Settings', 'Apps', 'Mosquitto broker')} and open the <b>Configuration</b> tab.</li>
<li>In the <b>Options</b> card, under <b>Logins</b>, select <b>Add</b>. A small window opens:
<ul><li><b>username</b>: <code>s660</code></li><li><b>password</b>: something long and random. Keep it handy: you'll type it on this page in step 5.</li><li><b>password_pre_hashed</b>: leave it off.</li></ul>
Select <b>Add</b>.</li>
<li>Lower in the same card, open <b>Customize</b>. Switch <b>active</b> on, and leave <b>folder</b> as <code>mosquitto</code>. (This tells Mosquitto to read the rules you'll make in step 2.)</li>
<li>Select <b>Save</b> at the bottom of the Options card. Don't restart yet: step 2 finishes the job first.</li></ol>
${note('warn', `<b>Don't use a Home Assistant user for the car</b>, even though Mosquitto's own docs suggest one. A Home Assistant user can also sign in to Home Assistant and control every device in your house. The app login you just made can only talk MQTT. (The names <code>homeassistant</code> and <code>addons</code> are taken, too.)`)}`)}

${step(2, "Lock the login down to the car's own topics", `
${why(`Right now the <code>s660</code> login could read and send <i>any</i> MQTT message, including ones that switch lights or locks. An access list (ACL) limits it to the car's own topics. Then, if the car is ever stolen, the login is worth almost nothing.`)}
<ol><li>Open the terminal: ${crumb('Settings', 'Apps', 'Advanced SSH &amp; Web Terminal')} › <b>Open Web UI</b>.</li>
<li>Copy the whole block below, paste it into the terminal, and press <b>Enter</b>. It makes two small files in the <code>/share/mosquitto</code> folder. You don't need to type or edit anything.
${paste(HA_ACL_CMD)}</li>
<li>The terminal should answer with <i>Done</i> and list <code>acl.conf</code> and <code>accesscontrollist</code>.</li>
<li>Restart Mosquitto so it reads them: ${crumb('Settings', 'Apps', 'Mosquitto broker')} › <b>Info</b> tab › <b>Restart</b>.</li>
<li>Open its <b>Log</b> tab and check for red error lines.</li></ol>
${note('warn', `<b>Use other MQTT gadgets?</b> (Zigbee2MQTT, ESPHome, Frigate and so on.) Once this list exists, any login that isn't in it gets nothing. Add a block for each of their logins to <code>accesscontrollist</code>, for example <code>user zigbee2mqtt</code> and <code>topic readwrite #</code> on the next line. Then restart Mosquitto again. If you only have the car, ignore this.`)}
<details class="more"><summary>Rather make the files by hand? Here's what's in them</summary>
<p>Use the File editor or Samba share instead of the command above. Make the folder <code>mosquitto</code> inside <code>share</code>, and in it these two files:</p>
${fileBlock('/share/mosquitto/acl.conf', 'acl_file /share/mosquitto/accesscontrollist')}
${fileBlock('/share/mosquitto/accesscontrollist', HA_ACL)}
<p class="dim">The <code>addons</code> and <code>homeassistant</code> blocks must stay: Home Assistant itself uses those two logins.</p></details>`)}

${step(3, 'Pick how the car reaches home', `
${why('On the road the car is on the phone\'s tethering or some other Wi-Fi, not your home network. It needs a way back to the broker. Pick <b>one</b> option.')}
<div class="opts"><div class="opt"><h4>Option A · Cloudflare Tunnel</h4><p class="dim">Works on any connection, no VPN. Best if you already use Cloudflare.</p><ol>
<li>In the Cloudflare dashboard, go to <span class="crumb"><b>Protect &amp; connect</b><i>›</i><b>Networking</b><i>›</i><b>Tunnels</b></span> and select your Home Assistant tunnel.</li>
<li>Under <b>Routes</b>, select <b>Add route</b>, then <b>Published application</b>, and fill in:
<ul><li><b>Subdomain</b>: <code>mqtt</code>. With your domain this makes, for example, <code>mqtt.example.org</code>.</li>
<li><b>Service URL</b>: <code>http://core-mosquitto:1884</code> if the <b>Cloudflared</b> app runs in Home Assistant, otherwise <code>http://(Home Assistant's address):1884</code>. 1884 is the broker's WebSocket port.</li></ul>
Select <b>Add route</b>.</li>
<li>Make the car's key: go to <span class="crumb"><b>Zero Trust</b><i>›</i><b>Service Credentials</b></span> and select <b>Create Service Token</b> (upper right). Call it <code>s660-car</code>. <b>Copy the Client ID and Client Secret right away</b>: Cloudflare only shows the secret once. Note the expiry date too.</li>
<li>Let only that key in: go to <span class="crumb"><b>Zero Trust</b><i>›</i><b>Access controls</b><i>›</i><b>Applications</b></span> and select <b>Create new application</b>.
<ol type="a"><li>Select <b>Continue with Self-hosted and private</b>.</li>
<li>Enter <code>mqtt</code> as the subdomain and pick your domain. It must match the route you made above.</li>
<li>Under <b>Access policies</b>, select <b>Create new policy</b>:
<ul><li>On the left, select <b>Selector is</b> and choose <b>Service Token</b>.</li>
<li>Below that, pick the <code>s660-car</code> token.</li>
<li>Policy name: <code>S660 MQTT Connection</code>.</li>
<li>Action: <b>Service Auth</b>.</li></ul>
Select <b>Save policy</b>.</li>
<li>Select <b>Create</b> at the very bottom right.</li></ol>
${note('warn', 'Give the application <b>only this one policy</b>. An extra "Allow" policy (an e-mail login, for example) puts a login page in front of the broker, and the car can\'t get past a login page.')}</li>
<li>In step 5, choose <b>Through Cloudflare Tunnel</b> and use <code>wss://mqtt.example.org</code>.</li></ol></div>
<div class="opt"><h4>Option B · WireGuard</h4><p class="dim">No Cloudflare. The car goes through your own VPN.</p><ol>
<li>On this unit's <a href="/vpn">VPN</a> page, add your WireGuard profile and choose it. Its <code>AllowedIPs</code> must include Home Assistant's address, for example <code>192.168.1.0/24</code>.</li>
<li>By default the VPN only connects on the phone's tethering. To reach home from other Wi-Fi too, choose <b>On any connection (Wi-Fi too)</b>.</li>
<li>At home the car reaches the broker directly. On the <a href="/wifi">Wi-Fi</a> page you can mark your home network <b>Do not connect to VPN while on this network</b>.</li>
<li>In step 5, choose <b>Directly</b> and use <code>mqtt://(Home Assistant's address):1883</code>, for example <code>mqtt://192.168.1.10:1883</code>.</li></ol>
${note('tip', '<code>mqtt://</code> isn\'t encrypted on its own. That\'s fine inside WireGuard or on your home network. Don\'t point a plain <code>mqtt://</code> address across the open internet.')}</div></div>`)}

${step(4, 'Install the S660 integration', `
${why('This small integration does two jobs. It runs the automations or scripts you pick for the shortcuts (step 7). And when the car has no signal it saves what it measured, so this fills those gaps in Home Assistant\'s history once the car is back online.')}
<ol><li>In the same terminal as step 2, paste this and press <b>Enter</b>. It downloads the integration from <a href="${HA_REPO}">the project on GitHub</a> and puts it in Home Assistant's <code>custom_components</code> folder.
${paste(HA_INSTALL_CMD)}</li>
<li>It should finish with a list of files, including <code>__init__.py</code> and <code>manifest.json</code>.</li>
<li>Restart Home Assistant: ${crumb('Settings', 'Tools')} › <b>Restart</b>. In the pop-up, select <b>Restart Home Assistant</b>. Give it a minute.</li>
<li>Add it: ${crumb('Settings', 'Devices &amp; services')} › <b>Add integration</b> › search <b>S660 head unit</b> › add it. There's nothing to fill in.</li></ol>
<details class="more"><summary>Rather copy it by hand?</summary><p>Copy the folder <code>hardware/ha/custom_components/s660</code> from <a href="${HA_REPO}">the project</a> into <code>config/custom_components/</code> on Home Assistant (Samba share or File editor). Then restart and add it as above.</p></details>`)}

${step(5, 'Fill in this page', `
${why("Now the car gets the details from steps 1 and 3. Everything is saved on this unit, and the passwords never show on this page again.")}
<ol><li>Scroll down to the form under this guide.</li>
<li>Tick <b>Connect to Home Assistant</b>.</li>
<li>Choose your option from step 3. Fill in the <b>Address</b>, the user name <code>s660</code>, and the password from step 1.</li>
<li>Cloudflare only: the <b>Client ID</b>, <b>Client secret</b> and <b>Expires on</b> date. This page warns you a month before the token runs out.</li>
<li>Give the three shortcuts short names, like <i>Garage</i>. These are the names you'll see in the car. (What each one runs comes in step 7.)</li>
<li>Select <b>Save and connect</b>. Wait a few seconds and reload this page.</li></ol>`)}

${step(6, "Check that it's talking", `
${why('Better to find a typo now than in the car.')}
<ol><li>The box at the top of this page says <span class="ok">● connected</span>. If it shows an error instead, the message usually names the problem: a wrong password, or an address it can't reach.</li>
<li>In Home Assistant, ${crumb('Settings', 'Devices &amp; services', 'MQTT')}: a device called <b>S660</b> appears, with coolant, outside temperature, fuel, odometer and engine running. Values show up when the ignition is on.</li>
<li>After your next drive, ${crumb('Settings', 'Tools', 'Statistics')} lists <code>s660:</code> statistics, and this page says <i>Drive history: all sent</i>.</li></ol>`)}

${step(7, 'Choose what each shortcut runs', `
${why("Each shortcut in the car only tells Home Assistant <i>shortcut 1 was held</i>. You pick which automation or script that runs, right in Home Assistant. Reuse the ones you already have, whatever they're called.")}
<ol><li>Make sure the S660 integration from step 4 is installed (version 0.2 or later).</li>
<li>Go to ${crumb('Settings', 'Devices &amp; services', 'S660 head unit')} and select <b>Configure</b>.</li>
<li>For each shortcut, pick an automation or a script from the list (type to search by its name). Leave one empty if you don't need it yet.</li>
<li>Select <b>Submit</b>.</li>
<li>Reload this page. Under the form, each shortcut now shows <i>Runs in Home Assistant: (what you picked)</i>.</li></ol>
${note('tip', `<b>How it runs:</b><ul><li><b>An automation</b> runs like the <b>Run actions</b> button: its actions start straight away, and its own triggers and conditions are skipped. If it's turned off, the car shows <i>Home Assistant said no</i>.</li><li><b>A script</b> simply starts, like selecting <b>Run</b> on it.</li></ul>Either way, the 30-second check and the reply to the car are built in. The car shows <i>Sent</i> once it has started.`)}
<details class="more"><summary>Advanced: write a separate automation per shortcut instead</summary>
<p>Only if you want the extra control (your own conditions, say). For a shortcut you do this way, <b>leave its picker empty</b> in Configure, or both will run.</p>
<ol><li>${crumb('Settings', 'Automations &amp; scenes')} › <b>Create automation</b> › <b>Create new automation</b>.</li>
<li>Select <b>Add trigger</b>, type <code>device</code> in the search box, and pick <b>Device</b> (under Triggers).</li>
<li>On the right, set <b>Device</b> to <b>S660</b>. Then open <b>Trigger</b> and pick the one for your shortcut. Home Assistant uses its own names for them:
<table class="map"><tr><th>In the car</th><th>Pick this trigger</th></tr>
<tr><td>Shortcut 1</td><td><b>"First button" continuously pressed</b></td></tr>
<tr><td>Shortcut 2</td><td><b>"Second button" continuously pressed</b></td></tr>
<tr><td>Shortcut 3</td><td><b>"Third button" continuously pressed</b></td></tr></table>
<span class="dim">("Continuously pressed" is Home Assistant's way of saying the knob was held for 3 seconds.)</span></li>
<li>Open the <b>⋮</b> menu (top right) › <b>Edit in YAML</b>. Keep the <code>triggers:</code> part the editor wrote, and copy the rest from this example. Change the first action to whatever you want the shortcut to do.
${block('file', 'Example automation (YAML)', HA_AUTOMATION)}</li>
<li>Save. Then do the same for any other shortcut you want to handle this way.</li></ol>
${note('tip', `<b>Two parts must stay</b> in every shortcut automation:<ul><li><b>The 30-second check.</b> A press that arrives late (stuck in a dead zone, say) is ignored, so the garage never opens an hour after you drove off.</li><li><b>The reply to the car</b> (the last action). It's how the car knows it worked. Without it the car shows <i>HA didn't confirm</i>, even when the action ran.</li></ul>`)}</details>`)}

${step(8, 'Try it in the car', `
<ol><li>Start the engine. Have your phone with you, with <b>Personal Hotspot</b> on: the car checks for it over Bluetooth.</li>
<li><b>Hold Mode</b> to open the switcher, then turn the knob <b>anticlockwise</b> up into the shortcut row.</li>
<li><b>Push and hold</b> the knob on a shortcut for 3 seconds. The button fills from left to right. Let go early to cancel.</li>
<li><span class="ok">Sent ✓</span> means Home Assistant did it. <i>No connection · not sent</i> means nothing was sent, and nothing will be sent later either.</li>
<li>A lock on the shortcuts means the engine is off or the phone wasn't found. Push it and type your fixed PIN instead.</li></ol>`)}

${note('warn', `<b>If the car is ever stolen</b>
<ol><li>Mosquitto: change the <code>s660</code> password (${crumb('Settings', 'Apps', 'Mosquitto broker')} › Configuration), save, and restart the app. That kicks the car off at once.</li>
<li>Cloudflare users: revoke the <code>s660-car</code> service token as well.</li>
<li>That's it. The car never had a Home Assistant login, so nothing else needs changing.</li></ol>`)}
</details>`

  // ---- Home Assistant (s660-ha.js, BUILD_NOTES §48). Set up only here, never with the knob: the settings are long.
  // A fixed PIN is required first: it is the shortcuts' fallback unlock, and a single-use PIN is shown on the screen,
  // where anyone in the car could read it.
  const haPage = async (url, req) => {
    if (!homeAssistant) return page('Home Assistant', '<h1>Home Assistant</h1><p class="bad">Home Assistant is not installed on this unit (s660-ha.js, or its mqtt package: run npm ci in ~/carplay-kiosk).</p>')
    if (!pinIsFixed()) {
      return page(
        'Home Assistant',
        `${flash(url)}<h1>Home Assistant</h1>
<div class="card focus"><b>First, set a fixed PIN.</b><p>The shortcuts unlock by themselves only when the engine is running <b>and</b> your phone is here. When either is missing (a lost or flat phone), the fixed PIN unlocks them. The web interface uses the same PIN from now on.</p></div>
<form method="post" action="/ha/pin" class="card">
<label for="p1">New PIN <span class="dim">(6 digits)</span></label><input id="p1" name="pin" type="password" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autocomplete="new-password">
<label for="p2">The same PIN again</label><input id="p2" name="again" type="password" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autocomplete="new-password">
<p><button>Save PIN</button></p></form>`,
      )
    }
    const c = homeAssistant.mod.readConfig()
    const st = homeAssistant.service.status()
    const g = homeAssistant.gate.state()
    const cf = c.route === 'cloudflare'
    const days = cf && c.cfExpires ? Math.floor((Date.parse(`${c.cfExpires}T00:00:00Z`) - Date.now()) / 86400000) : null
    const expiry =
      days === null ? '' : days < 0 ? '<p class="bad">The Cloudflare service token has expired: the unit cannot reach Home Assistant. Make a new one.</p>' : days <= 30 ? `<p class="bad">The Cloudflare service token expires in ${days} day${days === 1 ? '' : 's'}. Make a new one before then.</p>` : ''
    const conn = !st.configured
      ? 'Not set up yet.'
      : st.connected
        ? '<span class="ok">● connected</span>'
        : `<span class="bad">not connected</span>${st.lastError ? `: ${esc(st.lastError)}` : ''} (it keeps trying every 10 s)`
    const yes = (v, t, f) => (v ? `<span class="ok">${t}</span>` : `<span class="dim">${f}</span>`)
    const phone = (await network()).bluetoothProfile
    const input = (id, label, value, extra = '') =>
      `<label for="${id}">${label}</label><input id="${id}" name="${id}"${/type=/.test(extra) ? '' : ' type="text"'} value="${esc(value)}" autocomplete="off" autocapitalize="off" ${extra}>`
    return page(
      'Home Assistant',
      `${flash(url)}<h1>Home Assistant</h1>
<div class="card focus">${conn}${expiry}
${st.configured && !cf && !st.encrypted ? '<p class="dim">The address is not encrypted (mqtt:// or ws://): use it only over WireGuard or on your home network.</p>' : ''}
${st.backfill ? `<p>Drive history: ${st.backfill.pendingHours ? `${st.backfill.pendingHours} hour${st.backfill.pendingHours === 1 ? '' : 's'} waiting to send` : 'all sent'}${st.backfill.lastError ? ` · <span class="bad">Home Assistant refused the last batch: ${esc(st.backfill.lastError)}</span>` : ''}</p>` : ''}
<p>Shortcuts: ${g.unlocked ? '<span class="ok">unlocked</span>' : 'locked'} · engine ${yes(g.engine, 'running', 'not running')} · phone ${yes(g.phone, 'here', 'not checked or not found')}${g.pinUnlocked ? ' · unlocked with the PIN' : ''}${g.pinBlocked ? ' · <span class="bad">PIN blocked after too many wrong tries (unlocks again with engine + phone)</span>' : ''}</p></div>
${haGuide(c, st.configured)}
<form method="post" action="/ha/save" class="card">
<label class="inline"><input type="checkbox" name="enabled" value="1"${c.enabled ? ' checked' : ''}> Connect to Home Assistant</label>
<h2>How the car reaches the broker</h2>
<label class="inline"><input type="radio" name="route" value="cloudflare"${cf ? ' checked' : ''} onchange="haRoute()"> Through Cloudflare Tunnel <span class="dim">(any connection, no VPN; step 4, way A)</span></label>
<label class="inline"><input type="radio" name="route" value="direct"${cf ? '' : ' checked'} onchange="haRoute()"> Directly: over WireGuard or on the home network <span class="dim">(step 4, way B)</span></label>
<h2>MQTT broker</h2>
${input('url', 'Address <span class="dim" id="urlhint"></span>', c.url, 'placeholder="wss://mqtt.example.org" pattern="(mqtts?|wss?)://.+"')}
${input('username', 'User name <span class="dim">(the broker user for the car, for example s660)</span>', c.username)}
${input('password', 'Password', c.password ? KEPT : '', 'type="password"')}
<div id="cfbox"${cf ? '' : ' hidden'}><h2>Cloudflare Access service token</h2>
${input('cfId', 'Client ID <span class="dim">(ends in .access)</span>', c.cfId)}
${input('cfSecret', 'Client secret', c.cfSecret ? KEPT : '', 'type="password"')}
${input('cfExpires', 'Expires on', c.cfExpires || '', 'type="date"')}</div>
<h2>Shortcuts</h2>
<p>Each shortcut has two parts: the <b>name on the button in the car</b> (set here), and the <b>automation or script it runs</b> (picked in Home Assistant, so the car itself can never choose what runs).</p>
<p class="dim">To pick them: ${crumb('Settings', 'Devices &amp; services', 'S660 head unit')} › <b>Configure</b> (see step 7 of the guide).</p>
${[0, 1, 2].map(i => {
  const r = st.runs ? st.runs[i] : undefined
  const runs = r === undefined
    ? '<span class="dim">Home Assistant hasn\'t said yet. It does once the S660 integration (step 4) is installed and the car is connected.</span>'
    : r === null
      ? '<span class="dim">Nothing picked in Home Assistant</span>'
      : `<b>${esc(r.name)}</b> <span class="dim">(${esc(r.entityId)})</span>`
  return `<div class="sc">${input(`label${i + 1}`, `Shortcut ${i + 1}: name in the car`, c.labels[i], `maxlength="24" placeholder="${['Garage', 'Porch light', 'Arriving home'][i]}"`)}<p class="runs">Runs in Home Assistant: ${runs}</p></div>`
}).join('')}
<label for="holdMs">Hold the knob for</label><select id="holdMs" name="holdMs">${(homeAssistant.mod.HOLD_CHOICES || [3000])
  .map(ms => `<option value="${ms}"${ms === c.holdMs ? ' selected' : ''}>${ms === 0 ? 'Instant' : `${ms / 1000} second${ms === 1000 ? '' : 's'}`}</option>`)
  .join('')}</select>
<p class="dim">How long you hold the knob on a shortcut before it runs. The button fills up while you hold; let go early and nothing happens. With <b>Instant</b>, one push runs it straight away, so a slip of the knob can open the garage.</p>
<p><button>Save and connect</button> <span class="dim">The password and secret are sent to the unit: save them over your home Wi-Fi, not a public network.</span></p></form>
<script>function haCopy(b){var t=b.closest('.blk').querySelector('pre').textContent,a=document.createElement('textarea'),ok=false;a.value=t;a.style.position='fixed';a.style.opacity='0';document.body.appendChild(a);a.select();try{ok=document.execCommand('copy')}catch(e){}a.remove();if(!ok&&navigator.clipboard)navigator.clipboard.writeText(t);b.textContent='Copied ✓';setTimeout(function(){b.textContent='Copy'},2000)}
function haRoute(){var cf=document.querySelector('input[name=route][value=cloudflare]').checked;document.getElementById('cfbox').hidden=!cf;var u=document.getElementById('url');u.placeholder=cf?'wss://mqtt.example.org':'mqtt://192.168.1.10:1883';document.getElementById('urlhint').textContent=cf?'(wss://, your Cloudflare hostname)':'(mqtt://, mqtts://, ws:// or wss://, Home Assistant’s address)'}haRoute()</script>
<h2>Your phone</h2>
<p>${phone ? `The phone that counts is the one set up for Bluetooth tethering: <b>${esc(phone)}</b>.` : '<span class="bad">No phone is set up for Bluetooth tethering, so the shortcuts unlock only with the PIN.</span>'} Opening the switcher checks for it over Bluetooth (it needs Personal Hotspot on).</p>`,
    )
  }

  // ---- WireGuard (NetworkManager profiles; s660-netrules.js brings the chosen one up and down)
  const VPN_WHEN_LABELS = { tether: "Only through the phone's Bluetooth tethering (on a drive)", always: 'On any connection (Wi-Fi too)' }
  const vpnPage = async url => {
    if (!netRules) return page('VPN', '<h1>VPN</h1><p class="bad">The network rules are not installed on this unit (s660-netrules.js).</p>')
    const profiles = await netRules.service.wireguardProfiles()
    const { vpn } = netRules.readRules()
    const st = netRules.service.status().vpn
    const hidden = (name, v) => `<input type="hidden" name="${name}" value="${esc(v)}">`
    const details = await Promise.all(
      profiles.map(p => run('nmcli', ['-t', '-f', 'ipv4.addresses,ipv4.dns', 'con', 'show', 'id', p.name]).then(r => nmRows(r.out))),
    )
    const confs = await Promise.all(profiles.map(p => readKeyfile(p.name)))
    const rows = profiles
      .map((p, i) => {
        const chosen = vpn.active === p.name
        const field = key => (details[i].find(([k]) => k === key) || [])[1] || '--'
        const tag = p.up ? '<span class="tag ok">● connected</span>' : chosen ? '<span class="tag">chosen · waiting for its connection</span>' : ''
        return `<li class="net"><div class="top"><b>${esc(p.name)}</b>${tag}</div><span class="dim">Address ${esc(field('ipv4.addresses'))} · DNS ${esc(field('ipv4.dns'))}</span><div class="acts">
${chosen ? '' : `<form data-ajax method="post" action="/vpn/use">${hidden('name', p.name)}<button>Use this one</button></form>`}
<button type="button" onclick="var e=this.closest('li').querySelector('.vedit');e.hidden=!e.hidden;this.classList.toggle('on',!e.hidden)">Edit</button>
<form data-ajax data-confirm="Delete ${esc(p.name)}? Its keys are deleted with it." method="post" action="/vpn/delete">${hidden('name', p.name)}<button class="danger">Delete</button></form></div>
<div class="vedit" hidden><form data-ajax method="post" action="/vpn/edit">${hidden('name', p.name)}<p class="dim">The keys are not shown: leave ${KEPT} to keep them, or paste new ones.</p>
<textarea name="conf" rows="12" required spellcheck="false" autocomplete="off" style="width:100%;font:14px ui-monospace,monospace;padding:8px;background:var(--bg);color:var(--fg);border:2px solid var(--line);border-radius:6px">${esc(confs[i] === null ? '' : keyfileToConf(confs[i]))}</textarea>
<p><button>Save changes</button></p></form></div></li>`
      })
      .join('')
    const headline = !vpn.active
      ? 'No VPN chosen.'
      : `<b>${esc(vpn.active)}</b> · ${st.up ? '<span class="ok">connected</span>' : st.wanted ? (st.error ? `<span class="bad">could not connect: ${esc(st.error)}</span> (tries again every minute)` : 'connecting…') : 'not connected (waiting for its connection)'}`
    return page(
      'VPN',
      `${flash(url)}<h1>VPN (WireGuard)</h1>
<div class="card focus">${headline}
${vpn.active ? `<form data-ajax method="post" action="/vpn/use">${hidden('name', '')}<p><button>Don't use a VPN</button></p></form>` : ''}</div>
<h2>Connect when</h2>
<form data-ajax method="post" action="/vpn/when">${netRules.VPN_WHEN.map(w => `<label class="inline"><input type="radio" name="when" value="${w}"${vpn.when === w ? ' checked' : ''} onchange="this.form.requestSubmit()"> ${esc(VPN_WHEN_LABELS[w])}</label>`).join('')}</form>
<h2>Profiles</h2>
<p class="dim">One at a time. The chosen one connects by itself when its connection is up and disconnects when it is not.</p>
<ul class="nets">${rows || '<li class="net">None yet. Add one below.</li>'}</ul>
<h2>Add a profile</h2>
<form data-ajax method="post" action="/vpn/add" class="card">
<label for="vname">Name <span class="dim">(letters, digits, - and _; up to 12)</span></label><input id="vname" name="name" type="text" maxlength="12" pattern="[A-Za-z0-9_-]{1,12}" required autocomplete="off" autocapitalize="off" placeholder="home">
<label for="conffile">WireGuard .conf file <span class="dim">(optional: fills in the box below)</span></label><input id="conffile" type="file" accept=".conf,text/plain" onchange="s660LoadConf(this)">
<label for="conf">WireGuard configuration <span class="dim">(or paste the whole .conf: [Interface] and [Peer])</span></label>
<textarea id="conf" name="conf" rows="12" required spellcheck="false" autocomplete="off" style="width:100%;font:14px ui-monospace,monospace;padding:8px;background:var(--bg);color:var(--fg);border:2px solid var(--line);border-radius:6px"></textarea>
<p><button>Save profile</button> <span class="dim">It contains your private key: add it over your home Wi-Fi, not a public network.</span></p></form>
<p class="dim">To reach only your home network, set the peer's AllowedIPs to its subnet (for example 192.168.1.0/24). 0.0.0.0/0 sends all of the unit's traffic home.</p>`,
    )
  }

  // A pasted wg-quick file, imported by NetworkManager. The profile is named wg-<name> (also its interface name).
  const confProblem = conf => {
    if (!/^\s*\[Interface\]/im.test(conf) || !/^\s*PrivateKey\s*=/im.test(conf) || !/^\s*\[Peer\]/im.test(conf) || !/^\s*Endpoint\s*=/im.test(conf))
      return 'That does not look like a WireGuard configuration: it needs [Interface] with a PrivateKey, and a [Peer] with an Endpoint.'
    if (/^\s*(PreUp|PostUp|PreDown|PostDown|SaveConfig)\s*=/im.test(conf)) return 'Remove the PreUp / PostUp / PreDown / PostDown / SaveConfig lines: they are wg-quick scripts and are not used.'
    return null
  }
  const importVpn = async (name, conf) => {
    if (!/^[A-Za-z0-9_-]{1,12}$/.test(name)) return 'A name is 1 to 12 letters, digits, - or _.'
    const bad = confProblem(conf)
    if (bad) return bad
    const id = `wg-${name}`
    const existing = nmRows((await run('nmcli', ['-t', '-f', 'NAME', 'con', 'show'])).out).map(r => r[0])
    if (existing.includes(id)) return `A profile named ${id} already exists. Delete it first.`
    return nmImport(id, conf)
  }
  // NetworkManager names the profile (and its interface) after the file; it is left off and down.
  const nmImport = async (id, conf) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's660-wg-'))
    const file = path.join(dir, `${id}.conf`)
    try {
      fs.writeFileSync(file, conf.replace(/\r\n/g, '\n'), { mode: 0o600 })
      const r = await run('sudo', ['-n', 'nmcli', 'con', 'import', 'type', 'wireguard', 'file', file], 15000)
      if (!r.ok) return `NetworkManager refused it: ${r.err.split('\n').pop()}`
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    // s660-netrules.js decides when it runs, never NetworkManager on its own.
    await run('sudo', ['-n', 'nmcli', 'con', 'mod', 'id', id, 'connection.autoconnect', 'no'])
    await run('sudo', ['-n', 'nmcli', 'con', 'down', 'id', id]) // import starts it
    return null
  }

  // An existing profile's keyfile (root-only, so read with sudo), or null.
  const readKeyfile = async id => {
    const row = nmRows((await run('nmcli', ['-t', '-f', 'NAME,TYPE,FILENAME', 'con', 'show'])).out).find(([n, t]) => n === id && t === 'wireguard')
    if (!row || !row[2]) return null
    const r = await run('sudo', ['-n', 'cat', row.slice(2).join(':')])
    return r.ok ? r.out : null
  }
  // Edit = replace, without a moment where neither exists: the new one is imported under a temporary name (which
  // also proves NetworkManager accepts it), then the old one is deleted and the new one takes its name.
  const replaceVpn = async (id, conf) => {
    const keyfile = await readKeyfile(id)
    if (keyfile === null) return 'No such profile.'
    const full = restoreKept(conf, keyfile)
    if (typeof full !== 'string') return full.error
    const bad = confProblem(full)
    if (bad) return bad
    const tmp = `wg-tmp${crypto.randomBytes(3).toString('hex')}`
    const err = await nmImport(tmp, full)
    if (err) return err
    const del = await run('sudo', ['-n', 'nmcli', 'con', 'delete', 'id', id], 15000)
    if (!del.ok) {
      await run('sudo', ['-n', 'nmcli', 'con', 'delete', 'id', tmp], 15000)
      return `The old profile could not be replaced: ${del.err.split('\n').pop()}`
    }
    const mod = await run('sudo', ['-n', 'nmcli', 'con', 'mod', 'id', tmp, 'connection.id', id, 'connection.interface-name', id], 15000)
    if (!mod.ok) return `Saved as ${tmp}, but it could not be renamed to ${id}: ${mod.err.split('\n').pop()}`
    return null
  }

  const LOG_UNITS = { carplay: 'carplay.service', network: 'NetworkManager.service', bluetooth: 'bluetooth.service' }
  const logsPage = async url => {
    const which = LOG_UNITS[url.searchParams.get('unit')] ? url.searchParams.get('unit') : 'carplay'
    const out = await run('journalctl', ['-u', LOG_UNITS[which], '-n', '300', '--no-pager', '-o', 'short-iso'])
    // sudo used to log whole nmcli command lines, Wi-Fi passwords included (sudoers-s660-nmcli stops that). Never show one.
    if (out.ok) out.out = out.out.replace(/(wifi-sec\.psk\s+)\S+/g, '$1********').replace(/(psk[=:]\s*)\S+/gi, '$1********')
    const tabs = Object.keys(LOG_UNITS).map(k => (k === which ? `<b>${k}</b>` : `<a href="/logs?unit=${k}">${k}</a>`)).join(' · ')
    // The box opens scrolled to the end: the newest lines are the ones wanted.
    return page(
      'Logs',
      `<h1>Logs</h1><p>${tabs}</p><pre id="log">${esc(out.ok ? out.out : out.err || 'no output')}</pre><script>var l=document.getElementById('log');l.scrollTop=l.scrollHeight</script>`,
      { fill: true },
    )
  }

  const DIAG = [
    ['Kernel', 'uname', ['-r']],
    ['Uptime', 'uptime', ['-p']],
    ['Throttling (vcgencmd)', 'vcgencmd', ['get_throttled']],
    ['SoC temperature', 'vcgencmd', ['measure_temp']],
    ['USB devices', 'lsusb', []],
    ['Network devices', 'nmcli', ['-t', '-f', 'DEVICE,TYPE,STATE,CONNECTION', 'dev']],
    ['Bluetooth: paired devices', 'bluetoothctl', ['devices', 'Paired']],
    ['Disk', 'df', ['-h', '/', '/persist']],
    ['Mounts', 'sh', ['-c', 'mount | grep -E " / | /persist "']],
  ]
  const diagPage = async () => {
    const results = await Promise.all(DIAG.map(([, cmd, args]) => run(cmd, args)))
    return page('Diagnostics', `<h1>Diagnostics</h1>${DIAG.map(([label], i) => `<h2>${esc(label)}</h2><pre>${esc(results[i].out || results[i].err || '(no output)')}</pre>`).join('')}`)
  }

  const powerPage = url =>
    page(
      'Power',
      `${flash(url)}<h1>Power</h1>
<form method="post" action="/power" onsubmit="return confirm('Restart CarPlay now? The screen goes blank for about 10 seconds.')"><input type="hidden" name="action" value="restart-kiosk"><p><button>Restart CarPlay</button></p></form>
<form method="post" action="/power" onsubmit="return confirm('Reboot the whole unit?')"><input type="hidden" name="action" value="reboot"><p><button class="danger">Reboot</button></p></form>
<form method="post" action="/power" onsubmit="return confirm('Shut the unit down? You will have to switch the ignition off and on to start it again.')"><input type="hidden" name="action" value="shutdown"><p><button class="danger">Shut down</button></p></form>
<p class="dim">Restarting ends this web session.</p>`,
    )

  const POWER = {
    'restart-kiosk': ['systemctl', 'restart', 'carplay.service'],
    reboot: ['systemctl', 'reboot'],
    shutdown: ['systemctl', 'poweroff'],
  }

  // ---- routing
  const route = async (req, res) => {
    const url = new URL(req.url || '/', 'http://x')
    const path = url.pathname
    const post = req.method === 'POST'
    if (post) {
      // SameSite=Strict already keeps other sites from posting with the cookie; this also refuses a cross-origin POST outright.
      const origin = req.headers.origin
      if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, page('Refused', '<h1>Refused</h1>', { nav: false }))
    }

    if (path === '/login') {
      if (!post) return send(res, 200, loginPage())
      const form = await readForm(req)
      if (Date.now() < lockedUntil) return send(res, 429, loginPage('<p class="bad">Too many wrong PINs. Wait a minute.</p>'))
      if (pinMatches(form.get('pin') || '')) {
        badPins = 0
        lockouts = 0
        if (!server) return // switched off while this request was in flight
        const token = crypto.randomBytes(24).toString('hex')
        sessions.set(token, { seen: Date.now(), ip: clientIp(req) })
        if (!pinIsFixed()) pin = newPin() // single use: a PIN seen on the network is worthless once it has been used
        lastActivity = Date.now()
        return redirect(res, '/', null, { 'Set-Cookie': `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${IDLE_MS / 1000}` })
      }
      if (++badPins >= MAX_BAD_PINS) {
        badPins = 0
        lockedUntil = Date.now() + LOCKOUT_MS
        if (++lockouts >= MAX_LOCKOUTS) {
          autoBlocked = true // too many guesses: off, and auto-on too, until someone at the unit turns it on again
          stop()
        }
      }
      return send(res, 401, loginPage('<p class="bad">Wrong PIN.</p>'))
    }

    if (!loggedIn(req)) return redirect(res, '/login')

    if (path === '/logout') {
      sessions.delete(cookieToken(req))
      return redirect(res, '/login', null, { 'Set-Cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` })
    }
    if (path === '/' && !post) return send(res, 200, await statusPage(url))
    if (path === '/vehicle' && !post) return send(res, 200, vehiclePage())
    if (path === '/vehicle.json' && !post) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      return res.end(JSON.stringify(vehicleData ? vehicleData() : { live: false }))
    }
    if (path === '/drives' && !post) return send(res, 200, drivesPage(url))
    if (path.startsWith('/drives/') && !post) {
      const html = drivePage(path.slice('/drives/'.length))
      return html ? send(res, 200, html) : send(res, 404, page('Not found', '<h1>No such drive</h1><p><a href="/drives">All drives</a></p>'))
    }
    if (path === '/settings') {
      if (!post) return send(res, 200, settingsPage(url))
      const form = await readForm(req)
      const patch = {}
      for (const k of Object.keys(SETTINGS)) if (form.has(k)) patch[k] = JSON.parse(form.get(k))
      try {
        writeSettings(patch)
      } catch (err) {
        return redirect(res, '/settings', 'Not saved: that value is not allowed.')
      }
      return redirect(res, '/settings', 'Saved.')
    }
    if (path === '/wifi' && !post) return send(res, 200, await wifiPage(url))
    if (path === '/wifi/rescan' && post) {
      await run('sudo', ['-n', 'nmcli', 'dev', 'wifi', 'rescan'])
      return redirect(res, '/wifi')
    }
    if (path === '/wifi/add' && post) {
      const f = await readForm(req)
      const ssid = f.get('ssid') || ''
      const psk = f.get('psk') || ''
      if (!ssid || Buffer.byteLength(ssid) > 32 || ssid.startsWith('-') || /[\r\n\0]/.test(ssid)) return redirect(res, '/wifi', 'That network name is not valid.')
      if (psk && (psk.length < 8 || psk.length > 63 || /[\r\n\0]/.test(psk))) return redirect(res, '/wifi', 'A WPA password is 8 to 63 characters.')
      const saved = await savedWifi()
      const allNames = nmRows((await run('nmcli', ['-t', '-f', 'NAME', 'con', 'show'])).out).map(r => r[0])
      if (allNames.includes(ssid)) return redirect(res, '/wifi', 'A saved connection already has that name. Use Change password on it, or delete it first.')
      const args = ['-n', 'nmcli', 'con', 'add', 'type', 'wifi', 'con-name', ssid, 'ifname', 'wlan0', 'ssid', ssid, 'connection.autoconnect', 'yes', 'connection.autoconnect-priority', '1']
      if (f.get('hidden') === '1') args.push('802-11-wireless.hidden', 'yes')
      if (psk) args.push('wifi-sec.key-mgmt', 'wpa-psk', 'wifi-sec.psk', psk)
      const r = await run('sudo', args)
      if (!r.ok) return redirect(res, '/wifi', 'Could not save that network.')
      const names = saved.map(c => c.name)
      await applyOrder(f.get('place') === 'first' ? [ssid, ...names] : [...names, ssid])
      return redirect(res, '/wifi', `Saved "${ssid}" as your ${f.get('place') === 'first' ? 'first' : 'last'} choice.`)
    }
    if (path === '/wifi/move' && post) {
      const f = await readForm(req)
      const names = (await savedWifi()).map(c => c.name)
      const i = names.indexOf(f.get('name') || '')
      const j = f.get('dir') === 'up' ? i - 1 : f.get('dir') === 'down' ? i + 1 : -1
      if (i < 0 || j < 0 || j >= names.length) return redirect(res, '/wifi', 'Nothing changed.')
      ;[names[i], names[j]] = [names[j], names[i]]
      await applyOrder(names)
      return redirect(res, '/wifi', `"${names[j]}" is now your ${ordinal(j + 1)} choice.`)
    }
    if (path === '/wifi/password' && post) {
      const f = await readForm(req)
      const name = f.get('name') || ''
      const psk = f.get('psk') || ''
      if (!(await savedWifi()).some(c => c.name === name)) return redirect(res, '/wifi', 'No such saved network.')
      if (psk.length < 8 || psk.length > 63 || /[\r\n\0]/.test(psk)) return redirect(res, '/wifi', 'A WPA password is 8 to 63 characters.')
      const r = await run('sudo', ['-n', 'nmcli', 'con', 'mod', 'id', name, 'wifi-sec.key-mgmt', 'wpa-psk', 'wifi-sec.psk', psk])
      return redirect(res, '/wifi', r.ok ? `Password saved for "${name}".` : 'Could not save that password.')
    }
    if (path === '/wifi/connect' && post) {
      const name = (await readForm(req)).get('name') || ''
      if (!(await savedWifi()).some(c => c.name === name)) return redirect(res, '/wifi', 'No such saved network.')
      // Switching networks cuts this very connection when it runs over Wi-Fi, so do it just after replying.
      setTimeout(() => execFile('sudo', ['-n', 'nmcli', 'con', 'up', 'id', name], { timeout: 45000 }, () => {}), 600)
      return redirect(res, '/wifi', `Connecting to "${name}"… if this page stops answering, reconnect to that network and reload.`)
    }
    if (path === '/wifi/rules' && post) {
      if (!netRules) return redirect(res, '/wifi', 'The network rules are not installed on this unit.')
      const f = await readForm(req)
      const name = f.get('name') || ''
      if (!(await savedWifi()).some(c => c.name === name)) return redirect(res, '/wifi', 'No such saved network.')
      const rules = netRules.readRules()
      const rule = Object.fromEntries(Object.keys(WIFI_RULE_LABELS).map(k => [k, f.get(k) === '1']))
      if (Object.values(rule).some(Boolean)) rules.wifi[name] = rule
      else delete rules.wifi[name]
      netRules.writeRules(rules)
      netRules.service.poke()
      return redirect(res, '/wifi', 'Saved.') // the boxes themselves show what is on
    }
    if (path === '/wifi/delete' && post) {
      const name = (await readForm(req)).get('name') || ''
      if (!(await savedWifi()).some(c => c.name === name)) return redirect(res, '/wifi', 'No such saved network.')
      if ((await activeNames()).includes(name)) return redirect(res, '/wifi', 'You are connected through that network, so it is not deleted.')
      const r = await run('sudo', ['-n', 'nmcli', 'con', 'delete', 'id', name])
      if (r.ok && netRules) {
        const rules = netRules.readRules()
        delete rules.wifi[name]
        netRules.writeRules(rules)
      }
      if (r.ok) await applyOrder((await savedWifi()).map(c => c.name))
      return redirect(res, '/wifi', r.ok ? `Deleted "${name}".` : 'Could not delete that network.')
    }
    if (path === '/vpn' && !post) return send(res, 200, await vpnPage(url))
    if (path.startsWith('/vpn/') && post && !netRules) return redirect(res, '/vpn', 'The network rules are not installed on this unit.')
    if (path === '/vpn/add' && post) {
      const f = await readForm(req, 16384)
      const id = `wg-${(f.get('name') || '').trim()}`
      const err = await importVpn((f.get('name') || '').trim(), f.get('conf') || '')
      if (err) return redirect(res, '/vpn', err)
      // The only profile there is becomes the chosen one. With others already there, the choice is left alone
      // (none chosen may mean "Don't use a VPN" on purpose).
      const profiles = await netRules.service.wireguardProfiles()
      const first = profiles.length === 1 && profiles[0].name === id
      if (first) {
        const rules = netRules.readRules()
        rules.vpn.active = id
        netRules.writeRules(rules)
      }
      netRules.service.poke()
      return redirect(res, '/vpn', first ? `Saved ${id}. It is your only profile, so it is the VPN now.` : `Saved ${id}. Press "Use this one" to choose it.`)
    }
    if (path === '/vpn/edit' && post) {
      const f = await readForm(req, 16384)
      const name = f.get('name') || ''
      const err = await replaceVpn(name, f.get('conf') || '')
      if (err) return redirect(res, '/vpn', err)
      netRules.service.poke() // if it is the chosen one and wanted, it comes back up with the new settings
      return redirect(res, '/vpn', `Saved the changes to ${name}.`)
    }
    if (path === '/vpn/use' && post) {
      const name = (await readForm(req)).get('name') || ''
      if (name && !(await netRules.service.wireguardProfiles()).some(p => p.name === name)) return redirect(res, '/vpn', 'No such profile.')
      const rules = netRules.readRules()
      rules.vpn.active = name || null
      netRules.writeRules(rules)
      netRules.service.poke()
      return redirect(res, '/vpn', name ? `${name} is the VPN now.` : 'No VPN is used now.')
    }
    if (path === '/vpn/when' && post) {
      const when = (await readForm(req)).get('when')
      if (!netRules.VPN_WHEN.includes(when)) return redirect(res, '/vpn', 'Nothing changed.')
      const rules = netRules.readRules()
      rules.vpn.when = when
      netRules.writeRules(rules)
      netRules.service.poke()
      return redirect(res, '/vpn', `The VPN connects: ${VPN_WHEN_LABELS[when].toLowerCase()}.`)
    }
    if (path === '/vpn/delete' && post) {
      const name = (await readForm(req)).get('name') || ''
      if (!(await netRules.service.wireguardProfiles()).some(p => p.name === name)) return redirect(res, '/vpn', 'No such profile.')
      const rules = netRules.readRules()
      if (rules.vpn.active === name) {
        rules.vpn.active = null
        netRules.writeRules(rules)
      }
      const r = await run('sudo', ['-n', 'nmcli', 'con', 'delete', 'id', name])
      return redirect(res, '/vpn', r.ok ? `Deleted ${name}.` : 'Could not delete that profile.')
    }
    if (path === '/ha' && !post) return send(res, 200, await haPage(url, req))
    if (path.startsWith('/ha/') && post && !homeAssistant) return redirect(res, '/ha', 'Home Assistant is not installed on this unit.')
    if (path === '/ha/pin' && post) {
      const f = await readForm(req)
      if (pinIsFixed()) return redirect(res, '/ha', 'A fixed PIN is already set. Change it on the unit (Settings > Options) or with s660-web pin.')
      const pinNew = f.get('pin') || ''
      if (!PIN_RE.test(pinNew)) return redirect(res, '/ha', 'A PIN is 6 digits.')
      if (pinNew !== f.get('again')) return redirect(res, '/ha', 'The two PINs did not match.')
      setFixedPin(pinNew)
      // Everyone else logs in again with the new PIN; this session stays.
      const mine = cookieToken(req)
      for (const t of [...sessions.keys()]) if (t !== mine) sessions.delete(t)
      return redirect(res, '/ha', 'PIN saved. Use it to log in to the web interface from now on.')
    }
    if (path === '/ha/save' && post) {
      if (!pinIsFixed()) return redirect(res, '/ha', 'Set a fixed PIN first.')
      const f = await readForm(req, 8192)
      const cfExpires = f.get('cfExpires') || null
      if (cfExpires && !/^\d{4}-\d\d-\d\d$/.test(cfExpires)) return redirect(res, '/ha', 'The expiry date is not a date.')
      try {
        homeAssistant.mod.writeConfig({
          enabled: f.get('enabled') === '1',
          url: (f.get('url') || '').trim(),
          username: (f.get('username') || '').trim(),
          password: f.get('password') === KEPT ? undefined : f.get('password') || undefined,
          route: f.get('route') === 'direct' ? 'direct' : 'cloudflare',
          cfId: (f.get('cfId') || '').trim(),
          cfSecret: f.get('cfSecret') === KEPT ? undefined : f.get('cfSecret') || undefined,
          cfExpires,
          labels: [1, 2, 3].map(i => f.get(`label${i}`) || ''),
          holdMs: f.get('holdMs'), // the select's digits; s660-ha.js checks them against HOLD_CHOICES
        })
      } catch (err) {
        return redirect(res, '/ha', String(err.message || err))
      }
      homeAssistant.service.reload()
      return redirect(res, '/ha', 'Saved. Connecting… reload this page in a few seconds to see if it worked.')
    }
    if (path === '/logs' && !post) return send(res, 200, await logsPage(url))
    if (path === '/diag' && !post) return send(res, 200, await diagPage())
    if (path === '/power') {
      if (!post) return send(res, 200, powerPage(url))
      const cmd = POWER[(await readForm(req)).get('action')]
      if (!cmd) return redirect(res, '/power', 'Unknown action.')
      send(res, 200, page('Working', '<h1>Done</h1><p>The unit is carrying that out now. This page will stop answering.</p>'))
      setTimeout(() => execFile('sudo', ['-n', ...cmd], { timeout: 10000 }, () => {}), 500)
      return
    }
    send(res, 404, page('Not found', '<h1>Not found</h1>'))
  }

  // The knob's "change PIN" (s660-api.js /api/webadmin/pin). Changing a fixed PIN needs the current one.
  const checkPin = given => fixedPinMatches(given)
  const changePin = (current, next) => {
    if (pinIsFixed() && !fixedPinMatches(current)) throw new Error('wrong PIN')
    setFixedPin(next)
    sessions.clear() // everyone logs in again with the new one
  }

  const setNetRules = n => {
    netRules = n
  }
  // { mod: require('./s660-ha'), service: createHomeAssistant(), gate: createGate() }, from s660-api.js
  const setHomeAssistant = h => {
    homeAssistant = h
  }

  return { status, enable, disable, toggle, setAuto, checkPin, changePin, setNetRules, setHomeAssistant }
}

module.exports = { accentCss, createWebAdmin, PORT, pinIsFixed, keyfileToConf, restoreKept, KEPT }

// `node web-admin.js set-pin` (the PIN on stdin) and `node web-admin.js clear-pin`: s660-web pin, over SSH, for a
// forgotten PIN. Being logged in to the unit is the proof here, as the screen is for the knob.
if (require.main === module) {
  const cmd = process.argv[2]
  if (cmd === 'clear-pin') {
    // Home Assistant needs the fixed PIN (its shortcuts' fallback unlock): refuse rather than quietly weaken it.
    let haOn = false
    try {
      haOn = require('./s660-ha').readConfig().enabled
    } catch {}
    if (haOn) {
      console.error('Home Assistant is set up, and it needs a fixed PIN. Set a new one with: s660-web pin')
      console.error('(To go back to a single-use PIN, first untick "Connect to Home Assistant" on the web page.)')
      process.exit(1)
    }
    clearFixedPin()
    console.log('Fixed PIN removed: the web interface is back to a single-use PIN shown on the screen.')
  } else if (cmd === 'set-pin') {
    let input = ''
    process.stdin.on('data', c => (input += c))
    process.stdin.on('end', () => {
      try {
        setFixedPin(input.trim())
        console.log(`PIN saved (${PIN_FILE}).`)
      } catch (err) {
        console.error(err.message)
        process.exit(1)
      }
    })
  } else {
    console.error('usage: node web-admin.js set-pin < pin | clear-pin')
    process.exit(2)
  }
}
