// node --test hardware/path-b/s660-netrules.test.js
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { holdStep, vpnWanted, HOLD_AFTER_MS } = require('./s660-netrules')

const idle = { since: null, active: false, network: null }

test('hold: handbrake on at a marked network stops CarPlay after the delay', () => {
  const on = { wifiName: 'Home', stopCarplay: true, handbrake: true }
  const a = holdStep(idle, { ...on, now: 1000 })
  assert.deepStrictEqual(a, { since: 1000, active: false, network: 'Home' })
  const b = holdStep(a, { ...on, now: 1000 + HOLD_AFTER_MS })
  assert.strictEqual(b.active, true)
})

test('hold: releasing the handbrake ends it at once', () => {
  const held = { since: 0, active: true, network: 'Home' }
  assert.deepStrictEqual(holdStep(held, { wifiName: 'Home', stopCarplay: true, handbrake: false, now: 9000 }), idle)
})

test('hold: never without the rule, the network or CAN data', () => {
  const now = 60000
  const held = { since: 0, active: true, network: 'Home' }
  assert.strictEqual(holdStep(held, { wifiName: 'Home', stopCarplay: false, handbrake: true, now }).active, false)
  assert.strictEqual(holdStep(held, { wifiName: null, stopCarplay: true, handbrake: true, now }).active, false)
  assert.strictEqual(holdStep(held, { wifiName: 'Home', stopCarplay: true, handbrake: null, now }).active, false)
})

test('vpn: up only on the phone tethering unless asked for always', () => {
  const vpn = { active: 'wg-home', when: 'tether' }
  assert.strictEqual(vpnWanted(vpn, { tether: true, wifi: false, ethernet: false }), true)
  assert.strictEqual(vpnWanted(vpn, { tether: false, wifi: true, ethernet: false }), false)
  assert.strictEqual(vpnWanted({ ...vpn, when: 'always' }, { tether: false, wifi: true, ethernet: false }), true)
  assert.strictEqual(vpnWanted({ ...vpn, when: 'always' }, { tether: false, wifi: false, ethernet: false }), false)
  // a network marked "Do not connect to VPN": down on it, even with "always"; tethering alone still connects
  assert.strictEqual(vpnWanted({ ...vpn, when: 'always' }, { tether: false, wifi: true, ethernet: false }, true), false)
  assert.strictEqual(vpnWanted(vpn, { tether: true, wifi: true, ethernet: false }, true), false)
  assert.strictEqual(vpnWanted(vpn, { tether: true, wifi: false, ethernet: false }, true), true)
  assert.strictEqual(vpnWanted({ active: null, when: 'always' }, { tether: true, wifi: true, ethernet: true }), false)
})
