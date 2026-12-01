import { app, BrowserWindow, dialog, Menu, nativeTheme, Notification, powerMonitor, type MenuItemConstructorOptions, type MessageBoxOptions } from 'electron'
import { homedir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { pushLabel } from '@shared/status'
import type { AppStatus, NavTarget, OtherRepo } from '@shared/types'
import { NAVIGATE_CHANNEL, STATUS_CHANNEL } from '../channels'
import { findGit } from './git/exec'
import { checkFolder } from './git/detect'
import { createSyncManager } from './git/manager'
import { parseAddFolderUrl } from './deepLink'
import { forgetInFlight } from './git/pullRequest'
import { hostName, peekPending, syncFolder } from './git/sync'
import { registerIpc, throttle } from './ipc'
import { createNoticeRules, type Notice } from './notify'
import { createQuitGuard } from './quitGuard'
import { createRegistry, newFolder, settingsOf, withLearnedRemotes } from './registry'
import { followSettingsFolder, type SettingsFolder } from './settingsFolder'
import { findClones, othersFrom } from './others'
import { createTray } from './tray'
import { watchFolder } from './watch'

// An isolated profile for hands-on testing; must be set before anything reads `userData`.
if (process.env.AUTOSYNC_USER_DATA) app.setPath('userData', process.env.AUTOSYNC_USER_DATA)

/** One running instance: a second launch shows the first one's window. */
const primary = app.requestSingleInstanceLock()
if (!primary) app.exit(0)

const HOST = hostName()

/** Quitting waits for the flush (commit + 5 s push), and for a pass already mid-transfer — but never longer than this. */
const QUIT_CAP_MS = 15_000

/** How often the one-hour pending notice (D7) is re-checked when nothing else changes. */
const NOTICE_TICK_MS = 60_000

let win: BrowserWindow | null = null
let confirmParent: BrowserWindow | null = null
let lastLaunchAtLogin: boolean | null = null
let tray: ReturnType<typeof createTray> | undefined
let gitMissing = false

/** D5: `<userData>/config.json`. Nothing starts syncing until `apply()` hands its folders to the manager. */
const registry = createRegistry(app.getPath('userData'))
const manager = createSyncManager({
  sync: (root, opts) => syncFolder(root, { ...opts, host: HOST }),
  peek: (root) => peekPending(root),
  forgetInFlight,
  watch: watchFolder,
  onChange: () => {
    learnRemotes()
    refresh()
  },
})

/** D35: started with the app (a second instance must never touch it); see `whenReady`. */
let settingsFolder: SettingsFolder | undefined

/** D62: native quit confirmation dialog — attaches to the window only while it is visible and focused (preserves D17). */
async function confirmQuit(): Promise<boolean> {
  const parent = win !== null && !win.isDestroyed() && win.isVisible() && !win.isMinimized() && win.isFocused() ? win : null
  confirmParent = parent
  const opts: MessageBoxOptions = {
    type: 'question',
    title: 'GitHub AutoSync',
    message: 'Quit GitHub AutoSync?',
    detail: 'Your folders will stop syncing until you open GitHub AutoSync again. You can turn this off in Settings.',
    buttons: ['Cancel', 'Quit GitHub AutoSync'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }
  try {
    if (parent !== null) {
      const res = await dialog.showMessageBox(parent, opts)
      return res.response === 1
    }
    if (process.platform === 'darwin') app.focus({ steal: true })
    const res = await dialog.showMessageBox(opts)
    return res.response === 1
  } finally {
    confirmParent = null
  }
}

/** D62: hide UI immediately, flush settings before git folders within `QUIT_CAP_MS`, destroy tray, then exit. */
function flushAndExit(): void {
  if (win !== null && !win.isDestroyed()) win.hide()
  app.dock?.hide()
  const cap = new Promise<void>((resolve) => setTimeout(resolve, QUIT_CAP_MS))
  const flush = Promise.resolve(settingsFolder?.flush())
    .catch(() => undefined)
    .then(() => manager.flushForQuit())
    .catch(() => undefined)
  void Promise.race([flush, cap]).finally(() => {
    tray?.destroy()
    app.exit(0)
  })
}

const quitGuard = createQuitGuard({
  shouldConfirm: () => process.env.AUTOSYNC_E2E !== '1' && registry.get().confirmBeforeQuit,
  confirm: confirmQuit,
  onAlreadyConfirming: () => {
    if (process.platform === 'darwin') app.focus({ steal: true })
    if (confirmParent !== null && !confirmParent.isDestroyed()) confirmParent.focus()
  },
  flushAndExit,
})

/** D53: where each other computer's repo is on this one, and whether its remote is gone, by key; refreshed by `findOthers`. */
let clones = new Map<string, { found: string | null; gone: boolean }>()
/** D54: clones running or failed, by key. */
const cloneState = new Map<string, { cloning: boolean; error: string | null }>()
let finding = false
let findAgain = false

/** The other computers' repos as the window shows them: always from the latest files and config. */
function othersNow(): OtherRepo[] {
  return othersFrom(registry.get(), settingsFolder?.others() ?? [], homedir()).map((o) => ({ ...o, ...clones.get(o.key), ...cloneState.get(o.key) }))
}

/** D53: look for clones on this computer; one run at a time, and one more if asked during it. */
function findOthers(): void {
  if (finding) {
    findAgain = true
    return
  }
  finding = true
  void findClones(othersNow(), registry.get())
    .then((found) => {
      clones = new Map(found.map((o) => [o.key, { found: o.found, gone: o.gone }]))
    })
    .catch((err: unknown) => console.warn(`[others] ${String(err)}`))
    .finally(() => {
      finding = false
      refresh()
      if (findAgain) {
        findAgain = false
        findOthers()
      }
    })
}

/**
 * Item 31: the settings travel only as often as the repo that holds the settings folder pushes.
 * Says so when that is slower than Auto, or when nothing here syncs the folder at all.
 */
function settingsFolderNote(config: ReturnType<typeof registry.get>): string | null {
  const dir = config.settingsFolder
  if (dir === null) return null
  const holder = config.folders.find((f) => dir === f.path || dir.startsWith(`${f.path}${sep}`))
  if (holder === undefined) return 'AutoSync does not sync this folder on this computer, so the settings travel only if something else syncs it.'
  const name = holder.alias ?? basename(holder.path)
  if (!holder.enabled) return `${name} is off here, so the settings do not travel until it is on.`
  const { push } = settingsOf(config, holder)
  if (push === 'manual') return `The settings travel only when you push ${name} by hand.`
  if (push !== 'auto') return `The settings travel only ${pushLabel(push).toLowerCase()}, with the push of ${name}.`
  return null
}

/** The manager runs each folder with its repo's settings (D34). */
function runFolders(): void {
  if (quitGuard.isQuitting()) return
  const config = registry.get()
  manager.setFolders(
    config.folders.map((f) => ({ ...f, settings: settingsOf(config, f) })),
    config.paused,
  )
}

/**
 * D34: a folder's settings key comes from its origin. A pass reads origin, so a folder added before
 * D34 (or whose origin changed) gets it stored here, and its repo's settings apply.
 */
function learnRemotes(): void {
  const next = withLearnedRemotes(registry.get(), new Map(manager.folders().map((f) => [f.id, f.remoteUrl])))
  if (next === null) return
  registry.update(() => next)
  apply()
}

function createWindow(): BrowserWindow {
  const created = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 960,
    minHeight: 620,
    show: false,
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset' as const } : {}),
    webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  })
  // D4: closing the window hides it — the app lives in the menu bar until it is quit.
  created.on('close', (event) => {
    if (quitGuard.isQuitting()) return
    event.preventDefault()
    created.hide()
    app.dock?.hide() // D17: no Dock icon while the app lives only in the menu bar
  })
  created.on('closed', () => {
    if (win === created) win = null
  })
  created.once('ready-to-show', () => created.show())
  // D53: a repo cloned by hand while the app ran shows as "Already on this Mac" once the user comes back to the window.
  created.on('focus', () => findOthers())
  if (process.env.ELECTRON_RENDERER_URL) void created.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void created.loadFile(join(__dirname, '../renderer/index.html'))
  return created
}

function showWindow(): BrowserWindow {
  // Installing git is the one fix made outside the app; opening the window is when it gets noticed.
  void probeGit()
  findOthers()
  void app.dock?.show()
  if (win === null || win.isDestroyed()) {
    win = createWindow()
    return win
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  return win
}

/** Menu bar and notification clicks: show the window, then take it where the click meant. */
function navigate(target: NavTarget): void {
  const shown = showWindow()
  if (shown.webContents.isLoading()) shown.webContents.once('did-finish-load', () => shown.webContents.send(NAVIGATE_CHANNEL, target))
  else shown.webContents.send(NAVIGATE_CHANNEL, target)
}

function status(): AppStatus {
  const config = registry.get()
  const folders = manager.folders()
  return {
    folders,
    paused: config.paused,
    gitMissing: gitMissing || folders.some((f) => f.attention?.kind === 'no-git'),
    hostname: HOST,
    launchAtLogin: config.launchAtLogin,
    confirmBeforeQuit: config.confirmBeforeQuit,
    theme: config.theme,
    settingsFolder: config.settingsFolder,
    settingsFolderMissing: settingsFolder?.missing() ?? false,
    settingsFolderNote: settingsFolderNote(config),
    others: othersNow(),
    computers:
      config.settingsFolder === null
        ? []
        : [
            { name: HOST, savedAt: Math.max(0, ...Object.values(config.repos).map((r) => r.savedAt)) || null, me: true },
            ...(settingsFolder?.others() ?? []).map((f) => ({ name: f.name === '' ? f.macId : f.name, savedAt: f.savedAt || null, me: false })),
          ],
    defaults: config.defaults,
  }
}

async function probeGit(): Promise<void> {
  gitMissing = (await findGit()) === null
  refresh()
}

/** Electron drops a Notification that is garbage-collected before it is clicked; these are held until then. */
const liveNotices = new Set<Notification>()

function notify(notice: Notice): void {
  if (!Notification.isSupported()) return
  const note = new Notification({ title: notice.title, body: notice.body })
  liveNotices.add(note)
  note.on('click', () => {
    liveNotices.delete(note)
    navigate({ folderId: notice.folderId })
  })
  note.on('close', () => liveNotices.delete(note))
  note.show()
}

const noticeRules = createNoticeRules()

/** Every status change fans out here — window, menu bar, notifications — at most four times a second. */
const refresh = throttle(() => {
  if (quitGuard.isQuitting()) return
  const current = status()
  if (win !== null && !win.isDestroyed()) win.webContents.send(STATUS_CHANNEL, current)
  tray?.update(current)
  for (const notice of noticeRules(current, Date.now())) notify(notice)
}, 250)

function apply(): void {
  if (quitGuard.isQuitting()) return
  const config = registry.get()
  runFolders()
  settingsFolder?.changed()
  // D19: the renderer's CSS follows `prefers-color-scheme`, which follows this — nothing else to tell it.
  nativeTheme.themeSource = config.theme
  // A dev build would register the Electron binary itself as a login item.
  if (app.isPackaged && config.launchAtLogin !== lastLaunchAtLogin) {
    app.setLoginItemSettings({ openAtLogin: config.launchAtLogin })
    lastLaunchAtLogin = config.launchAtLogin
  }
}

function appMenu(): Menu | null {
  // Windows and Linux get no menu bar: the tray menu is the app menu there.
  if (process.platform !== 'darwin') return null
  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => navigate({ folderId: null, sheet: 'settings' }) },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ]
  return Menu.buildFromTemplate(template)
}

/** YAZ-6190 D3: handle `github-autosync://add?path=<absPath>` from Docs App (cold start or running). */
const pendingAddUrls: string[] = []
async function handleDeepLink(rawUrl: string): Promise<void> {
  const folderPath = parseAddFolderUrl(rawUrl)
  if (folderPath === null) return
  if (!app.isReady()) {
    pendingAddUrls.push(rawUrl)
    return
  }
  const existing = registry.get().folders.find((f) => f.path === folderPath)
  if (existing !== undefined) {
    if (!existing.enabled) {
      registry.update((c) => ({ ...c, folders: c.folders.map((f) => (f.id === existing.id ? { ...f, enabled: true } : f)) }))
      apply()
    }
    navigate({ folderId: existing.id })
    return
  }
  const verdict = await checkFolder(folderPath, registry.get().folders.map((f) => f.path))
  if (verdict.ok) {
    const added = newFolder(folderPath)
    registry.update((c) => (c.folders.some((f) => f.path === folderPath) ? c : { ...c, folders: [...c.folders, added] }))
    apply()
    findOthers()
    navigate({ folderId: added.id })
  } else {
    showWindow()
  }
}

if (app.isPackaged) app.setAsDefaultProtocolClient('github-autosync')
app.on('open-url', (event, url) => {
  event.preventDefault()
  void handleDeepLink(url)
})

app.on('second-instance', (_event, argv) => {
  const deepLink = argv.find((a) => a.startsWith('github-autosync://'))
  if (deepLink !== undefined) {
    void handleDeepLink(deepLink)
    return
  }
  if (app.isReady()) showWindow()
})

void app.whenReady().then(() => {
  if (!primary) return
  registerIpc({
    registry,
    manager,
    status,
    apply,
    navigate,
    others: {
      find: (key) => othersNow().find((o) => o.key === key),
      mark: (key, state) => {
        if (state === null) cloneState.delete(key)
        else cloneState.set(key, state)
        refresh()
      },
      refresh: findOthers,
    },
  })
  Menu.setApplicationMenu(appMenu())
  tray = createTray(join(app.getAppPath(), 'resources', 'tray'), {
    open: navigate,
    openWindow: showWindow,
    syncAll: () => void manager.syncNow(null),
    quit: () => app.quit(),
  })
  // D51: a pause for a while that ended while the app was closed is over.
  if (registry.get().folders.some((f) => f.pausedUntil !== undefined && f.pausedUntil <= Date.now())) {
    registry.update((c) => ({ ...c, folders: c.folders.map(({ pausedUntil, ...f }) => (pausedUntil !== undefined && pausedUntil > Date.now() ? { ...f, pausedUntil } : f)) }))
  }
  // D35: settings taken from another computer apply at once.
  settingsFolder = followSettingsFolder(registry, {
    host: HOST,
    onChange: () => {
      runFolders()
      findOthers()
      refresh()
    },
  })
  apply() // D3: app start is a pass per enabled folder
  while (pendingAddUrls.length > 0) void handleDeepLink(pendingAddUrls.shift()!)
  // D3: a lid that just opened is when the other computer's changes are most likely waiting.
  powerMonitor.on('resume', () => manager.notifyWake())
  powerMonitor.on('unlock-screen', () => manager.notifyWake())
  powerMonitor.on('shutdown', () => quitGuard.markShutdown())
  setInterval(refresh, NOTICE_TICK_MS).unref()
  app.on('activate', showWindow)
  // D4: start in the menu bar; only a first run (nothing to sync yet) opens the window.
  if (registry.get().folders.length === 0) showWindow()
  else {
    app.dock?.hide()
    void probeGit()
  }
})

// The window hides rather than closes, so this only fires on the way out; without a listener Electron would quit.
app.on('window-all-closed', () => undefined)

// Quit (⌘Q, Alfred Quit All, Dock Quit, tray Quit): confirm when enabled (D62), flush, then exit —
// `app.exit` runs no quit events, so this handler never sees its own exit.
app.on('before-quit', (event) => {
  if (!primary) return
  event.preventDefault()
  quitGuard.requestQuit()
})
