/**
 * "Looked at again": the panel re-reads the list and lets the script fill the
 * Summary — on open, on return, and never at the cost of what the user typed.
 * A re-read also decides which files look newly arrived and tick them, so this
 * file covers that rule too: what a refresh ticks, and what it must not.
 *
 * Why this file exists
 * -------------------
 * This behaviour shipped twice without working. The first version keyed on
 * `tabInfo.tab.visible`, which in this shell stays true for as long as the
 * sidebar is expanded and the tab is its pane's active tab — so "the user came
 * back to the panel" was invisible to it. The second version listened for the
 * right events but asked *this render's closure* whether a script existed, and
 * that closure is from before the read that was just awaited — so on the panel's
 * first open it answered "no script" and never filled anything.
 *
 * Neither failure is visible to the stub-based suites, which do not run effects.
 * So this file runs the real bundle against a small but real React: state,
 * effects with dependency comparison, callbacks, refs. It is not a DOM test and
 * does not try to be one; it asserts on the calls the panel made and on the
 * values it rendered.
 *
 * @module dsh-lite-git/test/focus
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

// --------------------------------------------------------------- tiny React

const Fragment = Symbol('Fragment')

function createRuntime() {
  const instances = new Map()
  let currentKey = null
  let hookIndex = 0
  let effects = []
  let dirty = false
  let elements = []
  let root = null

  const sameDeps = (a, b) =>
    Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))

  const hooksOf = () => {
    let instance = instances.get(currentKey)
    if (instance === undefined) {
      instance = { hooks: [] }
      instances.set(currentKey, instance)
    }
    return instance.hooks
  }

  const React = {
    Fragment,
    createElement(type, props, ...children) {
      const own = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
      return { type, props: props === null ? {} : props, children: own }
    },
    useState(fallback) {
      const hooks = hooksOf()
      const index = hookIndex++
      if (hooks[index] === undefined) {
        hooks[index] = { kind: 'state', value: typeof fallback === 'function' ? fallback() : fallback }
      }
      const slot = hooks[index]
      return [
        slot.value,
        (next) => {
          const value = typeof next === 'function' ? next(slot.value) : next
          if (!Object.is(value, slot.value)) {
            slot.value = value
            dirty = true
          }
        },
      ]
    },
    useRef(initial) {
      const hooks = hooksOf()
      const index = hookIndex++
      if (hooks[index] === undefined) hooks[index] = { kind: 'ref', current: initial }
      return hooks[index]
    },
    useEffect(fn, deps) {
      const hooks = hooksOf()
      const index = hookIndex++
      if (hooks[index] === undefined) hooks[index] = { kind: 'effect', deps: undefined, cleanup: undefined }
      effects.push({ key: currentKey, index, fn, deps })
    },
    useCallback(fn, deps) {
      const hooks = hooksOf()
      const index = hookIndex++
      const slot = hooks[index]
      if (slot === undefined || slot.kind !== 'memo' || !sameDeps(slot.deps, deps)) {
        hooks[index] = { kind: 'memo', deps, value: fn }
      }
      return hooks[index].value
    },
    useMemo(fn, deps) {
      const hooks = hooksOf()
      const index = hookIndex++
      const slot = hooks[index]
      if (slot === undefined || slot.kind !== 'memo' || !sameDeps(slot.deps, deps)) {
        hooks[index] = { kind: 'memo', deps, value: fn() }
      }
      return hooks[index].value
    },
  }

  const renderNode = (node, path) => {
    if (node === null || node === undefined || node === true || node === false) return null
    if (Array.isArray(node)) return node.map((child, index) => renderNode(child, `${path}/${index}`))
    if (typeof node !== 'object') return { kind: 'text', text: String(node) }
    if (node.type === Fragment) return renderNode(node.children, path)
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'component'}`
      const parent = currentKey
      currentKey = key
      hookIndex = 0
      const rendered = node.type({ ...node.props, children: node.children })
      currentKey = parent
      return renderNode(rendered, `${key}#out`)
    }
    const host = { kind: 'host', type: node.type, props: node.props ?? {}, children: [] }
    elements.push(host)
    const kids = node.children === undefined ? [] : Array.isArray(node.children) ? node.children : [node.children]
    host.children = kids.map((child, index) => renderNode(child, `${path}/${index}`))
    return host
  }

  /** Render until nothing is pending: state updates and newly-run effects. */
  const pump = async (label = '') => {
    for (let round = 0; round < 80; round += 1) {
      dirty = false
      effects = []
      elements = []
      hookIndex = 0
      currentKey = null
      renderNode(root, 'root')

      let ran = 0
      for (const effect of effects) {
        const instance = instances.get(effect.key)
        const slot = instance?.hooks[effect.index]
        if (slot !== undefined && sameDeps(slot.deps, effect.deps)) continue
        if (typeof slot?.cleanup === 'function') slot.cleanup()
        const cleanup = effect.fn()
        instance.hooks[effect.index] = { kind: 'effect', deps: effect.deps, cleanup }
        ran += 1
      }
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (!dirty && ran === 0) return
    }
    throw new Error(`never settled${label === '' ? '' : ` (${label})`}`)
  }

  return {
    React,
    pump,
    elements: () => elements,
    /** A fresh mount: every hook instance is forgotten, as an unmount would. */
    remount(element) {
      instances.clear()
      root = element
    },
    async mount(element, label = '') {
      this.remount(element)
      await pump(label)
    },
    /** The host nodes of the last render, for pressing and reading them. */
    elements: () => elements,
  }
}

// ------------------------------------------------------------------ the panel

/**
 * Load the real bundle against a fake host and return a tiny driver.
 *
 * @param {{ script?: string, files?: Array<{ path: string, staged?: boolean, partial?: boolean, conflicted?: boolean, kind?: string }> }} [options]
 */
function createPanel(options = {}) {
  const runtime = createRuntime()
  const window = new EventTarget()
  const document = {
    querySelector: () => null,
    createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, remove() {} }),
    head: { appendChild() {} },
    body: { appendChild() {}, removeChild() {} },
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  }

  const calls = []
  const commits = []
  let stored = options.script ?? ''
  const statusFields = {
    workspacePath: 'C:/work',
    workspaceTitle: 'work',
    source: 'binding',
    repoRoot: 'C:/work/repo',
    repoName: 'repo',
    branch: { head: 'main', upstream: 'origin/main', ahead: 0, behind: 0 },
    remotes: ['origin'],
    prefs: {},
    primary: 'fetch',
    lastFetchAt: null,
    autoFetchMs: 0,
    ...(options.status ?? {}),
  }

  // A working tree the test can move. `status` is answered from a real mutable
  // list, so a refresh after the tree changed is a genuine new payload rather than
  // a replayed one — which is what the "what is ticked after a refresh" rule is
  // about.
  const repo = {
    files: (options.files ?? []).map((file) => ({
      staged: false,
      partial: false,
      conflicted: false,
      kind: 'modified',
      ...file,
    })),
    /** The worktree changed: a new path shows up. */
    add(file) {
      this.files.push({ staged: false, partial: false, conflicted: false, kind: 'untracked', ...file })
    },
    /**
     * The worktree changed under a file that is already in the list.
     *
     * `staged`/`partial` describe the *index*, which the panel no longer reads for
     * its ticks — they are kept so the fixture still looks like real `git status`
     * output, and so a test can prove the panel ignores them. A path that is in
     * the index and changed again reads `MM`; one that was never added stays `.M`.
     */
    edit(path, stats = {}) {
      const file = this.files.find((candidate) => candidate.path === path)
      assert.notEqual(file, undefined, `the fixture has a file at ${path}`)
      Object.assign(file, stats)
    },
    ticked(path) {
      return this.files.find((file) => file.path === path)?.staged === true
    },
  }

  const snapshot = () => repo.files.map((file) => ({ ...file }))
  const tally = () => ({
    files: repo.files.length,
    conflicted: repo.files.filter((file) => file.conflicted === true).length,
  })
  const status = () => ({ ...statusFields, files: snapshot(), counts: tally(), summaryScript: stored })

  const answer = async (action, body) => {
    calls.push(action)
    if (typeof options.answer === 'function') {
      const custom = options.answer(action, body, statusFields)
      if (custom !== undefined) return custom
    }
    if (action === 'status') return status()
    if (action === 'push') {
      const firstPush = statusFields.branch.upstream === null
      if (firstPush) {
        statusFields.branch = { ...statusFields.branch, upstream: 'origin/feature/new' }
        statusFields.primary = 'fetch'
      }
      return {
        action: 'push',
        outcome: { remote: 'origin', published: firstPush, fetched: true, output: '' },
        ...status(),
      }
    }
    if (action === 'commit' || action === 'commitAndPush') {
      commits.push({ paths: [...(body.paths ?? [])], summary: body.summary })
      // A real commit removes the committed paths from the list.
      const wanted = new Set(body.paths ?? [])
      repo.files = repo.files.filter((file) => !wanted.has(file.path))
      return { commit: { short: 'abc1234' }, ...(action === 'commitAndPush' ? { push: { ok: true } } : {}) }
    }
    if (action === 'saveScript') {
      stored = body.script
      return { summaryScript: stored, script: stored }
    }
    if (action === 'runScript') return { ran: true, exitCode: 0, stdout: '1.4.2\n', stderr: '' }
    return {}
  }

  const fetchImpl = async (_path, init) => {
    const body = JSON.parse(init.body)
    // A test can hold a request open (to look at the in-flight render) by
    // handing in `onCall`, which is awaited before the host answers.
    if (typeof options.onCall === 'function') await options.onCall(body.action)
    return { status: 200, json: async () => ({ ok: true, ...(await answer(body.action, body)) }) }
  }

  let registered = null
  window.__ModuleLoader__ = { load: (spec) => (registered = spec) }
  new Function('window', 'document', 'navigator', 'globalThis', 'require', 'fetch', source)(
    window,
    document,
    { language: 'zh-CN' },
    globalThis,
    (id) => {
      if (id !== 'react') throw new Error(`unexpected require: ${id}`)
      return runtime.React
    },
    fetchImpl,
  )
  assert.notEqual(registered, null, 'the bundle registers itself')

  const bundle = registered.factory((id) => {
    if (id !== 'react') throw new Error(`unexpected require: ${id}`)
    return runtime.React
  })

  // The seats, registered the way the shell registers them.
  const seats = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    slots: {
      inject: (_name, factoryFn) => {
        const result = factoryFn()
        for (const seat of Array.isArray(result) ? result : [result]) seats.push({ ...seat })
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
    inject: (_deps, callback) => callback(ctx),
  }
  bundle.apply(ctx)

  const { ZH, GIT_ID, interpolate } = bundle.internals
  const seat = seats.find((row) => row.key === GIT_ID && typeof row.component === 'function')
  assert.ok(seat !== undefined, 'the panel registers a body')

  // Stable across renders, as the shell's is: a fresh `tab` per call would
  // restart every effect that names it. `visible` is the one field that changes,
  // when a tab is switched away from and back to.
  const tab = {
    sessionId: 'session',
    visible: true,
    signal: undefined,
    actions: Object.freeze({ bindCommands: () => () => {} }),
  }

  const element = () =>
    runtime.React.createElement(seat.component, {
      t: (key, params) => interpolate(ZH[key] ?? key, params),
      ctx,
      sessionId: 'session',
      useTabInfo: () => ({ tab }),
    })

  const summaryValue = () => {
    const input = runtime.elements().find((host) => host.props['data-lite-git-summary'] !== undefined)
    return input === undefined ? undefined : input.props.value
  }

  return {
    mount: () => runtime.mount(element(), 'open'),
    pump: runtime.pump,
    window,
    calls,
    commits,
    repo,
    summaryValue,
    runtime,
    statusFields,
    /** The context button's visible label, e.g. Publish, Push or Fetch. */
    contextLabel() {
      const button = runtime.elements().find((host) => host.props['data-lite-git-context'] !== undefined)
      if (button === undefined) return undefined
      // Rendered nodes: host elements have `children`, text nodes are `{ kind: 'text', text }`.
      const text = (node) => {
        if (node === null || node === undefined) return ''
        if (typeof node === 'string') return node
        if (Array.isArray(node)) return node.map(text).join('')
        if (node.kind === 'text') return node.text
        return (node.children ?? []).map(text).join('')
      }
      return text(button)
    },
    /** The text of every banner currently shown, error and notice alike. */
    banners() {
      const text = (node) => {
        if (node === null || node === undefined) return ''
        if (typeof node === 'string') return node
        if (Array.isArray(node)) return node.map(text).join('')
        if (node.kind === 'text') return node.text
        return (node.children ?? []).map(text).join('')
      }
      return runtime
        .elements()
        .filter((host) => typeof host.props?.className === 'string' && /^lite-git-banner\b/.test(host.props.className))
        .map((host) => ({ className: host.props.className, text: text(host) }))
    },
    /** Press the single context button in the header. */
    async pressContext() {
      const button = runtime.elements().find((host) => host.props['data-lite-git-context'] !== undefined)
      assert.ok(button !== undefined, 'the context button is rendered')
      button.props.onClick()
      await runtime.pump('context')
    },
    /** The paths the panel is showing as ticked right now. */
    ticked() {
      return runtime
        .elements()
        .filter((host) => host.props['data-lite-git-tick'] !== undefined)
        .filter((host) => host.props['aria-checked'] === 'true')
        .map((host) => host.props['data-lite-git-tick'])
    },
    typeSummary(value) {
      const input = runtime.elements().find((host) => host.props['data-lite-git-summary'] !== undefined)
      input.props.onChange({ target: { value } })
      return runtime.pump('type')
    },
    /** Press one row's tick, the way a user unticking a file does. */
    async untick(path) {
      const row = runtime.elements().find((host) => host.props['data-lite-git-tick'] === path)
      assert.ok(row !== undefined, `the row for ${path} is rendered`)
      row.props.onClick({ stopPropagation() {} })
      await runtime.pump('untick')
    },
    /**
     * Press a row itself — the whole row, not its tick — optionally with Shift.
     *
     * A row click is what a Shift-range is measured with: pressing the tick is
     * the same gesture for one row, but the range has to know which row the
     * pointer landed on, and the row is the thing that carries that.
     */
    /**
     * Press a row's tick — the checkbox, which is the only control that changes a
     * file's state.
     *
     * `shift` is passed through because a Shift-range is a range *of ticks*: the
     * gesture starts and ends on the boxes, not on the rows around them.
     */
    async clickRow(path, options = {}) {
      const tick = runtime.elements().find((host) => host.props['data-lite-git-tick'] === path)
      assert.ok(tick !== undefined, `the tick for ${path} is rendered`)
      tick.props.onClick({ shiftKey: options.shift === true, stopPropagation() {} })
      await runtime.pump(`click ${path}`)
    },
    /** Let Shift go: the batch is over and the next press starts a new one. */
    async releaseShift() {
      const event = new Event('keyup')
      event.key = 'Shift'
      window.dispatchEvent(event)
      await runtime.pump('release shift')
    },
    /** Press the commit button with a Summary filled in. */
    async commit() {
      await this.typeSummary('a commit')
      const button = runtime
        .elements()
        .find((host) => host.props['data-lite-git-commit'] !== undefined && host.props.disabled !== true)
      assert.ok(button !== undefined, 'the commit button is enabled')
      button.props.onClick()
      await new Promise((resolve) => setTimeout(resolve, 60))
      await runtime.pump('commit')
    },
    /** Fire a return and let the debounce plus the read settle. */
    async returnTo() {
      // Past the cooldown the panel keeps between returns: a return inside it is
      // deliberately dropped, and that is asserted on its own below.
      await new Promise((resolve) => setTimeout(resolve, 1300))
      window.dispatchEvent(new Event('focus'))
      await new Promise((resolve) => setTimeout(resolve, 220))
      await runtime.pump('return')
    },
    /** Fire a return twice, inside the cooldown. */
    async returnTwice() {
      await new Promise((resolve) => setTimeout(resolve, 1300))
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new Event('focus'))
      await new Promise((resolve) => setTimeout(resolve, 220))
      await runtime.pump('return twice')
    },
    /**
     * Switch the tab away and back, the way the shell does: `visible` flips.
     *
     * This is the "the user opened the tab" signal, and it must be honoured even
     * when it arrives inside the cooldown — the cooldown exists to collapse a
     * burst of overlapping signals, not to drop the one that means the panel just
     * appeared.
     */
    async switchAwayAndBack() {
      tab.visible = false
      await runtime.pump('switch away')
      tab.visible = true
      // Render first — the effect that schedules the return only runs on a render —
      // then let the 150ms debounce fire and the read settle.
      await runtime.pump('switch back')
      await new Promise((resolve) => setTimeout(resolve, 220))
      await runtime.pump('switch back settled')
    },
  }
}

// -------------------------------------------------------------------- checks

test('opening the panel reads the list and fills the Summary', async () => {
  const panel = createPanel({ script: 'echo 1.4.2' })
  await panel.mount()
  // The script half has to work on the FIRST open, when this render's closure
  // still describes a panel with no script at all.
  assert.deepEqual(panel.calls, ['status', 'runScript'])
  assert.equal(panel.summaryValue(), '1.4.2')
})

test('opening with no script is one read, and nothing else', async () => {
  const panel = createPanel({ script: '' })
  await panel.mount()
  assert.deepEqual(panel.calls, ['status'])
  assert.equal(panel.summaryValue(), '')
})

test('returning to the panel reads the list and fills an empty Summary', async () => {
  const panel = createPanel({ script: 'echo 1.4.2' })
  await panel.mount()
  await panel.returnTo()
  // mount + return, each a read; the second one also fills.
  assert.deepEqual(panel.calls, ['status', 'runScript', 'status', 'runScript'])
})

test('a Summary the user typed is never replaced', async () => {
  const panel = createPanel({ script: 'echo 1.4.2' })
  await panel.mount()
  await panel.typeSummary('hand written')
  await panel.returnTo()
  // The read still happens — the list may be stale — but the script stays away.
  assert.deepEqual(panel.calls, ['status', 'runScript', 'status'])
  assert.equal(panel.summaryValue(), 'hand written')
})

test('a Summary the script wrote is refilled on a return', async () => {
  const panel = createPanel({ script: 'echo 1.4.2' })
  await panel.mount()
  await panel.returnTo()
  assert.equal(panel.summaryValue(), '1.4.2')
  assert.equal(panel.calls.filter((action) => action === 'runScript').length, 2)
})

test('a burst of returns is one read', async () => {
  const panel = createPanel({ script: '' })
  await panel.mount()
  await panel.returnTwice()
  assert.deepEqual(panel.calls, ['status', 'status'])
})

test('switching the tab away and back is a return even inside the cooldown', async () => {
  const panel = createPanel({ script: 'echo 1.4.2' })
  await panel.mount()
  // Straight from the open, well inside the cooldown.
  await panel.switchAwayAndBack()
  assert.deepEqual(panel.calls, ['status', 'runScript', 'status', 'runScript'])
})

// ------------------------------------------------- what a refresh ticks
//
// A tick is the panel's own choice, not the index, so there is no "staging"
// request to observe any more and no memory of what the panel once staged. What
// has to hold instead is much simpler and is what these tests pin: everything is
// ticked unless the user said otherwise, a refresh never changes that, and the
// box can never come back half-drawn.

test('every changed file is ticked the moment the list arrives', async () => {
  const panel = createPanel({ files: [{ path: 'a.txt' }, { path: 'b.txt' }, { path: 'new.txt', kind: 'untracked' }] })
  await panel.mount()
  assert.deepEqual(panel.ticked().sort(), ['a.txt', 'b.txt', 'new.txt'])
  // Nothing was asked of the repository: the tick is local, which is the whole
  // point — one read, and no `git add` of the user's index.
  assert.deepEqual(panel.calls, ['status'])
})

test('a repository whose index is not empty opens fully ticked too', async () => {
  // The old rule refused to tick anything when the index already held changes, on
  // the theory that somebody else had chosen. A tick is now about the next commit
  // rather than about the index, so that caution is gone: Desktop opens with
  // everything included, and a commit built from a temporary index leaves whatever
  // a terminal staged exactly where it was.
  const panel = createPanel({ files: [{ path: 'a.txt', staged: true }, { path: 'b.txt' }] })
  await panel.mount()
  assert.deepEqual(panel.ticked().sort(), ['a.txt', 'b.txt'])
  assert.deepEqual(panel.calls, ['status'])
})

test('a file that appears while the panel is away is ticked, and the one the user unticked is not', async () => {
  const panel = createPanel({ files: [{ path: 'a.txt' }, { path: 'b.txt' }] })
  await panel.mount()

  // The user decides b.txt is not part of this commit.
  await panel.untick('b.txt')
  assert.deepEqual(panel.ticked(), ['a.txt'])

  // The worktree moves on while the panel is not being looked at.
  panel.repo.add({ path: 'c.txt', kind: 'untracked' })
  await panel.returnTo()

  assert.deepEqual(panel.ticked().sort(), ['a.txt', 'c.txt'])
})

test('a return with nothing new keeps the untick', async () => {
  const panel = createPanel({ files: [{ path: 'a.txt' }] })
  await panel.mount()
  await panel.untick('a.txt')
  assert.deepEqual(panel.ticked(), [])

  await panel.returnTo()
  assert.deepEqual(panel.ticked(), [], 'the untick survived the refresh')
})

test('a conflict is never ticked, whatever the default is', async () => {
  const panel = createPanel({ files: [{ path: 'a.txt' }, { path: 'clash.txt', conflicted: true }] })
  await panel.mount()
  // Committing a conflict would record a resolution nobody made.
  assert.deepEqual(panel.ticked(), ['a.txt'])
})

test('a file that is half staged in a terminal still reads as a plain tick', async () => {
  // The report this whole change answers: a file nobody ticked showed up as an
  // indeterminate box, because its index and worktree differed. The box reads the
  // panel's choice now, so `MM` — whether this panel or a terminal produced it —
  // has no way to draw a third state.
  const panel = createPanel({ files: [{ path: 'a.txt' }, { path: 'half.txt', staged: true, partial: true }] })
  await panel.mount()
  assert.deepEqual(panel.ticked().sort(), ['a.txt', 'half.txt'])

  await panel.returnTo()
  assert.deepEqual(panel.ticked().sort(), ['a.txt', 'half.txt'], 'and a refresh does not change that')

  // The index really is untouched: no request went out at all.
  assert.deepEqual(panel.calls, ['status', 'status'])
})

test('a file the user unticked stays unticked even after it changes again', async () => {
  const panel = createPanel({ files: [{ path: 'a.txt' }, { path: 'b.txt' }] })
  await panel.mount()
  await panel.untick('b.txt')

  panel.repo.edit('b.txt', { added: 5, deleted: 0 })
  await panel.returnTo()

  assert.deepEqual(panel.ticked(), ['a.txt'], 'the deliberate untick is still respected')
})

test('a file that comes back with the same name after leaving the list is ticked again', async () => {
  // Without pruning, the untick set would only ever grow: a path that was
  // unticked, committed, and then changed again would come back unticked for a
  // reason the user cannot see.
  const panel = createPanel({ files: [{ path: 'a.txt' }, { path: 'b.txt' }] })
  await panel.mount()
  await panel.untick('b.txt')
  assert.deepEqual(panel.ticked(), ['a.txt'])

  // b.txt is reverted, so it is not in the list any more.
  panel.repo.files = panel.repo.files.filter((file) => file.path !== 'b.txt')
  await panel.returnTo()
  assert.deepEqual(panel.ticked(), ['a.txt'])

  // ...and comes back changed.
  panel.repo.add({ path: 'b.txt' })
  await panel.returnTo()
  assert.deepEqual(panel.ticked().sort(), ['a.txt', 'b.txt'])
})

// -------------------------------------------------------- the Shift range
//
// A Shift range is a range of *ticks*: press the first file's checkbox, hold
// Shift, press another, and every row from the anchor to the pressed one (both
// ends included) takes the state the pressed tick is being given — the same
// behaviour as a checkbox list in a file manager. Holding Shift keeps the
// anchor, so each press only moves the far end; letting go starts a new batch
// from the row pressed last.

test('Shift-clicking paints the anchor through the pressed row with one state', async () => {
  const panel = createPanel({ files: [{ path: 'a.txt' }, { path: 'b.txt' }, { path: 'c.txt' }, { path: 'd.txt' }] })
  await panel.mount()
  // Everything starts ticked. Press b — that press unticked it and set the
  // anchor — then hold Shift and press d: d was ticked when the batch opened,
  // so the whole b..d range is cleared.
  await panel.clickRow('b.txt')
  assert.deepEqual(panel.ticked(), ['a.txt', 'c.txt', 'd.txt'], 'a plain press on the first row is still a plain press')

  await panel.clickRow('d.txt', { shift: true })
  assert.deepEqual(panel.ticked(), ['a.txt'], 'b..d should all be unticked')

  // Pressing back towards the anchor retraces the range rather than clearing
  // anything twice: d comes back to the state it had when the batch opened, c
  // stays inside the range and unticked.
  await panel.clickRow('c.txt', { shift: true })
  assert.deepEqual(panel.ticked(), ['a.txt', 'd.txt'], 'd comes back; b and c stay unticked')
})

test('the range includes the anchor and makes a mixed span uniform', async () => {
  const panel = createPanel({ files: [{ path: 'a.txt' }, { path: 'b.txt' }, { path: 'c.txt' }, { path: 'd.txt' }] })
  await panel.mount()
  // a and c ticked, b and d unticked: a mixed list.
  await panel.untick('b.txt')
  await panel.untick('d.txt')
  assert.deepEqual(panel.ticked(), ['a.txt', 'c.txt'])

  // Press c (unticking it, and making it the anchor), then Shift-press d: d was
  // unticked when the batch opened, so the whole c..d range is ticked again —
  // the anchor included, and c is not flipped back off.
  await panel.clickRow('c.txt')
  assert.deepEqual(panel.ticked(), ['a.txt'])
  await panel.clickRow('d.txt', { shift: true })
  assert.deepEqual(panel.ticked(), ['a.txt', 'c.txt', 'd.txt'], 'the anchor was excluded or the span was flipped row by row')
})

test('holding Shift keeps the same anchor, so each press moves the far end', async () => {
  const panel = createPanel({ files: [{ path: 'a.txt' }, { path: 'b.txt' }, { path: 'c.txt' }, { path: 'd.txt' }] })
  await panel.mount()

  await panel.clickRow('a.txt')
  assert.deepEqual(panel.ticked(), ['b.txt', 'c.txt', 'd.txt'])

  // Hold Shift, press c then d: the anchor is still a.txt throughout, so the
  // range grows — it does not restart from c.
  await panel.clickRow('c.txt', { shift: true })
  assert.deepEqual(panel.ticked(), ['d.txt'])
  await panel.clickRow('d.txt', { shift: true })
  assert.deepEqual(panel.ticked(), [])
})

test('letting Shift go starts a new batch from the row pressed last', async () => {
  const panel = createPanel({ files: [{ path: 'a.txt' }, { path: 'b.txt' }, { path: 'c.txt' }, { path: 'd.txt' }] })
  await panel.mount()

  // a is the anchor; Shift to d clears b..d, so everything is unticked.
  await panel.clickRow('a.txt')
  await panel.clickRow('d.txt', { shift: true })
  assert.deepEqual(panel.ticked(), [])

  await panel.releaseShift()

  // A new batch, measured from d — the row the last batch stopped on. Pressing
  // b with Shift clears the d..b range, which turns b, c and d all back on.
  await panel.clickRow('b.txt', { shift: true })
  assert.deepEqual(panel.ticked(), ['b.txt', 'c.txt', 'd.txt'], 'the new range did not run from the last pressed row')
})

test('a conflicted row in the middle of a range is left alone', async () => {
  const panel = createPanel({
    files: [{ path: 'a.txt' }, { path: 'clash.txt', conflicted: true }, { path: 'c.txt' }],
  })
  await panel.mount()
  await panel.clickRow('a.txt')
  await panel.clickRow('c.txt', { shift: true })
  // The conflict is never ticked, so it is neither part of the range nor counted
  // as one of the rows the range turned off.
  assert.deepEqual(panel.ticked(), [])
  assert.deepEqual(panel.calls, ['status'], 'no request went out: a tick is a local choice')
})

// ------------------------------------------------- publishing a new branch

test('a new branch says Publish and the press really pushes it', async () => {
  const panel = createPanel({
    status: {
      branch: { head: 'feature/new', upstream: null, ahead: 0, behind: 0 },
      primary: 'publish',
    },
  })
  await panel.mount()
  assert.equal(panel.contextLabel(), 'Publish', 'with no upstream and a remote, the button wears Publish')

  await panel.pressContext()
  // The RPC answer and the state it sets land after the press returns.
  await new Promise((resolve) => setTimeout(resolve, 20))
  await panel.pump('publish settled')
  assert.deepEqual(
    panel.calls.filter((action) => action !== 'status'),
    ['push'],
    'Publish must send the first push — not fetch, which left the branch on this machine',
  )
  assert.equal(panel.contextLabel(), 'Fetch', 'after the first push the branch tracks its upstream, so the button moves on')
  assert.equal(panel.banners().some((banner) => banner.text === '已发布到这个远端'), true, 'and the notice says it was published')
})

test('an ordinary Push still sends push and says Pushed, not Published', async () => {
  const panel = createPanel({
    status: {
      branch: { head: 'main', upstream: 'origin/main', ahead: 1, behind: 0 },
      primary: 'push',
    },
  })
  await panel.mount()
  assert.equal(panel.contextLabel(), 'Push')

  await panel.pressContext()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await panel.pump('push settled')
  assert.deepEqual(panel.calls.filter((action) => action !== 'status'), ['push'])
  assert.equal(panel.banners().some((banner) => banner.text === '已推送'), true, 'a push to an existing upstream is not called a publish')
})

test('while a first push is in flight the header says Publishing', async () => {
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  // The push is held open so the in-flight render can be looked at.
  const panel = createPanel({
    status: {
      branch: { head: 'feature/new', upstream: null, ahead: 0, behind: 0 },
      primary: 'publish',
    },
    onCall: async (action) => {
      if (action === 'push') await gate
    },
  })
  await panel.mount()
  const press = panel.pressContext()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const spinner = panel.runtime.elements().find((host) => host.props['data-lite-git-busy'] !== undefined)
  assert.ok(spinner !== undefined, 'the context button has turned into a spinner while the push runs')
  assert.equal(spinner.props['data-lite-git-busy'], 'publish', 'the busy kind is publish, not push or fetch')
  release()
  await press
  await new Promise((resolve) => setTimeout(resolve, 20))
  await panel.pump('publish finished')
  assert.equal(panel.contextLabel(), 'Fetch', 'once it finishes, the button comes back with the new state')
})

test('the commit carries exactly the ticked paths', async () => {
  const panel = createPanel({ files: [{ path: 'a.txt' }, { path: 'b.txt' }, { path: 'c.txt' }] })
  await panel.mount()
  await panel.untick('b.txt')

  await panel.commit()

  assert.equal(panel.commits.length, 1)
  assert.deepEqual(panel.commits[0].paths, ['a.txt', 'c.txt'], 'only the ticked ones')
  assert.equal(panel.commits[0].summary, 'a commit')
})

test('everything left is ticked again after a commit', async () => {
  // Desktop rebuilds the working-directory list and includes every new file; the
  // equivalent here is that the untick set empties, so anything that survived a
  // partly-ticked commit is included next time.
  const panel = createPanel({ files: [{ path: 'a.txt' }, { path: 'b.txt' }] })
  await panel.mount()
  await panel.untick('b.txt')
  await panel.commit()
  assert.deepEqual(panel.commits.at(-1).paths, ['a.txt'])

  // b.txt is the only change left, and it is not excluded any more.
  assert.deepEqual(panel.ticked(), ['b.txt'])
})

// ---------------------------------------------------------- the bind page

test('the header bind icon opens the bind page at its top; the mode switch lives there and picking a repository rebinds', async () => {
  const candidates = [
    { path: 'C:/work/repo', name: 'repo', relativePath: '.', isWorkspaceRoot: true },
    { path: 'C:/work/repo/packages/api', name: 'api', relativePath: 'packages/api', isWorkspaceRoot: false },
  ]
  const panel = createPanel({
    status: { mode: 'workspace', workspaceIsRepoRoot: true, candidates, scanTruncated: false },
    answer: (action, body, fields) => {
      if (action === 'bind') {
        fields.repoRoot = body.repoRoot
        fields.repoName = body.repoRoot.split('/').at(-1)
        fields.workspaceIsRepoRoot = body.repoRoot === 'C:/work/repo'
        return { bound: true, repoRoot: body.repoRoot, mode: fields.mode ?? 'workspace' }
      }
      if (action === 'setMode') {
        fields.mode = body.mode
        if (body.mode === 'session') fields.repoRoot = null
        return { workspacePath: 'C:/work', mode: body.mode }
      }
      return undefined
    },
  })
  await panel.mount()
  const host = (name) => panel.runtime.elements().find((node) => node.props?.[name] !== undefined)
  const text = (node) => {
    if (node === null || node === undefined) return ''
    if (typeof node === 'string') return node
    if (Array.isArray(node)) return node.map(text).join('')
    if (node.kind === 'text') return node.text
    return (node.children ?? []).map(text).join('')
  }
  assert.ok(host('data-lite-git-panel') !== undefined || host('data-lite-git')?.props['data-lite-git'] === 'panel')
  // Bound panel: a bind icon button in the header, no mode menu, no mode tag, no last-fetch line.
  const bindButton = host('data-lite-git-bindbtn')
  assert.ok(bindButton !== undefined, 'the header bind button is rendered')
  assert.equal(bindButton.props.disabled, false, 'live even when the workspace itself is the repository')
  assert.equal(bindButton.props.title, '绑定仓库')
  assert.equal(host('data-lite-git-lastfetch'), undefined, 'no last-fetch line')
  assert.equal(host('data-lite-git-modemenu'), undefined, 'no mode menu in the header')
  assert.equal(host('data-lite-git-mode-tag'), undefined, 'no mode tag beside the repository name')
  assert.equal(host('data-lite-git-pickmode'), undefined, 'no mode popover')

  // Press it: the bind page opens at its top, starting with the mode switch,
  // followed by the rebind note for a workspace that is itself a repository.
  await panel.runtime.pump('before open')
  bindButton.props.onClick()
  await panel.runtime.pump('bind page open')
  const page = host('data-lite-git')
  assert.equal(page.props['data-lite-git'], 'bind', 'the bind page is shown')
  const modeRow = host('data-lite-git-mode')
  assert.ok(modeRow !== undefined, 'the mode switch is at the top of the bind page')
  assert.equal(modeRow.props['data-lite-git-mode'], 'workspace')
  const note = host('data-lite-git-rebindnote')
  assert.ok(note !== undefined, 'the rebind hint is shown when the workspace itself is the repository')
  assert.ok(text(note).includes('换绑'))
  // The page starts with the title, then the mode switch: nothing above them.
  const root = panel.runtime.elements().find((node) => node.props?.className === 'lite-git-root')
  const top = root.children.filter((child) => child !== null && child !== undefined)
  assert.ok(top[0].props.className.includes('lite-git-bindHead'), 'the title row is the first thing on the page')
  assert.equal(top[1].props.className, 'lite-git-modeRow', 'the mode switch is directly under it')

  // Switch to per-conversation binding from the top of the page: the host
  // records the mode and clears the binding; the page stays on the bind page
  // and now explains the session mode.
  const sessionBtn = panel.runtime.elements().find((node) => node.props?.['data-lite-git-modebtn'] === 'session')
  sessionBtn.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await panel.runtime.pump('mode switched')
  assert.ok(panel.calls.includes('setMode'), 'setMode was sent')
  assert.equal(host('data-lite-git-rebindnote'), undefined, 'no rebind note once the workspace binding is cleared')
  assert.ok(host('data-lite-git-session-unbound') !== undefined, 'the conversation is unbound and says so')

  // Switch back to per-workspace from the page top and pick another repository.
  const wsBtn = panel.runtime.elements().find((node) => node.props?.['data-lite-git-modebtn'] === 'workspace')
  wsBtn.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await panel.runtime.pump('mode back')
  // Status now resolves the workspace repository again (answer returns fields).
  panel.statusFields.repoRoot = 'C:/work/repo'
  const api = panel.runtime.elements().find((node) => node.props?.['data-lite-git-candidate'] === 'C:/work/repo/packages/api')
  assert.ok(api !== undefined, 'the sub-repository is offered for rebinding')
  api.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  await panel.runtime.pump('rebound')
  assert.ok(panel.calls.includes('bind'), 'bind was sent')
  assert.equal(host('data-lite-git')?.props['data-lite-git'], 'panel', 'the panel is back after binding')
  assert.equal(host('data-lite-git-bindback'), undefined, 'no back button on the normal panel')
})

test('the rebind note is only for a workspace that is itself the repository; a subdirectory rebind has none', async () => {
  const candidates = [{ path: 'C:/work/repo', name: 'repo', relativePath: 'packages/repo', isWorkspaceRoot: false }]
  const panel = createPanel({ status: { mode: 'workspace', workspaceIsRepoRoot: false, candidates, scanTruncated: false } })
  await panel.mount()
  const host = (name) => panel.runtime.elements().find((node) => node.props?.[name] !== undefined)
  await panel.runtime.pump('before open')
  host('data-lite-git-bindbtn').props.onClick()
  await panel.runtime.pump('bind page open')
  assert.equal(host('data-lite-git').props['data-lite-git'], 'bind')
  assert.equal(host('data-lite-git-rebindnote'), undefined, 'no extra hint when the workspace is not the repository root')
  // Back returns to the panel without changing anything.
  host('data-lite-git-bindback').props.onClick()
  await panel.runtime.pump('back')
  assert.equal(host('data-lite-git').props['data-lite-git'], 'panel')
  assert.deepEqual(panel.calls.filter((action) => action !== 'status'), [], 'going back sends no mutation')
})
