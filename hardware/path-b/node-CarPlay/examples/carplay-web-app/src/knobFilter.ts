import { Control } from './controls'

// Stray knob clicks, filtered before the native UI or CarPlay sees them (BUILD_NOTES §47). The OPERA panel sends one
// message per detent, and a recording of real use (2026-12-12) showed the strays it lets through:
//   - a second click 88-104 ms after a lone deliberate one (deliberate spins never came faster than ~230 ms apart)
//   - a click the other way ~300 ms later, as the hand settles
//   - (reported, not caught that day) a turn while the knob is being pushed
// Every rule only throws a click away; nothing is delayed. Low sensitivity then makes two kept clicks one step.
export type KnobSensitivity = 'normal' | 'low'

export const LONE_AFTER_MS = 500 // a click after this long still is a "lone" click
export const DOUBLE_MS = 150 // a same-way click this soon after a lone click is a bounce
export const REVERSE_MS = 350 // an other-way click this soon after any kept click is the hand settling
export const AFTER_PUSH_MS = 150 // turns are ignored while the knob is pushed, and this long after
export const LOW_PAIR_MS = 1500 // low sensitivity: the second click must come within this long of the first

export interface KnobFilterState {
  pushDown: boolean
  pushUpAt: number
  last: { dir: 1 | -1; t: number; lone: boolean } | null // the last kept click
  half: { dir: 1 | -1; t: number } | null // low sensitivity: a kept click waiting for its pair
}
export const initialKnobFilter: KnobFilterState = { pushDown: false, pushUpAt: -Infinity, last: null, half: null }

const DIR: Partial<Record<Control, 1 | -1>> = { knobCw: 1, knobCcw: -1 }

// One control event at time `t` (ms). Returns the new state and whether the event goes on.
export const filterKnob = (
  s: KnobFilterState,
  ev: { control: Control; pressed: boolean; repeat: boolean },
  t: number,
  sensitivity: KnobSensitivity,
): { state: KnobFilterState; pass: boolean } => {
  if (ev.control === 'knobPush' && !ev.repeat) {
    return { state: { ...s, pushDown: ev.pressed, pushUpAt: ev.pressed ? s.pushUpAt : t }, pass: true }
  }
  const dir = DIR[ev.control]
  if (dir === undefined || !ev.pressed || ev.repeat) return { state: s, pass: true } // releases do nothing on a turn
  const drop = { state: s, pass: false }

  if (s.pushDown || t - s.pushUpAt < AFTER_PUSH_MS) return drop
  const last = s.last
  if (last && last.dir !== dir && t - last.t < REVERSE_MS) return drop
  if (last && last.dir === dir && last.lone && t - last.t < DOUBLE_MS) return drop

  const kept = { ...s, last: { dir, t, lone: !last || t - last.t >= LONE_AFTER_MS } }
  if (sensitivity === 'normal') return { state: kept, pass: true }
  // Low: the first click of a pair is held back; the second, the same way and soon enough, makes the step.
  const half = s.half
  if (half && half.dir === dir && t - half.t < LOW_PAIR_MS) return { state: { ...kept, half: null }, pass: true }
  return { state: { ...kept, half: { dir, t } }, pass: false }
}
