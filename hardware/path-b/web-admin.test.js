// node --test hardware/path-b/web-admin.test.js
const test = require('node:test')
const assert = require('node:assert')
const { keyfileToConf, restoreKept, KEPT } = require('./web-admin')

// The shape NetworkManager 1.52 writes for an imported wg-quick file (keys made up).
const KEYFILE = `[connection]
id=wg-home
type=wireguard
interface-name=wg-home

[wireguard]
private-key=PRIVATEKEY=
listen-port=51820

[wireguard-peer.PEERPUB=]
endpoint=vpn.example.net:51820
preshared-key=PSK=
preshared-key-flags=0
allowed-ips=192.168.1.0/24;fd00::/64;
persistent-keepalive=25

[ipv4]
address1=10.6.0.2/32
dns=192.168.1.1;
method=manual

[ipv6]
address1=fd00:6::2/128
method=manual
`

test('a profile is shown as a .conf without its secret keys', () => {
  const conf = keyfileToConf(KEYFILE)
  assert.ok(!conf.includes('PRIVATEKEY') && !conf.includes('PSK='), 'no secret key on the page')
  assert.strictEqual(
    conf,
    `[Interface]
PrivateKey = ${KEPT}
Address = 10.6.0.2/32, fd00:6::2/128
DNS = 192.168.1.1
ListenPort = 51820

[Peer]
PublicKey = PEERPUB=
PresharedKey = ${KEPT}
Endpoint = vpn.example.net:51820
AllowedIPs = 192.168.1.0/24, fd00::/64
PersistentKeepalive = 25
`,
  )
})

test('saving puts the kept keys back, and keeps new ones as typed', () => {
  const edited = keyfileToConf(KEYFILE).replace('192.168.1.0/24, fd00::/64', '192.168.1.0/24')
  const full = restoreKept(edited, KEYFILE)
  assert.match(full, /^PrivateKey = PRIVATEKEY=$/m)
  assert.match(full, /^PresharedKey = PSK=$/m)
  assert.match(full, /^AllowedIPs = 192\.168\.1\.0\/24$/m)
  const newKey = restoreKept(edited.replace(`PrivateKey = ${KEPT}`, 'PrivateKey = NEWKEY='), KEYFILE)
  assert.match(newKey, /^PrivateKey = NEWKEY=$/m)
})

test('a kept preshared key for a peer that is not in the profile is refused', () => {
  const swapped = keyfileToConf(KEYFILE).replace('PublicKey = PEERPUB=', 'PublicKey = OTHERPEER=')
  assert.ok(restoreKept(swapped, KEYFILE).error)
})
