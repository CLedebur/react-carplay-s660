import { initialAutoNight, NIGHT_HOLD_MS, stepAutoNight } from './nightMode'

test('auto night follows the lights once they have held', () => {
  let s = stepAutoNight(initialAutoNight, 2, 0) // low beam on
  expect(s.night).toBe(false)
  s = stepAutoNight(s, 2, NIGHT_HOLD_MS - 1)
  expect(s.night).toBe(false)
  s = stepAutoNight(s, 2, NIGHT_HOLD_MS)
  expect(s.night).toBe(true)
  s = stepAutoNight(s, 1, NIGHT_HOLD_MS + 500) // parking lights still count as night
  expect(s.night).toBe(true)
})

test('a high-beam flash in daylight does not flip it, and no data keeps the state', () => {
  let s = stepAutoNight(initialAutoNight, 3, 0)
  s = stepAutoNight(s, 0, 400) // flash over
  s = stepAutoNight(s, 0, 5000)
  expect(s.night).toBe(false)
  const night = { night: true, pending: null, since: 0 }
  expect(stepAutoNight(night, null, 99999)).toBe(night)
})
