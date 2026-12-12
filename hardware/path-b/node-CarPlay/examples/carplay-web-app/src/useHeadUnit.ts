import { useCallback, useEffect, useRef, useState } from 'react'
import { Control, ControlEvent } from './controls'
import {
  HaView,
  HA_HIDDEN,
  haPinChecked,
  haShortcutOf,
  HoldAction,
  pinChecked,
  pinSaved,
  startPin,
  uiFromQuery,
  isCarplayView,
  nativeKey,
  openPanel,
  openSwitcher,
  PowerAction,
  UiState,
} from './nav'
import { defaultSettings, nextValue, Settings, stepAspect } from './settings'
import { requestBluetoothConnect } from './useNetwork'
import { requestPower } from './useSystemStats'
import { checkWebPin, saveWebPin } from './useWebAdmin'
import { HaNotice, pressHa, requestHaProbe, unlockHa } from './useHomeAssistant'

export const MODE_HOLD_MS = 600 // hold Mode this long to open the panel switcher
export const POWER_HOLD_MS = 1500 // hold the knob this long on Restart / Shut down
export const HA_HOLD_MS = 3000 // ... and this long on a Home Assistant shortcut, unless the web page chose another
// The shortcut hold time from the web page (0 = Instant: the push sends it). Anything odd falls back to 3 s.
export const haHoldMs = (ms: number | undefined): number =>
  typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 && ms <= HA_HOLD_MS ? ms : HA_HOLD_MS
export const holdMs = (action: HoldAction, haMs?: number): number =>
  haShortcutOf(action) ? haHoldMs(haMs) : POWER_HOLD_MS
const HA_NOTICE_MS = 4000 // how long a shortcut's result stays on its button
const SCROLL_STEP_PX = 120 // one knob click inside a read-only tab

const CONTROL_LABEL: Record<Control, string> = {
  knobCw: 'Knob →',
  knobCcw: 'Knob ←',
  knobPush: 'Knob push',
  back: 'Back',
  mode: 'Mode',
  phone: 'Phone',
}

export interface PowerNotice {
  action: PowerAction
  state: 'sending' | 'done' | 'failed'
  error?: string
}

export interface NetBusy {
  state: 'connecting' | 'failed'
  error?: string
}

export interface HeadUnitOptions {
  plugged: boolean // the phone is connected and CarPlay is streaming
  settings: Settings
  update: (patch: Partial<Settings>) => void // changes and saves
  preview: (patch: Partial<Settings>) => void // changes on screen only (the aspect pattern saves when it closes)
  reloadCarplay: () => void
  onNetworkChanged: () => void // a connect attempt finished: refresh the network page
  toggleWebAdmin: () => void
  pinFixed: boolean | null // a fixed web interface PIN is set (null: not known yet)
  ha?: HaView // the Home Assistant shortcut row (useHomeAssistant.ts)
}

export interface PinNotice {
  text: string
  tone: 'ok' | 'bad'
}

// The native UI's state and its share of the physical controls. `onControl` takes every control
// event and returns the one CarPlay should receive, or null when the native UI used it.
// `carplayShown` is whether CarPlay's video is what is on the glass: the phone is connected and
// either the setting says to run it automatically or the user has asked for it this connection.
export const useHeadUnit = ({ plugged, settings, update, preview, reloadCarplay, onNetworkChanged, toggleWebAdmin, pinFixed, ha = HA_HIDDEN }: HeadUnitOptions) => {
  const [ui, setUiState] = useState<UiState>(() => uiFromQuery(window.location.search))
  const uiRef = useRef(ui)
  const setUi = useCallback((next: UiState) => {
    uiRef.current = next
    setUiState(next)
  }, [])

  const [asked, setAsked] = useState(false) // the user opened CarPlay since the phone last connected
  useEffect(() => {
    if (!plugged) setAsked(false)
  }, [plugged])
  const carplayShown = plugged && (settings.autoRunCarplay || asked)
  const shownRef = useRef(carplayShown)
  shownRef.current = carplayShown
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const updateRef = useRef(update)
  updateRef.current = update
  const previewRef = useRef(preview)
  previewRef.current = preview
  const reloadRef = useRef(reloadCarplay)
  reloadRef.current = reloadCarplay

  const patternOpen = useRef(false)
  useEffect(() => {
    if (patternOpen.current && !ui.pattern) updateRef.current({ glassAspect: settingsRef.current.glassAspect })
    patternOpen.current = ui.pattern
  }, [ui.pattern])

  const [holding, setHolding] = useState<HoldAction | null>(null)
  const [power, setPower] = useState<PowerNotice | null>(null)
  const [lastKey, setLastKey] = useState<string | null>(null)
  const [netBusy, setNetBusy] = useState<NetBusy | null>(null)
  const netBusyRef = useRef(netBusy)
  netBusyRef.current = netBusy
  const networkChangedRef = useRef(onNetworkChanged)
  networkChangedRef.current = onNetworkChanged
  const toggleWebRef = useRef(toggleWebAdmin)
  toggleWebRef.current = toggleWebAdmin
  const pinFixedRef = useRef(pinFixed)
  pinFixedRef.current = pinFixed
  const haRef = useRef(ha)
  haRef.current = ha
  const [haNotice, setHaNotice] = useState<HaNotice | null>(null)
  const haNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const noteHa = useCallback((n: HaNotice, keep: boolean) => {
    if (haNoticeTimer.current) clearTimeout(haNoticeTimer.current)
    setHaNotice(n)
    haNoticeTimer.current = keep ? null : setTimeout(() => setHaNotice(null), HA_NOTICE_MS)
  }, [])
  const [pinNotice, setPinNotice] = useState<PinNotice | null>(null)
  const pinNoticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const notePin = useCallback((n: PinNotice) => {
    if (pinNoticeTimer.current) clearTimeout(pinNoticeTimer.current)
    setPinNotice(n)
    pinNoticeTimer.current = setTimeout(() => setPinNotice(null), 8000)
  }, [])

  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const modeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const modeWasHeld = useRef(false)
  // Controls whose press went to CarPlay, so their release does too (and a release of a press the
  // native UI used, e.g. the push that closed the switcher, never reaches CarPlay as a stray selectUp).
  const forwarded = useRef(new Set<Control>())

  const cancelHold = useCallback(() => {
    if (holdTimer.current) clearTimeout(holdTimer.current)
    holdTimer.current = null
    setHolding(null)
  }, [])

  const beginHold = useCallback(
    (action: HoldAction) => {
      cancelHold()
      setHolding(action)
      holdTimer.current = setTimeout(() => {
        holdTimer.current = null
        setHolding(null)
        if (action === 'reload') return reloadRef.current()
        const n = haShortcutOf(action)
        if (n) {
          noteHa({ n, result: 'sending' }, true)
          pressHa(n).then(result => noteHa({ n, result }, false))
          return
        }
        setPower({ action, state: 'sending' })
        requestPower(action).then(
          () => setPower({ action, state: 'done' }), // stays up: the Pi is going away
          err => {
            setPower({ action, state: 'failed', error: String(err.message ?? err) })
            setTimeout(() => setPower(null), 6000)
          },
        )
      }, holdMs(action, haRef.current.holdMs))
    },
    [cancelHold, noteHa],
  )

  useEffect(
    () => () => {
      if (holdTimer.current) clearTimeout(holdTimer.current)
      if (modeTimer.current) clearTimeout(modeTimer.current)
    },
    [],
  )

  const onControl = useCallback(
    (event: ControlEvent): ControlEvent | null => {
      const { control, pressed, repeat } = event
      if (pressed && !repeat) setLastKey(CONTROL_LABEL[control])
      const carplayView = isCarplayView(uiRef.current, shownRef.current)

      if (control === 'mode') {
        if (repeat) return null
        if (pressed) {
          modeWasHeld.current = false
          if (modeTimer.current) clearTimeout(modeTimer.current)
          modeTimer.current = setTimeout(() => {
            modeTimer.current = null
            modeWasHeld.current = true
            if (!uiRef.current.switcher) {
              setUi(openSwitcher(uiRef.current))
              // The phone check takes a few seconds: start it now, while the knob is turned up to the row.
              if (haRef.current.shown && !haRef.current.unlocked) requestHaProbe()
            }
          }, MODE_HOLD_MS)
          return null
        }
        if (modeTimer.current) clearTimeout(modeTimer.current)
        modeTimer.current = null
        if (modeWasHeld.current) return null
        if (carplayView) return event // a tap is CarPlay's Home
        setUi(openPanel('carplay')) // a tap anywhere else goes back to CarPlay
        setAsked(true)
        return null
      }

      if (carplayView) {
        if (pressed) {
          forwarded.current.add(control)
          return event
        }
        return forwarded.current.delete(control) ? event : null
      }

      if (!pressed) {
        if (control === 'knobPush') cancelHold() // released early: nothing happens
        return null
      }
      if (repeat) return null
      const result = nativeKey(uiRef.current, control, settingsRef.current.accent, haRef.current)
      if (result.ui !== uiRef.current) setUi(result.ui)
      if (result.opensCarplay) setAsked(true)
      if (result.aspect) {
        const next = stepAspect(settingsRef.current.glassAspect, result.aspect, uiRef.current.fine)
        settingsRef.current = { ...settingsRef.current, glassAspect: next } // fast clicks must build on each other
        previewRef.current({ glassAspect: next })
      }
      if (result.resetAspect) updateRef.current({ glassAspect: defaultSettings.glassAspect })
      // The page of a read-only tab scrolls; the one on screen is the only .content.tabbed.
      if (result.scroll) document.querySelector('.nui .content.tabbed')?.scrollBy({ top: result.scroll * SCROLL_STEP_PX, behavior: 'smooth' })
      if (result.cycle) updateRef.current({ [result.cycle]: nextValue(settingsRef.current, result.cycle) })
      if (result.accent) updateRef.current({ accent: result.accent })
      if (result.toggleWeb) toggleWebRef.current()
      // Change PIN: the entry itself is pure (nav.ts); the unit checks and saves.
      if (result.openPin) setUi({ ...uiRef.current, pin: startPin(pinFixedRef.current !== false) })
      if (result.pinCheck) {
        checkWebPin(result.pinCheck).then(
          ok => setUi(pinChecked(uiRef.current, ok)),
          () => setUi(pinChecked(uiRef.current, false)),
        )
      }
      if (result.haUnlock) unlockHa(result.haUnlock).then(err => setUi(haPinChecked(uiRef.current, err)))
      if (result.pinSave) {
        const { current, next } = result.pinSave
        saveWebPin(current, next).then(
          err => {
            setUi(pinSaved(uiRef.current, err, pinFixedRef.current !== false))
            if (err === null) {
              pinFixedRef.current = true
              notePin({ text: 'New PIN saved. Use it on the web interface from now on.', tone: 'ok' })
            }
          },
          () => setUi(pinSaved(uiRef.current, 'The unit did not answer. Start again.', pinFixedRef.current !== false)),
        )
      }
      if (result.connect && netBusyRef.current?.state !== 'connecting') {
        setNetBusy({ state: 'connecting' })
        requestBluetoothConnect().then(
          () => setNetBusy(null),
          err => {
            setNetBusy({ state: 'failed', error: String(err.message ?? err) })
            setTimeout(() => setNetBusy(null), 8000)
          },
        ).finally(() => networkChangedRef.current())
      }
      if (result.hold) beginHold(result.hold)
      return null
    },
    [beginHold, cancelHold, notePin, setUi],
  )

  return { ui, carplayShown, holding, power, lastKey, netBusy, pinNotice, haNotice, onControl }
}
