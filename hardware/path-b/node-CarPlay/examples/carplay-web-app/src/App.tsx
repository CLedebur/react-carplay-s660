import {
  CSSProperties,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import './App.css'
import {
  findDevice,
  DongleConfig,
  CommandMapping,
  HandDriveType,
} from 'node-carplay/web'
import { CarPlayWorker } from './worker/types'
import useCarplayAudio from './useCarplayAudio'
import { useCarplayTouch } from './useCarplayTouch'
import { useControls } from './useControls'
import { carplayCommandsFor, ControlHandler } from './controls'
import { NativeUi } from './NativeUi'
import { useHeadUnit } from './useHeadUnit'
import { Settings, StartSettings, reloadPending } from './settings'
import { useNetwork } from './useNetwork'
import { useSettings } from './useSettings'
import { useWebAdmin } from './useWebAdmin'
import { useNetRules } from './useNetRules'
import { haView, useHomeAssistant } from './useHomeAssistant'
import { filterKnob, initialKnobFilter } from './knobFilter'
import { useSystemStats } from './useSystemStats'
import { useVehicle, VEHICLE_POLL_MS, VEHICLE_STATUS_POLL_MS } from './useVehicle'
import { initialAutoNight, stepAutoNight } from './nightMode'
import { InitEvent, RenderErrorEvent } from './worker/render/RenderEvents'

// Display vs. video geometry (BUILD_NOTES 22.8). The S660 glass is 135x72 mm (1.875:1) behind a
// TV-style scaler that only accepts 720x480/720x576 and stretches whatever it gets across the
// glass. The HDMI output is 720x480 (EDID override + cmdline video=); iOS renders at the GLASS
// aspect, capped at 16:9 (848x480; wider makes Waze switch to an ultrawide layout that pushes its
// speed-limit badge off the left edge — 864/896 measured), and the canvas is displayed squeezed into
// 720x480, so the panel's stretch nearly restores square pixels (6% residual). Touch is normalised by the DISPLAY
// size. Hardcoded so the bench monitor (4K) cannot inflate window.innerWidth/innerHeight.
const DISPLAY_WIDTH = 720
const DISPLAY_HEIGHT = 480

// video: what the dongle / iOS renders. Default: 848 x 480
const height = 480


// 'fill' squeezes the picture over the whole 720 px frame (the panel's stretch then makes it a little
// wide: 848/480 against the glass's aspect). 'exact' gives it its true shape on the glass: narrower, pushed
// to the right edge (the sidebar side), with the black bar on the left.
const videoStyle = (s: Settings, width: number): CSSProperties =>
  s.carplayShape === 'exact'
    ? { height: '100%', width: `${Math.round((DISPLAY_WIDTH * (width / height) * 1000) / s.glassAspect)}px`, marginLeft: 'auto' }
    : { width: '100%', height: '100%' }

const videoChannel = new MessageChannel()
const micChannel = new MessageChannel()

// What the dongle starts with. fps, hand drive, Wi-Fi band and night mode come from the user's
// settings (settings.ts); the defaults are the S660's: 30 fps (60 was heavy on top of software
// decode, 30 halves it again, plenty for a dash) and right-hand drive, so iOS puts the CarPlay
// sidebar on the right.
const buildConfig = (s: Settings): Partial<DongleConfig> => ({
  width: s.carplayWidth,
  height,
  fps: s.fps,
  mediaDelay: 300,
  hand: s.handDrive === 'rhd' ? HandDriveType.RHD : HandDriveType.LHD,
  wifiType: s.wifiBand,
  nightMode: s.nightMode === 'night', // Auto is sent as a command once the car's lights are known
})

const RETRY_DELAY_MS = 30000

const SCREENSHOT_VIEW = new URLSearchParams(window.location.search).has('view')

// How often to re-check for the dongle via navigator.usb.getDevices() (cheap, no device I/O).
// Backstops navigator.usb.ondisconnect, which was measured taking 15-30s to fire after a
// physical unplug on this hardware/browser combo.
const POLL_INTERVAL_MS = 2000
const NETRULES_POLL_MS = 2000 // the handbrake hold (useNetRules.ts)
const HA_FAST_POLL_MS = 1000 // the Home Assistant row while the switcher is up (useHomeAssistant.ts)
const HA_SLOW_POLL_MS = 15000

// Status/error line shown on the splash screen (BUILD_NOTES-adjacent: previously these
// conditions only ever reached console.error in a kiosk with no devtools — invisible).
type StatusLevel = 'info' | 'warn' | 'error'
interface StatusMessage {
  text: string
  level: StatusLevel
}

// Dongle-reported link status codes (CommandMapping) the app previously ignored entirely.
const LINK_STATUS_TEXT: Partial<Record<CommandMapping, string>> = {
  [CommandMapping.scanningDevice]: 'Scanning for phone…',
  [CommandMapping.deviceFound]: 'Phone found — connecting…',
  [CommandMapping.deviceNotFound]: 'Phone not found',
  [CommandMapping.connectDeviceFailed]: 'Connection failed',
  [CommandMapping.btPairStart]: 'Pairing Bluetooth…',
  [CommandMapping.btConnected]: 'Bluetooth connected',
  [CommandMapping.btDisconnected]: 'Bluetooth disconnected',
  [CommandMapping.wifiPair]: 'Pairing Wi-Fi…',
  [CommandMapping.wifiConnected]: 'Wi-Fi connected',
  [CommandMapping.wifiDisconnected]: 'Wi-Fi disconnected',
}

const LINK_STATUS_LEVEL: Partial<Record<CommandMapping, StatusLevel>> = {
  [CommandMapping.deviceNotFound]: 'warn',
  [CommandMapping.connectDeviceFailed]: 'error',
  [CommandMapping.btDisconnected]: 'warn',
  [CommandMapping.wifiDisconnected]: 'warn',
}

// White for every level -- on a 6" low-res dash panel, legibility beats severity color-coding.
const STATUS_TEXT_COLOR = '#ffffff'

// How long a transient status (a recoverable decode hiccup, a mic error, "disconnected")
// stays on screen before clearing itself. Persistent statuses (link state, fatal failures)
// are only replaced by the next status, never auto-cleared.
const TRANSIENT_STATUS_MS = 5000

function App() {
  const [isPlugged, setPlugged] = useState(false)
  const [deviceFound, setDeviceFound] = useState<Boolean | null>(null)
  const retryTimeoutRef = useRef<NodeJS.Timeout | null>(null)

  const [status, setStatusState] = useState<StatusMessage | null>(null)
  const statusClearTimeoutRef = useRef<NodeJS.Timeout | null>(null)

  const setStatus = useCallback(
    (text: string, level: StatusLevel, opts?: { transient?: boolean }) => {
      if (statusClearTimeoutRef.current) {
        clearTimeout(statusClearTimeoutRef.current)
        statusClearTimeoutRef.current = null
      }
      setStatusState({ text, level })
      if (opts?.transient) {
        statusClearTimeoutRef.current = setTimeout(() => {
          setStatusState(null)
        }, TRANSIENT_STATUS_MS)
      }
    },
    [],
  )

  const clearStatus = useCallback(() => {
    if (statusClearTimeoutRef.current) {
      clearTimeout(statusClearTimeoutRef.current)
      statusClearTimeoutRef.current = null
    }
    setStatusState(null)
  }, [])

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [canvasElement, setCanvasElement] = useState<HTMLCanvasElement | null>(
    null,
  )

  const renderWorker = useMemo(() => {
    if (!canvasElement) return

    const worker = new Worker(
      new URL('./worker/render/Render.worker.ts', import.meta.url),
    )
    const canvas = canvasElement.transferControlToOffscreen()
    worker.postMessage(new InitEvent(canvas, videoChannel.port2), [
      canvas,
      videoChannel.port2,
    ])
    return worker
  }, [canvasElement])

  useLayoutEffect(() => {
    if (canvasRef.current) {
      setCanvasElement(canvasRef.current)
    }
  }, [])

  const carplayWorker = useMemo(() => {
    const worker = new Worker(
      new URL('./worker/CarPlay.worker.ts', import.meta.url),
    ) as CarPlayWorker
    const payload = {
      videoPort: videoChannel.port1,
      microphonePort: micChannel.port1,
    }
    worker.postMessage({ type: 'initialise', payload }, [
      videoChannel.port1,
      micChannel.port1,
    ])
    return worker
  }, [])

  // No capture hardware exists on this unit (confirmed via `arecord -l`) -- mic init failures
  // are expected on every boot and stay console-only; see useCarplayAudio.ts.
  const { processAudio, getAudioPlayer, startRecording, stopRecording } =
    useCarplayAudio(carplayWorker, micChannel.port2)

  const clearRetryTimeout = useCallback(() => {
    if (retryTimeoutRef.current) {
      clearTimeout(retryTimeoutRef.current)
      retryTimeoutRef.current = null
    }
  }, [])

  // subscribe to worker messages
  useEffect(() => {
    carplayWorker.onmessage = ev => {
      const { type } = ev.data
      switch (type) {
        case 'plugged':
          // A successful connection means whatever earlier failure armed the reload timer
          // (e.g. a non-fatal USB reset warning at boot) is no longer relevant -- don't let
          // it force-reload a session that's now working. Previously only 'requestBuffer'/
          // 'audio' cleared this, so a working video-only connection (no audio traffic yet)
          // still got killed by a stale 30s timer from an unrelated earlier hiccup.
          clearRetryTimeout()
          setPlugged(true)
          clearStatus()
          break
        case 'unplugged':
          setPlugged(false)
          // Persistent, not transient: the phone stays disconnected until a fresh 'plugged'
          // arrives and clears it (that case already calls clearStatus()) -- auto-hiding this
          // after a few seconds would make it vanish while still genuinely disconnected.
          setStatus('Phone not connected', 'warn')
          break
        case 'requestBuffer':
          clearRetryTimeout()
          getAudioPlayer(ev.data.message)
          break
        case 'audio':
          clearRetryTimeout()
          processAudio(ev.data.message)
          break
        case 'media':
          //TODO: implement
          break
        case 'warning':
          setStatus(ev.data.message, 'warn', { transient: true })
          break
        case 'command':
          const {
            message: { value },
          } = ev.data
          switch (value) {
            case CommandMapping.startRecordAudio:
              startRecording()
              break
            case CommandMapping.stopRecordAudio:
              stopRecording()
              break
            default: {
              const text = LINK_STATUS_TEXT[value]
              if (text) {
                setStatus(text, LINK_STATUS_LEVEL[value] ?? 'info')
              }
            }
          }
          break
        case 'failure':
          setStatus(
            ev.data.message
              ? `Connection failed: ${ev.data.message}`
              : 'Connection failed — retrying',
            'error',
          )
          if (retryTimeoutRef.current == null) {
            console.error(
              `Carplay initialization failed -- Reloading page in ${RETRY_DELAY_MS}ms`,
            )
            retryTimeoutRef.current = setTimeout(() => {
              window.location.reload()
            }, RETRY_DELAY_MS)
          }
          break
      }
    }
  }, [
    carplayWorker,
    clearRetryTimeout,
    clearStatus,
    getAudioPlayer,
    processAudio,
    renderWorker,
    setStatus,
    startRecording,
    stopRecording,
  ])

  // render worker: renderer-init and decode/render errors (previously console.error only,
  // with no onerror handler at all — an uncaught exception in this worker just vanished).
  useEffect(() => {
    if (!renderWorker) return
    renderWorker.onmessage = ev => {
      const data = ev.data as RenderErrorEvent | undefined
      if (data?.type === 'renderError') {
        setStatus(data.message, 'error', { transient: !data.fatal })
      }
    }
    renderWorker.onerror = ev => {
      console.error('Render worker crashed', ev)
      setStatus(ev.message || 'Video renderer crashed', 'error')
    }
  }, [renderWorker, setStatus])

  // findDevice() -> navigator.usb.getDevices() only ever returns devices this origin is
  // already permitted to use. That permission now comes from the WebUsbAllowDevicesForUrls
  // managed policy provision.sh installs (BUILD_NOTES §28), not from a requestDevice() chooser
  // -- so no user gesture is ever needed, and the old invisible "tap to authorise" button is gone.
  // Last-seen dongle presence, so the POLL_INTERVAL_MS re-check reacts only to CHANGES.
  // Previously checkDevice() ran clearStatus() on EVERY successful poll (every 2s), which
  // wiped the dongle's own link-status line ("Scanning for phone…", "Phone not connected")
  // within 2s of it appearing -- the single piece of diagnostic text this headless dash can
  // show, and exactly what would have said "the phone never joined the dongle's Wi-Fi". On an
  // unchanged poll we now leave the status (and the already-started, idempotent worker) alone;
  // the worker's own link-status / plugged / unplugged / failure events drive the line from here.
  const { settings, loaded: settingsLoaded, update: updateSettings, preview: previewSettings } = useSettings()
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  // CarPlay runs when it is switched on AND no network rule holds it off (s660-netrules.js: the handbrake is on at a
  // network marked "Stop CarPlay while connected to this network"). The hold is the same off as the setting, but is
  // never saved: it ends by itself when the handbrake is released or the unit leaves that network.
  const { rules: netRules, loaded: netRulesLoaded } = useNetRules(NETRULES_POLL_MS)
  const carplayOn = settings.carplayEnabled && !netRules.hold.active
  const carplayOnRef = useRef(carplayOn)
  carplayOnRef.current = carplayOn
  const ready = settingsLoaded && netRulesLoaded
  // The settings CarPlay was last started with: what is on the dongle now, not what is saved.
  const [started, setStarted] = useState<StartSettings | null>(null)

  // Settings > CarPlay > CarPlay off: the dongle is found but never started, so the phone has nothing to
  // join (testing with the phone nearby). Switching it reloads the page, as Reload CarPlay does.
  const devicePresentRef = useRef<string | null>(null)
  const checkDevice = useCallback(
    async () => {
      const found = !!(await findDevice())
      // A ?view= page is a second copy for a screenshot (nav.ts uiFromQuery): it must never take the dongle
      // from the kiosk (2026-11-02: one did, and the dongle reset under the running CarPlay).
      const run = found && carplayOnRef.current && !SCREENSHOT_VIEW
      const state = `${found}/${run}`
      if (state === devicePresentRef.current) return // no change -- don't touch the status
      devicePresentRef.current = state
      setDeviceFound(found)
      if (run) {
        clearStatus()
        const s = settingsRef.current
        setStarted({ handDrive: s.handDrive, fps: s.fps, wifiBand: s.wifiBand, carplayWidth: s.carplayWidth })
        carplayWorker.postMessage({ type: 'start', payload: { config: buildConfig(s) } })
      } else {
        carplayWorker.postMessage({ type: 'stop' })
        setStatus(found ? (settingsRef.current.carplayEnabled ? 'CarPlay is paused (handbrake on, at a network that stops it)' : 'CarPlay is switched off (Settings › CarPlay)') : 'Dongle not connected', 'warn')
      }
    },
    [carplayWorker, setStatus, clearStatus],
  )

  // usb connect/disconnect handling and device check. `navigator.usb.ondisconnect` alone was
  // measured taking 15-30s to fire after a physical unplug on this hardware/browser combo --
  // this is Chromium/the kernel noticing the device is gone, not app logic, and isn't something
  // we can speed up directly. POLL_INTERVAL_MS re-runs the same cheap getDevices()-based check
  // on a short, predictable cadence so a real disconnect is never worse-case-bound by that OS
  // event's own latency.
  useEffect(() => {
    if (!ready) return // start the dongle with the saved settings (and knowing whether it is held off), not the defaults
    if (!carplayOn) return // CarPlay off or held off: the dongle is never started, so nothing to look for
    navigator.usb.onconnect = async () => {
      checkDevice()
    }

    navigator.usb.ondisconnect = async () => {
      checkDevice()
    }

    checkDevice()
    const pollId = setInterval(checkDevice, POLL_INTERVAL_MS)
    return () => clearInterval(pollId)
  }, [carplayWorker, checkDevice, ready, carplayOn])

  // Switching CarPlay on or off (the setting or the hold) reloads the page, as Reload CarPlay does.
  const carplayOnAtLoad = useRef<boolean | null>(null)
  useEffect(() => {
    if (!ready) return
    if (carplayOnAtLoad.current === null) carplayOnAtLoad.current = carplayOn
    else if (carplayOn !== carplayOnAtLoad.current) window.location.reload()
  }, [carplayOn, ready])

  const sendTouchEvent = useCarplayTouch(carplayWorker, DISPLAY_WIDTH, DISPLAY_HEIGHT)

  // Physical controls (OPERA MITM). The native head-unit UI (nav.ts) gets first call at every
  // control; what it does not use is forwarded to CarPlay, and only while CarPlay is streaming.
  const reloadCarplay = useCallback(() => window.location.reload(), []) // same recovery as a failed start
  const toggleWebRef = useRef<() => void>(() => {})
  const refreshNetworkRef = useRef<() => void>(() => {})
  const [pinFixedKnown, setPinFixedKnown] = useState<boolean | null>(null) // from useWebAdmin, polled further down
  // Home Assistant shortcuts (BUILD_NOTES §48): polled every second while the switcher or its PIN entry is up (the
  // lock follows the engine and the phone check), slowly otherwise (only to learn whether it is set up at all).
  const [haFast, setHaFast] = useState(false)
  const ha = useHomeAssistant(haFast ? HA_FAST_POLL_MS : HA_SLOW_POLL_MS)
  const headUnit = useHeadUnit({
    plugged: isPlugged,
    settings,
    update: updateSettings,
    preview: previewSettings,
    reloadCarplay,
    onNetworkChanged: () => refreshNetworkRef.current(),
    toggleWebAdmin: () => toggleWebRef.current(),
    pinFixed: pinFixedKnown,
    ha: haView(ha),
  })
  const haShowing = headUnit.ui.switcher || headUnit.ui.pin?.purpose === 'ha'
  useEffect(() => setHaFast(haShowing), [haShowing])

  // Night mode also changes while CarPlay runs, so it is sent as a command, not only at start. Auto follows the car's
  // lights (nightMode.ts); `vehicle` is polled below, at least every 2 s while Auto is chosen.
  const [autoNight, setAutoNight] = useState(initialAutoNight)
  const night = settings.nightMode === 'night' || (settings.nightMode === 'auto' && autoNight.night)
  useEffect(() => {
    if (!isPlugged) return
    const command = night ? 'enableNightMode' : 'disableNightMode'
    carplayWorker.postMessage({ type: 'key', payload: { command } })
  }, [carplayWorker, isPlugged, night])
  const onHeadUnitControl = headUnit.onControl
  // Stray knob clicks are dropped before anything sees them, the menus and CarPlay alike (knobFilter.ts).
  const knobFilter = useRef(initialKnobFilter)
  const onControl: ControlHandler = useCallback(
    event => {
      const f = filterKnob(knobFilter.current, event, performance.now(), settingsRef.current.knobSensitivity)
      knobFilter.current = f.state
      if (!f.pass) return
      const forCarplay = onHeadUnitControl(event)
      if (!forCarplay || !isPlugged) return
      for (const command of carplayCommandsFor(forCarplay)) {
        carplayWorker.postMessage({ type: 'key', payload: { command } })
      }
    },
    [carplayWorker, onHeadUnitControl, isPlugged],
  )
  useControls(onControl)

  // Poll the Pi only while a native page is up: the stream gets every CPU cycle it can.
  const nativeShowing = !(headUnit.ui.panel === 'carplay' && headUnit.carplayShown)
  const settingsOpen = nativeShowing && headUnit.ui.panel === 'settings'
  const vehicleOpen = nativeShowing && headUnit.ui.panel === 'vehicle'
  // Any native page shows the outside temperature beside the clock, so the slow poll runs on all of them.
  // The gear pop-up shows over every page and CarPlay, at the fast rate so a shift shows promptly.
  const vehicle = useVehicle(
    vehicleOpen || settings.gearPopup > 0 || settings.vsaPopup > 0 ? VEHICLE_POLL_MS : nativeShowing || settings.nightMode === 'auto' ? VEHICLE_STATUS_POLL_MS : null,
  )
  useEffect(() => setAutoNight(s => stepAutoNight(s, vehicle?.live ? vehicle.headlights : null, Date.now())), [vehicle])
  const stats = useSystemStats(nativeShowing ? (settingsOpen ? 2000 : 10000) : null, settingsOpen)
  const networkPageOpen = settingsOpen && headUnit.ui.tab.settings === 'network'
  const { network, refresh: refreshNetwork } = useNetwork(networkPageOpen ? 3000 : null)
  refreshNetworkRef.current = refreshNetwork
  const optionsPageOpen = settingsOpen && headUnit.ui.tab.settings === 'options'
  const { web, toggle: toggleWeb } = useWebAdmin(optionsPageOpen ? 3000 : null)
  toggleWebRef.current = toggleWeb
  useEffect(() => {
    if (web) setPinFixedKnown(web.pinFixed)
  }, [web])

  const isLoading = !isPlugged
  const streamWidth = started?.carplayWidth ?? settings.carplayWidth // what the dongle renders now, not what is saved

  return (
    <div
      style={{ height: '100%', touchAction: 'none' }}
      id={'main'}
      className="App"
    >
      <NativeUi
        ui={headUnit.ui}
        streaming={headUnit.carplayShown}
        phone={isPlugged}
        settings={settings}
        reloadPending={reloadPending(settings, started)}
        dongle={deviceFound === null ? null : !!deviceFound}
        linkStatus={status?.text ?? null}
        stats={stats}
        vehicle={vehicle}
        network={network}
        web={web}
        netRules={netRules}
        pinNotice={headUnit.pinNotice}
        netBusy={headUnit.netBusy}
        holding={headUnit.holding}
        power={headUnit.power}
        lastKey={headUnit.lastKey}
        ha={ha}
        haNotice={headUnit.haNotice}
        streamLabel={`${streamWidth}×${height} ${started?.fps ?? settings.fps}`}
      />
      <div
        id="videoContainer"
        onPointerDown={sendTouchEvent}
        onPointerMove={sendTouchEvent}
        onPointerUp={sendTouchEvent}
        onPointerCancel={sendTouchEvent}
        onPointerOut={sendTouchEvent}
        style={{
          height: `${DISPLAY_HEIGHT}px`,
          width: `${DISPLAY_WIDTH}px`,
          padding: 0,
          margin: '0 auto',
          display: 'flex',
        }}
      >
        <canvas
          ref={canvasRef}
          id="video"
          style={isPlugged ? videoStyle(settings, streamWidth) : { display: 'none' }}
        />
      </div>
      {status && (status.level === 'error' || isLoading) && (
        // Status/error line: sits above the "waiting for phone" spinner while loading;
        // only errors (not routine link-status info) interrupt the video once connected.
        <div
          style={{
            position: 'absolute',
            bottom: isLoading ? 70 : 20,
            left: 0,
            right: 0,
            textAlign: 'center',
            fontFamily: 'sans-serif',
            fontSize: 24,
            fontWeight: 600,
            color: STATUS_TEXT_COLOR,
            textShadow: '0 1px 3px rgba(0,0,0,0.85)',
            pointerEvents: 'none',
            zIndex: 10,
          }}
        >
          {status.text}
        </div>
      )}
    </div>
  )
}

export default App
