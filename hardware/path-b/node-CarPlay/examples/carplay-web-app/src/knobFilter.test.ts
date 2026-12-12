import { filterKnob, initialKnobFilter, KnobFilterState, KnobSensitivity } from './knobFilter'
import { Control } from './controls'

// The knob as recorded on the unit, 2026-12-12 (BUILD_NOTES §47): [ms, control, pressed]. Turns' releases left out.
const RECORDING: [number, Control, boolean][] = [
  [0, 'knobCw', true],
  [752, 'knobCw', true],
  [1288, 'knobPush', true],
  [1432, 'knobPush', false],
  [1888, 'knobCw', true],
  [1976, 'knobCw', true],
  [3704, 'knobPush', true],
  [3888, 'knobPush', false],
  [4216, 'knobPush', true],
  [4392, 'knobPush', false],
  [6752, 'knobCw', true],
  [6968, 'knobCw', true],
  [7296, 'knobPush', true],
  [7488, 'knobPush', false],
  [7960, 'knobCw', true],
  [8256, 'knobCcw', true],
  [8992, 'knobCw', true],
  [9352, 'knobCw', true],
  [9912, 'knobPush', true],
  [10064, 'knobPush', false],
  [11744, 'knobPush', true],
  [11960, 'knobPush', false],
  [13800, 'knobCw', true],
  [14664, 'knobCcw', true],
  [23495, 'knobCw', true],
  [24399, 'knobCw', true],
  [25543, 'knobCw', true],
  [26623, 'knobCw', true],
  [27431, 'knobCw', true],
  [28175, 'knobCw', true],
  [28927, 'knobCw', true],
  [29887, 'knobCw', true],
  [30527, 'knobCw', true],
  [31319, 'knobCw', true],
  [31423, 'knobCw', true],
  [32767, 'knobCcw', true],
  [33423, 'knobCcw', true],
  [34015, 'knobCcw', true],
  [34407, 'knobCcw', true],
  [34911, 'knobCcw', true],
  [35551, 'knobCcw', true],
  [35839, 'knobCcw', true],
  [36071, 'knobCcw', true],
  [36359, 'knobCcw', true],
  [36679, 'knobCcw', true],
  [37423, 'knobPush', true],
  [37591, 'knobPush', false],
  [37983, 'knobPush', true],
  [38063, 'knobPush', false],
  [38487, 'knobPush', true],
  [38591, 'knobPush', false],
  [38943, 'knobPush', true],
  [39087, 'knobPush', false],
  [39415, 'knobPush', true],
  [39551, 'knobPush', false],
  [40047, 'knobPush', true],
  [40207, 'knobPush', false],
  [40679, 'knobPush', true],
  [40815, 'knobPush', false],
  [41255, 'knobPush', true],
  [41399, 'knobPush', false],
  [41887, 'knobPush', true],
  [42023, 'knobPush', false],
  [42263, 'knobPush', true],
  [42423, 'knobPush', false],
  [108438, 'knobCw', true],
  [109350, 'knobCw', true],
  [110182, 'knobCw', true],
  [111054, 'knobCw', true],
  [111702, 'knobCw', true],
  [111958, 'knobCw', true],
  [112726, 'knobCw', true],
  [113430, 'knobCw', true],
  [114198, 'knobCw', true],
]

const run = (events: [number, Control, boolean][], sensitivity: KnobSensitivity = 'normal') => {
  let s: KnobFilterState = initialKnobFilter
  const kept: number[] = []
  for (const [t, control, pressed] of events) {
    const r = filterKnob(s, { control, pressed, repeat: false }, t, sensitivity)
    s = r.state
    if (r.pass && control !== 'knobPush') kept.push(t)
  }
  return kept
}
const turns = (events: [number, Control, boolean][]) => events.filter(([, c]) => c !== 'knobPush').map(([t]) => t)
const dropped = (events: [number, Control, boolean][], sensitivity: KnobSensitivity = 'normal') => {
  const kept = new Set(run(events, sensitivity))
  return turns(events).filter(t => !kept.has(t))
}

test('the recording: only the bounces and the settle-back are dropped', () => {
  // 1976: +88 ms after a lone click. 8256: the other way 296 ms after. 31423: +104 ms after a lone click.
  expect(dropped(RECORDING)).toEqual([1976, 8256, 31423])
})

test('a fast spin keeps every click, and a slow one too', () => {
  const spin: [number, Control, boolean][] = [0, 230, 460, 690, 920].map(t => [t, 'knobCw', true])
  expect(dropped(spin)).toEqual([])
  const slow: [number, Control, boolean][] = [0, 800, 1600].map(t => [t, 'knobCcw', true])
  expect(dropped(slow)).toEqual([])
})

test('turns while the knob is pushed, and just after, are dropped', () => {
  const ev: [number, Control, boolean][] = [[0, 'knobPush', true], [60, 'knobCw', true], [140, 'knobPush', false], [250, 'knobCw', true], [400, 'knobCw', true]]
  expect(dropped(ev)).toEqual([60, 250])
})

test('low sensitivity: two clicks the same way make one step', () => {
  const ev: [number, Control, boolean][] = [[0, 'knobCw', true], [600, 'knobCw', true], [1200, 'knobCw', true], [1800, 'knobCw', true]]
  expect(run(ev, 'low')).toEqual([600, 1800])
  // a lone click, then nothing for 2 s: no step; the next pair starts over
  expect(run([[0, 'knobCw', true], [2000, 'knobCw', true], [2600, 'knobCw', true]], 'low')).toEqual([2600])
  // a click the other way starts the pair over
  expect(run([[0, 'knobCw', true], [700, 'knobCcw', true], [1400, 'knobCcw', true]], 'low')).toEqual([1400])
})
