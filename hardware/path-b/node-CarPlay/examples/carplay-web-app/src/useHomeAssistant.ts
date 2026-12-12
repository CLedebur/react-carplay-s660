import { useEffect, useState } from 'react'
import { HaShortcut, HaView, HA_HIDDEN } from './nav'

// Home Assistant (hardware/path-b/s660-ha.js, BUILD_NOTES §48): three shortcuts above the switcher's panels. The
// server owns the lock (engine running + the phone, or the fixed PIN) and checks it again on every press; this page
// only shows it.
export interface HaGate {
  unlocked: boolean
  engine: boolean
  phone: boolean
  pinUnlocked: boolean
  probing: boolean
  phoneError: string | null
  pinAvailable: boolean
  pinBlocked: boolean
  pinLockedSeconds: number
}
export interface HaState {
  installed: boolean
  configured: boolean
  connected: boolean
  labels: string[]
  holdMs?: number // chosen on the web page's Home Assistant page; 0 = Instant
  gate: HaGate | null
}
// What a held shortcut came to: shown on its button for a few seconds.
export type HaResult = 'sending' | 'sent' | 'refused' | 'no-ack' | 'offline' | 'locked' | 'failed'
export interface HaNotice {
  n: HaShortcut
  result: HaResult
}

const NONE: HaState = { installed: false, configured: false, connected: false, labels: [], gate: null }

const post = async (path: string, body: object = {}) => {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-s660-ui': '1' },
    body: JSON.stringify(body),
  })
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) }
}

// The switcher opened: the unit checks for the phone while the knob is turned up to the row.
export const requestHaProbe = () => post('/api/ha/probe').catch(() => {})

export const pressHa = async (n: HaShortcut): Promise<HaResult> => {
  try {
    const r = await post('/api/ha/press', { n })
    return (r.body.result as HaResult) || 'failed'
  } catch {
    return 'failed'
  }
}

// null = unlocked; otherwise what to show in the PIN entry.
export const unlockHa = async (pin: string): Promise<string | null> => {
  try {
    const r = await post('/api/ha/unlock', { pin })
    if (r.body.ok) return null
    switch (r.body.error) {
      case 'wrong':
        return 'Wrong PIN. Try again, or BACK to leave.'
      case 'locked':
        return `Too many wrong PINs. Wait ${r.body.seconds ?? 60} s.`
      case 'blocked':
        return 'PIN blocked after too many wrong tries. Start the engine with your phone here to unblock it.'
      case 'no-fixed-pin':
        return 'No fixed PIN is set. Set one on the web interface.'
      default:
        return `The unit said no (${r.body.error ?? `HTTP ${r.status}`}).`
    }
  } catch {
    return 'The unit did not answer. Try again.'
  }
}

export const haView = (s: HaState): HaView =>
  !s.configured || !s.gate
    ? HA_HIDDEN
    : { shown: true, unlocked: s.gate.unlocked, pinAvailable: s.gate.pinAvailable, holdMs: s.holdMs }

// Polled fast while the switcher (or the HA PIN entry) is up, slowly otherwise: the slow poll only has to notice
// that Home Assistant was set up, to show the row at all.
export const useHomeAssistant = (intervalMs: number): HaState => {
  const [state, setState] = useState<HaState>(NONE)
  useEffect(() => {
    let cancelled = false
    const poll = async () => {
      try {
        const res = await fetch('/api/ha', { cache: 'no-store', signal: AbortSignal.timeout(2000) })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const body = (await res.json()) as HaState
        const next = { ...NONE, ...body, labels: body.labels ?? [] }
        if (!cancelled) setState(prev => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next))
      } catch {
        // no answer (npm start, or the kiosk restarting): keep the last state
      }
    }
    poll()
    const id = setInterval(poll, intervalMs)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [intervalMs])
  return state
}
