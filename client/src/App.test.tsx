import { afterEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { AutoSyncApi } from '@shared/api'
import type { ActivityPage, AppStatus, FolderVerdict, NavTarget } from '@shared/types'
import { App } from './App'
import { platform } from './lib/platform'
import { makeEntry, makeFolder, makeStatus } from '@shared/testFixtures'
import { clock } from '@shared/status'

let root: Root
let container: HTMLElement
let navigate: (target: NavTarget) => void

function mockApi(status: AppStatus) {
  const api = {
    getStatus: vi.fn(async () => status),
    onStatus: vi.fn(() => () => {}),
    onNavigate: vi.fn((listener: (target: NavTarget) => void) => {
      navigate = listener
      return () => {}
    }),
    pickFolder: vi.fn(async (): Promise<string | null> => null),
    checkFolder: vi.fn(async (): Promise<FolderVerdict> => ({ ok: false, path: '', reason: 'not-git' })),
    addFolder: vi.fn(async () => status),
    removeFolder: vi.fn(async () => status),
    setFolderEnabled: vi.fn(async () => status),
    setPaused: vi.fn(async () => status),
    syncNow: vi.fn(async () => {}),
    resendPullRequest: vi.fn(async () => {}),
    activity: vi.fn(async (): Promise<ActivityPage> => ({ entries: [], cursor: null })),
    setLaunchAtLogin: vi.fn(),
    setConfirmBeforeQuit: vi.fn(async () => status),
    setTheme: vi.fn(async () => status),
    setRepoSettings: vi.fn(async () => status),
    pickSettingsFolder: vi.fn(async (): Promise<string | null> => null),
    setSettingsFolder: vi.fn(async () => status),
    listFolders: vi.fn(async (_id: string, rel: string): Promise<string[]> => (rel === '' ? ['docs', 'app'] : [])),
    pushOutside: vi.fn(async () => {}),
    pauseFolder: vi.fn(async () => status),
    addOther: vi.fn(async (): Promise<FolderVerdict> => ({ ok: true, path: '/x', warning: null, offline: false })),
    cloneOther: vi.fn(async () => {}),
    hideOther: vi.fn(async () => status),
    setDefaults: vi.fn(async () => status),
    showInFinder: vi.fn(),
    openExternal: vi.fn(),
    copyText: vi.fn(),
    showFolderMenu: vi.fn(async () => {}),
    setAlias: vi.fn(async () => status),
    openInTerminal: vi.fn(),
    openInEditor: vi.fn(),
  } satisfies AutoSyncApi
  window.autosync = api
  return api
}

async function mount(status: AppStatus) {
  const api = mockApi(status)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  await act(async () => root.render(<App />))
  return api
}

afterEach(() => {
  act(() => root.unmount())
  document.body.innerHTML = ''
  vi.useRealTimers()
})

function button(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text))
  if (!found) throw new Error(`no button "${text}"`)
  return found
}

async function click(el: HTMLElement) {
  await act(async () => el.click())
}

const dialog = () => document.querySelector('[role="dialog"]')

async function shortcut(key: string) {
  const mod = platform.mac ? { metaKey: true } : { ctrlKey: true }
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey: true, ...mod })))
}
const oneFolder = makeStatus([makeFolder({ id: 'notes', name: 'notes', lastSyncedAt: Date.now() })])

describe('confirmations (D15)', () => {
  it('turning a folder off waits for the confirm button', async () => {
    const api = await mount(oneFolder)
    await click(button('notes'))
    await click(document.querySelector<HTMLButtonElement>('[role="switch"]')!)

    expect(dialog()?.getAttribute('aria-label')).toBe('Turn off syncing for “notes”?')
    expect(document.activeElement).toBe(button('Cancel'))
    expect(api.setFolderEnabled).not.toHaveBeenCalled()

    await click(button('Turn off syncing'))
    expect(api.setFolderEnabled).toHaveBeenCalledWith('notes', false)
    expect(dialog()).toBeNull()
  })

  it('pause all waits for the confirm button; Cancel does nothing', async () => {
    const api = await mount(oneFolder)
    await click(button('Pause all'))
    expect(dialog()?.getAttribute('aria-label')).toBe('Pause syncing for all folders?')
    expect(document.activeElement).toBe(button('Cancel'))

    await click(button('Cancel'))
    expect(dialog()).toBeNull()
    expect(api.setPaused).not.toHaveBeenCalled()

    await click(button('Pause all'))
    await click(button('Pause all 1 folders'))
    expect(api.setPaused).toHaveBeenCalledWith(true)
  })

  it('Escape cancels', async () => {
    const api = await mount(oneFolder)
    await click(button('notes'))
    await click(button('Remove'))
    expect(dialog()?.getAttribute('aria-label')).toBe('Remove “notes”?')

    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    expect(dialog()).toBeNull()
    expect(api.removeFolder).not.toHaveBeenCalled()
  })
})

it('Sync all now acts immediately — it is not an on/off change', async () => {
  const api = await mount(oneFolder)
  await click(button('Sync all now'))
  expect(api.syncNow).toHaveBeenCalledWith(null)
})

it('shows the first-run screen with no folders', async () => {
  await mount(makeStatus([]))
  expect(container.textContent).toContain('Keep your folders in sync — automatically')
  expect(button('Sync all now').disabled).toBe(true)
})

it('folder page: problem card copies its prompt, activity collapses bursts', async () => {
  // Midday, so the whole history lands in "Today" (the only day open by default).
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 8, 27, 12))
  const now = Date.now()
  const folder = makeFolder({
    id: 'notes',
    name: 'notes',
    state: 'attention',
    attention: { kind: 'conflict', conflicts: [{ original: 'a.md', copy: 'a (conflict Mac-Studio, 2026-09-27).md' }] },
    lastSyncedAt: now,
  })
  const api = await mount(makeStatus([folder]))
  api.activity.mockResolvedValue({
    entries: [
      makeEntry({ sha: 'c1', time: now - 60_000, kind: 'conflict', host: 'Mac-Studio' }),
      makeEntry({ sha: 's1', time: now - 120_000 }),
      makeEntry({ sha: 's2', time: now - 180_000 }),
      makeEntry({ sha: 's3', time: now - 240_000 }),
      makeEntry({ sha: 'm1', time: now - 300_000, kind: 'manual', host: 'Yasin', subject: 'Tidy up' }),
    ],
    cursor: null,
  })
  await click(button('notes'))

  expect(container.textContent).toContain('Still syncing — but something needs you')
  expect(container.textContent).toContain('1 file was edited on two computers')
  expect(container.textContent).toContain(`Sent 3 times from ${platform.here}`)
  expect(container.textContent).toContain('Committed by Yasin: Tidy up')

  await click(button('Copy AI prompt'))
  expect(api.copyText).toHaveBeenCalledWith(expect.stringContaining(folder.path))
  expect(button('Copied — paste into AI')).toBeTruthy()

  await click(button('I fixed it — check again'))
  expect(api.syncNow).toHaveBeenCalledWith('notes')
})

describe('folder shortcuts', () => {
  it('Reveal in file manager and View on GitHub act on the selected folder', async () => {
    const api = await mount(oneFolder)
    await click(button('notes'))
    await shortcut('F')
    expect(api.showInFinder).toHaveBeenCalledWith('notes')
    await shortcut('G')
    expect(api.openExternal).toHaveBeenCalledWith('https://github.com/yasin/notes')
  })

  it('do nothing on All folders or while a sheet is open', async () => {
    const api = await mount(oneFolder)
    await shortcut('F')
    await shortcut('G')
    await click(button('notes'))
    await click(button('Remove'))
    await shortcut('F')
    expect(api.showInFinder).not.toHaveBeenCalled()
    expect(api.openExternal).not.toHaveBeenCalled()
  })

  it('need the modifier and Shift', async () => {
    const api = await mount(oneFolder)
    await click(button('notes'))
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'F', shiftKey: true })))
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, ctrlKey: true })))
    expect(api.showInFinder).not.toHaveBeenCalled()
  })
})

describe('folder right-click menu (D18)', () => {
  const rightClick = (el: Element) =>
    act(async () => void el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))

  it('right-clicking a sidebar or overview row asks main for the native menu', async () => {
    const api = await mount(oneFolder)
    await rightClick(document.querySelector('.ov-row')!)
    expect(api.showFolderMenu).toHaveBeenCalledWith('notes')
    expect(container.textContent).toContain('All folders')

    await rightClick(button('notes'))
    expect(api.showFolderMenu).toHaveBeenCalledTimes(2)
  })

  it('menu "Turn off syncing…" opens the confirm sheet, not the API', async () => {
    const api = await mount(oneFolder)
    await act(async () => navigate({ folderId: 'notes', sheet: 'folder-off' }))
    expect(dialog()?.getAttribute('aria-label')).toBe('Turn off syncing for “notes”?')
    expect(api.setFolderEnabled).not.toHaveBeenCalled()
  })

  it('rename saves the trimmed nickname, or clears it when blank', async () => {
    const api = await mount(oneFolder)
    const rename = async (value: string) => {
      await act(async () => navigate({ folderId: 'notes', sheet: 'rename' }))
      expect(dialog()?.getAttribute('aria-label')).toBe('Rename in AutoSync')
      const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!
      expect(document.activeElement).toBe(input)
      expect(input.value).toBe('notes')
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      return input
    }

    await rename('  Journal  ')
    await click(button('Save'))
    expect(api.setAlias).toHaveBeenLastCalledWith('notes', 'Journal')
    expect(dialog()).toBeNull()

    const input = await rename('   ')
    await act(async () => void input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(api.setAlias).toHaveBeenLastCalledWith('notes', null)
  })

  it('menu "Copy AI prompt" copies the folder\'s prompt', async () => {
    const folder = makeFolder({ id: 'notes', state: 'attention', attention: { kind: 'no-identity' } })
    const api = await mount(makeStatus([folder]))
    await act(async () => navigate({ folderId: 'notes', copyPrompt: true }))
    expect(api.copyText).toHaveBeenCalledWith(expect.stringContaining(folder.path))
  })
})

describe('theme (D19)', () => {
  it('the Settings sheet shows the current theme and applies a new one at once', async () => {
    const api = await mount(makeStatus([makeFolder({ id: 'notes' })], { theme: 'system' }))
    await act(async () => navigate({ folderId: null, sheet: 'settings' }))
    const radio = (label: string) => [...document.querySelectorAll('[role="radiogroup"][aria-label="Theme"] [role="radio"]')].find((b) => b.textContent === label)!
    expect(radio('System').getAttribute('aria-checked')).toBe('true')
    expect(radio('Dark').getAttribute('aria-checked')).toBe('false')

    await click(radio('Dark') as HTMLButtonElement)

    expect(api.setTheme).toHaveBeenCalledWith('dark')
  })
})

describe('confirm before quitting (D62)', () => {
  it('renders directly below Open at login and calls setConfirmBeforeQuit(false) when toggled off', async () => {
    const api = await mount(makeStatus([makeFolder({ id: 'notes' })], { confirmBeforeQuit: true }))
    await act(async () => navigate({ folderId: null, sheet: 'settings' }))

    const titles = [...document.querySelectorAll('[role="dialog"] .set .t')].map((el) => el.textContent)
    const loginIdx = titles.indexOf('Open at login')
    expect(loginIdx).toBeGreaterThanOrEqual(0)
    expect(titles[loginIdx + 1]).toBe('Confirm before quitting')

    const toggle = document.querySelector<HTMLButtonElement>('[role="dialog"] button[role="switch"][aria-label="Confirm before quitting"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    expect(toggle.classList.contains('on')).toBe(true)

    const expectedDetail = platform.mac
      ? 'Ask before quitting so ⌘Q or Alfred Quit All does not stop syncing by accident.'
      : 'Ask before quitting so shortcuts do not stop syncing by accident.'
    expect(dialog()?.textContent).toContain(expectedDetail)

    await click(toggle)
    expect(api.setConfirmBeforeQuit).toHaveBeenCalledWith(false)
  })

  it('renders unchecked when confirmBeforeQuit is false and calls setConfirmBeforeQuit(true) on click', async () => {
    const api = await mount(makeStatus([makeFolder({ id: 'notes' })], { confirmBeforeQuit: false }))
    await act(async () => navigate({ folderId: null, sheet: 'settings' }))

    const toggle = document.querySelector<HTMLButtonElement>('[role="dialog"] button[role="switch"][aria-label="Confirm before quitting"]')!
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    expect(toggle.classList.contains('on')).toBe(false)

    await click(toggle)
    expect(api.setConfirmBeforeQuit).toHaveBeenCalledWith(true)
  })
})

describe('sync settings (D34, D35)', () => {
  async function change(select: HTMLSelectElement, value: string) {
    await act(async () => {
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  it('the folder page changes its repo push and pull, keeping the other fields', async () => {
    const api = await mount(oneFolder)
    await click(button('notes'))
    await click(button('Sync settings')) // folded by default
    await change(document.querySelector('select[aria-label="Push"]')!, '60')
    expect(api.setRepoSettings).toHaveBeenLastCalledWith('notes', { push: 60, pull: 1, paths: null, beforePush: null })
    await change(document.querySelector('select[aria-label="Pull"]')!, 'manual')
    expect(api.setRepoSettings).toHaveBeenLastCalledWith('notes', { push: 'auto', pull: 'manual', paths: null, beforePush: null })
  })

  it('waits for the first sync before a folder with an unknown repo can change them', async () => {
    await mount(makeStatus([makeFolder({ id: 'notes', name: 'notes', repo: null })]))
    await click(button('notes'))
    await click(button('Sync settings')) // folded by default
    expect(document.querySelector<HTMLSelectElement>('select[aria-label="Push"]')!.disabled).toBe(true)
  })

  it('picks folders one level at a time and saves them; a parent covers its children (D44)', async () => {
    const api = await mount(oneFolder)
    api.listFolders.mockImplementation(async (_id: string, rel: string) => (rel === '' ? ['app', 'docs'] : rel === 'docs' ? ['docs/notes'] : []))
    await click(button('notes'))
    await click(button('Sync settings')) // folded by default
    await click(button('Choose folders…'))
    await click(document.querySelectorAll<HTMLInputElement>('input[name="scope"]')[1]!)
    expect(button('Save').disabled).toBe(true) // nothing picked yet

    await click(document.querySelector<HTMLButtonElement>('button[aria-label="Open docs"]')!)
    await click(document.querySelector<HTMLInputElement>('input[aria-label="docs/notes"]')!)
    await click(document.querySelector<HTMLInputElement>('input[aria-label="docs"]')!)
    expect(document.querySelector<HTMLInputElement>('input[aria-label="docs/notes"]')!.disabled).toBe(true)
    await click(button('Save'))
    expect(api.setRepoSettings).toHaveBeenLastCalledWith('notes', { push: 'auto', pull: 1, paths: ['docs'], beforePush: null })
  })

  it('lists changes outside the picks, and Push these now asks first (D46)', async () => {
    const outside = [{ status: 'M' as const, path: 'app/db.sqlite' }]
    const api = await mount(makeStatus([makeFolder({ id: 'notes', name: 'notes', outside, settings: { push: 'auto', pull: 1, paths: ['docs'], beforePush: null } })]))
    await click(button('notes'))
    expect(document.body.textContent).toContain('Outside your synced folders')
    await click(button('Push these now…'))
    expect(api.pushOutside).not.toHaveBeenCalled()
    await click(button('Push now'))
    expect(api.pushOutside).toHaveBeenCalledWith('notes')
  })

  it('saves the command before each push with Enter, and Clear removes it (D49)', async () => {
    const api = await mount(oneFolder)
    await click(button('notes'))
    await click(button('Sync settings')) // folded by default
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Before each push"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, ' ./save-for-git.sh ')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
    expect(api.setRepoSettings).toHaveBeenLastCalledWith('notes', { push: 'auto', pull: 1, paths: null, beforePush: './save-for-git.sh' })
  })

  it('pauses a folder for an hour (D51)', async () => {
    const api = await mount(oneFolder)
    await click(button('notes'))
    await click(button('1 hour'))
    expect(api.pauseFolder).toHaveBeenCalledWith('notes', 60)
  })

  it('a folder paused for a while says until when, and Resume now ends it (D51)', async () => {
    const paused = await mount(makeStatus([makeFolder({ id: 'notes', name: 'notes', state: 'off', pausedUntil: Date.now() + 3_600_000 })]))
    await click(button('notes'))
    expect(document.querySelector('.status .h')?.textContent).toMatch(/^Paused until /)
    await click(button('Resume now'))
    expect(paused.pauseFolder).toHaveBeenCalledWith('notes', null)
  })

  it('lists the other computers’ repos: Sync…, Download…, and Not on this computer (D53, D54)', async () => {
    const other = { name: 'lab', remoteUrl: 'https://github.com/me/lab.git', computers: ['Mac-Studio'], cloning: false, error: null, hidden: false, gone: false, settings: { push: 60, pull: 5, paths: ['docs'], beforePush: null } }
    const others = [
      { ...other, key: 'github.com/me/lab', expectedPath: '/Users/yasin/GitHub/lab', found: '/Users/yasin/GitHub/lab' },
      { ...other, key: 'github.com/me/new', name: 'new', expectedPath: '/Users/yasin/GitHub/new', found: null },
      { ...other, key: 'github.com/me/old', name: 'old', expectedPath: '/Users/yasin/GitHub/old', found: null, hidden: true },
    ]
    const api = await mount(makeStatus([], { others }))
    expect(document.querySelector('.others')?.textContent).toContain('On your other computers')
    expect(document.querySelector('.others')?.textContent).not.toContain('old')

    api.addOther.mockResolvedValueOnce({ ok: false, path: '/Users/yasin/GitHub/lab', reason: 'auth' })
    const inOthers = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('.others button')].find((b) => b.textContent === text)!
    // Each one explains and asks first (D15): nothing happens before the confirm.
    await click(inOthers('Sync…'))
    expect(api.addOther).not.toHaveBeenCalled()
    expect(dialog()?.textContent).toContain('Push: Every 1 hour')
    await click(button('Start syncing'))
    expect(api.addOther).toHaveBeenCalledWith('github.com/me/lab')
    expect(dialog()?.textContent).toContain('Add') // the Add sheet shows why it failed

    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    await click(inOthers('Download…'))
    expect(api.cloneOther).not.toHaveBeenCalled()
    await click(button('Choose where…'))
    expect(api.cloneOther).toHaveBeenCalledWith('github.com/me/new')

    await click(document.querySelector<HTMLButtonElement>('button[aria-label="Not on this computer: new"]')!)
    expect(api.hideOther).not.toHaveBeenCalled()
    await click([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === 'Hide')!)
    expect(api.hideOther).toHaveBeenCalledWith('github.com/me/new')
  })

  it('folds Sync settings to one summary line, and folds What’s not syncing when nothing waits', async () => {
    await mount(makeStatus([makeFolder({ id: 'notes', name: 'notes', ignored: { patterns: ['.venv/'], count: 12 }, settings: { push: 60, pull: 5, paths: ['docs'], beforePush: null } })]))
    await click(button('notes'))
    const sums = [...document.querySelectorAll('.fold-sum')].map((e) => e.textContent)
    expect(sums).toEqual(['12 files ignored by your .gitignore', '1 h push · 5 min pull · docs'])
    expect(document.querySelector('select[aria-label="Push"]')).toBeNull()
  })

  it('the ⓘ beside the repo shows where the folder is, and copies its path', async () => {
    const api = await mount(oneFolder)
    await click(button('notes'))
    await click(document.querySelector<HTMLButtonElement>('button[aria-label="Where this folder is"]')!)
    expect(document.querySelector('.popover')?.textContent).toContain('/Users/yasin/Documents/GitHub/notes')
    await click(button('Copy path'))
    expect(api.copyText).toHaveBeenCalledWith('/Users/yasin/Documents/GitHub/notes')
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    expect(document.querySelector('.popover')).toBeNull()
  })

  it('warns when the settings travel slowly, and marks a repo gone from GitHub (items 31, 35)', async () => {
    const other = { key: 'k', name: 'dead', remoteUrl: 'https://github.com/me/dead.git', computers: ['Mac-Studio'], expectedPath: '/x', found: null, cloning: false, error: null, hidden: false, gone: true, settings: { push: 'auto' as const, pull: 1, paths: null, beforePush: null } }
    await mount(makeStatus([makeFolder({ id: 'notes' })], { settingsFolder: '/Users/yasin/os/Sync', settingsFolderNote: 'The settings travel only every 1 hour, with the push of os.', others: [other] }))
    expect(document.querySelector('.others')?.textContent).toContain('Gone from GitHub (or no access)')
    expect([...document.querySelectorAll('.others button')].map((b) => b.textContent)).not.toContain('Download…')
    await act(async () => navigate({ folderId: null, sheet: 'settings' }))
    expect(dialog()?.textContent).toContain('The settings travel only every 1 hour, with the push of os.')
  })

  it('shows when a timer repo pushes in the sidebar and the overview, and lists the computers and the defaults in Settings (items 15, 16, 18, 19)', async () => {
    const hourly = { push: 60, pull: 5, paths: null, beforePush: null }
    const api = await mount(
      makeStatus([makeFolder({ id: 'notes', name: 'notes', state: 'pending', pending: [{ status: 'M', path: 'a.md' }], sendAt: Date.now() + 42 * 60_000 + 5_000, lastSyncedAt: Date.now(), settings: hourly })], {
        settingsFolder: '/Users/yasin/os/Sync',
        computers: [
          { name: 'MacBook-Pro', savedAt: Date.now(), me: true },
          { name: 'Mac-Studio', savedAt: null, me: false },
        ],
      }),
    )
    expect(document.querySelector('.sidebar')?.textContent).toContain('push in 43m')
    expect(document.querySelector('.ov-row .ds')?.textContent).toContain('next push in 43m · 1 h push · 5 min pull · whole repo')
    await act(async () => navigate({ folderId: null, sheet: 'settings' }))
    expect(dialog()?.textContent).toContain('Mac-Studio · nothing saved yet')
    const pull = document.querySelector<HTMLSelectElement>('select[aria-label="Default pull"]')!
    await act(async () => {
      pull.value = '15'
      pull.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(api.setDefaults).toHaveBeenCalledWith({ push: 'auto', pull: 15 })
  })

  it('Settings chooses the settings folder, and Stop sharing clears it', async () => {
    const api = await mount(makeStatus([makeFolder({ id: 'notes' })], { settingsFolder: '/Users/yasin/Sync/autosync' }))
    api.pickSettingsFolder.mockResolvedValue('/Users/yasin/Sync/other')
    await act(async () => navigate({ folderId: null, sheet: 'settings' }))
    await click(button('Choose…'))
    expect(api.setSettingsFolder).toHaveBeenCalledWith('/Users/yasin/Sync/other')
    await click(button('Stop sharing'))
    expect(api.setSettingsFolder).toHaveBeenLastCalledWith(null)
  })
})

describe('folder page wording', () => {
  // Fixed clock so the countdowns read exactly.
  const at = new Date(2026, 8, 27, 12).getTime()
  const change = { status: 'M' as const, path: 'a.md' }
  const text = (selector: string) => document.querySelector(selector)?.textContent

  async function show(extra: Parameters<typeof makeFolder>[0]) {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(at)
    const api = await mount(makeStatus([makeFolder({ id: 'notes', name: 'notes', ...extra })]))
    await click(button('notes'))
    return api
  }

  it('one file too big for GitHub', async () => {
    await show({ tooBig: [{ path: 'video.mov', bytes: 150 * 1024 ** 2 }] })
    expect(text('.card.warn .cb')).toBe(`video.mov is 150 MB. GitHub rejects files over 100 MB, so it stays on ${platform.here} only. Everything else synced.`)
  })

  it('offline, with the retry counting down', async () => {
    await show({ state: 'pending', offline: true, pending: [change], retryAt: at + 90_000 })
    expect(text('.status .s')).toBe("1 change is saved here and will send when you're back online. Retrying in 1:30.")
  })

  it('pending, with the send counting down', async () => {
    await show({ state: 'pending', pending: [change, change], sendAt: at + 23_000 })
    expect(text('.status .s')).toBe('Sends in 0:23 — 30s after you stop editing.')
  })

  it('a timer repo says when it sends and when it next checks, and offers Push now (D52)', async () => {
    await show({ state: 'pending', pending: [change], sendAt: at + 42 * 60_000 + 10_000, pullAt: at + 192_000, settings: { push: 60, pull: 5, paths: null, beforePush: null } })
    expect(text('.status .s')).toBe(`Sends at ${clock(at + 42 * 60_000 + 10_000)} (in 42:10) · next check in 3:12`)
    expect(button('Push now')).toBeTruthy()
  })

  it('a repo pushed by hand says so', async () => {
    await show({ state: 'pending', pending: [change], pullAt: at + 60_000, settings: { push: 'manual', pull: 1, paths: null, beforePush: null } })
    expect(text('.status .s')).toBe('You push this repo by hand — press Push now to send · next check in 1:00')
  })

  it('a pull-request folder counts down to opening its PR (D24)', async () => {
    await show({ state: 'pending', publishVia: 'pr', pending: [change], sendAt: at + 252_000 })
    expect(text('.status .s')).toBe('Opens a PR in 4:12 — 5 minutes after you stop editing.')
    expect(text('.pills')).toContain('Publishes through pull requests')
    expect(text('.tbl .m')).toBe('Waiting — opens a PR 5 minutes after you stop editing')
  })

  it('waiting on an open PR links to it', async () => {
    const url = 'https://github.com/yasin/notes/pull/12'
    const api = await show({ state: 'pending', publishVia: 'pr', pr: { number: 12, url }, pending: [change] })
    expect(text('.status .h')).toBe('Your changes are in a pull request')
    expect(text('.status .s')).toBe("Waiting on PR #12 — synced once it's merged into main.")
    expect(text('.row.sel .sub')).toBe('Waiting on PR #12')
    await click(document.querySelector<HTMLButtonElement>('.status .s .link')!)
    expect(api.openExternal).toHaveBeenCalledWith(url)
  })

  it('push folders do not mention pull requests', async () => {
    await show({})
    expect(container.textContent).not.toContain('pull request')
  })

  it('a closed PR links to it and offers Send again (D25)', async () => {
    const url = 'https://github.com/yasin/notes/pull/7'
    const api = await show({ state: 'attention', publishVia: 'pr', attention: { kind: 'pr-closed', detail: url } })
    expect(text('.card .ct')).toBe('Someone closed the pull request without merging it')
    expect(text('.card .cb')).toBe(
      `Your changes are safe on ${platform.here} — nothing is thrown away. Reopen the PR on GitHub and it will merge and land here, or press Send again to open a fresh one.`,
    )
    await click(button('github.com/yasin/notes/pull/7'))
    expect(api.openExternal).toHaveBeenCalledWith(url)
    await click(button('Send again'))
    expect(api.resendPullRequest).toHaveBeenCalledWith('notes')
    expect(api.syncNow).not.toHaveBeenCalled()
  })

  it('missing GitHub CLI shows gh\'s own words', async () => {
    await show({ state: 'attention', publishVia: 'pr', attention: { kind: 'no-gh', detail: 'You are not logged into any GitHub hosts.' } })
    expect(text('.card .ct')).toBe("The GitHub CLI isn't set up")
    expect(text('.card .prompt')).toBe('You are not logged into any GitHub hosts.')
  })

  it('another app syncing the folder: one card, naming the app (D27)', async () => {
    await show({ state: 'attention', alsoSyncedBy: 'Draw', attention: { kind: 'other-app', detail: 'Draw' } })
    expect([...document.querySelectorAll('.card .ct')].map((c) => c.textContent)).toEqual(['The Draw app also syncs this folder'])
    expect(text('.card .cb')).toBe(
      'One folder, one syncer: AutoSync is standing back and changing nothing until one of them is off. Turn off GitHub sync for this folder in the Draw app, or turn this folder off here.',
    )
  })

  it('a side branch of a pull-request repo', async () => {
    await show({ state: 'attention', publishVia: 'pr', branch: 'yasin/draft', attention: { kind: 'busy-repo', detail: 'side-branch' } })
    expect(text('.card .ct')).toBe('On a side branch — switch back to the main branch to sync')
    expect(text('.row.sel .sub')).toBe('On a side branch')
  })
})

describe('add folder (D12)', () => {
  const inSheet = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent?.includes(label))!
  const verdictText = () => document.querySelector('.verdict')?.textContent

  async function pick(verdict: FolderVerdict) {
    const api = await mount(oneFolder)
    api.pickFolder.mockResolvedValue(verdict.path)
    api.checkFolder.mockResolvedValue(verdict)
    await click(button('Add folder'))
    return api
  }

  const path = '/Users/yasin/Documents/GitHub/new-repo'
  it.each<[string, FolderVerdict, string]>([
    ['already added', { ok: false, path, reason: 'already-added' }, 'Already added.'],
    ['not git', { ok: false, path, reason: 'not-git' }, 'Not a git folder. AutoSync only syncs folders that are already git repositories.'],
    ['no origin', { ok: false, path, reason: 'no-origin' }, 'This is a git folder but it has no GitHub remote (“origin”), so there\'s nowhere to sync to.'],
    ['auth', { ok: false, path, reason: 'auth' }, `It's a one-time fix: run “gh auth login” in ${platform.terminal}, then try again.`],
    ['no git', { ok: false, path, reason: 'no-git' }, "Git isn't installed on this computer, so AutoSync can't sync anything yet."],
  ])('%s: says why, and Add stays off', async (_, verdict, words) => {
    const api = await pick(verdict)
    expect(verdictText()).toContain(words)
    expect(inSheet('Add folder').disabled).toBe(true)
    await click(inSheet('Add folder'))
    expect(api.addFolder).not.toHaveBeenCalled()
  })

  it('a folder another app syncs, while offline: warns, and adds on click', async () => {
    const api = await pick({ ok: true, path, warning: 'Draw', offline: true })
    expect(verdictText()).toBe(
      "The Draw app also syncs this folder. You can still add it, but AutoSync will wait until GitHub sync is turned off for this folder in Draw — one folder, one syncer. Couldn't reach GitHub right now — it will retry.",
    )
    api.addFolder.mockResolvedValue(makeStatus([makeFolder({ id: 'new', path })]))
    await click(inSheet('Add folder'))
    expect(api.addFolder).toHaveBeenCalledWith(path)
    expect(dialog()).toBeNull()
  })

  it('inside a repo: offers the top of it, and "Use" checks that folder again', async () => {
    const root = '/Users/yasin/Documents/GitHub/notes'
    const api = await pick({ ok: false, path: `${root}/client`, reason: 'not-root', root })
    expect(verdictText()).toContain('This is inside a git folder, not the top of one. Pick ~/Documents/GitHub/notes instead.')

    api.checkFolder.mockResolvedValue({ ok: true, path: root, warning: null, offline: false })
    await click(inSheet('Use ~/Documents/GitHub/notes'))

    expect(api.checkFolder).toHaveBeenLastCalledWith(root)
    expect(verdictText()).toBe('Git folder with a GitHub remote. Ready to sync.')
    expect(inSheet('Add folder').disabled).toBe(false)
  })
})
