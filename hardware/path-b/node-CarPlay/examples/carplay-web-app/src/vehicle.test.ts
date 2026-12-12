import { batteryState } from './vehicle'

test('battery: engine running means the alternator should be charging', () => {
  expect(batteryState(14.2, 900)).toEqual({ label: 'CHARGING', tone: 'ok' })
  expect(batteryState(12.6, 900)).toEqual({ label: 'NOT CHARGING', tone: 'bad' })
  expect(batteryState(15.4, 3000)).toEqual({ label: 'OVERCHARGING', tone: 'bad' })
})

test('battery: engine stopped reads the state of charge', () => {
  expect(batteryState(12.7, 0)?.label).toBe('FULL')
  expect(batteryState(12.3, 0)?.label).toBe('FULL')
  expect(batteryState(12.0, 0)?.label).toBe('GOOD')
  // the ignition-on load: 11.4 V is where the car was on 2026-12-12, and it started normally
  expect(batteryState(11.4, null)).toEqual({ label: 'LOW', tone: 'warn' })
  expect(batteryState(11.1, 0)).toEqual({ label: 'VERY LOW', tone: 'bad' })
  expect(batteryState(null, 0)).toBeNull()
})
