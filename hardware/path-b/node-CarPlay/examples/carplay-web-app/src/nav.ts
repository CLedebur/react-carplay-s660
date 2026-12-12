import { Control } from './controls'
import { CycleKey } from './settings'
import { ACCENT_IDS, AccentId } from './accent'

// Navigation of the native head-unit UI. Pure, so the knob behaviour is unit-tested without React.
export type Panel = 'carplay' | 'vehicle' | 'settings'
export type PowerAction = 'restart' | 'shutdown'
// Home Assistant shortcuts (hardware/path-b/s660-ha.js, BUILD_NOTES §48): a row of three above the switcher's panels.
export type HaShortcut = 1 | 2 | 3
export type HaHold = 'ha1' | 'ha2' | 'ha3'
// Buttons that need the knob held down, so a stray press cannot do them.
export type HoldAction = PowerAction | 'reload' | HaHold
export const haHold = (n: HaShortcut): HaHold => `ha${n}` as HaHold
export const haShortcutOf = (a: HoldAction): HaShortcut | null => (a === 'ha1' ? 1 : a === 'ha2' ? 2 : a === 'ha3' ? 3 : null)

// What the switcher needs to know about Home Assistant. The server decides the lock; this only mirrors it.
export interface HaView {
  shown: boolean // set up on the web interface: the row is there
  unlocked: boolean // engine + phone, or the PIN
  pinAvailable: boolean // a fixed PIN is set and not blocked after too many wrong tries
  holdMs?: number // how long the knob is held on a shortcut (web page; 0 = Instant). Missing: HA_HOLD_MS
}
export const HA_HIDDEN: HaView = { shown: false, unlocked: false, pinAvailable: false }

export type SettingsTab = 'status' | 'options' | 'carplay' | 'network' | 'display' | 'power'
export type VehicleTab = 'drive' | 'engine' | 'tuning' | 'dynamics' | 'body' | 'battery' | 'diag'
export type TabId = SettingsTab | VehicleTab

// What the knob can land on. rail:* is the left rail, sw:* the hold-Mode switcher, tab:* a tab in the
// bar under the title strip, opt:* a setting. The rest are buttons on the Settings tabs.
export type FocusId =
  | 'rail:carplay'
  | 'rail:vehicle'
  | 'rail:settings'
  | 'sw:carplay'
  | 'sw:vehicle'
  | 'sw:settings'
  | `sw:${HaHold}`
  | `tab:${TabId}`
  | `opt:${CycleKey}`
  | 'netConnect'
  | 'webAdmin'
  | 'webPin' // Change the web interface PIN: opens the knob's PIN entry
  | 'aspect'
  | 'aspectReset'
  | 'pane' // inside a read-only tab: the knob scrolls its page
  | `acc:${AccentId}` // a colour in the highlight-colour picker (Display tab)
  | HoldAction

export interface Tab<T extends TabId> {
  id: T
  label: string
  items: FocusId[] // what the knob can reach once it is pushed into the tab; empty = read-only (the knob scrolls it)
}

// The first tab of each list is the one shown when the panel opens.
export const SETTINGS_TABS: Tab<SettingsTab>[] = [
  { id: 'status', label: 'Status', items: [] },
  { id: 'options', label: 'Options', items: ['opt:autoRunCarplay', 'opt:knobSensitivity', 'opt:units', 'opt:distanceUnits', 'opt:clock', 'opt:gearPopup', 'opt:vsaPopup', 'opt:driveLog', 'webAdmin', 'webPin'] },
  { id: 'carplay', label: 'CarPlay', items: ['opt:carplayEnabled', 'opt:handDrive', 'opt:fps', 'opt:wifiBand', 'opt:nightMode'] },
  { id: 'network', label: 'Network', items: ['netConnect'] },
  { id: 'display', label: 'Display', items: ['opt:accent', 'aspect', 'aspectReset', 'opt:carplayShape', 'opt:carplayWidth'] },
  { id: 'power', label: 'Power', items: ['reload', 'restart', 'shutdown'] },
]
export const VEHICLE_TABS: Tab<VehicleTab>[] = [
  { id: 'drive', label: 'Drive', items: [] },
  { id: 'engine', label: 'Engine', items: [] },
  { id: 'tuning', label: 'Tuning', items: [] },
  { id: 'dynamics', label: 'Dynamics', items: [] },
  { id: 'body', label: 'Body', items: [] },
  { id: 'battery', label: 'Battery', items: [] },
  { id: 'diag', label: 'Diag', items: [] },
]

export const tabsOf = (panel: Panel): Tab<TabId>[] =>
  panel === 'settings' ? SETTINGS_TABS : panel === 'vehicle' ? VEHICLE_TABS : []

export interface UiState {
  panel: Panel
  switcher: boolean
  focus: FocusId
  tab: { settings: SettingsTab; vehicle: VehicleTab } // the tab each panel shows
  pattern: boolean // the full-screen aspect test pattern is up: the knob adjusts the ratio
  fine: boolean // ...in small steps
  pin: PinEntry | null // the knob's PIN entry is up (Settings > Options > Web interface PIN, or a locked HA shortcut)
}

// Six digits with the knob: turning picks the digit under the cursor, a push takes it and moves on, Back takes the
// last one back (or, with none, leaves). A fixed PIN must be entered first ('current') before a new one is asked
// for twice; with none set yet the entry starts at 'new'. 'busy' waits on the unit's answer.
export const PIN_LENGTH = 6
// purpose 'ha': the same entry unlocks the Home Assistant shortcuts (only the 'current' stage); it is drawn over
// everything, CarPlay included, and leaving it goes back to the switcher on that shortcut.
export interface PinEntry {
  purpose: 'web' | 'ha'
  shortcut: HaShortcut | null // purpose 'ha': the shortcut that was pushed
  stage: 'current' | 'new' | 'confirm' | 'busy'
  entered: string
  digit: number // the digit under the cursor
  current: string // what was entered at 'current', sent with the new one
  next: string // the new PIN, while it is asked for again
  error: string | null
}
export const startPin = (fixed: boolean): PinEntry => ({ purpose: 'web', shortcut: null, stage: fixed ? 'current' : 'new', entered: '', digit: 0, current: '', next: '', error: null })
export const startHaPin = (n: HaShortcut): PinEntry => ({ ...startPin(true), purpose: 'ha', shortcut: n })

// The unit's answer to an HA unlock: back to the switcher on that shortcut, now unlocked; or try again.
export const haPinChecked = (ui: UiState, error: string | null): UiState => {
  if (!ui.pin || ui.pin.purpose !== 'ha') return ui
  const n = ui.pin.shortcut ?? 1
  if (error === null) return { ...ui, pin: null, switcher: true, focus: `sw:${haHold(n)}` }
  return { ...ui, pin: { ...startHaPin(n), error } }
}

// The unit's answer to a 'current' check.
export const pinChecked = (ui: UiState, ok: boolean): UiState =>
  !ui.pin ? ui : { ...ui, pin: ok ? { ...ui.pin, stage: 'new', entered: '', digit: 0, error: null } : { ...startPin(true), error: 'Wrong PIN. Try again, or BACK to leave.' } }

// The unit's answer to the save: done closes the entry; a failure starts again.
export const pinSaved = (ui: UiState, error: string | null, fixed: boolean): UiState =>
  !ui.pin ? ui : error === null ? { ...ui, pin: null, focus: 'webPin' } : { ...ui, pin: { ...startPin(fixed), error } }

const firstTabs = { settings: SETTINGS_TABS[0].id, vehicle: VEHICLE_TABS[0].id }
export const initialUi: UiState = { panel: 'carplay', switcher: false, focus: 'rail:carplay', tab: firstTabs, pattern: false, fine: false, pin: null }

// Opening a panel that has tabs puts the knob on its first tab; CarPlay has none, so it stays on the rail.
// ?view=vehicle.battery opens that panel on that tab: for screenshots of a page without the knob.
export const uiFromQuery = (search: string): UiState => {
  const [panel, tab, extra] = (new URLSearchParams(search).get('view') || '').split('.')
  if (panel !== 'vehicle' && panel !== 'settings') return initialUi
  const ui = openPanel(panel)
  const t = tabsOf(panel).find(x => x.id === tab)
  if (!t) return ui
  const focus: FocusId = t.id === 'display' && extra === 'picker' ? 'acc:carnivalYellow2' : t.id === 'options' && extra === 'pin' ? 'webPin' : `tab:${t.id}` // ?view=settings.display.picker
  const pin = focus === 'webPin' ? { ...startPin(true), entered: '42', digit: 7 } : null // ?view=settings.options.pin
  return { ...ui, focus, pin, tab: panel === 'vehicle' ? { ...ui.tab, vehicle: t.id as VehicleTab } : { ...ui.tab, settings: t.id as SettingsTab } }
}

export const openPanel = (panel: Panel): UiState => {
  const tabs = tabsOf(panel)
  return { ...initialUi, panel, focus: tabs.length ? `tab:${tabs[0].id}` : `rail:${panel}` }
}
export const openSwitcher = (ui: UiState): UiState => ({ ...ui, switcher: true, focus: `sw:${ui.panel}` })
export const closeSwitcher = (ui: UiState): UiState => ({ ...ui, switcher: false, focus: `rail:${ui.panel}` })

// CarPlay owns the panel only when its video is up, on its panel, with no switcher over it.
// Before the phone connects the CarPlay panel is the native "waiting for your phone" page.
export const isCarplayView = (ui: UiState, streaming: boolean): boolean =>
  ui.panel === 'carplay' && streaming && !ui.switcher && !ui.pin

// The tab being shown on a panel without tabs is none.
export const currentTab = (ui: UiState): Tab<TabId> | null =>
  tabsOf(ui.panel).find(t => t.id === (ui.panel === 'settings' ? ui.tab.settings : ui.tab.vehicle)) ?? null

// True while the knob is inside a tab's controls (as opposed to on the rail or the tab bar).
export const inTab = (ui: UiState): boolean => !!currentTab(ui)?.items.includes(ui.focus)

// Knob order, one level at a time: the three rail items; push opens a panel and moves to its tab bar,
// where the knob walks only the tabs (each one shows as the knob lands on it); push on a tab with
// controls loops over just those. Back climbs one level.
// In the switcher the HA row comes first: the focus opens on the current panel (CarPlay by default), so turning
// the knob anticlockwise goes up into the row (Shortcut 3, then 2, then 1).
export const focusRing = (ui: UiState, ha: HaView = HA_HIDDEN): FocusId[] => {
  if (ui.switcher) return [...(ha.shown ? (['sw:ha1', 'sw:ha2', 'sw:ha3'] as FocusId[]) : []), 'sw:carplay', 'sw:vehicle', 'sw:settings']
  if (ui.focus === 'pane') return ['pane']
  if (ui.focus.startsWith('acc:')) return ACCENT_IDS.map((id): FocusId => `acc:${id}`)
  if (inTab(ui)) return currentTab(ui)!.items
  if (ui.focus.startsWith('tab:')) return tabsOf(ui.panel).map((t): FocusId => `tab:${t.id}`)
  return ['rail:carplay', 'rail:vehicle', 'rail:settings']
}

const withTab = (ui: UiState, focus: FocusId): UiState => {
  if (!focus.startsWith('tab:')) return { ...ui, focus }
  const id = focus.slice(4) as TabId
  return { ...ui, focus, tab: ui.panel === 'settings' ? { ...ui.tab, settings: id as SettingsTab } : { ...ui.tab, vehicle: id as VehicleTab } }
}

const step = (ui: UiState, dir: 1 | -1, ha: HaView = HA_HIDDEN): UiState => {
  const ring = focusRing(ui, ha)
  const at = Math.max(0, ring.indexOf(ui.focus))
  return withTab(ui, ring[(at + dir + ring.length) % ring.length])
}

export interface NativeResult {
  ui: UiState
  // The knob was pressed on a hold-to-confirm button: the caller times the hold.
  hold?: HoldAction
  // The knob was pressed on a setting: the caller steps it to its next value.
  cycle?: CycleKey
  // The knob was pressed on the web interface row: the caller switches it on or off.
  toggleWeb?: boolean
  // The knob was pressed on Change PIN: the caller opens the entry (it knows whether a PIN is set).
  openPin?: boolean
  // The current PIN was entered: the caller asks the unit, then calls pinChecked().
  pinCheck?: string
  // A locked HA shortcut's PIN was entered: the caller asks the unit, then calls haPinChecked().
  haUnlock?: string
  // The new PIN was entered twice: the caller saves it, then calls pinSaved().
  pinSave?: { current: string; next: string }
  // The knob was pressed on "connect through the phone": the caller brings that link up.
  connect?: 'bluetooth'
  // The test pattern is up and the knob turned: the caller moves the glass ratio one step.
  aspect?: 1 | -1
  // The knob was pressed on "reset the ratio".
  resetAspect?: boolean
  // A colour was picked in the highlight-colour picker: the caller saves it.
  accent?: AccentId
  // The user asked for CarPlay (rail, switcher or Back), which also overrides "don't auto-run".
  opensCarplay?: boolean
  // Inside a read-only tab the knob turned: the caller scrolls the page one step down (1) or up (-1).
  scroll?: 1 | -1
}

// A press (not a release, not a repeat) of a control other than Mode, while a native view is up.
// Mode is timed by the caller because a tap and a hold differ.
// `accent` is the saved highlight colour: the picker opens on it.
const pinKey = (ui: UiState, p: PinEntry, control: Control): NativeResult => {
  if (p.stage === 'busy') return { ui }
  const set = (next: Partial<PinEntry>): UiState => ({ ...ui, pin: { ...p, ...next } })
  switch (control) {
    case 'knobCw':
      return { ui: set({ digit: (p.digit + 1) % 10 }) }
    case 'knobCcw':
      return { ui: set({ digit: (p.digit + 9) % 10 }) }
    case 'back':
      if (p.entered) return { ui: set({ entered: p.entered.slice(0, -1), digit: 0 }) }
      if (p.purpose === 'ha') return { ui: { ...ui, pin: null, switcher: true, focus: `sw:${haHold(p.shortcut ?? 1)}` } }
      return { ui: { ...ui, pin: null, focus: 'webPin' } }
    case 'knobPush': {
      const entered = p.entered + p.digit
      if (entered.length < PIN_LENGTH) return { ui: set({ entered, digit: 0, error: null }) }
      if (p.purpose === 'ha') return { ui: set({ stage: 'busy', entered: '', digit: 0 }), haUnlock: entered }
      if (p.stage === 'current') return { ui: set({ stage: 'busy', entered: '', digit: 0, current: entered }), pinCheck: entered }
      if (p.stage === 'new') return { ui: set({ stage: 'confirm', entered: '', digit: 0, next: entered, error: null }) }
      if (entered !== p.next) return { ui: set({ stage: 'new', entered: '', digit: 0, next: '', error: 'The two did not match. Enter the new PIN again.' }) }
      return { ui: set({ stage: 'busy', entered: '', digit: 0 }), pinSave: { current: p.current, next: entered } }
    }
    default:
      return { ui }
  }
}

export const nativeKey = (ui: UiState, control: Control, accent: AccentId = 'carnivalYellow2', ha: HaView = HA_HIDDEN): NativeResult => {
  if (ui.pin && !ui.switcher) return pinKey(ui, ui.pin, control)
  if (ui.pattern) {
    switch (control) {
      case 'knobCw':
        return { ui, aspect: 1 }
      case 'knobCcw':
        return { ui, aspect: -1 }
      case 'knobPush':
        return { ui: { ...ui, fine: !ui.fine } }
      case 'back':
        return { ui: { ...ui, pattern: false, fine: false } }
      default:
        return { ui }
    }
  }
  // The highlight-colour picker: the knob walks the 14 paints, push picks one, Back keeps the old one.
  if (ui.focus.startsWith('acc:') && !ui.switcher) {
    switch (control) {
      case 'knobCw':
        return { ui: step(ui, 1) }
      case 'knobCcw':
        return { ui: step(ui, -1) }
      case 'knobPush':
        return { ui: { ...ui, focus: 'opt:accent' }, accent: ui.focus.slice(4) as AccentId }
      case 'back':
        return { ui: { ...ui, focus: 'opt:accent' } }
      default:
        return { ui }
    }
  }
  if (ui.focus === 'pane' && !ui.switcher) {
    switch (control) {
      case 'knobCw':
        return { ui, scroll: 1 }
      case 'knobCcw':
        return { ui, scroll: -1 }
      case 'back':
        return { ui: { ...ui, focus: `tab:${currentTab(ui)!.id}` } } // back onto the tab bar
      default:
        return { ui }
    }
  }
  switch (control) {
    case 'knobCw':
      return { ui: step(ui, 1, ha) }
    case 'knobCcw':
      return { ui: step(ui, -1, ha) }
    case 'back':
      if (ui.switcher) return { ui: closeSwitcher(ui) }
      if (inTab(ui)) return { ui: { ...ui, focus: `tab:${currentTab(ui)!.id}` } } // out of the tab, onto its title
      if (ui.focus.startsWith('tab:')) return { ui: { ...ui, focus: `rail:${ui.panel}` } } // off the tab bar, onto the rail
      return { ui: ui.panel === 'carplay' ? ui : openPanel('carplay'), opensCarplay: true }
    case 'knobPush': {
      const f = ui.focus
      if (f === 'reload' || f === 'restart' || f === 'shutdown') return { ui, hold: f }
      if (f === 'sw:ha1' || f === 'sw:ha2' || f === 'sw:ha3') {
        const n = Number(f.slice(5)) as HaShortcut
        if (!ha.shown) return { ui }
        if (ha.unlocked) return { ui, hold: haHold(n) }
        // Locked: the PIN unlocks it, if there is one to use (the button says why not, otherwise).
        return ha.pinAvailable ? { ui: { ...ui, switcher: false, pin: startHaPin(n) } } : { ui }
      }
      if (f === 'netConnect') return { ui, connect: 'bluetooth' }
      if (f === 'webAdmin') return { ui, toggleWeb: true }
      if (f === 'webPin') return { ui, openPin: true }
      if (f === 'aspect') return { ui: { ...ui, pattern: true, fine: false } }
      if (f === 'aspectReset') return { ui, resetAspect: true }
      if (f === 'opt:accent') return { ui: { ...ui, focus: `acc:${accent}` } } // opens the picker
      if (f.startsWith('opt:')) return { ui, cycle: f.slice(4) as CycleKey }
      if (f.startsWith('tab:')) {
        const items = currentTab(ui)?.items ?? []
        return { ui: { ...ui, focus: items.length ? items[0] : 'pane' } } // a read-only tab: the knob scrolls it
      }
      const panel = f.split(':')[1] as Panel
      return { ui: openPanel(panel), opensCarplay: panel === 'carplay' }
    }
    default:
      return { ui }
  }
}
