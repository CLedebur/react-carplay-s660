import { useEffect, useState } from 'react'

// What the per-network rules are doing (hardware/path-b/s660-netrules.js, BUILD_NOTES §46): CarPlay held off while
// the handbrake is on at a network marked "Stop CarPlay while connected to this network", and the VPN.
export interface NetRules {
  hold: { active: boolean; network: string | null }
  wifi: string | null
  rule: { stopCarplay: boolean; webServer: boolean; noVpn?: boolean } | null
  vpn: { name: string | null; up: boolean; wanted: boolean; error: string | null; when: 'tether' | 'always' } | null
}

const NONE: NetRules = { hold: { active: false, network: null }, wifi: null, rule: null, vpn: null }

// Polled all the time, CarPlay included: the answer is the server's cached state (no nmcli per request), and the
// hold must reach a running CarPlay. `loaded` turns true once the first answer (or failure) is in, so CarPlay never
// starts for a moment before the page learns it is held off -- that would reload the page in a loop.
export const useNetRules = (intervalMs: number): { rules: NetRules; loaded: boolean } => {
  const [rules, setRules] = useState<NetRules>(NONE)
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    let cancelled = false
    const poll = async () => {
      try {
        const res = await fetch('/api/netrules', { cache: 'no-store', signal: AbortSignal.timeout(2000) })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const body = (await res.json()) as NetRules
        if (!cancelled) setRules(prev => (JSON.stringify(prev) === JSON.stringify(body) ? prev : body))
      } catch {
        // no answer (npm start, or the kiosk restarting): keep the last state
      } finally {
        if (!cancelled) setLoaded(true)
      }
    }
    poll()
    const id = setInterval(poll, intervalMs)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [intervalMs])
  return { rules, loaded }
}
