// CarPlay day/night mode (Settings > CarPlay): Auto follows the car's own lights, as a factory head unit's
// illumination wire does: night once the parking lights or headlights are on (`headlights` in vehicle.ts), day once
// they are off. A change must hold for NIGHT_HOLD_MS, so flashing the high beams in daylight never flips CarPlay. With
// no CAN data the last state stays. Pure, so it is unit-tested.
export const NIGHT_HOLD_MS = 3000

export interface AutoNight {
  night: boolean
  pending: boolean | null // the state the lights ask for, while it has not yet held long enough
  since: number
}
export const initialAutoNight: AutoNight = { night: false, pending: null, since: 0 }

export const stepAutoNight = (s: AutoNight, headlights: 0 | 1 | 2 | 3 | null, now: number): AutoNight => {
  if (headlights === null) return s
  const want = headlights >= 1
  if (want === s.night) return s.pending === null ? s : { ...s, pending: null }
  if (s.pending !== want) return { ...s, pending: want, since: now }
  return now - s.since >= NIGHT_HOLD_MS ? { night: want, pending: null, since: now } : s
}
