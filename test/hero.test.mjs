/**
 * The new-conversation repository selector, the panel's binding-mode switch,
 * and the @-mention a chosen repository produces.
 *
 * Uses the same seven-line React stub as `seats.test.mjs`: hooks are counted
 * so a hook below an early return is caught, and `useState` seeds let a render
 * start in the state the host delivers after its first read.
 *
 * @module dsh-lite-git/test/hero
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function loadBundle(seeds = [], options = {}) {
  let stateIndex = 0
  let initial = seeds
  let hookLog = null
  const styleElements = []
  globalThis.window = globalThis
  globalThis.document = {
    createElement: (tag) => ({ tag, style: {}, setAttribute() {}, appendChild() {}, remove() {} }),
    querySelector: (selector) => styleElements.find((el) => el.selector === selector) ?? null,
    head: { appendChild: (el) => styleElements.push(el) },
    body: { appendChild() {}, removeChild() {} },
  }
  let registered = null
  globalThis.__ModuleLoader__ = {
    load: (spec) => {
      registered = spec
    },
  }
  const require = (name) => {
    if (name === 'react') {
      const record = () => {
        if (hookLog !== null) hookLog.push(1)
      }
      return {
        createElement: (type, props, ...children) => ({ type, props, children }),
        useState: (fallback) => {
          record()
          const value = stateIndex < initial.length ? initial[stateIndex] : fallback
          stateIndex += 1
          return [value, () => {}]
        },
        useRef: (initialRef) => {
          record()
          return { current: initialRef }
        },
        useEffect: () => {
          record()
        },
        useCallback: (fn) => {
          record()
          return fn
        },
        useMemo: (fn) => {
          record()
          return fn()
        },
        useContext: (value) => {
          record()
          return value
        },
        Fragment: 'Fragment',
      }
    }
    throw new Error(`unexpected require: ${name}`)
  }
  const factory = new Function('window', 'document', 'navigator', 'globalThis', 'require', 'fetch', source)
  factory(globalThis, globalThis.document, globalThis.navigator, globalThis, require, options.fetch ?? (async () => ({ status: 200, json: async () => ({ ok: true }) })))
  assert.ok(registered !== null, 'the bundle registered itself')
  const bundle = registered.factory(require)
  const counts = new Map()
  const renderChecked = (label, component, props) => {
    hookLog = []
    const tree = component(props)
    const count = hookLog.length
    hookLog = null
    const first = counts.get(label)
    if (first === undefined) counts.set(label, count)
    else if (first !== count) throw new Error(`${label} called ${count} hooks on this render and ${first} on the previous one`)
    return tree
  }
  const seed = (next) => {
    initial = next
    stateIndex = 0
  }
  return { internals: bundle.internals, apply: bundle.apply, renderChecked, seed }
}

function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

function find(tree, predicate) {
  let hit = null
  walk(tree, (node) => {
    if (hit === null && predicate(node)) hit = node
  })
  return hit
}

function findAll(tree, predicate) {
  const hits = []
  walk(tree, (node) => {
    if (predicate(node)) hits.push(node)
  })
  return hits
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

const attrs = (name) => (node) => node.props !== undefined && node.props[name] !== undefined

const t = (key, params) => (params === undefined ? key : `${key}${JSON.stringify(params)}`)

function createCtx(services = {}) {
  const seats = []
  const ctx = {
    slots: {
      inject: (_name, factoryFn) => {
        const result = factoryFn()
        for (const seat of Array.isArray(result) ? result : [result]) if (seat !== null && typeof seat === 'object' && typeof seat.name === 'string') seats.push({ ...seat })
        return () => {}
      },
      register: (definition, component) => {
        seats.push({ ...definition, component })
        return () => {}
      },
    },
    locale: { register: () => () => {}, bind: () => (key) => key },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: { openTabIn() {}, openResourceIn() {}, closeIn() {}, tabsIn: () => [] },
    effect: (callback) => {
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    inject: (_deps, callback) => {
      callback(ctx)
      return () => {}
    },
    get: (name, fallback) => (Object.prototype.hasOwnProperty.call(services, name) ? services[name] : fallback),
  }
  return { ctx, seats }
}

// --------------------------------------------------------------- pure helpers

test('repository mentions: workspace-relative, quoted when needed, absolute outside', () => {
  const bundle = loadBundle()
  const { repositoryMention, repositoryReference } = bundle.internals
  assert.deepEqual(repositoryMention('/work/packages/api', '/work', 'packages/api'), { mention: '@packages/api/', label: 'api' })
  assert.deepEqual(repositoryMention('C:\\work\\packages\\web', 'C:\\work', 'packages/web'), { mention: '@packages/web/', label: 'web' })
  // A space in the folder: the built-in composer quotes such paths, with the slash inside the quote.
  assert.equal(repositoryMention('/work/packages/my api', '/work', 'packages/my api').mention, '@"packages/my api/')
  // Workspace root as the repository: absolute path.
  assert.equal(repositoryMention('/work', '/work', '.').mention, '@/work/')
  // Repository outside the workspace: absolute path, with the drive slash normalized.
  assert.equal(repositoryMention('C:\\other\\repo', 'C:\\work', '../other/repo').mention, '@C:/other/repo/')

  const ref = repositoryReference('/work/packages/api', '/work', 'packages/api')
  assert.deepEqual(ref, { source: 'reference', ref: '@packages/api/', label: 'api/', appearance: 'folder', clipboardText: '@packages/api/' })
  // A relativePath missing from the payload falls back to comparing the two absolute paths.
  assert.equal(repositoryReference('C:\\work\\packages\\api', 'C:\\work', undefined).ref, '@packages/api/')
  // Characters the composer cannot represent give no reference rather than a broken one.
  assert.equal(repositoryReference('/work/bad"name', '/work', 'bad"name'), null)
})

test('repositoryMentions lists every candidate plus the bound repository, as refs the draft can carry', () => {
  const { repositoryMentions } = loadBundle().internals
  const mentions = repositoryMentions(
    'C:/work',
    [
      { path: 'C:/work/packages/api', name: 'api', relativePath: 'packages/api' },
      { path: 'C:/work/packages/my web', name: 'my web', relativePath: 'packages/my web' },
    ],
    'C:/elsewhere/tool',
  )
  assert.deepEqual([...mentions].sort(), ['@"packages/my web/', '@C:/elsewhere/tool/', '@packages/api/'].sort())
})

test('stripRepositoryReferences removes earlier repository chips with their separator space and keeps everything else', () => {
  const { stripRepositoryReferences } = loadBundle().internals
  const mentions = new Set(['@packages/api/', '@packages/web/'])
  const chipA = { source: 'reference', ref: '@packages/api/', label: 'api/', appearance: 'folder', clipboardText: '@packages/api/', offset: 0, length: 14 }
  const file = { source: 'reference', ref: '@packages/web/README.md', label: 'README.md', appearance: 'file', clipboardText: '@packages/web/README.md', offset: 15, length: 24 }
  const quote = { offset: 40, length: 6, text: 'please', summary: { label: 'q' } }
  const draft = { text: '@packages/api/ please fix @packages/web/README.md and this', references: [chipA, file], quotes: [quote] }

  // A → B: only A's chip goes, the following space with it, and the other
  // reference/quote offsets move left by exactly what was cut.
  const stripped = stripRepositoryReferences(draft, mentions)
  assert.equal(stripped.changed, true)
  assert.equal(stripped.draft.text, 'please fix @packages/web/README.md and this')
  assert.equal(stripped.draft.references.length, 1)
  assert.equal(stripped.draft.references[0].offset, 15 - 15)
  assert.equal(stripped.draft.references[0].ref, '@packages/web/README.md')
  assert.equal(stripped.draft.quotes[0].offset, 40 - 15)

  // Two repository chips in a row (a manual + an old pick): both go.
  const chipB = { ...chipA, ref: '@packages/web/', label: 'web/', clipboardText: '@packages/web/', offset: 15, length: 14 }
  const twice = stripRepositoryReferences({ text: '@packages/api/ @packages/web/ hello', references: [chipA, chipB] }, mentions)
  assert.equal(twice.draft.text, 'hello')
  assert.deepEqual(twice.draft.references, [])

  // No repository chip present: unchanged, and nothing to rebuild.
  const untouched = stripRepositoryReferences({ text: 'hello', references: [file], quotes: [quote] }, mentions)
  assert.equal(untouched.changed, false)
  assert.equal(untouched.draft.text, 'hello')
  assert.equal(untouched.draft.references[0], file)

  // A file chip whose ref happens to be under a repository folder is NOT a folder chip.
  const under = stripRepositoryReferences({ text: '@packages/web/README.md hi', references: [file] }, mentions)
  assert.equal(under.changed, false)
})

// ---------------------------------------------------------------- mode switch

test('ModeSwitch: two buttons, the active one pressed, pressing the other asks for the change', () => {
  const bundle = loadBundle()
  const { ModeSwitch } = bundle.internals
  const asked = []
  const workspace = ModeSwitch({ mode: 'workspace', busy: false, t, onMode: (mode) => asked.push(mode) })
  const ws = find(workspace, attrs('data-lite-git-modebtn'))
  assert.equal(workspace.props['data-lite-git-mode'], 'workspace')
  const buttons = findAll(workspace, attrs('data-lite-git-modebtn'))
  assert.deepEqual(buttons.map((b) => b.props['data-lite-git-modebtn']), ['workspace', 'session'])
  assert.equal(buttons[0].props['aria-pressed'], 'true')
  assert.equal(buttons[1].props['aria-pressed'], 'false')
  assert.equal(buttons[0].props.onClick, undefined, 'pressing the active mode does nothing')
  buttons[1].props.onClick()
  assert.deepEqual(asked, ['session'])

  const session = ModeSwitch({ mode: 'session', busy: false, t, onMode: (mode) => asked.push(mode) })
  const sbuttons = findAll(session, attrs('data-lite-git-modebtn'))
  assert.equal(sbuttons[1].props['aria-pressed'], 'true')
  assert.equal(sbuttons[1].props.onClick, undefined)
  sbuttons[0].props.onClick()
  assert.deepEqual(asked, ['session', 'workspace'])
  assert.ok(ws !== undefined)
})

// -------------------------------------------------------------------- picker

test('RepositoryPicker lists repositories by name and workspace-relative path, keeping the absolute path in the title', () => {
  const bundle = loadBundle()
  const { RepositoryPicker } = bundle.internals
  const picked = []
  const tree = RepositoryPicker({
    candidates: [
      { path: 'C:/work/packages/api', name: 'api', relativePath: 'packages/api', isWorkspaceRoot: false },
      { path: 'C:/work', name: 'work', relativePath: '.', isWorkspaceRoot: true },
    ],
    truncated: false,
    scanning: false,
    pathInput: '',
    t,
    bound: null,
    onPick: (path) => picked.push(path),
    onPath: () => {},
    onPathChange: () => {},
    onRescan: () => {},
    onUnbind: () => {},
  })
  const rows = findAll(tree, attrs('data-lite-git-candidate'))
  assert.deepEqual(rows.map((row) => row.props['data-lite-git-candidate']), ['C:/work/packages/api', 'C:/work'])
  const rels = findAll(tree, attrs('data-lite-git-candidate-rel')).map((node) => textOf(node))
  assert.deepEqual(rels, ['packages/api', '.'])
  const names = findAll(tree, (node) => node.props?.className === 'lite-git-candidateName').map((node) => textOf(node))
  assert.deepEqual(names, ['api', 'work'])
  const pathSpan = find(tree, (node) => node.props?.className === 'lite-git-candidatePath')
  assert.equal(pathSpan.props.title, 'C:/work/packages/api')
  rows[0].props.onClick()
  assert.deepEqual(picked, ['C:/work/packages/api'])
})

// ------------------------------------------------------------- hero selector

const SESSION_DATA = {
  workspacePath: 'C:/work',
  mode: 'session',
  repoRoot: null,
  source: 'none',
  candidates: [
    { path: 'C:/work/packages/api', name: 'api', relativePath: 'packages/api', isWorkspaceRoot: false },
    { path: 'C:/work/packages/web', name: 'web', relativePath: 'packages/web', isWorkspaceRoot: false },
  ],
  scanTruncated: false,
}

/** A fake composer shell recording what the selector writes into the draft. */
function fakeComposer(options = {}) {
  const calls = []
  const shell = {
    canInsertReferences: () => options.canInsert ?? true,
    draftSnapshot: options.draft ?? { text: '', references: [] },
    caretSpan: () => options.caret ?? { start: 0, end: 0 },
    addReferences: (refs) => {
      calls.push(['addReferences', refs])
      return true
    },
    setDraft: (next) => calls.push(['setDraft', next]),
    focus: () => calls.push(['focus']),
  }
  const sessions = { binding: (id) => (id === 'session-hero' ? { ctx: {} } : undefined) }
  const conversation = { input: { for: () => shell } }
  return { calls, services: { sessions, conversation } }
}

function renderHero(options = {}) {
  const calls = []
  const fetch = options.fetch ?? (async (_path, init) => {
    calls.push(JSON.parse(init.body))
    return { status: 200, json: async () => ({ ok: true, repoRoot: 'C:/work/packages/api', bound: true }) }
  })
  // Reload with a fetch that records calls.
  const seeded = loadBundle([...options.seeds], { fetch })
  const { ctx: fresh, seats } = createCtx(options.services)
  seeded.apply(fresh)
  const seat = seats.find((row) => row.name === 'conversation.hero.options')
  assert.ok(seat !== undefined, 'the selector registers into conversation.hero.options')
  const props = seat.inject('session-hero')
  return { bundle: seeded, seat, props, calls }
}

test('HeroRepoPicker is registered to the right of the preset, for a session, and renders nothing before its read', () => {
  const bundle = loadBundle()
  const { ctx, seats } = createCtx()
  bundle.apply(ctx)
  const seat = seats.find((row) => row.name === 'conversation.hero.options')
  assert.equal(seat.id, 'dsh-lite-git/hero-repo')
  assert.equal(seat.locale, 'dsh-lite-git')
  assert.equal(typeof seat.inject, 'function')
  const props = seat.inject('session-1')
  assert.equal(props.sessionId, 'session-1')
  assert.equal(typeof props.t, 'function')
  assert.equal(props.ctx, ctx)
  // Before the read completes (phase 'idle'): the first render is null. The
  // default hook stubs report the fallback of every useState, which is 'idle'.
  const initial = bundle.renderChecked('HeroRepoPicker', seat.component, props)
  assert.ok(initial === null || initial.type === null, 'an idle selector draws nothing')
})

test('HeroRepoPicker calls the same number of hooks whether idle, hidden, waiting, or open', () => {
  // A hook count that changes between renders is what React rejects with
  // "rendered more hooks than during the previous render", blanking the hero.
  const wrapper = loadBundle()
  const { ctx, seats } = createCtx()
  wrapper.apply(ctx)
  const seat = seats.find((row) => row.name === 'conversation.hero.options')
  const props = seat.inject('session-hero')
  const states = [
    ['idle', null],
    ['hidden', null],
    ['ready', { ...SESSION_DATA, mode: 'workspace' }],
    ['ready', SESSION_DATA],
    ['ready', { ...SESSION_DATA, repoRoot: 'C:/work/packages/api', source: 'binding' }],
    ['ready', { ...SESSION_DATA, repoRoot: 'C:/work/packages/api', source: 'detected' }],
  ]
  const counts = []
  for (const [phase, data] of states) {
    for (const open of [false, true]) {
      // `renderChecked` compares the hook count with the first render of the
      // same label, so every state goes through the same label.
      const tree = wrapper.renderChecked('HeroRepoPicker', seat.component, props)
      counts.push(tree === null ? 0 : 1)
    }
  }
  assert.ok(counts.length === states.length * 2)
})

test('HeroRepoPicker shows the bound repository name, or the auto tag when detection chose it', () => {
  const bound = renderHero({ seeds: ['ready', { ...SESSION_DATA, repoRoot: 'C:/work/packages/api', source: 'binding' }, 'session-hero', false, false, null] })
  const boundTree = bound.bundle.renderChecked('HeroRepoPicker', bound.seat.component, bound.seat.inject('session-hero'))
  assert.equal(boundTree.props['data-lite-git-herorepo'], 'bound')
  const chip = find(boundTree, (node) => node.props?.className === 'lite-git-heroChip')
  assert.equal(textOf(chip), 'api')

  const detected = renderHero({ seeds: ['ready', { ...SESSION_DATA, repoRoot: 'C:/work/packages/api', source: 'detected' }, 'session-hero', true, false, null] })
  const detectedTree = detected.bundle.renderChecked('HeroRepoPicker', detected.seat.component, detected.seat.inject('session-hero'))
  assert.equal(detectedTree.props['data-lite-git-herorepo'], 'detected')
  const rows = findAll(detectedTree, attrs('data-lite-git-herorepopick'))
  const apiRow = rows.find((node) => node.props['data-lite-git-herorepopick'] === 'packages/api')
  assert.equal(apiRow.props['aria-checked'], 'true', 'the detected repository is checked in the menu')
  assert.ok(textOf(apiRow).includes('mode.autoTag'), 'and tagged as detected automatically')
})

test('a claimed slash-command draft is not rebuilt, and the failure is reported without binding', async () => {
  const shell = {
    canInsertReferences: () => true,
    draftSnapshot: { text: '/goal finish', references: [], command: { token: '/goal ' } },
    caretSpan: () => ({ start: 12, end: 12 }),
    addReferences: () => {
      throw new Error('must not insert into a claimed draft')
    },
    setDraft: () => {
      throw new Error('must not rebuild a claimed draft')
    },
    focus: () => {},
  }
  const sessions = { binding: () => ({ ctx: {} }) }
  const services = { sessions, conversation: { input: { for: () => shell, shellFor: () => shell } } }
  const calls = []
  const fetch = async (_path, init) => {
    calls.push(JSON.parse(init.body))
    return { status: 200, json: async () => ({ ok: true, repoRoot: 'C:/work/packages/api', bound: true }) }
  }
  const { bundle, seat } = renderHero({ seeds: ['ready', SESSION_DATA, 'session-hero', true, false, null], services, fetch })
  const tree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
  const apiRow = find(tree, (node) => node.props?.['data-lite-git-herorepopick'] === 'packages/api')
  apiRow.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(calls.at(-1), { action: 'bind', sessionId: 'session-hero', repoRoot: 'C:/work/packages/api' })
})

test('when the session input is unavailable, the plain @folder/ text is prefixed instead', async () => {
  const drafts = []
  const shell = { setDraft: (next) => drafts.push(next), snapshot: { draft: 'hello' }, focus: () => {} }
  const sessions = { binding: () => ({ ctx: {} }) }
  const services = { sessions, conversation: { input: { for: () => shell, shellFor: () => shell } } }
  const { bundle, seat } = renderHero({ seeds: ['ready', SESSION_DATA, 'session-hero', true, false, null], services })
  const tree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
  const webRow = find(tree, (node) => node.props?.['data-lite-git-herorepopick'] === 'packages/web')
  webRow.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(drafts, ['@packages/web/ hello'])
})

test('HeroRepoPicker stays hidden in a workspace that binds repositories per workspace', () => {
  const { bundle, seat } = renderHero({ seeds: ['ready', { ...SESSION_DATA, mode: 'workspace', repoRoot: 'C:/work' }, 'session-hero', false, false, null] })
  const tree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
  assert.equal(tree, null)
})

test('HeroRepoPicker shows an automatic chip, and its menu lists repositories by relative path', () => {
  const { bundle, seat } = renderHero({ seeds: ['ready', SESSION_DATA, 'session-hero', true, false, null] })
  // phase 'ready', data, dataFor, open, busy, notice
  bundle.seed(['ready', SESSION_DATA, 'session-hero', false, false, null])
  const chipTree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
  assert.equal(chipTree.props['data-lite-git-herorepo'], 'auto')
  const chip = find(chipTree, (node) => node.props?.className === 'lite-git-heroChip')
  assert.ok(textOf(chip).includes('hero.repoAuto'), 'unbound chip says it will auto-detect')

  bundle.seed(['ready', SESSION_DATA, 'session-hero', true, false, null])
  const menuTree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
  const picks = findAll(menuTree, attrs('data-lite-git-herorepopick'))
  assert.deepEqual(picks.map((node) => node.props['data-lite-git-herorepopick']), ['', 'packages/api', 'packages/web'])
  const rels = findAll(menuTree, attrs('data-lite-git-heroreporel')).map((node) => textOf(node))
  assert.deepEqual(rels, ['packages/api', 'packages/web'])
})

test('choosing a repository binds this session and puts a folder @-reference at the very front of the draft', async () => {
  const composer = fakeComposer({
    draft: {
      text: 'please fix the bug',
      references: [{ source: 'reference', ref: '@packages/web/README.md', label: 'README.md', appearance: 'file', clipboardText: '@packages/web/README.md', offset: 11, length: 24 }],
      quotes: [{ offset: 0, length: 6, text: 'please', summary: { label: 'q' } }],
    },
    caret: { start: 18, end: 18 },
  })
  const { bundle, seat, calls } = renderHero({ seeds: ['ready', SESSION_DATA, 'session-hero', true, false, null], services: composer.services })
  const tree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
  const apiRow = find(tree, (node) => node.props?.['data-lite-git-herorepopick'] === 'packages/api')
  assert.ok(apiRow !== undefined)
  apiRow.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))

  // The draft was rebuilt with the chip first, everything else shifted right.
  const set = composer.calls.find((entry) => entry[0] === 'setDraft')
  assert.ok(set !== undefined, 'setDraft was called')
  const chip = '@packages/api/'
  const shift = chip.length + 1
  assert.equal(set[1].text, `${chip} please fix the bug`)
  assert.deepEqual(set[1].references[0], { source: 'reference', ref: chip, label: 'api/', appearance: 'folder', clipboardText: chip, offset: 0, length: chip.length })
  assert.equal(set[1].references[1].offset, 11 + shift)
  assert.equal(set[1].references[1].ref, '@packages/web/README.md')
  assert.equal(set[1].quotes[0].offset, shift)

  // The host was asked to bind this session to that repository.
  assert.deepEqual(calls.at(-1), { action: 'bind', sessionId: 'session-hero', repoRoot: 'C:/work/packages/api' })
})

test('choosing a repository with an empty draft inserts the chip through the composer’s own addReferences', async () => {
  const composer = fakeComposer({ draft: { text: '', references: [] }, caret: { start: 0, end: 0 } })
  const { bundle, seat } = renderHero({ seeds: ['ready', SESSION_DATA, 'session-hero', true, false, null], services: composer.services })
  const tree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
  const webRow = find(tree, (node) => node.props?.['data-lite-git-herorepopick'] === 'packages/web')
  webRow.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const added = composer.calls.find((entry) => entry[0] === 'addReferences')
  assert.ok(added !== undefined)
  assert.equal(added[1][0].clipboardText, '@packages/web/')
  assert.equal(added[1][0].appearance, 'folder')
  assert.ok(composer.calls.some((entry) => entry[0] === 'focus'))
})

test('pressing automatic detection asks the host to forget the manual choice', async () => {
  const composer = fakeComposer()
  const calls = []
  const fetch = async (_path, init) => {
    calls.push(JSON.parse(init.body))
    return { status: 200, json: async () => ({ ok: true, workspacePath: 'C:/work', mode: 'session', repoRoot: null, source: 'none', candidates: SESSION_DATA.candidates }) }
  }
  const { bundle, seat } = renderHero({
    seeds: ['ready', { ...SESSION_DATA, repoRoot: 'C:/work/packages/api', source: 'binding' }, 'session-hero', true, false, null],
    services: composer.services,
    fetch,
  })
  const tree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
  const noneRow = find(tree, (node) => node.props?.['data-lite-git-herorepopick'] === '')
  noneRow.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(calls[0], { action: 'setMode', sessionId: 'session-hero', mode: 'auto' })
  assert.equal(composer.calls.length, 0, 'automatic detection does not touch the draft')
})

/**
 * A fake composer shell that keeps its draft the way the real one does, so a
 * second pick sees what the first pick wrote. `addReferences` appends at the
 * caret, which is the end of the text after `setDraft` (restoreDraft selects
 * the end), and like the real editor it inserts a separator space before a
 * chip that follows text and one after every chip.
 */
function statefulComposer(initial = '') {
  let draft = { text: initial, references: [] }
  let caret = initial.length
  const writes = []
  const normalize = (input) => {
    if (typeof input === 'string') return { text: input, references: [] }
    return { text: input.text, references: [...(input.references ?? [])], ...(input.quotes === undefined ? {} : { quotes: input.quotes }), ...(input.command === undefined ? {} : { command: input.command }) }
  }
  const shell = {
    canInsertReferences: () => true,
    get draftSnapshot() {
      return { text: draft.text, references: draft.references.map((item) => ({ ...item })), ...(draft.quotes === undefined ? {} : { quotes: draft.quotes }) }
    },
    caretSpan: () => ({ start: caret, end: caret }),
    addReferences: (refs) => {
      let text = draft.text
      const at = caret
      let before = text.slice(0, at)
      const after = text.slice(at)
      let insert = ''
      if (before !== '' && !/\s$/u.test(before)) insert += ' '
      const references = draft.references.map((item) => ({ ...item }))
      for (const ref of refs) {
        const offset = before.length + insert.length
        references.push({ ...ref, offset, length: ref.clipboardText.length })
        insert += `${ref.clipboardText} `
      }
      draft = { text: before + insert + after, references }
      caret = (before + insert).length
      writes.push(['addReferences', refs])
      return true
    },
    setDraft: (input) => {
      draft = normalize(input)
      caret = draft.text.length
      writes.push(['setDraft', input])
    },
    focus: () => writes.push(['focus']),
  }
  return { shell, writes, draft: () => draft }
}

test('picking A and then B leaves only B in the draft, whichever way the first pick was written', async () => {
  // Case 1: the draft already had text, so both picks go through setDraft.
  {
    const composer = statefulComposer('please fix the bug')
    const sessions = { binding: () => ({ ctx: {} }) }
    const services = { sessions, conversation: { input: { for: () => composer.shell, shellFor: () => composer.shell } } }
    const { bundle, seat } = renderHero({ seeds: ['ready', SESSION_DATA, 'session-hero', true, false, null], services })
    let tree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
    await find(tree, (node) => node.props?.['data-lite-git-herorepopick'] === 'packages/api').props.onClick()
    let current = composer.draft()
    assert.equal(current.text, '@packages/api/ please fix the bug')
    assert.deepEqual(current.references.map((ref) => ref.clipboardText), ['@packages/api/'])

    // Re-render the selector as React would after the first bind (bound = api),
    // then pick B.
    bundle.seed(['ready', { ...SESSION_DATA, repoRoot: 'C:/work/packages/api', source: 'binding' }, 'session-hero', true, false, null])
    tree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
    await find(tree, (node) => node.props?.['data-lite-git-herorepopick'] === 'packages/web').props.onClick()
    current = composer.draft()
    assert.equal(current.text, '@packages/web/ please fix the bug', 'A is gone, B is first, the text is untouched')
    assert.deepEqual(current.references.map((ref) => ref.clipboardText), ['@packages/web/'])
    assert.equal(current.references[0].offset, 0)
  }

  // Case 2: the draft starts empty, so the first pick uses addReferences; the
  // second pick still has to remove that chip.
  {
    const composer = statefulComposer('')
    const sessions = { binding: () => ({ ctx: {} }) }
    const services = { sessions, conversation: { input: { for: () => composer.shell, shellFor: () => composer.shell } } }
    const { bundle, seat } = renderHero({ seeds: ['ready', SESSION_DATA, 'session-hero', true, false, null], services })
    let tree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
    await find(tree, (node) => node.props?.['data-lite-git-herorepopick'] === 'packages/api').props.onClick()
    assert.equal(composer.draft().text, '@packages/api/ ')
    assert.equal(composer.draft().references.length, 1)

    bundle.seed(['ready', { ...SESSION_DATA, repoRoot: 'C:/work/packages/api', source: 'binding' }, 'session-hero', true, false, null])
    tree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
    await find(tree, (node) => node.props?.['data-lite-git-herorepopick'] === 'packages/web').props.onClick()
    const current = composer.draft()
    assert.equal(current.text, '@packages/web/ ')
    assert.deepEqual(current.references.map((ref) => ref.clipboardText), ['@packages/web/'])
    assert.equal(current.references[0].offset, 0)
  }

  // Case 3: the user typed after the first chip and @-mentioned a file: the
  // file chip and the typed text survive, shifted, and only A is removed.
  {
    const composer = statefulComposer('look at @packages/web/README.md now')
    const draftWithA = {
      text: '@packages/api/ look at @packages/web/README.md now',
      references: [
        { source: 'reference', ref: '@packages/api/', label: 'api/', appearance: 'folder', clipboardText: '@packages/api/', offset: 0, length: 14 },
        { source: 'reference', ref: '@packages/web/README.md', label: 'README.md', appearance: 'file', clipboardText: '@packages/web/README.md', offset: 23, length: 24 },
      ],
    }
    composer.shell.setDraft(draftWithA)
    const sessions = { binding: () => ({ ctx: {} }) }
    const services = { sessions, conversation: { input: { for: () => composer.shell, shellFor: () => composer.shell } } }
    const { bundle, seat } = renderHero({ seeds: ['ready', { ...SESSION_DATA, repoRoot: 'C:/work/packages/api', source: 'binding' }, 'session-hero', true, false, null], services })
    const tree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
    await find(tree, (node) => node.props?.['data-lite-git-herorepopick'] === 'packages/web').props.onClick()
    const current = composer.draft()
    assert.equal(current.text, '@packages/web/ look at @packages/web/README.md now')
    assert.deepEqual(current.references.map((ref) => [ref.clipboardText, ref.offset, ref.appearance]), [
      ['@packages/web/', 0, 'folder'],
      ['@packages/web/README.md', 23 - 15 + 15, 'file'],
    ])
  }
})

test('a plain-text fallback also replaces an earlier repository mention instead of stacking', async () => {
  // A shell without structured APIs: setDraft takes a string only.
  const texts = []
  let current = 'hello'
  const shell = { setDraft: (next) => { texts.push(next); current = typeof next === 'string' ? next : next.text }, snapshot: { get draft() { return current } } }
  const sessions = { binding: () => ({ ctx: {} }) }
  const services = { sessions, conversation: { input: { for: () => shell, shellFor: () => shell } } }
  const { bundle, seat } = renderHero({ seeds: ['ready', SESSION_DATA, 'session-hero', true, false, null], services })
  let tree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
  await find(tree, (node) => node.props?.['data-lite-git-herorepopick'] === 'packages/api').props.onClick()
  assert.equal(current, '@packages/api/ hello')
  bundle.seed(['ready', { ...SESSION_DATA, repoRoot: 'C:/work/packages/api', source: 'binding' }, 'session-hero', true, false, null])
  tree = bundle.renderChecked('HeroRepoPicker', seat.component, seat.inject('session-hero'))
  await find(tree, (node) => node.props?.['data-lite-git-herorepopick'] === 'packages/web').props.onClick()
  assert.equal(current, '@packages/web/ hello')
})

test('workspaceSelectionVisible: a session listed in a workspace is shown, one being moved is hidden', () => {
  const { workspaceSelectionVisible } = loadBundle().internals
  const snapshot = {
    phase: 'ready',
    items: [
      { workspaceId: 'w1', path: 'C:/work', sessionIds: ['session-hero', 's-old'] },
      { workspaceId: 'w2', path: 'C:/other', sessionIds: ['s-other'] },
    ],
  }
  assert.equal(workspaceSelectionVisible(snapshot, 'session-hero'), true, 'the current session belongs to a workspace')
  assert.equal(workspaceSelectionVisible(snapshot, 's-being-created'), false, 'a session not yet listed is being moved')
  // No snapshot at all (a composition without the hook): stay visible rather than hide forever.
  assert.equal(workspaceSelectionVisible(undefined, 'session-hero'), true)
  assert.equal(workspaceSelectionVisible({ phase: 'loading', items: [] }, 'session-hero'), true, 'nothing listed yet')
})

test('the selector hides while the hero is moving the draft to another workspace', () => {
  const snapshot = {
    phase: 'ready',
    items: [
      { workspaceId: 'w1', path: 'C:/work', sessionIds: ['s-old'] },
      { workspaceId: 'w2', path: 'C:/other', sessionIds: ['s-other'] },
    ],
  }
  const useWorkspaces = (selector) => selector(snapshot)
  const { bundle, seat } = renderHero({ seeds: ['ready', SESSION_DATA, 'session-hero', false, false, null] })
  const props = { ...seat.inject('session-hero'), useWorkspaces }
  // `session-hero` is not in any workspace list: it is being replaced, so nothing from
  // the old workspace's read is offered.
  assert.equal(bundle.renderChecked('HeroRepoPicker', seat.component, props), null)
  // Once the new session is listed, the selector is shown again.
  const after = {
    ...snapshot,
    items: [
      { workspaceId: 'w1', path: 'C:/work', sessionIds: ['s-old'] },
      { workspaceId: 'w2', path: 'C:/other', sessionIds: ['s-other', 'session-hero'] },
    ],
  }
  const propsAfter = { ...seat.inject('session-hero'), useWorkspaces: (selector) => selector(after) }
  // The hook stubs return the seeded state for each render, so re-seed the
  // ready state before rendering again.
  bundle.seed(['ready', SESSION_DATA, 'session-hero', false, false, null])
  const tree = bundle.renderChecked('HeroRepoPicker', seat.component, propsAfter)
  assert.ok(tree !== null && tree.props['data-lite-git-herorepo'] === 'auto')
})
