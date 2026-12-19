/**
 * Render every seat the bundle registers.
 *
 * Why this file exists
 * -------------------
 * `client.test.mjs` asserts on the element trees the four hook-free components
 * return. That is the right way to test those four, and it is also a blind spot:
 * the three *bodies* — GitBody, TrashBody, DiffBody — are never rendered at all,
 * so a render-time error in one of them cannot be caught. And a render-time
 * error in a tab body is not a small thing: there is no error boundary around a
 * sidebar tab, so it blanks the whole panel.
 *
 * That is not hypothetical. A `const` read by a dependency array before it was
 * declared threw a ReferenceError inside GitBody and blanked the panel on every
 * session; the rest of the suite was green throughout, because nothing rendered
 * the body. This file closes that hole by rendering all six seats.
 *
 * What it is not
 * --------------
 * A DOM test. The React here is the same seven-line stub the other client tests
 * use, which is enough to *build* a tree and to surface a ReferenceError, a
 * missing import, or a call to something that does not exist — the class of
 * failure that actually blanked the panel. Real layout is still unverified, for
 * the reasons `docs/CONTRACT.md` gives.
 *
 * @module dsh-lite-git/test/seats
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/**
 * The bundle, loaded the way the host loads it.
 *
 * `initial` lets a caller seed `useState`: the stub otherwise fixes every hook at
 * its first value, so a body can only ever render its loading branch and the
 * parts that depend on loaded data stay unrendered. Seeding it is not a
 * fabrication — it is the state the host really does deliver, one tick later.
 *
 * @param {unknown[]} [initial] the values `useState` returns, in call order
 */
function loadBundle(seeds = [], options = {}) {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  let stateIndex = 0
  let initial = seeds
  // The hook calls made by one render, in order. `renderBody` resets it before
  // each render and compares lengths, which is the check React itself makes.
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
      // Every hook is recorded so a render can be checked for a stable hook count.
      // Without that, a hook below an early return is invisible to this stub: it
      // has no memory, so it happily answers a `useCallback` that React itself
      // would reject as "rendered more hooks than during the previous render" —
      // and that rejection blanks the panel. This is how 0.5.4 shipped broken
      // with every test green.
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
  // `options.fetch` lets a test watch (and answer) the RPC the bundle makes —
  // the refresh button is the first behaviour that is a *request* rather than a
  // rendered tree, so the stub has to be able to see one.
  const fetchStub = options.fetch ?? (async () => ({ status: 200, json: async () => ({ ok: true }) }))
  factory(globalThis, globalThis.document, globalThis.navigator, globalThis, require, fetchStub)

  assert.ok(registered !== null, 'the bundle registered itself with the module loader')
  assert.equal(typeof registered.factory, 'function', 'and it registered a factory')

  const bundle = registered.factory(require)

  /**
   * Render one component, and check it used the same number of hooks as the last
   * render of it.
   *
   * This is the check the plain stub could not make, and its absence let a
   * `useCallback` below an early return ship in 0.5.4: the loading render skipped
   * it, the loaded render called it, and React blanked the panel. Comparing
   * counts across two renders of the same component is exactly what React does.
   *
   * @param {string} label identifies the component in the failure message
   * @param {Function} component
   * @param {object} props
   */
  const counts = new Map()
  const renderChecked = (label, component, props) => {
    hookLog = []
    const tree = component(props)
    const count = hookLog.length
    hookLog = null

    const first = counts.get(label)
    if (first === undefined) {
      counts.set(label, count)
    } else if (first !== count) {
      throw new Error(
        `${label} called ${count} hooks on this render and ${first} on the previous one — ` +
          'a hook below an early return. React rejects this and blanks the panel.',
      )
    }
    return tree
  }

  /** Point `useState` at a different set of initial values for the next render. */
  const seed = (next) => {
    initial = next
    stateIndex = 0
  }

  return { internals: bundle.internals, apply: bundle.apply, renderChecked, seed }
}

/** A ctx shaped like the host's, recording what the bundle registers. */
function createCtx() {
  const seats = []
  const tabDefs = []

  const slots = {
    inject: (name, factory) => {
      const registered = factory()
      for (const seat of Array.isArray(registered) ? registered : [registered]) {
        if (seat !== null && typeof seat === 'object' && typeof seat.name === 'string') {
          seats.push({ ...seat })
        }
      }
      return () => {}
    },
    register: (definition, component) => {
      seats.push({ ...definition, component })
      return () => {}
    },
  }

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    slots,
    locale: { register: () => () => {}, bind: () => (key) => key },
    sidebarRightTabs: {
      register: (definition) => {
        tabDefs.push(definition)
        return () => {}
      },
    },
    sidebarRight: { openTabIn() {}, openResourceIn() {}, closeIn() {}, tabsIn: () => [] },
    // Called once: a stub that runs the callback twice registers everything
    // twice, which reads as a duplicate registration rather than as a stub bug.
    effect: (callback) => {
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    inject: (_deps, callback) => {
      callback(ctx)
      return () => {}
    },
    get: (name, fallback) => fallback,
  }

  return { ctx, seats, tabDefs }
}

/** Depth-first search over a stub tree — the React stub leaves children in arrays. */
function walkers() {
  const findFirst = (node, predicate) => {
    if (node === null || node === undefined || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findFirst(child, predicate)
        if (hit !== null) return hit
      }
      return null
    }
    if (predicate(node)) return node
    for (const child of node.children ?? []) {
      const hit = findFirst(child, predicate)
      if (hit !== null) return hit
    }
    return null
  }
  return { findFirst }
}

/** The props the shell hands a body: the translator, the ctx, and the tab hook. */function bodyProps(ctx, overrides = {}) {
  const tab = {
    sessionId: 'session-seats',
    visible: true,
    signal: new AbortController().signal,
    navigation: { address: 'dsh-resource://x', params: {}, revision: 1 },
    actions: { bindCommands: () => () => {} },
    ...(overrides.tab ?? {}),
  }
  return {
    t: (key, params) => (params === undefined ? key : `${key}${JSON.stringify(params)}`),
    ctx,
    sessionId: 'session-seats',
    useTabInfo: () => ({ sidebar: { expanded: true, fullscreen: false }, panel: { id: 'p1' }, tab }),
    ...overrides,
  }
}

test('the bundle registers three tabs and a body and a title for each', () => {
  const bundle = loadBundle()
  const { ctx, seats, tabDefs } = createCtx()

  bundle.apply(ctx)

  assert.deepEqual(
    tabDefs.map((definition) => `${definition.id}:${definition.kind}`),
    ['dsh-lite-git/git:lite-git', 'dsh-lite-git/trash:lite-git-trash', 'dsh-lite-git/diff:lite-git-diff'],
  )

  for (const id of ['dsh-lite-git/git', 'dsh-lite-git/trash', 'dsh-lite-git/diff']) {
    const body = seats.find((seat) => seat.name === 'sidebar.right.pane.tab' && seat.key === id)
    const title = seats.find((seat) => seat.name === 'sidebar.right.pane.tab.title' && seat.key === id)
    assert.equal(typeof body?.component, 'function', `${id} has a body`)
    assert.equal(typeof title?.component, 'function', `${id} has a title`)
  }
})

test('every seat renders without throwing', () => {
  const bundle = loadBundle()
  const { ctx, seats } = createCtx()

  // `apply` itself must not throw: a bundle that fails to install registers
  // nothing, and the panel shows the owner's "nothing can view this" notice
  // rather than anything recognisable.
  bundle.apply(ctx)

  assert.ok(seats.length > 0, 'something was registered')

  for (const seat of seats) {
    if (typeof seat.component !== 'function') continue
    const label = `${seat.name}${seat.key === undefined ? '' : `/${seat.key}`}`
    let threw = null
    try {
      seat.component(bodyProps(ctx))
    } catch (error) {
      threw = error
    }
    assert.equal(threw, null, `${label} rendered (${threw?.message ?? 'ok'})`)
  }
})

test('the conversation header gets an icon, beside the overflow menu', () => {
  const bundle = loadBundle()
  const { ctx, seats } = createCtx()
  bundle.apply(ctx)
  const { findFirst } = walkers()

  const seat = seats.find((row) => row.name === 'conversation.session.header.utilities')
  assert.ok(seat !== undefined, 'the toolbar icon is registered')
  assert.equal(seat.id, bundle.internals.HEADER_ICON_ID, 'under its own id, not a shipped one')
  assert.ok(seat.order > 0, 'after the shipped entries (schedule sits at -5, the ⋯ menu at 0)')
  assert.equal(seat.locale, 'dsh-lite-git')

  const props = bodyProps(ctx)
  // Loading state first, then the press: a hook below an early return would be
  // rejected by React and blank the header.
  bundle.seed([null, false])
  const icon = bundle.renderChecked('HeaderIcon', seat.component, props)

  // It is a button with the toolbar's chrome, and it carries no count yet.
  assert.equal(icon.type, 'button')
  assert.ok(icon.props.className.includes('lite-git-headerIcon'), icon.props.className)
  assert.equal(icon.props['data-lite-git-headericon'], '')

  // A count of three is what the badge reads, and what the tooltip says.
  bundle.seed([3, false])
  const counted = bundle.renderChecked('HeaderIcon', seat.component, props)
  assert.equal(counted.props['data-lite-git-headericon'], '3')
  assert.ok(counted.props.className.includes('lite-git-headerIcon-active'))
  assert.ok(String(counted.props.title).includes('panel.changes'), String(counted.props.title))

  // An empty working tree has no badge: a "0" beside the icon would read as
  // something waiting when nothing is.
  bundle.seed([0, false])
  const quiet = bundle.renderChecked('HeaderIcon', seat.component, props)
  assert.equal(quiet.props['data-lite-git-headericon'], '0')
  assert.ok(!quiet.props.className.includes('lite-git-headerIcon-active'))
  assert.equal(findFirst(quiet, (node) => node.props?.className === 'lite-git-headerBadge'), null)
})

test('the header icon opens the panel in the session’s own right column', () => {
  const bundle = loadBundle()
  const { ctx, seats } = createCtx()
  const opened = []
  ctx.sidebarRight.openTabIn = (sessionId, kind) => opened.push([sessionId, kind])
  bundle.apply(ctx)

  const seat = seats.find((row) => row.name === 'conversation.session.header.utilities')
  bundle.seed([2, false])
  const icon = bundle.renderChecked('HeaderIcon', seat.component, bodyProps(ctx))
  icon.props.onClick()

  assert.deepEqual(opened, [['session-seats', 'lite-git']], 'the press shows the Git tab in this session')
})

test('every toast the panel can show has copy in both languages', () => {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

  // Two failures this catches, both of which happened:
  //   * copy written and never called — three trash toasts were added and never
  //     wired, so a restore said nothing at all;
  //   * a call site with no copy — the user sees the raw key.
  const used = new Set([...source.matchAll(/\bt\('(toast\.[a-zA-Z]+)'/g)].map((match) => match[1]))

  const bundle = loadBundle()
  const zh = bundle.internals.ZH
  const en = bundle.internals.EN

  const definedZh = new Set(Object.keys(zh).filter((key) => key.startsWith('toast.')))
  const definedEn = new Set(Object.keys(en).filter((key) => key.startsWith('toast.')))

  assert.deepEqual([...definedZh].sort(), [...definedEn].sort(), 'both languages carry the same toast keys')

  for (const key of used) assert.ok(definedZh.has(key), `${key} is used and has copy`)
  for (const key of definedZh) assert.ok(used.has(key), `${key} has copy and is used somewhere`)
})

test('the panel header offers a select-all box, and it reflects the selection', () => {
  const status = (files) => ({
    ok: true,
    repoRoot: 'C:/repo',
    repoName: 'repo',
    branch: { head: 'main', detached: false, ahead: 0, behind: 0, upstream: 'origin/main' },
    head: { oid: 'a'.repeat(40), short: 'aaaaaaa', subject: 'init' },
    remotes: ['origin'],
    lastFetchAt: null,
    autoFetchMs: 0,
    summaryScript: '',
    files,
    counts: { files: files.length, staged: files.filter((f) => f.staged).length, partial: 0, conflicted: 0, additions: 0, deletions: 0 },
    primary: 'fetch',
    workspacePath: 'C:/repo',
  })

  const file = (path, staged) => ({
    path,
    index: 'M',
    worktree: '.',
    kind: 'modified',
    untracked: false,
    ignored: false,
    conflicted: false,
    staged,
    partial: false,
    added: 1,
    deleted: 0,
    binary: false,
  })

  // One bundle, two renders of the same component. The loading render comes
  // first on purpose: it is the one that skips every hook below the early return,
  // so comparing the two hook counts is what catches a hook that only exists on
  // the loaded path — which is the bug that blanked the panel in 0.5.4.
  // The selection is the panel's own choice now, not a field of the status
  // payload: every changed file starts ticked and the user's untick is the
  // exception. So these renders drive the header through the `excluded` set,
  // which is the sixth `useState` in `GitBody` (state, phase, error, notice,
  // busy, excluded).
  const renderWith = (files, excluded = new Set()) => {
    const bundle = loadBundle()
    const { ctx, seats } = createCtx()
    bundle.apply(ctx)
    const body = seats.find((seat) => seat.name === 'sidebar.right.pane.tab' && seat.key === 'dsh-lite-git/git')
    const props = bodyProps(ctx)

    bundle.seed([null, 'loading'])
    bundle.renderChecked('GitBody', body.component, props)

    bundle.seed([status(files), 'ready', null, null, null, excluded])
    return bundle.renderChecked('GitBody', body.component, props)
  }

  // The React stub keeps `h(type, props, [children])` as a single array child
  // rather than flattening it, so the walk has to descend into arrays too.
  const findSelectAll = (node) => {
    if (node === null || node === undefined) return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const found = findSelectAll(child)
        if (found !== null) return found
      }
      return null
    }
    if (typeof node !== 'object') return null
    if (node.props?.['data-lite-git-selectall'] !== undefined) return node
    for (const child of node.children ?? []) {
      const found = findSelectAll(child)
      if (found !== null) return found
    }
    return null
  }

  const none = findSelectAll(renderWith([file('a.txt', false), file('b.txt', false)], new Set(['a.txt', 'b.txt'])))
  assert.ok(none !== null, 'the header tick is rendered')
  assert.equal(none.props['data-lite-git-selectall'], 'none')
  assert.equal(none.props['aria-checked'], 'false')
  assert.equal(none.props.disabled, false, 'it is clickable when there is something to tick')

  const some = findSelectAll(renderWith([file('a.txt', false), file('b.txt', false)], new Set(['b.txt'])))
  assert.equal(some.props['data-lite-git-selectall'], 'some')
  assert.equal(some.props['aria-checked'], 'mixed', 'a partial selection reads as mixed')

  const all = findSelectAll(renderWith([file('a.txt', false), file('b.txt', false)]))
  assert.equal(all.props['data-lite-git-selectall'], 'all')
  assert.equal(all.props['aria-checked'], 'true')

  // Nothing changed means nothing to tick, so the control is disabled rather
  // than offering to do something it cannot.
  const empty = findSelectAll(renderWith([]))
  assert.equal(empty.props['data-lite-git-selectall'], 'empty')
  assert.equal(empty.props.disabled, true)
})

test('each body also renders when its tab is hidden and when it has no session', () => {
  const bundle = loadBundle()
  const { ctx, seats } = createCtx()
  bundle.apply(ctx)

  const bodies = seats.filter((seat) => seat.name === 'sidebar.right.pane.tab' && typeof seat.component === 'function')
  assert.equal(bodies.length, 3, 'three bodies')

  for (const seat of bodies) {
    const label = `${seat.name}/${seat.key}`

    // Hidden: every body branches on `tab.visible`, and the hidden branch is
    // where a body most often forgets a guard.
    assert.doesNotThrow(() => seat.component(bodyProps(ctx, { tab: { visible: false } })), `${label} hidden`)

    // No session: a body with no session must render its empty state rather than
    // read `sessionId` off an undefined tab.
    assert.doesNotThrow(
      () => seat.component(bodyProps(ctx, { sessionId: undefined, tab: { sessionId: undefined } })),
      `${label} with no session`,
    )
  }
})

test('the header says so, with a spinner, while push or fetch is running', () => {
  const bundle = loadBundle()
  const { ctx, seats } = createCtx()
  bundle.apply(ctx)

  const body = seats.find((seat) => seat.name === 'sidebar.right.pane.tab' && seat.key === 'dsh-lite-git/git')
  const props = bodyProps(ctx)

  const status = {
    ok: true,
    repoRoot: 'C:/repo',
    repoName: 'repo',
    branch: { head: 'main', detached: false, ahead: 1, behind: 0, upstream: 'origin/main' },
    head: { oid: 'a'.repeat(40), short: 'aaaaaaa', subject: 'init' },
    remotes: ['origin'],
    lastFetchAt: '2026-01-01T09:00:00.000Z',
    autoFetchMs: 0,
    summaryScript: '',
    prefs: { trashHardDelete: false, trashShowAllRepos: false, openWith: '' },
    files: [],
    counts: { files: 0, staged: 0, partial: 0, conflicted: 0, additions: 0, deletions: 0 },
    primary: 'push',
    workspacePath: 'C:/workspace',
    workspaceIsRepoRoot: false,
  }

  // The inline dictionaries, not the key-echoing stub: half of what is being
  // asserted here is that a sentence exists for the busy kind in both
  // languages, which a stub answering `doing.fetch` would hide.
  const { ZH, EN, interpolate } = bundle.internals
  const translate = (dict) => (key, params) => interpolate(Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : key, params)
  const t = translate(ZH)

  const find = (node, predicate) => {
    if (node === null || node === undefined || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = find(child, predicate)
        if (hit !== null) return hit
      }
      return null
    }
    if (predicate(node)) return node
    for (const child of node.children ?? []) {
      const hit = find(child, predicate)
      if (hit !== null) return hit
    }
    return null
  }
  // `IconButton` takes its attributes through `props.attrs`, and this stub does
  // not descend into components, so both spellings have to be read.
  const attr = (node, name) => node?.props?.[name] ?? node?.props?.attrs?.[name]
  const findAttr = (tree, name) => find(tree, (node) => attr(node, name) !== undefined)

  // Order matches GitBody's `useState` calls: state, phase, error, notice, busy.
  const render = (busy) => {
    bundle.seed([status, 'ready', null, null, busy])
    return bundle.renderChecked('GitBody', body.component, { ...props, t })
  }

  // Idle: the context button is a button, wearing the branch's label, and the
  // header no longer carries a "last fetch" line.
  const idle = render(null)
  assert.ok(findAttr(idle, 'data-lite-git-context') !== null, 'the context button is rendered when nothing is running')
  assert.equal(findAttr(idle, 'data-lite-git-busy'), null, 'and there is no spinner')
  assert.equal(findAttr(idle, 'data-lite-git-lastfetch'), null, 'there is no last-fetch line in the header')
  assert.equal(findAttr(idle, 'data-lite-git-lastFetch'), null, 'not even a span with that class')

  // A text walker, because there is no shared one in this file.
  const textOfNode = (node) => {
    if (node === null || node === undefined) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOfNode).join('')
    return (node.children ?? []).map(textOfNode).join('')
  }
  assert.equal(textOfNode(findAttr(idle, 'data-lite-git-context')).trim(), 'Push', 'the idle button wears the branch label')

  // Busy: the context button is replaced by a spinner that names the action,
  // because a push is a network round trip of unknown length and a greyed-out
  // button is indistinguishable from a panel that has stopped responding.
  for (const [busy, sentence] of [
    ['fetch', '正在Fetch…'],
    ['push', '正在Push…'],
    ['publish', '正在Publish…'],
    ['pull', '正在Pull…'],
    ['checkout', '正在切换分支…'],
    ['commit', '正在Commit…'],
  ]) {
    const tree = render(busy)
    const spinner = findAttr(tree, 'data-lite-git-busy')
    assert.ok(spinner !== null, `${busy} shows the spinner`)
    assert.equal(attr(spinner, 'data-lite-git-busy'), busy, 'and says which action it is')
    assert.equal(spinner.props.role, 'status', 'it is announced as status rather than decoration')
    assert.equal(textOfNode(spinner).trim(), sentence, `${busy} wears a sentence naming it`)
    assert.equal(findAttr(tree, 'data-lite-git-context'), null, 'and the button it replaces is gone')
    assert.equal(findAttr(tree, 'data-lite-git-lastfetch'), null, 'there is still no last-fetch line')
    // The spinner has to actually spin, and it has to coexist with the sentence:
    // the slot holds the rotating arc *and* the text, not one or the other.
    // `LoadingGlyph` is a component, so this stub can see it as a child whose
    // `type` is a function, not the markup it would render.
    const parts = ([]).concat(spinner.children ?? []).flat()
    assert.equal(parts.length, 2, 'the busy slot holds the arc and the text')
    assert.equal(typeof parts[0].type, 'function', 'the first part is the loading glyph')
    assert.equal(parts[1].props.className, 'lite-git-busyText', 'the second is the sentence')
  }

  // Both languages can say every busy sentence, and none of them is the raw key:
  // a missing one would render as `doing.fetch` in the user's tooltip.
  const { busyLabel } = bundle.internals
  for (const kind of ['fetch', 'push', 'publish', 'pull', 'checkout', 'commit', 'discard', 'stage', 'bind', 'script', 'refresh']) {
    for (const [label, dict] of [['zh', ZH], ['en', EN]]) {
      const text = busyLabel(kind, translate(dict))
      assert.notEqual(text, '', `${label} has a sentence for ${kind}`)
      assert.ok(!/^doing\./.test(text), `${label}'s ${kind} is a sentence, not a key: ${text}`)
    }
  }
  // An unknown kind is a bare spinner with no invented sentence, rather than a
  // tooltip that reads `doing.something-new`.
  assert.equal(busyLabel('something-new', t), '')
  assert.equal(busyLabel(null, t), '')
})

test('the header has one icon-only bind button, never a mode menu, a mode tag or a last-fetch line', () => {
  const bundle = loadBundle()
  const { ctx, seats } = createCtx()
  bundle.apply(ctx)

  const body = seats.find((seat) => seat.name === 'sidebar.right.pane.tab' && seat.key === 'dsh-lite-git/git')
  const props = bodyProps(ctx)
  const { ZH, interpolate } = bundle.internals
  const t = (key, params) => interpolate(Object.prototype.hasOwnProperty.call(ZH, key) ? ZH[key] : key, params)

  const status = (workspaceIsRepoRoot) => ({
    ok: true,
    repoRoot: 'C:/repo',
    repoName: 'repo',
    branch: { head: 'main', detached: false, ahead: 0, behind: 0, upstream: null },
    head: { oid: 'a'.repeat(40), short: 'aaaaaaa', subject: 'init' },
    remotes: [],
    lastFetchAt: null,
    autoFetchMs: 0,
    summaryScript: '',
    prefs: { trashHardDelete: false, trashShowAllRepos: false, openWith: '' },
    files: [],
    counts: { files: 0, staged: 0, partial: 0, conflicted: 0, additions: 0, deletions: 0 },
    primary: 'fetch',
    workspacePath: 'C:/repo',
    workspaceIsRepoRoot,
  })

  const find = (node, predicate) => {
    if (node === null || node === undefined || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = find(child, predicate)
        if (hit !== null) return hit
      }
      return null
    }
    if (predicate(node)) return node
    for (const child of node.children ?? []) {
      const hit = find(child, predicate)
      if (hit !== null) return hit
    }
    return null
  }

  // `IconButton` carries its attributes through `props.attrs`, and this stub
  // does not descend into components, so both spellings have to be read.
  const attr = (node, name) => node?.props?.[name] ?? node?.props?.attrs?.[name]
  const findBind = (tree) => find(tree, (node) => attr(node, 'data-lite-git-bindbtn') !== undefined)

  const render = (workspaceIsRepoRoot) => {
    bundle.seed([status(workspaceIsRepoRoot), 'ready', null, null, null])
    return bundle.renderChecked('GitBody', body.component, { ...props, t })
  }

  for (const isRoot of [false, true]) {
    const tree = render(isRoot)
    const button = findBind(tree)
    assert.ok(button !== null, 'the bind button is rendered')
    // The stub does not descend into components, so render the IconButton
    // element it found to read the host <button> it builds.
    const host = typeof button.type === 'function' ? button.type({ ...button.props, children: button.children }) : button
    assert.ok(host.props.className.includes('lite-git-iconBtn'), 'with the header icon-button chrome')
    assert.equal(host.props.title, '绑定仓库')
    assert.equal(button.props.disabled, false, `enabled (workspaceIsRepoRoot=${isRoot})`)
    // Icon only: its content is the LinkGlyph element, no text node.
    const content = ([]).concat(host.children ?? []).flat().filter((child) => child !== null && child !== undefined && child !== false)
    assert.equal(content.length, 1)
    assert.equal(typeof content[0].type, 'function', 'the content is the link glyph component, not a label')
    // The header no longer carries the old unbind button, the mode menu or a mode tag.
    assert.equal(find(tree, (node) => attr(node, 'data-lite-git-rebind') !== undefined), null, 'no unbind button in the header')
    assert.equal(find(tree, (node) => attr(node, 'data-lite-git-modemenu') !== undefined), null, 'no mode menu button in the header')
    assert.equal(find(tree, (node) => attr(node, 'data-lite-git-mode-tag') !== undefined), null, 'no mode tag beside the repository name')
    assert.equal(find(tree, (node) => attr(node, 'data-lite-git-lastfetch') !== undefined), null, 'no last-fetch line')
    assert.equal(find(tree, (node) => node.props?.className === 'lite-git-lastFetch'), null, 'no last-fetch element')
  }
})

test('no mode tag is drawn beside the repository name in session mode either — manually bound or detected', () => {
  const bundle = loadBundle()
  const { ctx, seats } = createCtx()
  bundle.apply(ctx)
  const body = seats.find((seat) => seat.name === 'sidebar.right.pane.tab' && seat.key === 'dsh-lite-git/git')
  const props = bodyProps(ctx)
  const { ZH, interpolate } = bundle.internals
  const t = (key, params) => interpolate(Object.prototype.hasOwnProperty.call(ZH, key) ? ZH[key] : key, params)
  const status = (source) => ({
    ok: true,
    mode: 'session',
    source,
    repoRoot: 'C:/repo',
    repoName: 'repo',
    branch: { head: 'main', detached: false, ahead: 0, behind: 0, upstream: null },
    head: { oid: 'a'.repeat(40), short: 'aaaaaaa', subject: 'init' },
    remotes: [],
    lastFetchAt: null,
    autoFetchMs: 0,
    summaryScript: '',
    prefs: { trashHardDelete: false, trashShowAllRepos: false, openWith: '' },
    files: [],
    counts: { files: 0, staged: 0, partial: 0, conflicted: 0, additions: 0, deletions: 0 },
    primary: 'fetch',
    workspacePath: 'C:/repo',
    workspaceIsRepoRoot: false,
  })
  for (const source of ['binding', 'detected']) {
    bundle.seed([status(source), 'ready', null, null, null])
    const tree = bundle.renderChecked('GitBody', body.component, { ...props, t })
    // Text walker over host nodes only (IconButton etc. are components whose title is visible text).
    const textOfNode = (node) => {
      if (node === null || node === undefined) return ''
      if (typeof node === 'string' || typeof node === 'number') return String(node)
      if (Array.isArray(node)) return node.map(textOfNode).join('')
      if (typeof node.type === 'function') return ''
      return (node.children ?? []).map(textOfNode).join('')
    }
    const headText = textOfNode(tree.children[0])
    assert.ok(headText.includes('repo'), 'the repository name is in the header')
    assert.ok(!headText.includes('会话绑定'), `no 会话绑定 tag in the header (${source})`)
    assert.ok(!headText.includes('自动识别'), `no 自动识别 tag in the header (${source})`)
    const html = JSON.stringify(tree)
    assert.ok(!html.includes('lite-git-modeTag'), 'no mode tag element in the whole panel')
    assert.ok(!html.includes('data-lite-git-mode-tag'), 'no mode-tag attribute in the whole panel')
  }
})

test('the diff tab hands the file to a program, and the menu offers the ones the host listed', () => {
  const bundle = loadBundle()
  const { ctx, seats } = createCtx()
  bundle.apply(ctx)

  const body = seats.find((seat) => seat.name === 'sidebar.right.pane.tab' && seat.key === 'dsh-lite-git/diff')
  assert.equal(typeof body?.component, 'function', 'the diff body is registered')

  const diff = { text: 'diff --git a/a.txt b/a.txt\n+one\n', added: 1, deleted: 0, binary: false, truncated: false }
  // What the host answers for a machine with one configured program: two
  // built-ins named by id, one named by the user, and "notepad" remembered.
  const openers = { list: [{ id: 'default' }, { id: 'notepad' }, { id: 'custom:0', label: 'VS Code' }], last: 'notepad' }
  const worktree = { source: 'worktree', path: 'a.txt' }

  // The real dictionary rather than the key-echoing stub, because part of the
  // point here is that the panel has copy for every built-in id the host sends.
  const { ZH, interpolate } = bundle.internals
  const t = (key, params) => interpolate(Object.prototype.hasOwnProperty.call(ZH, key) ? ZH[key] : key, params)

  const render = (params) =>
    bundle.renderChecked(
      'DiffBody',
      body.component,
      bodyProps(ctx, {
        t,
        tab: { navigation: { address: 'dsh-resource://dsh-lite-git/diff/current', params, revision: 1 } },
      }),
    )

  const findFirst = (node, predicate) => {
    if (node === null || node === undefined || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findFirst(child, predicate)
        if (hit !== null) return hit
      }
      return null
    }
    if (predicate(node)) return node
    for (const child of node.children ?? []) {
      const hit = findFirst(child, predicate)
      if (hit !== null) return hit
    }
    return null
  }

  // The two controls are `<IconButton>`s, and this stub does not descend into
  // components, so their attributes are still where `IconButton` takes them: in
  // `props.attrs`. A node that rendered them itself would carry them on `props`.
  const attr = (node, name) => node?.props?.[name] ?? node?.props?.attrs?.[name]
  const findAttr = (tree, name) => findFirst(tree, (node) => attr(node, name) !== undefined)

  // The loading render first: comparing the hook count of the two is what catches
  // a hook added below an early return, which is what blanked the panel once.
  bundle.seed([null, 'loading', null, null, false, null])
  render(worktree)
  bundle.seed([diff, 'ready', null, openers, false, null])
  const ready = render(worktree)

  // One button opens straight away, with the program used last — that is the
  // whole point of remembering it — and its tooltip names that program.
  const openButton = findAttr(ready, 'data-lite-git-open')
  assert.ok(openButton !== null, 'the open button is rendered')
  assert.equal(attr(openButton, 'data-lite-git-open'), 'notepad')
  assert.equal(openButton.props.label, '用 记事本 打开')
  assert.equal(openButton.props.disabled, undefined, 'it is clickable as soon as the list arrives')

  const caret = findAttr(ready, 'data-lite-git-openmenu')
  assert.ok(caret !== null, 'the menu toggle is rendered')
  assert.equal(attr(caret, 'data-lite-git-openmenu'), 'closed')
  assert.equal(findAttr(ready, 'data-lite-git-menu'), null, 'and the menu is not')

  // Open: one row per program the host listed, with the remembered one marked and
  // the configured entry wearing its own name rather than an id.
  bundle.seed([diff, 'ready', null, openers, true, null])
  const expanded = render(worktree)
  const menu = findAttr(expanded, 'data-lite-git-menu')
  assert.ok(menu !== null, 'the menu is rendered')
  const rows = []
  const collect = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const child of node) collect(child)
      return
    }
    if (node.props?.['data-lite-git-opener'] !== undefined) rows.push(node)
    for (const child of node.children ?? []) collect(child)
  }
  collect(menu)
  assert.deepEqual(rows.map((row) => row.props['data-lite-git-opener']), ['default', 'notepad', 'custom:0'])
  assert.deepEqual(rows.map((row) => row.props['aria-checked']), ['false', 'true', 'false'])
  const labelOf = (row) => {
    const label = findFirst(row, (node) => node.props?.className === 'lite-git-menuLabel')
    assert.ok(label !== null, 'the row has a label')
    return [].concat(label.children).join('')
  }
  assert.deepEqual(rows.map(labelOf), ['系统默认程序', '记事本', 'VS Code'])

  // A trash entry has no file on disk to hand to anything, so the control is not
  // there at all — a disabled button would invite a press that could never work.
  bundle.seed([diff, 'ready', null, openers, false, null])
  const trash = render({ source: 'trash', id: 'entry-1' })
  assert.equal(findAttr(trash, 'data-lite-git-open'), null, 'no open button for a trash entry')
  assert.equal(findAttr(trash, 'data-lite-git-openmenu'), null, 'and no menu toggle either')
})

test('the branch name opens a menu of local branches, and can cut a new one', () => {
  const bundle = loadBundle()
  const { ctx, seats } = createCtx()
  bundle.apply(ctx)

  const body = seats.find((seat) => seat.name === 'sidebar.right.pane.tab' && seat.key === 'dsh-lite-git/git')
  const props = bodyProps(ctx)
  const { ZH, interpolate } = bundle.internals
  const t = (key, params) => interpolate(Object.prototype.hasOwnProperty.call(ZH, key) ? ZH[key] : key, params)

  // The shape the host sends: current first, the rest by name, each with the
  // upstream it tracks (or none).
  const branches = [
    { name: 'main', current: true, upstream: 'origin/main', oid: 'aaaaaaa', at: null },
    { name: 'feature/x', current: false, upstream: null, oid: 'bbbbbbb', at: null },
  ]

  const status = (list) => ({
    ok: true,
    repoRoot: 'C:/repo',
    repoName: 'repo',
    branch: { head: 'main', detached: false, ahead: 0, behind: 2, upstream: 'origin/main' },
    branches: list,
    head: { oid: 'a'.repeat(40), short: 'aaaaaaa', subject: 'init' },
    remotes: ['origin'],
    lastFetchAt: null,
    autoFetchMs: 0,
    summaryScript: '',
    prefs: { trashHardDelete: false, trashShowAllRepos: false, openWith: '' },
    files: [],
    counts: { files: 0, staged: 0, partial: 0, conflicted: 0, additions: 0, deletions: 0 },
    primary: 'pull',
    workspacePath: 'C:/repo',
    workspaceIsRepoRoot: true,
  })

  const find = (node, predicate) => {
    if (node === null || node === undefined || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = find(child, predicate)
        if (hit !== null) return hit
      }
      return null
    }
    if (predicate(node)) return node
    for (const child of node.children ?? []) {
      const hit = find(child, predicate)
      if (hit !== null) return hit
    }
    return null
  }
  const attr = (node, name) => node?.props?.[name] ?? node?.props?.attrs?.[name]
  const findAll = (node, predicate, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const child of node) findAll(child, predicate, out)
      return out
    }
    if (predicate(node)) out.push(node)
    for (const child of node.children ?? []) findAll(child, predicate, out)
    return out
  }

  // GitBody's `useState` order: state, phase, error, notice, busy, excluded,
  // summary, description, descriptionOpen, pending, pathInput, scanning,
  // scriptOpen, scriptDraft, scriptSaved, branchesOpen, branchDraft.
  const render = (list, open) => {
    bundle.seed([status(list), 'ready', null, null, null, new Set(), '', '', false, null, '', false, false, '', '', open, ''])
    return bundle.renderChecked('GitBody', body.component, { ...props, t })
  }

  // Behind by two: the context button says Pull, and that is the whole fix.
  const closed = render(branches, false)
  const context = find(closed, (node) => attr(node, 'data-lite-git-context') !== undefined)
  assert.equal(attr(context, 'data-lite-git-context'), 'pull', 'a behind branch offers Pull')
  assert.equal(context.props.label, 'Pull')

  // The branch name is the menu's button, and the menu is not open yet.
  const toggle = find(closed, (node) => attr(node, 'data-lite-git-branchmenu') !== undefined)
  assert.ok(toggle !== null, 'the branch name is a button')
  assert.equal(attr(toggle, 'data-lite-git-branchmenu'), 'closed')
  assert.equal(find(closed, (node) => attr(node, 'data-lite-git-branches') !== undefined), null, 'and the menu is closed')
  assert.equal(toggle.props['aria-expanded'], 'false')

  // Open: one row per local branch, current first, the current one marked and
  // inert (there is nowhere to switch to), the other one pressable.
  const open = render(branches, true)
  assert.equal(attr(find(open, (node) => attr(node, 'data-lite-git-branchmenu') !== undefined), 'data-lite-git-branchmenu'), 'open')
  const rows = findAll(open, (node) => attr(node, 'data-lite-git-branch') !== undefined)
  assert.deepEqual(rows.map((row) => attr(row, 'data-lite-git-branch')), ['main', 'feature/x'])
  assert.deepEqual(rows.map((row) => row.props['aria-checked']), ['true', 'false'])
  assert.deepEqual(rows.map((row) => row.props.disabled), [true, false], 'the current branch is marked, not switchable')

  // New branch: an input and a button, and the button is inert until a name is
  // typed — a press that cannot work should not be offered.
  const input = find(open, (node) => attr(node, 'data-lite-git-newbranch') !== undefined)
  assert.ok(input !== null, 'the menu carries a name field')
  assert.equal(input.props.value, '')
  assert.equal(find(open, (node) => attr(node, 'data-lite-git-createbranch') !== undefined).props.disabled, true)

  // With a name typed, the button becomes pressable — and it is the *create*
  // call, which is what sends `create: true` to the host.
  bundle.seed([status(branches), 'ready', null, null, null, new Set(), '', '', false, null, '', false, false, '', '', true, 'feature/y'])
  const typed = bundle.renderChecked('GitBody', body.component, { ...props, t })
  const create = find(typed, (node) => attr(node, 'data-lite-git-createbranch') !== undefined)
  assert.equal(create.props.disabled, false)
  assert.equal(find(typed, (node) => attr(node, 'data-lite-git-newbranch') !== undefined).props.value, 'feature/y')

  // A repository with no commits has no branches: the menu says so rather than
  // rendering an empty box.
  const empty = render([], true)
  const rows0 = findAll(empty, (node) => attr(node, 'data-lite-git-branch') !== undefined)
  assert.equal(rows0.length, 0)
  assert.ok(find(empty, (node) => node.props?.className === 'lite-git-menuHint') !== null, 'and explains the empty list')

  // Remote branches: a separate section, and each row is one press that creates
  // the local branch tracking it. A remote branch that already has a local one is
  // never here — the host filters it — which is what keeps the two lists disjoint.
  const remotes = [
    { name: 'release/1.x', remote: 'origin', ref: 'origin/release/1.x', oid: 'ccccccc', at: null },
    { name: 'docs', remote: 'origin', ref: 'origin/docs', oid: 'ddddddd', at: null },
  ]
  const withRemotes = (list) => ({ ...status(branches), remoteBranches: list })

  const noRemotes = render(branches, true)
  assert.equal(findAll(noRemotes, (node) => attr(node, 'data-lite-git-remotebranch') !== undefined).length, 0, 'no remote section without remote branches')

  bundle.seed([withRemotes(remotes), 'ready', null, null, null, new Set(), '', '', false, null, '', false, false, '', '', true, ''])
  const remoteTree = bundle.renderChecked('GitBody', body.component, { ...props, t })
  const remoteRows = findAll(remoteTree, (node) => attr(node, 'data-lite-git-remotebranch') !== undefined)
  assert.deepEqual(remoteRows.map((row) => attr(row, 'data-lite-git-remotebranch')), ['origin/release/1.x', 'origin/docs'])
  assert.deepEqual(remoteRows.map((row) => row.props.disabled), [false, false], 'a remote row is pressable')
  // The row says what the press does, in words: "bring it down" is not deducible
  // from a branch name alone.
  const tags = findAll(remoteTree, (node) => node.props?.className === 'lite-git-menuTag')
  assert.ok(tags.some((node) => [].concat(node.children).join('') === '拉下来'), tags.map((node) => [].concat(node.children).join('')))

  // A remote row carries its full ref in the DOM, which is what a browser fixture
  // would press; the payload it sends is `S26`'s job (test/e2e.mjs), where git
  // itself is asked whether the branch and its upstream came out right.
})

test('the branch menu sits above its scrim, so its rows receive the pointer', () => {
  const bundle = loadBundle()
  const { ctx, seats } = createCtx()
  bundle.apply(ctx)

  // The bug this pins: the scrim is a transparent full-panel div whose only job
  // is "click outside to dismiss". The branch menu gave it an inline z-index
  // above the menu's own, so the scrim covered every row — hover showed the
  // default arrow and a press only closed the menu. The open-with menu in the
  // diff tab never had the problem because it does not touch the z-index; the
  // assertion is that the branch menu does not either.
  const body = seats.find((seat) => seat.name === 'sidebar.right.pane.tab' && seat.key === 'dsh-lite-git/git')
  const props = bodyProps(ctx)
  const { ZH, interpolate } = bundle.internals
  const t = (key, params) => interpolate(Object.prototype.hasOwnProperty.call(ZH, key) ? ZH[key] : key, params)

  const status = {
    ok: true,
    repoRoot: 'C:/repo',
    repoName: 'repo',
    branch: { head: 'main', detached: false, ahead: 0, behind: 0, upstream: 'origin/main' },
    branches: [{ name: 'main', current: true, upstream: 'origin/main', oid: 'aaaaaaa', at: null }],
    remoteBranches: [],
    head: { oid: 'a'.repeat(40), short: 'aaaaaaa', subject: 'init' },
    remotes: ['origin'],
    lastFetchAt: null,
    autoFetchMs: 0,
    summaryScript: '',
    prefs: { trashHardDelete: false, trashShowAllRepos: false, openWith: '' },
    files: [],
    counts: { files: 0, staged: 0, partial: 0, conflicted: 0, additions: 0, deletions: 0 },
    primary: 'fetch',
    workspacePath: 'C:/repo',
    workspaceIsRepoRoot: true,
  }

  // Same `useState` order as the other GitBody renders, with branchesOpen true.
  bundle.seed([status, 'ready', null, null, null, new Set(), '', '', false, null, '', false, false, '', '', true, ''])
  const tree = bundle.renderChecked('GitBody', body.component, { ...props, t })

  const find = (node, predicate) => {
    if (node === null || node === undefined || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = find(child, predicate)
        if (hit !== null) return hit
      }
      return null
    }
    if (predicate(node)) return node
    for (const child of node.children ?? []) {
      const hit = find(child, predicate)
      if (hit !== null) return hit
    }
    return null
  }

  const scrim = find(tree, (node) => node.props?.className === 'lite-git-menuScrim')
  assert.ok(scrim !== null, 'the scrim is rendered while the menu is open')
  assert.equal(scrim.props.style?.zIndex, undefined, 'the scrim must not lift itself above the menu with an inline z-index')

  const menu = find(tree, (node) => node.props?.['data-lite-git-branches'] !== undefined)
  assert.ok(menu !== null, 'the branch menu is rendered')

  // Both z-index values come from the stylesheet, and the menu has to be the
  // higher of the two. Reading the bundle's own stylesheet is the only way to
  // assert the cascade without a browser.
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const zOf = (selector) => {
    const match = new RegExp(`${selector.replace('.', '\\.')}\\{[^}]*z-index:(\\d+)`).exec(source)
    return match === null ? null : Number(match[1])
  }
  const scrimZ = zOf('.lite-git-menuScrim')
  const menuZ = zOf('.lite-git-menu')
  assert.ok(scrimZ !== null && menuZ !== null, `both rules declare a z-index (scrim ${scrimZ}, menu ${menuZ})`)
  assert.ok(menuZ > scrimZ, `the menu (z-index ${menuZ}) must stack above the scrim (z-index ${scrimZ})`)
})

test('refresh stays a status read, and opening the branch list is what fetches', async () => {
  // The two are deliberately apart. The header's refresh is a local re-read that
  // never waits on the network; the remote is refreshed when the branch list is
  // opened, because that is where a stale remote list is in front of the user.
  const sent = []
  const answer = (body) => ({ status: 200, json: async () => body })
  const fetchStub = async (path, init) => {
    const payload = JSON.parse(init.body)
    sent.push(payload.action)
    if (payload.action === 'fetch') return answer({ ok: true, files: [], branch: { head: 'main', detached: false, ahead: 0, behind: 2, upstream: 'origin/main' }, action: 'fetch', outcome: {} })
    return answer({ ok: true, files: [], branch: { head: 'main', detached: false, ahead: 0, behind: 0, upstream: 'origin/main' } })
  }

  const withRemote = (remotes) => ({
    ok: true,
    repoRoot: 'C:/repo',
    repoName: 'repo',
    branch: { head: 'main', detached: false, ahead: 0, behind: 0, upstream: remotes.length > 0 ? 'origin/main' : null },
    branches: [{ name: 'main', current: true, upstream: remotes.length > 0 ? 'origin/main' : null, oid: 'aaaaaaa', at: null }],
    remoteBranches: [],
    head: { oid: 'a'.repeat(40), short: 'aaaaaaa', subject: 'init' },
    remotes,
    lastFetchAt: null,
    autoFetchMs: 0,
    summaryScript: '',
    prefs: { trashHardDelete: false, trashShowAllRepos: false, openWith: '' },
    files: [],
    counts: { files: 0, staged: 0, partial: 0, conflicted: 0, additions: 0, deletions: 0 },
    primary: 'fetch',
    workspacePath: 'C:/repo',
    workspaceIsRepoRoot: true,
  })

  const find = (node, predicate) => {
    if (node === null || node === undefined || typeof node !== 'object') return null
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = find(child, predicate)
        if (hit !== null) return hit
      }
      return null
    }
    if (predicate(node)) return node
    for (const child of node.children ?? []) {
      const hit = find(child, predicate)
      if (hit !== null) return hit
    }
    return null
  }

  const render = (remotes, open = false) => {
    sent.length = 0
    const bundle = loadBundle([], { fetch: fetchStub })
    const { ctx, seats } = createCtx()
    bundle.apply(ctx)
    const body = seats.find((seat) => seat.name === 'sidebar.right.pane.tab' && seat.key === 'dsh-lite-git/git')
    const { ZH, interpolate } = bundle.internals
    const t = (key, params) => interpolate(Object.prototype.hasOwnProperty.call(ZH, key) ? ZH[key] : key, params)
    bundle.seed([withRemote(remotes), 'ready', null, null, null, new Set(), '', '', false, null, '', false, false, '', '', open, ''])
    const tree = bundle.renderChecked('GitBody', body.component, { ...bodyProps(ctx), t })
    return tree
  }

  // The header refresh button: a status read only, with or without a remote.
  for (const [label, remotes] of [['with a remote', ['origin']], ['with no remote', []]]) {
    const tree = render(remotes)
    const button = find(tree, (node) => node.props?.label === '刷新')
    assert.ok(button !== null, `the refresh button is rendered (${label})`)
    await button.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual([...sent], ['status'], `refresh only re-reads the status (${label})`)
  }

  // Opening the branch menu with a remote fetches.
  const closedTree = render(['origin'], false)
  const opener = find(closedTree, (node) => node.props?.attrs?.['data-lite-git-branchmenu'] !== undefined || node.props?.['data-lite-git-branchmenu'] !== undefined)
  assert.ok(opener !== null, 'the branch menu toggle is rendered')
  opener.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual([...sent], ['fetch'], 'opening the branch list with a remote fetches')

  // With no remote there is nothing to fetch: opening is just opening.
  const noRemoteTree = render([], false)
  const opener2 = find(noRemoteTree, (node) => node.props?.attrs?.['data-lite-git-branchmenu'] !== undefined || node.props?.['data-lite-git-branchmenu'] !== undefined)
  opener2.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.deepEqual([...sent], [], 'opening the branch list with no remote sends nothing')
})
