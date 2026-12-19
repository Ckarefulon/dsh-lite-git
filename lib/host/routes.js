/**
 * The RPC surface: one exact Fetch route, one action per operation.
 *
 * Why one route and not one per action: `connection.fetch` matches on the exact
 * pathname and method, and every client call already carries a `sessionId` plus
 * whichever fields the action needs. A single `POST` with an `action` field
 * keeps the wire contract in one place (mirrored verbatim in the browser half)
 * instead of spreading seven path literals across two languages.
 *
 * Registration must go on `connection.fetch`, never on `webServer.register({
 * kind: 'exact' })`: the web server resolves exact routes *before* its `/api`
 * prefix route, and the fence, the browser-cookie check and the operator peer
 * all hang off that prefix route. An exact route on the same path would shadow
 * all three and silently expose an unauthenticated git surface.
 *
 * Failures are reported twice on purpose — a meaningful HTTP status *and* a
 * `{ ok: false, error }` body — because the browser half reads the body and a
 * non-2xx status must not be the only signal.
 *
 * @module dsh-lite-git/host/routes
 */

import { resolve } from 'node:path'

import { ACTIONS, ERROR_CODES, RPC_ROUTE } from '../shared.js'
import { BINDING_MODES } from '../shared.js'
import { createTextReader, detectRepository, withRelativePath } from './detect.js'
import { classifyGitFailure, RepoError } from './repo.js'
import { trashId, workspaceKey } from './store.js'
import { requireWorkspace } from './workspace.js'

/** HTTP status per failure code. The body carries the code as well. */
const HTTP_STATUS = {
  [ERROR_CODES.BAD_REQUEST]: 400,
  [ERROR_CODES.UNKNOWN_ACTION]: 400,
  [ERROR_CODES.EMPTY_SUMMARY]: 400,
  [ERROR_CODES.TRASH_NOT_FOUND]: 404,
  [ERROR_CODES.NO_FILE]: 404,
  [ERROR_CODES.NO_WORKSPACE]: 409,
  [ERROR_CODES.NO_REPO]: 409,
  [ERROR_CODES.NOTHING_STAGED]: 409,
  [ERROR_CODES.CONFLICT]: 409,
  [ERROR_CODES.NO_REMOTE]: 409,
  [ERROR_CODES.NO_UPSTREAM]: 409,
  [ERROR_CODES.PUSH_REJECTED]: 409,
  [ERROR_CODES.PULL_DIVERGED]: 409,
  [ERROR_CODES.BAD_BRANCH]: 400,
  [ERROR_CODES.AUTH]: 401,
  [ERROR_CODES.GIT_FAILED]: 500,
  [ERROR_CODES.INTERNAL]: 500,
  [ERROR_CODES.NO_GIT]: 503,
  [ERROR_CODES.NO_OPENER]: 500,
}

/** A JSON response that is never cached. */
export function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/** Read a required non-empty string field. */
function stringField(payload, name) {
  const value = payload?.[name]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RepoError(ERROR_CODES.BAD_REQUEST, `缺少字段 ${name}。`)
  }
  return value
}

/** Read a required positive integer. */
function numberField(payload, name) {
  const value = payload?.[name]
  if (!Number.isInteger(value) || value < 1) {
    throw new RepoError(ERROR_CODES.BAD_REQUEST, `字段 ${name} 必须是一个正整数。`)
  }
  return value
}

/** Read an optional array of non-empty strings. */
function stringArrayField(payload, name) {
  const value = payload?.[name]
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item === '')) {
    throw new RepoError(ERROR_CODES.BAD_REQUEST, `字段 ${name} 必须是非空字符串数组。`)
  }
  return [...new Set(value)]
}

/** Normalize any thrown value into `{ code, message, status }`. */
export function describeError(error) {
  if (error instanceof RepoError) {
    return { code: error.code, message: error.message, status: HTTP_STATUS[error.code] ?? 400 }
  }
  if (typeof error?.code === 'string' && HTTP_STATUS[error.code] !== undefined) {
    return { code: error.code, message: String(error.message ?? error), status: HTTP_STATUS[error.code] }
  }
  if (error?.name === 'GitFailure') {
    const mapped = classifyGitFailure(error)
    return { code: mapped.code, message: mapped.message, status: HTTP_STATUS[mapped.code] ?? 500 }
  }
  return {
    code: ERROR_CODES.INTERNAL,
    message: String(error?.message ?? error),
    status: HTTP_STATUS[ERROR_CODES.INTERNAL],
  }
}

/**
 * Build the action handlers.
 *
 * @param {object} deps
 * @param {object} deps.ctx host context
 * @param {object} deps.git runner from `createGit`
 * @param {object} deps.repo facade from `createRepo`
 * @param {object} deps.store from `createStore`
 */
export function createHandlers({ ctx, git, repo, store, opener }) {
  /** Reads the user's own messages for content-based repository detection. */
  const readUserTexts = createTextReader(ctx)

  /** The mode this workspace uses to bind repositories. */
  async function modeOf(workspacePath) {
    return store.readMode(workspacePath)
  }

  /**
   * Work out which repository a session is about when it has not chosen one.
   *
   * Only conversations in a workspace whose mode is `session` get here. The
   * candidates are the same scanned repositories the picker offers, and the
   * answer is derived from the user's messages alone. Nothing is persisted:
   * a later message can change the evidence, and a stale auto-binding must not
   * stick. A hand-picked binding always wins before this is consulted.
   */
  async function detectForSession(workspace, sessionId, candidates, signal) {
    if (candidates.length === 0) return { repoRoot: undefined, detection: null }
    const texts = await readUserTexts(sessionId, signal)
    if (texts.length === 0) return { repoRoot: undefined, detection: null }
    const detected = await detectRepository(texts, candidates, workspace.cwd)
    if (detected === undefined) return { repoRoot: undefined, detection: null }
    const verified = await git.isRepoRoot(detected.repoRoot, signal)
    if (verified === undefined) return { repoRoot: undefined, detection: null }
    return {
      repoRoot: resolve(verified),
      detection: { score: detected.score, evidence: detected.evidence },
    }
  }

  /** All scanned repositories with their workspace-relative display path. */
  async function scanWithRelative(workspacePath, signal) {
    // `descendRoot`: when the workspace itself is a repository, also offer the
    // repositories inside it. The bind page must be able to rebind such a
    // workspace to one of its sub-repositories, not only to itself.
    const scan = await repo.scanRepos(workspacePath, signal, { descendRoot: true })
    return { ...scan, repos: scan.repos.map((candidate) => withRelativePath(workspacePath, candidate)) }
  }

  /**
   * Resolve the repository this session should be looking at, persisting a
   * successful auto-detection so the binding survives a restart.
   *
   * A stale binding (the directory moved, or `.git` was removed) is dropped and
   * re-detected rather than reported: a broken binding the user cannot clear
   * from the UI is worse than re-deciding.
   */
  async function resolveBinding(workspace, signal) {
    const workspacePath = typeof workspace === 'string' ? workspace : workspace.cwd
    const sessionId = typeof workspace === 'string' ? undefined : workspace.sessionId
    const mode = await modeOf(workspacePath)

    if (mode === BINDING_MODES.SESSION) {
      const chosen = sessionId === undefined ? undefined : await store.readSessionBinding(sessionId)
      if (chosen === null) {
        // The user explicitly unbound this conversation: stay unbound, do not
        // fall back to content detection until they pick again or ask for auto.
        return { repoRoot: undefined, source: 'none', mode, detection: null }
      }
      if (chosen !== undefined) {
        const verified = await git.isRepoRoot(chosen, signal)
        if (verified !== undefined) return { repoRoot: resolve(verified), source: 'binding', mode, detection: null }
        // A hand-picked repository that vanished is forgotten so detection or
        // the next pick can take over.
        await store.writeSessionBinding(sessionId, undefined, workspacePath)
      }
      const scan = await scanWithRelative(workspacePath, signal)
      const detected = await detectForSession({ cwd: workspacePath }, sessionId, scan.repos, signal)
      return { repoRoot: detected.repoRoot, source: detected.repoRoot === undefined ? 'none' : 'detected', mode, detection: detected.detection }
    }

    const bound = await store.readBinding(workspacePath)
    if (bound !== undefined) {
      const verified = await git.isRepoRoot(bound, signal)
      if (verified !== undefined) return { repoRoot: resolve(verified), source: 'binding', mode, detection: null }
      await store.writeBinding(workspacePath, undefined)
    }
    const detected = await git.repoRootOf(workspacePath, signal)
    if (detected === undefined) return { repoRoot: undefined, source: 'none', mode, detection: null }
    const persisted = await store.writeBinding(workspacePath, detected)
    return { repoRoot: resolve(persisted ?? detected), source: 'detected', mode, detection: null }
  }

  /**
   * Whether the workspace directory *is* the repository root.
   *
   * Load-bearing for one button: clearing this workspace's binding is only
   * meaningful when the workspace sits somewhere else in the repository (a
   * subdirectory of a repo, or a plain folder bound to one by hand). When the
   * workspace is the root, `resolveBinding` would re-detect the very same
   * repository on the next read, so the unbind would silently do nothing — and
   * a button that reports success and changes nothing is worse than a greyed
   * one. Compared through `workspaceKey` rather than string equality, so two
   * spellings of one path (`C:\Foo` and `c:\foo`, or a trailing separator) do
   * not read as different directories.
   *
   * @param {string} workspacePath
   * @param {string} repoRoot
   */
  function isWorkspaceRepoRoot(workspacePath, repoRoot) {
    if (typeof workspacePath !== 'string' || workspacePath === '') return false
    if (typeof repoRoot !== 'string' || repoRoot === '') return false
    return workspaceKey(workspacePath) === workspaceKey(repoRoot)
  }

  /** Resolve the bound repository or fail with the reason the UI should show. */
  async function requireRepoRoot(payload, signal) {
    const workspace = await requireWorkspace(ctx, stringField(payload, 'sessionId'))
    const binding = await resolveBinding(workspace, signal)
    if (binding.repoRoot === undefined) {
      throw new RepoError(ERROR_CODES.NO_REPO, '这个工作区还没有绑定 Git 仓库，先在上面的仓库选择里挑一个。')
    }
    return { workspace, repoRoot: binding.repoRoot, source: binding.source }
  }

  /** The whole panel state for one session. */
  async function status(payload, request) {
    const workspace = await requireWorkspace(ctx, stringField(payload, 'sessionId'))
    const prefs = await store.readPrefs()
    const binding = await resolveBinding(workspace, request.signal)

    if (binding.repoRoot === undefined) {
      const scan = await scanWithRelative(workspace.cwd, request.signal)
      return {
        workspacePath: workspace.cwd,
        workspaceTitle: workspace.workspaceTitle,
        repoRoot: null,
        source: binding.source,
        mode: binding.mode,
        detection: binding.detection,
        candidates: scan.repos,
        scanTruncated: scan.truncated,
        // Nothing is bound, so the workspace cannot equal a repository root it
        // does not have. Stated rather than omitted: the panel reads this field
        // on every payload, and an absent one would read as "unknown".
        workspaceIsRepoRoot: false,
        // No repository means no script: a script is stored per repository, so
        // there is nothing to report until one is bound.
        summaryScript: '',
        prefs,
      }
    }

    const [state, script] = await Promise.all([
      repo.readStatus(binding.repoRoot, request.signal),
      store.readScript(binding.repoRoot),
    ])
    const scan = await scanWithRelative(workspace.cwd, request.signal)
    return {
      workspacePath: workspace.cwd,
      workspaceTitle: workspace.workspaceTitle,
      source: binding.source,
      mode: binding.mode,
      detection: binding.detection,
      // Drives the header's unbind button: greyed out when clearing the binding
      // could not change anything (see `isWorkspaceRepoRoot`).
      // In session mode a conversation can always be unbound: clearing the
      // session's binding is a real decision even when the workspace itself is
      // the repository root, so the unbind button stays live.
      workspaceIsRepoRoot: binding.mode === BINDING_MODES.SESSION ? false : isWorkspaceRepoRoot(workspace.cwd, binding.repoRoot),
      prefs,
      // The candidate list travels with every bound status too: the
      // new-conversation repository selector needs it to offer switching.
      candidates: scan.repos,
      scanTruncated: scan.truncated,
      ...state,
      // The stored script is the whole answer; `state.summaryScript` is only the
      // config default, and it is empty unless the user set one there. Nothing is
      // seeded: an empty value means the panel shows an empty box.
      summaryScript: script !== '' ? script : state.summaryScript,
    }
  }

  /** Bind this workspace to a chosen repository, or clear the binding. */
  async function bind(payload, request) {
    const workspace = await requireWorkspace(ctx, stringField(payload, 'sessionId'))
    const requested = payload?.repoRoot
    const mode = await modeOf(workspace.cwd)

    if (requested === null) {
      // In session mode "unbind" is an explicit choice for this conversation:
      // record it so detection does not immediately bind a repository again.
      if (mode === BINDING_MODES.SESSION) await store.writeSessionBinding(workspace.sessionId, null, workspace.cwd)
      else await store.writeBinding(workspace.cwd, undefined)
      return { cleared: true, workspacePath: workspace.cwd, mode }
    }
    if (typeof requested !== 'string' || requested.trim() === '') {
      throw new RepoError(ERROR_CODES.BAD_REQUEST, 'repoRoot 必须是非空路径字符串，或 null。')
    }

    const verified = await git.isRepoRoot(requested.trim(), request.signal)
    if (verified === undefined) {
      throw new RepoError(ERROR_CODES.NO_REPO, `这个目录不是 Git 仓库的根：${requested.trim()}`)
    }
    if (mode === BINDING_MODES.SESSION) {
      const repoRoot = await store.writeSessionBinding(workspace.sessionId, verified, workspace.cwd)
      return { workspacePath: workspace.cwd, repoRoot: resolve(repoRoot ?? verified), bound: true, mode }
    }
    const repoRoot = await store.writeBinding(workspace.cwd, verified)
    return { workspacePath: workspace.cwd, repoRoot: resolve(repoRoot ?? verified), bound: true, mode }
  }

  /**
   * Choose the binding mode for this workspace and remember it there.
   *
   * Switching a workspace to per-conversation binding clears its existing
   * workspace-level repository binding, as the user asked: the two modes do
   * not share a fallback. Session bindings of that workspace are cleared as
   * well, so a switch back to `workspace` starts from a clean per-session
   * state rather than resurrecting old per-session choices.
   */
  async function setMode(payload) {
    const workspace = await requireWorkspace(ctx, stringField(payload, 'sessionId'))
    const requested = payload?.mode
    if (requested === BINDING_MODES.AUTO) {
      // Forget the session's own decision and let content detection answer again.
      if ((await modeOf(workspace.cwd)) === BINDING_MODES.SESSION) {
        await store.writeSessionBinding(workspace.sessionId, undefined, workspace.cwd)
        return { workspacePath: workspace.cwd, mode: BINDING_MODES.SESSION }
      }
      throw new RepoError(ERROR_CODES.BAD_REQUEST, `mode 必须是 "${BINDING_MODES.WORKSPACE}"、"${BINDING_MODES.SESSION}" 或 "${BINDING_MODES.AUTO}"。`)
    }
    if (requested !== BINDING_MODES.WORKSPACE && requested !== BINDING_MODES.SESSION) {
      throw new RepoError(ERROR_CODES.BAD_REQUEST, `mode 必须是 "${BINDING_MODES.WORKSPACE}"、"${BINDING_MODES.SESSION}" 或 "${BINDING_MODES.AUTO}"。`)
    }
    const mode = await store.writeMode(workspace.cwd, requested)
    if (mode === BINDING_MODES.SESSION) {
      await store.writeBinding(workspace.cwd, undefined)
      await store.clearSessionBindings(workspace.cwd)
    } else {
      await store.clearSessionBindings(workspace.cwd)
    }
    return { workspacePath: workspace.cwd, mode }
  }

  /** Candidate repositories for the picker. */
  async function repos(payload, request) {
    const workspace = await requireWorkspace(ctx, stringField(payload, 'sessionId'))
    const binding = await resolveBinding(workspace, request.signal)
    const scan = await scanWithRelative(workspace.cwd, request.signal)
    return {
      workspacePath: workspace.cwd,
      workspaceTitle: workspace.workspaceTitle,
      repoRoot: binding.repoRoot ?? null,
      source: binding.source,
      mode: binding.mode,
      detection: binding.detection,
      candidates: scan.repos,
      scanned: scan.scanned,
      scanTruncated: scan.truncated,
    }
  }

  /**
   * The single context button, which is a push, a pull or a fetch.
   *
   * GitHub Desktop's rule, and the client's too: a branch the upstream has moved
   * past offers Pull, a branch with commits to send offers Push, and otherwise
   * the useful thing to do is refresh the remote, so it offers Fetch. The host
   * does not re-decide here — the client already knows which one it drew, and
   * re-deriving it would let the button and the action disagree.
   */
  async function primaryAction(kind, payload, request) {
    const { workspace, repoRoot } = await requireRepoRoot(payload, request.signal)
    const outcome =
      kind === 'push'
        ? await repo.push(repoRoot, request.signal)
        : kind === 'pull'
          ? await repo.pull(repoRoot, request.signal)
          : await repo.fetch(repoRoot, request.signal)
    return withFreshStatus(workspace, repoRoot, request.signal, { action: kind, outcome })
  }

  /**
   * The answer to every action that changed a repository: the fresh status, plus
   * whatever the action itself has to report.
   *
   * Every mutating handler ends this way, and they all end the same way for a
   * reason: the panel replaces its whole snapshot from one payload, so a status
   * read *after* the mutation is the only thing that keeps the panel and the
   * repository agreeing. Spelling it out seven times invited one of them to be
   * written before the mutation instead of after.
   *
   * @param {object} workspace
   * @param {string} repoRoot
   * @param {AbortSignal} signal
   * @param {object} [extra] fields the action reports on top of the status
   */
  async function withFreshStatus(workspace, repoRoot, signal, extra) {
    const [state, script] = await Promise.all([repo.readStatus(repoRoot, signal), store.readScript(repoRoot)])
    const mode = await store.readMode(workspace.cwd)
    return {
      ...(extra ?? {}),
      repoRoot,
      workspacePath: workspace.cwd,
      workspaceIsRepoRoot: mode === BINDING_MODES.SESSION ? false : isWorkspaceRepoRoot(workspace.cwd, repoRoot),
      ...state,
      // Last, so it wins over the config default `readStatus` carries. Keyed by
      // repository: a script belongs to a project, not to the plugin, so two
      // repositories never share one.
      summaryScript: script !== '' ? script : state.summaryScript,
    }
  }

  return {
    [ACTIONS.STATUS]: status,

    [ACTIONS.BIND]: bind,

    [ACTIONS.SET_MODE]: setMode,

    [ACTIONS.REPOS]: repos,

    /**
     * Commit the ticked paths.
     *
     * The list is required, not optional. A commit that quietly fell back to "the
     * whole index" would be the old model wearing the new protocol, and it would
     * put changes the user had excluded into the commit — the one thing a tick is
     * for. `commit` also refuses an empty list with `E_NOTHING_STAGED`.
     */
    async [ACTIONS.COMMIT](payload, request) {
      const { workspace, repoRoot } = await requireRepoRoot(payload, request.signal)
      const paths = stringArrayField(payload, 'paths')
      const commit = await repo.commit(
        repoRoot,
        { summary: payload?.summary, description: payload?.description },
        paths,
        request.signal,
      )
      return withFreshStatus(workspace, repoRoot, request.signal, { commit })
    },

    /**
     * Commit, then push, reporting the two halves separately.
     *
     * If the push fails the commit has already happened, and saying "it failed"
     * would be a lie the user acts on. So the commit result is returned as
     * success and the push carries its own failure.
     */
    async [ACTIONS.COMMIT_PUSH](payload, request) {
      const { workspace, repoRoot } = await requireRepoRoot(payload, request.signal)
      const paths = stringArrayField(payload, 'paths')
      const commit = await repo.commit(
        repoRoot,
        { summary: payload?.summary, description: payload?.description },
        paths,
        request.signal,
      )

      let push
      try {
        push = { ok: true, ...(await repo.push(repoRoot, request.signal)) }
      } catch (error) {
        // `fetched` is carried out of a refusal because it is the difference
        // between "the push was rejected, fetch and try again" and "we already
        // looked, and the branch really is behind" — the same sentence reads very
        // differently depending on which one it is.
        push = { ok: false, error: describeError(error), fetched: error?.fetched === true }
      }

      return withFreshStatus(workspace, repoRoot, request.signal, { commit, push })
    },

    [ACTIONS.PUSH]: (payload, request) => primaryAction('push', payload, request),

    [ACTIONS.FETCH]: (payload, request) => primaryAction('fetch', payload, request),

    [ACTIONS.PULL]: (payload, request) => primaryAction('pull', payload, request),

    /**
     * Switch branch, create one from the current HEAD, or bring a remote branch
     * down as a new local branch that tracks it.
     *
     * The name is validated in the repository layer, next to the `git switch` it
     * is for, so the refusal and the command cannot drift apart — including the
     * empty one, which is why `name` is read as a plain string here rather than
     * through `stringField`: "missing field name" would be a worse sentence than
     * the one `branchNameProblem` has for it. Everything else — the dirty tree,
     * the taken name — is git's own answer, classified.
     *
     * `remoteRef` (`origin/feature/x`) is what turns this into "pull that branch
     * down": the host creates the local branch under its bare name and sets the
     * upstream in the same command, so the two cannot end up disagreeing.
     */
    async [ACTIONS.CHECKOUT](payload, request) {
      const { workspace, repoRoot } = await requireRepoRoot(payload, request.signal)
      const checkout = await repo.checkout(
        repoRoot,
        {
          name: typeof payload?.name === 'string' ? payload.name : '',
          create: payload?.create === true,
          remoteRef: typeof payload?.remoteRef === 'string' ? payload.remoteRef : '',
        },
        request.signal,
      )
      return withFreshStatus(workspace, repoRoot, request.signal, { checkout })
    },

    async [ACTIONS.DISCARD](payload, request) {
      const { workspace, repoRoot } = await requireRepoRoot(payload, request.signal)
      const paths = payload?.paths === null || payload?.paths === undefined ? null : stringArrayField(payload, 'paths')
      const hardDelete = payload?.hardDelete === true

      const discard = await repo.discard({
        repoRoot,
        workspacePath: workspace.cwd,
        sessionId: workspace.sessionId,
        paths,
        hardDelete,
        signal: request.signal,
        // The entry id is minted here rather than in `repo.discard` so the git
        // layer stays free of any notion of where archives are stored.
        archive: (entry, diffText) => store.appendTrash({ ...entry, id: trashId(), at: new Date().toISOString() }, diffText),
      })

      // Remember the choice: the confirmation box opens on whatever the user
      // picked last time, and a first-time user gets the safe answer (unticked).
      await store.writePrefs({ trashHardDelete: hardDelete })

      return withFreshStatus(workspace, repoRoot, request.signal, { discard })
    },

    /**
     * The programs the diff tab may open a file with, and the one to preselect.
     *
     * No session and no repository: the menu is about this machine, and the trash
     * tab asks for nothing else either. The preselection is the user's last
     * choice, which is why it is stored as a *preference* rather than derived.
     */
    async [ACTIONS.OPENERS]() {
      const prefs = await store.readPrefs()
      return { ...opener.list(), last: opener.remember(prefs) }
    },

    /**
     * Open one working-tree file in one of those programs.
     *
     * The choice is remembered here rather than by a second call from the panel:
     * a program the user actually used is the only honest answer to "which one
     * did they mean", and one round trip means the button cannot open with one
     * program while the preference says another.
     */
    async [ACTIONS.OPEN_FILE](payload, request) {
      const { repoRoot } = await requireRepoRoot(payload, request.signal)
      const path = stringField(payload, 'path')
      const openerId = typeof payload?.opener === 'string' ? payload.opener : undefined
      const opened = await opener.open({ repoRoot, path, openerId })
      await store.writePrefs({ openWith: opened.id })
      return { repoRoot, opened }
    },

    async [ACTIONS.FILE_DIFF](payload, request) {
      const { repoRoot } = await requireRepoRoot(payload, request.signal)
      const path = stringField(payload, 'path')
      const diff = await repo.fileDiff(repoRoot, path, request.signal, {
        ignoreWhitespace: payload.ignoreWhitespace === true,
      })
      return { repoRoot, diff }
    },

    async [ACTIONS.FILE_CONTEXT](payload, request) {
      const { repoRoot } = await requireRepoRoot(payload, request.signal)
      const path = stringField(payload, 'path')
      const context = await repo.fileContext(
        repoRoot,
        path,
        { from: numberField(payload, 'from'), to: numberField(payload, 'to') },
        request.signal,
        { ignoreWhitespace: payload.ignoreWhitespace === true },
      )
      return { repoRoot, context }
    },

    /**
     * Run the user's Summary script and hand back what it printed.
     *
     * The panel does the splitting, because the protocol is a presentation rule
     * (`---` separates Summary from Description) rather than anything the
     * repository needs to know about.
     */
    async [ACTIONS.RUN_SCRIPT](payload, request) {
      const { repoRoot } = await requireRepoRoot(payload, request.signal)
      const stored = await store.readScript(repoRoot)
      // No stored script for this repository means the configured default (if
      // any) is what to run. Passing `''` through would shadow it, and a script
      // configured the old way would silently stop working.
      const script = stored !== '' ? stored : undefined
      const result = await repo.runScript(repoRoot, request.signal, script)
      return { repoRoot, ...result }
    },

    async [ACTIONS.TRASH_LIST](payload, request) {
      const workspace = await requireWorkspace(ctx, stringField(payload, 'sessionId'))
      const prefs = await store.readPrefs()
      const binding = await resolveBinding(workspace, request.signal)
      const showAll = payload?.all === true || (payload?.all === undefined && prefs.trashShowAllRepos)
      const all = await store.readTrash()

      const filtered =
        showAll || binding.repoRoot === undefined
          ? all
          : all.filter((entry) => typeof entry.repoRoot === 'string' && workspaceKey(entry.repoRoot) === workspaceKey(binding.repoRoot))

      const entries = []
      for (const entry of filtered) {
        // Which repository this entry belongs to: the bound one when we are not
        // showing every repository, and the entry's own recorded root otherwise.
        // An entry whose root no longer resolves simply cannot be restored.
        const root = showAll ? entry.repoRoot : binding.repoRoot
        entries.push({
          id: entry.id,
          at: entry.at,
          repoRoot: entry.repoRoot,
          repoName: entry.repoName,
          workspacePath: entry.workspacePath ?? null,
          scope: entry.scope,
          branch: entry.branch ?? null,
          base: entry.base ?? null,
          files: Array.isArray(entry.files)
            ? entry.files.map((file) => ({
                path: file.path,
                origPath: file.origPath ?? null,
                kind: file.kind,
                added: file.added ?? 0,
                deleted: file.deleted ?? 0,
                binary: file.binary === true,
                oversized: file.oversized === true,
              }))
            : [],
          bytes: entry.bytes ?? 0,
          truncated: entry.truncated === true,
          droppedLines: entry.droppedLines ?? 0,
          // The same question the restore action will ask, answered from the same
          // place, so a button that renders as available cannot turn into a
          // refusal. Answering it needs the diff (to spot a binary one), which is
          // one small read per listed entry.
          restorable:
            typeof root === 'string' && root !== ''
              ? await repo.canRestore(root, entry, await store.readTrashDiff(entry), request.signal)
              : { ok: false, reason: 'no-repo' },
        })
      }

      return {
        workspacePath: workspace.cwd,
        repoRoot: binding.repoRoot ?? null,
        showAll,
        total: all.length,
        entries,
      }
    },

    async [ACTIONS.TRASH_DIFF](payload) {
      const entry = await store.readTrashEntry(stringField(payload, 'id'))
      if (entry === undefined) throw new RepoError(ERROR_CODES.TRASH_NOT_FOUND, '这条回收站记录已经不存在了。')
      const text = await store.readTrashDiff(entry)
      if (text === undefined) {
        throw new RepoError(ERROR_CODES.TRASH_NOT_FOUND, '这条记录的 diff 文件已经不在了（可能被手工删掉了）。')
      }
      return {
        entry: { id: entry.id, at: entry.at, scope: entry.scope, base: entry.base ?? null, truncated: entry.truncated === true },
        text,
      }
    },

    /**
     * Put one archived discard back.
     *
     * The refusal lives in the repository layer, because that is where the
     * comparison against the current working tree is made — the route only turns
     * it into the payload the panel disables the button with.
     */
    async [ACTIONS.TRASH_RESTORE](payload, request) {
      const workspace = await requireWorkspace(ctx, stringField(payload, 'sessionId'))
      const entry = await store.readTrashEntry(stringField(payload, 'id'))
      if (entry === undefined) throw new RepoError(ERROR_CODES.TRASH_NOT_FOUND, '这条回收站记录已经不存在了。')
      if (typeof entry.repoRoot !== 'string' || entry.repoRoot === '') {
        throw new RepoError(ERROR_CODES.NO_REPO, '这条记录没有记下是哪个仓库的，无法恢复。')
      }

      // The archive is the diff, so that is what goes back: `git apply` replays it
      // against the working tree, and the paths it produced are staged so the list
      // comes back with them ticked (see `repo.restore`).
      const diffText = await store.readTrashDiff(entry)
      const restored = await repo.restore(entry.repoRoot, entry, diffText, request.signal)

      // The entry has done its job, so it goes. Restoring is the reverse of the
      // discard that created it, and an archive kept after that is worse than no
      // archive: replaying it a second time would apply the same change twice, so
      // the only thing it could still be is a permanently greyed-out row. The
      // removal happens after the apply, never before — an entry that failed to
      // restore is the one case where the user still needs it.
      await store.removeTrash(entry.id)

      return withFreshStatus(workspace, entry.repoRoot, request.signal, { restored })
    },

    async [ACTIONS.TRASH_DELETE](payload) {
      const id = stringField(payload, 'id')
      const removed = await store.removeTrash(id)
      if (!removed) throw new RepoError(ERROR_CODES.TRASH_NOT_FOUND, '这条回收站记录已经不存在了。')
      return { removed: id }
    },

    async [ACTIONS.TRASH_CLEAR](payload, request) {
      if (payload?.all === true) return { removed: await store.clearTrash() }

      const workspace = await requireWorkspace(ctx, stringField(payload, 'sessionId'))
      const binding = await resolveBinding(workspace, request.signal)
      if (binding.repoRoot === undefined) {
        throw new RepoError(ERROR_CODES.NO_REPO, '没有绑定仓库，无法确定要清空哪个仓库的回收站。')
      }
      const all = await store.readTrash()
      const mine = all.filter(
        (entry) => typeof entry.repoRoot === 'string' && workspaceKey(entry.repoRoot) === workspaceKey(binding.repoRoot),
      )
      for (const entry of mine) await store.removeTrash(entry.id)
      return { removed: mine.length }
    },

    async [ACTIONS.PREFS](payload) {
      const hasWrite = payload?.trashHardDelete !== undefined || payload?.trashShowAllRepos !== undefined
      if (!hasWrite) return { prefs: await store.readPrefs() }
      const prefs = await store.writePrefs({
        trashHardDelete: payload?.trashHardDelete,
        trashShowAllRepos: payload?.trashShowAllRepos,
      })
      return { prefs }
    },

    /**
     * Store this repository's Summary script, or clear it with an empty string.
     *
     * A separate action from PREFS rather than a field on it, because the script
     * is keyed by repository and a preference is not: one is a property of the
     * project, the other of the user.
     */
    async [ACTIONS.SAVE_SCRIPT](payload, request) {
      const { repoRoot } = await requireRepoRoot(payload, request.signal)
      const script = typeof payload?.script === 'string' ? payload.script : ''
      await store.writeScript(repoRoot, script)
      const state = await repo.readStatus(repoRoot, request.signal)
      return {
        repoRoot,
        summaryScript: script !== '' ? script : state.summaryScript,
        script,
      }
    },
  }
}

/**
 * The exact Fetch route to register on `connection.fetch`.
 *
 * @param {object} options
 * @param {Record<string, (payload: object, request: Request) => Promise<object>>} options.handlers
 * @param {{ warn: (message: string) => void }} [options.logger]
 */
export function createRoute({ handlers, logger }) {
  return {
    path: RPC_ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    /**
     * @param {Request} request
     * @returns {Promise<Response>}
     */
    async fetch(request) {
      let payload
      try {
        payload = await request.json()
      } catch {
        return json({ ok: false, error: { code: ERROR_CODES.BAD_REQUEST, message: '请求体不是合法 JSON。' } }, 400)
      }
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        return json({ ok: false, error: { code: ERROR_CODES.BAD_REQUEST, message: '请求体必须是一个 JSON 对象。' } }, 400)
      }

      const action = typeof payload.action === 'string' ? payload.action : ''
      const handler = Object.prototype.hasOwnProperty.call(handlers, action) ? handlers[action] : undefined
      if (typeof handler !== 'function') {
        return json(
          { ok: false, error: { code: ERROR_CODES.UNKNOWN_ACTION, message: `未知的 action：${JSON.stringify(action)}` } },
          400,
        )
      }

      try {
        const data = await handler(payload, request)
        return json({ ok: true, ...data })
      } catch (error) {
        const described = describeError(error)
        if (described.code === ERROR_CODES.INTERNAL) {
          logger?.warn?.(`dsh-lite-git: action ${action} failed: ${described.message}`)
        }
        return json({ ok: false, error: { code: described.code, message: described.message } }, described.status)
      }
    },
  }
}
