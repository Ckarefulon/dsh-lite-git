/**
 * Binding modes and content-based repository detection.
 *
 * Two layers are exercised here without spawning git:
 *
 *   - the store: per-workspace mode memory and per-session bindings, alongside
 *     the existing workspace bindings;
 *   - the handlers: how a status read resolves in `workspace` mode versus
 *     `session` mode, what switching modes clears, and how a conversation's
 *     own messages pick a repository when the user has not chosen one.
 *
 * @module dsh-lite-git/test/binding
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import {
  DETECTION_MIN_SCORE,
  detectRepository,
  extractReferences,
  scoreCandidates,
  userTextsFromEvents,
  withRelativePath,
  workspaceRelativePath,
} from '../lib/host/detect.js'
import { createHandlers } from '../lib/host/routes.js'
import { canonicalize, createStore, sessionKey } from '../lib/host/store.js'
import { ACTIONS, BINDING_MODES, ERROR_CODES, STATE_FILES } from '../lib/shared.js'

const scratch = join(import.meta.dirname, '.scratch')
await mkdir(scratch, { recursive: true })
const made = []
after(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true })
})

async function tempDir(label) {
  const dir = await mkdtemp(join(scratch, `${label}-`))
  made.push(dir)
  return dir
}

// ------------------------------------------------------------------- store

describe('binding modes and session bindings in the store', () => {
  it('defaults every workspace to workspace mode', async () => {
    const dir = await tempDir('modes')
    const store = createStore({}, { stateDir: dir })
    const workspace = join(dir, 'ws')
    await mkdir(workspace, { recursive: true })
    assert.equal(await store.readMode(workspace), BINDING_MODES.WORKSPACE)
    assert.deepEqual(await store.readModes(), {})
  })

  it('remembers the mode per workspace, case-folded like the bindings', async () => {
    const dir = await tempDir('modes2')
    const store = createStore({}, { stateDir: dir })
    const a = join(dir, 'ws-a')
    const b = join(dir, 'ws-b')
    await mkdir(a, { recursive: true })
    await mkdir(b, { recursive: true })
    assert.equal(await store.writeMode(a, BINDING_MODES.SESSION), BINDING_MODES.SESSION)
    assert.equal(await store.readMode(a), BINDING_MODES.SESSION)
    assert.equal(await store.readMode(b), BINDING_MODES.WORKSPACE, 'another workspace keeps the default')
    if (process.platform === 'win32') assert.equal(await store.readMode(a.toUpperCase()), BINDING_MODES.SESSION)
    // Back to default: the entry is deleted, not stored as "workspace".
    await store.writeMode(a, BINDING_MODES.WORKSPACE)
    assert.equal(await store.readMode(a), BINDING_MODES.WORKSPACE)
    const document = JSON.parse(await readFile(store.modesPath(), 'utf8'))
    assert.deepEqual(document.modes, {})
  })

  it('tolerates a corrupt or wrong-shaped modes file', async () => {
    const dir = await tempDir('modes3')
    const store = createStore({}, { stateDir: dir })
    await writeFile(store.modesPath(), '{ nope', 'utf8')
    assert.deepEqual(await store.readModes(), {})
    await writeFile(store.modesPath(), JSON.stringify({ version: 1, modes: { k: 'weird' } }), 'utf8')
    assert.deepEqual(await store.readModes(), {})
  })

  it('binds per session, leaves workspace bindings alone, and clears one workspace only', async () => {
    const dir = await tempDir('sessions')
    const store = createStore({}, { stateDir: dir })
    const ws = join(dir, 'ws')
    const repo = join(dir, 'repo')
    await mkdir(ws, { recursive: true })
    await mkdir(repo, { recursive: true })
    await store.writeBinding(ws, repo)

    assert.equal(await store.readSessionBinding('s1'), undefined)
    assert.equal(await store.writeSessionBinding('s1', repo, ws), canonicalize(repo))
    assert.equal(await store.readSessionBinding('s1'), canonicalize(repo))
    assert.equal(await store.readSessionBinding('s2'), undefined)
    assert.equal(await store.readBinding(ws), canonicalize(repo), 'the workspace binding is a separate record')

    // A binding for another workspace's session survives clearing this one.
    const other = join(dir, 'other')
    await mkdir(other, { recursive: true })
    await store.writeSessionBinding('s2', repo, other)
    assert.equal(await store.clearSessionBindings(ws), 1)
    assert.equal(await store.readSessionBinding('s1'), undefined)
    assert.equal(await store.readSessionBinding('s2'), canonicalize(repo))

    // Clearing one session removes only its record.
    assert.equal(await store.writeSessionBinding('s2', undefined, other), undefined)
    assert.deepEqual(await store.readSessionBindings(), {})
    assert.equal(sessionKey('  s3 '), 's3')
    assert.equal(await store.writeSessionBinding('  ', repo, ws), undefined)
  })

  it('distinguishes an explicit unbind (null) from no decision yet (undefined)', async () => {
    const dir = await tempDir('sessions-null')
    const store = createStore({}, { stateDir: dir })
    const ws = join(dir, 'ws')
    await mkdir(ws, { recursive: true })
    assert.equal(await store.readSessionBinding('s1'), undefined)
    assert.equal(await store.writeSessionBinding('s1', null, ws), null)
    assert.equal(await store.readSessionBinding('s1'), null, 'an explicit unbind is remembered')
    await store.writeSessionBinding('s1', undefined, ws)
    assert.equal(await store.readSessionBinding('s1'), undefined, 'forgetting returns to automatic detection')
  })

  it('names the new state files in the shared contract', () => {
    assert.equal(STATE_FILES.MODES, 'modes.json')
    assert.equal(STATE_FILES.SESSION_BINDINGS, 'session-bindings.json')
  })
})

// ---------------------------------------------------------------- detection

describe('reading user messages', () => {
  it('keeps only the user’s own text', () => {
    const events = [
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '看看 packages/api' }] } },
      { type: 'user/message', data: { source: { kind: 'retry' }, content: [{ type: 'text', text: 'retry text' }] } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'packages/web is fine' }] } } },
      { type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'packages/web' }] } } },
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二个' }, { type: 'image' }, { type: 'text', text: '消息' }] } },
    ]
    assert.deepEqual(userTextsFromEvents(events), ['看看 packages/api', '第二个\n消息'])
    assert.deepEqual(userTextsFromEvents(undefined), [])
  })

  it('extracts quoted and bare mentions and plain path-like tokens', () => {
    const { mentions, paths } = extractReferences('改 @"My Folder/a b.txt" 和 packages/api/x.js，看 https://example.com/a/b 以及 @packages/web/。')
    assert.deepEqual(mentions, ['My Folder/a b.txt', 'packages/web/'])
    assert.deepEqual(paths, ['packages/api/x.js'])
  })

  it('computes workspace-relative display paths', () => {
    assert.equal(workspaceRelativePath('/work', '/work'), '.')
    assert.equal(workspaceRelativePath('/work', '/work/packages/api'), 'packages/api')
    assert.equal(workspaceRelativePath('/work/a', '/work/b/c'), '../b/c')
    const repo = withRelativePath('/work', { path: '/work/packages/api', name: 'api', isWorkspaceRoot: false })
    assert.equal(repo.relativePath, 'packages/api')
  })
})

describe('detecting a repository from conversation content', () => {
  const workspace = '/work'
  const candidates = [
    { path: '/work', name: 'work', relativePath: '.', isWorkspaceRoot: true },
    { path: '/work/packages/api', name: 'api', relativePath: 'packages/api' },
    { path: '/work/packages/web', name: 'web', relativePath: 'packages/web' },
    { path: '/work/tools/docs', name: 'docs', relativePath: 'tools/docs' },
  ]
  const noFs = { exists: async () => true }

  it('stays unbound when nothing in the message points at a repository', async () => {
    assert.equal(await detectRepository(['今天天气不错，帮我写首诗'], candidates, workspace, noFs), undefined)
    assert.equal(await detectRepository([], candidates, workspace, noFs), undefined)
    assert.equal(await detectRepository(['hello'], [], workspace, noFs), undefined)
  })

  it('chooses the repository whose workspace-relative path the user wrote', async () => {
    const result = await detectRepository(['请帮我看一下 packages/api/src/server.ts 里的问题'], candidates, workspace, noFs)
    assert.equal(result?.repoRoot, '/work/packages/api')
    assert.ok(result.score >= DETECTION_MIN_SCORE)
    assert.ok(result.evidence.includes('path'))
  })

  it('chooses the repository a @ mention of one of its files belongs to', async () => {
    const result = await detectRepository(['帮我改一下 @packages/web/src/App.tsx 这个文件'], candidates, workspace, noFs)
    assert.equal(result?.repoRoot, '/work/packages/web')
    assert.ok(result.evidence.includes('mention'))
  })

  it('prefers a repository mentioned by name over the workspace root', async () => {
    const result = await detectRepository(['the api needs a fix in its handler'], candidates, workspace, noFs)
    assert.equal(result?.repoRoot, '/work/packages/api')
  })

  it('leaves a tie unbound so the next message can decide', async () => {
    assert.equal(await detectRepository(['帮我看看 api 和 web 两个项目'], candidates, workspace, noFs), undefined)
    assert.equal(await detectRepository(['compare packages/api with packages/web'], candidates, workspace, noFs), undefined)
  })

  it('is not fooled by a URL that happens to contain a candidate path', async () => {
    const result = await detectRepository(['fix https://example.com/packages/api/foo.ts please'], candidates, workspace, noFs)
    assert.equal(result, undefined)
  })

  it('counts a plain path inside a sub-repository, but the workspace root only for a real file', async () => {
    // Inside a sub-repository: naming a file there is evidence about that
    // repository even before the file exists.
    const missing = await detectRepository(['look at packages/api/src/nope.ts'], candidates, workspace, { exists: async () => false })
    assert.equal(missing?.repoRoot, '/work/packages/api')
    const real = await detectRepository(['look at packages/api/src/server.ts'], candidates, workspace, { exists: async () => true })
    assert.equal(real?.repoRoot, '/work/packages/api')
    // Naming the repository folder itself counts even before any file is confirmed.
    const folder = await detectRepository(['look at packages/api/'], candidates, workspace, { exists: async () => false })
    assert.equal(folder?.repoRoot, '/work/packages/api')
    // A made-up path that only belongs to the workspace root is not evidence.
    const rootOnly = await detectRepository(['look at src/does-not-exist.ts'], candidates, workspace, { exists: async () => false })
    assert.equal(rootOnly, undefined)
    const rootReal = await detectRepository(['look at src/index.ts'], candidates, workspace, { exists: async () => true })
    assert.equal(rootReal?.repoRoot, '/work')
  })

  it('scores the deepest repository containing a mentioned file', async () => {
    const nested = [
      { path: '/work', name: 'work', relativePath: '.' },
      { path: '/work/packages/api', name: 'api', relativePath: 'packages/api' },
      { path: '/work/packages/api/plugins/auth', name: 'auth', relativePath: 'packages/api/plugins/auth' },
    ]
    const result = await detectRepository(['改 @packages/api/plugins/auth/src/index.ts'], nested, workspace, noFs)
    assert.equal(result?.repoRoot, '/work/packages/api/plugins/auth')
    const scores = await scoreCandidates(['改 @packages/api/src/index.ts'], nested, workspace, noFs)
    assert.equal(scores.find((entry) => entry.path === '/work/packages/api')?.score > 0, true)
    assert.equal(scores.find((entry) => entry.path === '/work/packages/api/plugins/auth')?.score, 0)
  })

  it('matches an absolute mention of the repository root', async () => {
    const result = await detectRepository(['看一下 @/work/packages/api/ 这个仓库'], candidates, workspace, noFs)
    assert.equal(result?.repoRoot, '/work/packages/api')
    assert.ok(result.evidence.includes('mention'))
  })
})

// ----------------------------------------------------------------- handlers

function makeHandlers({ workspace, stateDir, sessions = {}, existing = [] }) {
  const store = createStore({}, { stateDir })
  const repos = existing.map((path) => ({ path, name: path.split(/[\\/]/).pop(), isWorkspaceRoot: path === workspace }))
  const git = {
    async isRepoRoot(candidate) {
      return repos.some((repo) => repo.path === candidate) ? candidate : undefined
    },
    async repoRootOf(cwd) {
      return repos.some((repo) => repo.path === cwd) ? cwd : undefined
    },
  }
  const repo = {
    async scanRepos() {
      return { scanned: repos.length, truncated: false, repos }
    },
    async readStatus(repoRoot) {
      return { repoRoot, repoName: repoRoot.split(/[\\/]/).pop(), files: [], counts: { files: 0, staged: 0 } }
    },
  }
  const ctx = {
    sessions: {
      get: (id) => sessions[id],
    },
    get: () => undefined,
  }
  const handlers = createHandlers({ ctx, git, repo, store, opener: {} })
  const call = (action, payload) => handlers[action](payload, { signal: undefined })
  return { handlers, store, call, sessions }
}

const userEvent = (text) => ({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
const liveSession = (cwd, events) => ({ header: { cwd }, seq: events.length, snapshotEvents: () => events })

describe('handlers: workspace mode versus session mode', () => {
  it('keeps the old behaviour by default and reports the mode', async () => {
    const dir = await tempDir('h-default')
    const workspace = join(dir, 'ws')
    await mkdir(workspace, { recursive: true })
    const sessions = { s1: liveSession(workspace, []) }
    const { call, store } = makeHandlers({ workspace, stateDir: join(dir, 'state'), sessions, existing: [workspace] })
    const status = await call(ACTIONS.STATUS, { sessionId: 's1' })
    assert.equal(status.mode, BINDING_MODES.WORKSPACE)
    assert.equal(status.repoRoot, workspace)
    assert.equal(status.source, 'detected')
    assert.equal(await store.readBinding(workspace), canonicalize(workspace))
    assert.equal(status.candidates[0].relativePath, '.')
  })

  it('keeps unbinding live in session mode even when the workspace is the repository root', async () => {
    const dir = await tempDir('h-root-session')
    const workspace = join(dir, 'ws')
    await mkdir(workspace, { recursive: true })
    const stateDir = join(dir, 'state')
    const sessions = { s1: liveSession(workspace, [userEvent('看看这个仓库')]) }
    const { call } = makeHandlers({ workspace, stateDir, sessions, existing: [workspace] })
    // Workspace mode: the root cannot be unbound, as before.
    assert.equal((await call(ACTIONS.STATUS, { sessionId: 's1' })).workspaceIsRepoRoot, true)
    await call(ACTIONS.SET_MODE, { sessionId: 's1', mode: 'session' })
    const picked = await call(ACTIONS.BIND, { sessionId: 's1', repoRoot: workspace })
    assert.equal(picked.repoRoot, workspace)
    const status = await call(ACTIONS.STATUS, { sessionId: 's1' })
    assert.equal(status.repoRoot, workspace)
    assert.equal(status.workspaceIsRepoRoot, false, 'the session binding can be cleared')
    const cleared = await call(ACTIONS.BIND, { sessionId: 's1', repoRoot: null })
    assert.equal(cleared.cleared, true)
    assert.equal((await call(ACTIONS.STATUS, { sessionId: 's1' })).repoRoot, null)
  })

  it('lists candidates by workspace-relative path', async () => {
    const dir = await tempDir('h-rel')
    const workspace = join(dir, 'ws')
    const api = join(workspace, 'packages', 'api')
    const web = join(workspace, 'packages', 'web')
    await mkdir(api, { recursive: true })
    await mkdir(web, { recursive: true })
    const { call } = makeHandlers({ workspace, stateDir: join(dir, 'state'), sessions: { s1: liveSession(workspace, []) }, existing: [api, web] })
    const status = await call(ACTIONS.STATUS, { sessionId: 's1' })
    assert.equal(status.repoRoot, null)
    assert.deepEqual(status.candidates.map((candidate) => candidate.relativePath), ['packages/api', 'packages/web'])
    assert.equal(status.candidates[0].path, api, 'the absolute path is still what a pick sends back')
  })

  it('switching a workspace to session mode clears its workspace binding and remembers the mode', async () => {
    const dir = await tempDir('h-switch')
    const workspace = join(dir, 'ws')
    const api = join(workspace, 'packages', 'api')
    await mkdir(api, { recursive: true })
    const stateDir = join(dir, 'state')
    const sessions = { s1: liveSession(workspace, []) }
    const { call, store } = makeHandlers({ workspace, stateDir, sessions, existing: [workspace, api] })
    await call(ACTIONS.STATUS, { sessionId: 's1' })
    assert.equal(await store.readBinding(workspace), canonicalize(workspace))

    const switched = await call(ACTIONS.SET_MODE, { sessionId: 's1', mode: 'session' })
    assert.equal(switched.mode, 'session')
    assert.equal(await store.readMode(workspace), 'session')
    assert.equal(await store.readBinding(workspace), undefined, 'the workspace binding is cleared')

    const status = await call(ACTIONS.STATUS, { sessionId: 's1' })
    assert.equal(status.mode, 'session')
    assert.equal(status.repoRoot, null, 'nothing is bound until the conversation says which repository it is about')
    assert.equal(status.source, 'none')
    await assert.rejects(() => call(ACTIONS.SET_MODE, { sessionId: 's1', mode: 'nope' }), (error) => error.code === ERROR_CODES.BAD_REQUEST)
  })

  it('binds per session: one conversation’s pick does not bind another, and clearing restores detection', async () => {
    const dir = await tempDir('h-session')
    const workspace = join(dir, 'ws')
    const api = join(workspace, 'packages', 'api')
    const web = join(workspace, 'packages', 'web')
    await mkdir(api, { recursive: true })
    await mkdir(web, { recursive: true })
    const sessions = {
      s1: liveSession(workspace, [userEvent('看看 packages/api/src/server.ts')]),
      s2: liveSession(workspace, [userEvent('改 packages/web/src/App.tsx')]),
      s3: liveSession(workspace, []),
    }
    const { call, store } = makeHandlers({ workspace, stateDir: join(dir, 'state'), sessions, existing: [api, web] })
    await call(ACTIONS.SET_MODE, { sessionId: 's1', mode: 'session' })

    // No manual pick: each conversation is matched to the repository its content is about.
    const auto1 = await call(ACTIONS.STATUS, { sessionId: 's1' })
    assert.equal(auto1.repoRoot, api)
    assert.equal(auto1.source, 'detected')
    assert.ok(auto1.detection.score >= DETECTION_MIN_SCORE)
    assert.equal((await call(ACTIONS.STATUS, { sessionId: 's2' })).repoRoot, web)
    const none = await call(ACTIONS.STATUS, { sessionId: 's3' })
    assert.equal(none.repoRoot, null)
    assert.equal(none.source, 'none')

    // A manual pick wins over content detection and is remembered for that session only.
    const picked = await call(ACTIONS.BIND, { sessionId: 's1', repoRoot: web })
    assert.equal(picked.mode, 'session')
    const manual = await call(ACTIONS.STATUS, { sessionId: 's1' })
    assert.equal(manual.repoRoot, web)
    assert.equal(manual.source, 'binding')
    assert.equal(await store.readSessionBinding('s1'), canonicalize(web))
    assert.equal((await call(ACTIONS.STATUS, { sessionId: 's2' })).repoRoot, web)
    assert.equal((await call(ACTIONS.STATUS, { sessionId: 's3' })).repoRoot, null)

    // Unbinding a conversation is an explicit choice: it stays unbound even
    // though its messages still mention a repository.
    const cleared = await call(ACTIONS.BIND, { sessionId: 's1', repoRoot: null })
    assert.equal(cleared.cleared, true)
    const afterUnbind = await call(ACTIONS.STATUS, { sessionId: 's1' })
    assert.equal(afterUnbind.repoRoot, null)
    assert.equal(afterUnbind.source, 'none')
    assert.equal(await store.readSessionBinding('s1'), null)
    // Asking for automatic detection again forgets that decision and detection answers.
    const auto = await call(ACTIONS.SET_MODE, { sessionId: 's1', mode: 'auto' })
    assert.equal(auto.mode, 'session')
    const again = await call(ACTIONS.STATUS, { sessionId: 's1' })
    assert.equal(again.repoRoot, api)
    assert.equal(again.source, 'detected')
  })

  it('follows the conversation as new user messages arrive', async () => {
    const dir = await tempDir('h-follow')
    const workspace = join(dir, 'ws')
    const api = join(workspace, 'packages', 'api')
    const web = join(workspace, 'packages', 'web')
    await mkdir(api, { recursive: true })
    await mkdir(web, { recursive: true })
    const events = []
    const sessions = { s1: { header: { cwd: workspace }, get seq() { return events.length }, snapshotEvents: () => [...events] } }
    const { call } = makeHandlers({ workspace, stateDir: join(dir, 'state'), sessions, existing: [api, web] })
    await call(ACTIONS.SET_MODE, { sessionId: 's1', mode: 'session' })
    assert.equal((await call(ACTIONS.STATUS, { sessionId: 's1' })).repoRoot, null)
    events.push(userEvent('先看看 packages/web/src/App.tsx'))
    assert.equal((await call(ACTIONS.STATUS, { sessionId: 's1' })).repoRoot, web)
    events.push(userEvent('好了，现在处理 packages/api/src/server.ts'))
    // Both repositories are named with equal weight now: the answer is a tie,
    // and a tie stays unbound rather than guessing.
    assert.equal((await call(ACTIONS.STATUS, { sessionId: 's1' })).repoRoot, null)
    // A stronger, unambiguous signal decides again.
    events.push(userEvent('只改 @packages/api/ 这个仓库'))
    assert.equal((await call(ACTIONS.STATUS, { sessionId: 's1' })).repoRoot, api)
  })

  it('a workspace switched back to workspace mode uses the workspace binding again', async () => {
    const dir = await tempDir('h-back')
    const workspace = join(dir, 'ws')
    const api = join(workspace, 'packages', 'api')
    await mkdir(api, { recursive: true })
    const stateDir = join(dir, 'state')
    const sessions = { s1: liveSession(workspace, [userEvent('看看 packages/api/a.ts')]) }
    const { call, store } = makeHandlers({ workspace, stateDir, sessions, existing: [api] })
    await call(ACTIONS.SET_MODE, { sessionId: 's1', mode: 'session' })
    await call(ACTIONS.BIND, { sessionId: 's1', repoRoot: api })
    assert.equal(await store.readSessionBinding('s1'), canonicalize(api))
    const back = await call(ACTIONS.SET_MODE, { sessionId: 's1', mode: 'workspace' })
    assert.equal(back.mode, 'workspace')
    assert.equal(await store.readSessionBinding('s1'), undefined, 'session bindings of the workspace are cleared on leaving the mode')
    const status = await call(ACTIONS.STATUS, { sessionId: 's1' })
    assert.equal(status.mode, 'workspace')
    // The workspace is not a repository root itself; the old workspace binding was cleared on entering session mode.
    assert.equal(status.repoRoot, null)
  })
})
