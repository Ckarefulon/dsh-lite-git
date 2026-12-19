/**
 * Repository operations: everything the panel asks for, expressed as git.
 *
 * The owning rule here is GitHub Desktop's: **a tick is a choice, not a git
 * state**. The list of changed files comes from the working tree, the user's
 * ticks decide which of those changes go into the next commit, and Commit
 * applies exactly those — building a temporary index from HEAD plus the ticked
 * paths, so the user's real index is never read for the commit and never
 * rewritten by it.
 *
 * Why this replaced "a tick *is* the real index"
 * ----------------------------------------------
 * That older rule made every tick run `git add` and every untick run
 * `git restore --staged`, which read well next to a terminal but had a fatal
 * display consequence: a file that the panel itself had staged, and that then
 * changed again, is `MM` in status, and `MM` is indistinguishable from a
 * half-stage someone performed in a terminal with `git add -p`. The panel drew
 * both as an indeterminate box, so files nobody had ticked showed up looking
 * half-ticked, and after a restart the panel could not even tell its own staging
 * apart from a stranger's. GitHub Desktop has none of this because its ticks
 * never touch the index at all.
 *
 * What a user therefore sees now: every changed file starts ticked (Desktop's
 * default), unticking is a local decision with no git command behind it, and the
 * commit contains the ticked paths whether or not anything was ever `git add`ed.
 * A file that is partly staged in a terminal still shows its whole working-tree
 * change in the diff, and committing it commits what is on disk, exactly as
 * Desktop does.
 *
 * One thing worth stating up front, because it is user-visible: discarding is two
 * steps, in this order — **archive, then restore**. The archive is the only copy
 * of the change, and `git restore` destroys the original, so the order is not an
 * optimization.
 *
 * @module dsh-lite-git/host/repo
 */

import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'

import { DISCARD_SCOPE, ERROR_CODES, FILE_STATUS, PRIMARY_ACTIONS } from '../shared.js'
import {
  countContentLines,
  diffTotals,
  joinDiffParts,
  limitDiff,
  looksBinary,
  modeTextFor,
  synthesizeNewFileDiff,
} from './diff.js'
import { parseNameOnly, parseNumstat, parseStatus } from './parse.js'

/** Directories never worth descending into while hunting for repositories. */
const SKIP_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'bower_components',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  '.cache',
  'dist',
  'build',
  'out',
  'target',
  'vendor',
  '.gradle',
  '.m2',
  '.nuget',
  'obj',
  'bin',
  '.tox',
  '.pytest_cache',
  'coverage',
])

/** Ceiling on directories visited by one repository scan. */
const SCAN_VISIT_LIMIT = 3000

/** Concurrent reads when sizing untracked files. */
const READ_CONCURRENCY = 8

/**
 * Which of the three context-button verbs a branch state calls for.
 *
 * GitHub Desktop's precedence, in its own `push-pull-button` order, and the
 * order matters: being **behind** outranks being ahead, because a push from a
 * behind branch is refused (see `push`, which fetches first and then refuses on
 * purpose) — so offering Push there would offer the one action known to fail.
 * Pull leaves local commits alone, so it is also the right answer when the
 * branch is ahead *and* behind.
 *
 * Then: no upstream but a remote means the first push has to publish the branch;
 * otherwise there is nothing to send, and refreshing the remote is the useful
 * thing left. No remote at all falls through to Fetch, which is the existing
 * behaviour and the one the `E_NO_REMOTE` sentence explains.
 *
 * @param {{ ahead: number, behind: number, upstream: string | null }} branch
 * @param {readonly string[]} remotes
 * @returns {string} one of `PRIMARY_ACTIONS`
 */
export function primaryActionFor(branch, remotes) {
  const ahead = Number.isInteger(branch?.ahead) ? branch.ahead : 0
  const behind = Number.isInteger(branch?.behind) ? branch.behind : 0
  if (behind > 0) return PRIMARY_ACTIONS.PULL
  if (ahead > 0) return PRIMARY_ACTIONS.PUSH
  if (branch?.upstream === null && remotes.length > 0) return PRIMARY_ACTIONS.PUBLISH
  return PRIMARY_ACTIONS.FETCH
}

/**
 * One line of `git branch --format=…`, split into its tab-separated fields.
 *
 * The format is emitted with tabs rather than spaces because a branch name may
 * contain spaces but not a tab, and `-z` is not available on `git branch
 * --format`: a line-based read is the only option, so the separator is chosen to
 * be one a ref name cannot hold.
 *
 * @param {string} line
 */
function parseBranchLine(line) {
  const [name, head, upstream, oid, stamp] = line.split('\t')
  if (typeof name !== 'string' || name === '') return undefined
  const when = Number(stamp)
  return {
    name,
    current: typeof head === 'string' && head.trim() === '*',
    /** `''` for a branch that has never been pushed, which is not the same as none. */
    upstream: typeof upstream === 'string' && upstream !== '' ? upstream : null,
    oid: typeof oid === 'string' && oid !== '' ? oid : null,
    /** Last commit time, in seconds since the epoch; `null` when git omitted it. */
    at: Number.isFinite(when) && when > 0 ? new Date(when * 1000).toISOString() : null,
  }
}

/**
 * The `--format` spec `listBranches` reads.
 *
 * `%(refname:short)` rather than the raw ref so the menu shows `main` instead of
 * `refs/heads/main`; `%(HEAD)` is `*` on the checked-out one; `%(upstream:short)`
 * is what lets the row say whether the branch has somewhere to go.
 */
const BRANCH_FORMAT = '%(refname:short)%09%(HEAD)%09%(upstream:short)%09%(objectname:short)%09%(committerdate:unix)'

/**
 * The `--format` spec the remote-tracking branches are read with.
 *
 * `%(symref)` is the load-bearing field, not decoration: `refs/remotes/origin/HEAD`
 * is a symbolic ref, and both `git branch -r` and `for-each-ref refs/remotes` show
 * it — under the short name `origin`, with no slash. That is not a branch anybody
 * can check out, so a menu built without this field offers a row named `origin`
 * that fails with git's "is not a commit and a branch cannot be used". A non-empty
 * `symref` is exactly "this ref points at another ref", which is the answer.
 */
const REMOTE_FORMAT = '%(refname:short)%09%(objectname:short)%09%(symref)%09%(committerdate:unix)'

/**
 * One remote-tracking branch, split into the parts the menu needs.
 *
 * The name is split at the *first* slash: a remote may itself contain a slash
 * (`git remote add team/fork …` is legal), so `origin/feature/x` is remote
 * `origin` and branch `feature/x`, while `team/fork/main` is remote `team/fork`.
 * Every configured remote is tried as a prefix rather than assuming the first
 * segment, so a slashed remote name does not silently become a branch name.
 *
 * @param {string} line
 * @param {readonly string[]} remotes known remote names, longest first
 */
function parseRemoteBranchLine(line, remotes) {
  const [full, oid, symref, stamp] = line.split('\t')
  if (typeof full !== 'string' || full === '') return undefined
  // A symbolic ref is not a branch: see `REMOTE_FORMAT`.
  if (typeof symref === 'string' && symref.trim() !== '') return undefined

  const remote = remotes.find((candidate) => full.startsWith(`${candidate}/`))
  if (remote === undefined) return undefined
  const name = full.slice(remote.length + 1)
  if (name === '' || name === 'HEAD') return undefined

  const when = Number(stamp)
  return {
    /** Just the branch part, which is what a local branch would be called. */
    name,
    remote,
    /** The full remote-tracking spelling, e.g. `origin/feature/x`. */
    ref: full,
    oid: typeof oid === 'string' && oid !== '' ? oid : null,
    at: Number.isFinite(when) && when > 0 ? new Date(when * 1000).toISOString() : null,
  }
}

/**
 * Why a typed branch name cannot be used, or `undefined` when it looks usable.
 *
 * Deliberately *not* a re-implementation of `git check-ref-format` — that has a
 * dozen rules and git is right there to apply them. This catches only the shapes
 * whose failure in git is unreadable rather than instructive: a ref name is also
 * a path under `.git/refs`, so `..`, a leading `-` (git would read it as an
 * option), and the characters git forbids outright produce messages about
 * filesystem oddities instead of about branch names.
 *
 * Everything else is git's call, and `checkout` reports its refusal as-is.
 *
 * @param {unknown} name
 * @returns {string | undefined} a sentence for the user
 */
export function branchNameProblem(name) {
  const text = typeof name === 'string' ? name : ''
  if (text === '') return '分支名不能为空。'
  if (text !== text.trim()) return '分支名首尾不能有空白。'
  if (text.startsWith('-')) return '分支名不能以 - 开头。'
  if (text === 'HEAD' || text === '@') return `${text} 是 git 的保留名字，换一个吧。`
  if (text.includes('..')) return '分支名里不能有 ..。'
  if (/[\s~^:?*[\\]/.test(text)) return '分支名里不能有空格或这些字符：~ ^ : ? * [ \\。'
  if (text.endsWith('/') || text.endsWith('.') || text.startsWith('/')) return '分支名不能以 / 开头或以 / 或 . 结尾。'
  return undefined
}

/** A typed error the route layer turns into `{ ok:false, error }` verbatim. */
export class RepoError extends Error {
  /**
   * @param {string} code one of `ERROR_CODES`
   * @param {string} message already user-facing (the client shows it as-is)
   */
  constructor(code, message) {
    super(message)
    this.name = 'RepoError'
    this.code = code
  }
}

/**
 * Wrap a path as a literal git pathspec.
 *
 * Without this, a file named `docs` would let `git restore -- docs` reach
 * `docs/anything` as well, and a file named `a[1].txt` would be treated as a
 * pattern. `:(literal)` says "this exact path, no pattern, no prefix walk",
 * which is the only semantics a per-file action can safely have.
 */
export function literal(path) {
  return `:(literal)${path}`
}

/** Every path a status entry occupies: the new one and, for a rename, the old. */
function entryPaths(entry) {
  return entry.origPath === undefined ? [entry.path] : [entry.path, entry.origPath]
}

/**
 * Join a repository-relative path onto its root, refusing an escape attempt.
 *
 * Exported because opening a file in an external program needs the same
 * containment, and a second copy of this check is a second place for it to be
 * written slightly differently.
 */
export function absoluteIn(repoRoot, path) {
  const absolute = resolve(repoRoot, path)
  const root = resolve(repoRoot)
  if (absolute !== root && !absolute.startsWith(root.endsWith(sep) ? root : root + sep)) {
    throw new RepoError(ERROR_CODES.BAD_REQUEST, `path escapes the repository: ${path}`)
  }
  return absolute
}

/** Read one untracked file, bounded, for stats and for the synthesized diff. */
async function readUntracked(repoRoot, path, maxFileBytes) {
  let stats
  try {
    stats = await stat(absoluteIn(repoRoot, path))
  } catch {
    return { missing: true, binary: false, mode: '100644', content: '', lines: 0 }
  }
  if (!stats.isFile()) return { missing: true, binary: false, mode: '100644', content: '', lines: 0 }

  const mode = modeTextFor(stats)
  if (stats.size > maxFileBytes) return { oversized: true, binary: false, mode, content: '', lines: 0, bytes: stats.size }

  let bytes
  try {
    bytes = await readFile(absoluteIn(repoRoot, path))
  } catch {
    return { missing: true, binary: false, mode, content: '', lines: 0 }
  }
  if (looksBinary(bytes)) return { binary: true, mode, content: '', lines: 0, bytes: bytes.length }
  const content = bytes.toString('utf8')
  return { binary: false, mode, content, lines: countContentLines(content), bytes: bytes.length }
}

/**
 * Merge a deleted path with an untracked one when they are the same file renamed.
 *
 * A `git mv` tells git what happened, so `git status` reports `2 <new>` with the
 * original path attached and there is nothing to infer. A rename performed in an
 * explorer — `mv a.txt b.txt`, then nothing — is invisible to git: it reports
 * `.D a.txt` (deleted) and `? b.txt` (untracked), and the panel would draw an
 * edit plus a new file. GitHub Desktop pairs the two by content, and so does
 * this.
 *
 * The comparison is deliberately simple and conservative:
 *
 *   - only a *deletion with no replacement on disk* against an *untracked file*
 *     is considered; a modified file is never a rename source;
 *   - the content must be byte-identical, or nearly so. "Nearly" is judged by
 *     line count and length before anything expensive, and an exact `===` after
 *     that — a rename that also edited the file is genuinely ambiguous (it could
 *     be two unrelated changes), and guessing there would hide a deletion the
 *     user might need to see;
 *   - a binary file never pairs. Equal-length binaries are common and comparing
 *     them by content is exactly the case where a wrong answer is silent.
 *
 * @param {{ run: Function }} runner the git runner, so this stays testable on its own
 * @param {string} repoRoot
 * @param {object[]} files the enriched status entries
 * @param {{ maxFileBytes: number }} config
 * @param {AbortSignal} [signal]
 * @returns {Promise<object[]>} the same list, with a matched pair collapsed into
 *   one `renamed` entry carrying `origPath`
 */
async function pairUntrackedRenames(runner, repoRoot, files, config, signal) {
  const deleted = files.filter((file) => !file.untracked && file.worktree === 'D' && file.index !== 'D')
  const untracked = files.filter((file) => file.untracked && file.binary !== true)
  if (deleted.length === 0 || untracked.length === 0) return files

  // The old content has to come out of HEAD, not from disk: the file is gone.
  const oldContent = new Map()
  await mapLimit(deleted, READ_CONCURRENCY, async (file) => {
    const result = await runner.run(['show', `HEAD:${file.path}`], {
      cwd: repoRoot,
      signal,
      maxBytes: config.maxFileBytes + 64 * 1024,
    })
    if (result.exitCode === 0) oldContent.set(file.path, result.stdout)
    return undefined
  })
  if (oldContent.size === 0) return files

  const paired = new Set()
  const renamedFrom = new Map()
  for (const target of untracked) {
    const detail = await readUntracked(repoRoot, target.path, config.maxFileBytes)
    if (detail.missing === true || detail.binary === true || detail.oversized === true) continue
    const now = detail.content
    for (const source of deleted) {
      if (paired.has(source.path)) continue
      const before = oldContent.get(source.path)
      if (before === undefined) continue
      if (before !== now) continue
      // One old path maps to one new path: a duplicated file is a copy, and the
      // copy is a real new file next to a real deletion of the original only if
      // the original is still there — so the second match is left as itself.
      paired.add(source.path)
      renamedFrom.set(target.path, source.path)
      break
    }
  }
  if (renamedFrom.size === 0) return files

  const out = []
  for (const file of files) {
    if (renamedFrom.has(file.path)) {
      const origPath = renamedFrom.get(file.path)
      // The merged entry reads as a rename of the *old* path: `path` is where it
      // is now, `origPath` is where it was, which is the same shape `git mv`
      // produces and the shape the client already draws.
      out.push({
        ...file,
        kind: FILE_STATUS.RENAMED,
        origPath,
        untracked: false,
        synthesized: false,
        // A pure rename changes no lines, so the counts are zero rather than the
        // whole file's line count — otherwise the row would claim `+120` for a
        // file that was only moved.
        added: 0,
        deleted: 0,
        renamedInWorktree: true,
      })
      continue
    }
    // The source of a paired rename is gone as a separate row: it is the same
    // change, and listing it twice is the confusion this exists to remove.
    if (paired.has(file.path) && file.untracked !== true) continue
    out.push(file)
  }
  return out
}

/** Run `work` over `items` with a small concurrency ceiling, preserving order. */
async function mapLimit(items, limit, work) {
  const results = new Array(items.length)
  let cursor = 0
  const workers = new Array(Math.min(limit, items.length)).fill(undefined).map(async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await work(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

/** Turn a git failure into something a user can act on. */
export function classifyGitFailure(error, fallbackCode = ERROR_CODES.GIT_FAILED) {
  // stdout matters as much as stderr here: `git commit` with nothing staged
  // exits 1 and says "nothing to commit, working tree clean" on **stdout**,
  // leaving stderr empty — so a stderr-only matcher would report that as an
  // unexplained internal failure.
  const text = `${error?.stderr ?? ''}\n${error?.stdout ?? ''}\n${error?.message ?? ''}`
  // Diverged before dirty: a `--ff-only` pull over a dirty tree can produce both
  // sentences, and the one worth telling the user is the one about the shape of
  // the branch — discarding files would not make a diverged branch pullable.
  if (/not possible to fast-forward|diverging branches|have diverged/i.test(text)) {
    return new RepoError(
      ERROR_CODES.PULL_DIVERGED,
      '本地和远端各有提交（分叉了），面板只做快进合并，不会替你 merge 或 rebase。先在终端里 merge 或 rebase 一次再回来。',
    )
  }
  if (/would be overwritten by merge|local changes/i.test(text)) {
    return new RepoError(ERROR_CODES.CONFLICT, '有未提交的本地改动会被覆盖，请先处理这些文件。')
  }
  if (/non-fast-forward|fetch first|\[rejected\]|failed to push some refs/i.test(text)) {
    return new RepoError(ERROR_CODES.PUSH_REJECTED, '推送被拒绝：远端有你本地没有的提交，先 Fetch 一下再推。')
  }
  if (/Authentication failed|could not read Username|Permission denied \(publickey\)|terminal prompts disabled|Invalid username or password|403/i.test(text)) {
    return new RepoError(ERROR_CODES.AUTH, '推送认证失败：本机 git 没有可用的凭据，先在终端里成功 push 一次，或配上凭据助手。')
  }
  if (/no upstream branch|has no upstream branch/i.test(text)) {
    return new RepoError(ERROR_CODES.NO_UPSTREAM, '这个分支还没有上游，先发布一次。')
  }
  if (/nothing to commit|no changes added to commit/i.test(text)) {
    return new RepoError(ERROR_CODES.NOTHING_STAGED, '没有勾选任何改动：先在文件列表里勾上要提交的文件。')
  }
  if (/CONFLICT|unmerged|needs merge|Committing is not possible/i.test(text)) {
    return new RepoError(ERROR_CODES.CONFLICT, '仓库里还有未解决的冲突，先解决它们再提交。')
  }
  return new RepoError(fallbackCode, String(error?.message ?? error))
}

/**
 * The mtime of `FETCH_HEAD`, as an ISO string, or `null` when there is none.
 *
 * Every `git fetch` and `git pull` writes that file, which makes its mtime the
 * honest answer to "when did this repository last talk to a remote" — including
 * for a checkout this plugin has never seen, and including a fetch run in a
 * terminal. A missing file means nobody has fetched yet, which is not an error.
 *
 * @param {{ exitCode: number | null, stdout: string }} gitDirResult the outcome of `rev-parse --absolute-git-dir`
 * @returns {Promise<string | null>}
 */
async function fetchTimeOf(gitDirResult) {
  if (gitDirResult.exitCode !== 0) return null
  const dir = gitDirResult.stdout.trim()
  if (dir === '') return null
  try {
    return (await stat(join(dir, 'FETCH_HEAD'))).mtime.toISOString()
  } catch {
    return null
  }
}

/** Resolved once per plugin instance: which shell a script is written for. */
let scriptShell = null

/**
 * The argv prefix that runs one script string.
 *
 * `sh` if the machine has one, and `cmd.exe /d /s /c` otherwise.
 *
 * Why the hunt for `sh` and not simply "use it on Unix, cmd on Windows": the
 * script is text a user types into a settings field, and the shell it is written
 * in decides whether `grep`, `sed` and `awk` work. Git for Windows ships a full
 * `usr/bin` beside the git binary — but it does *not* add it to `PATH`, so a bare
 * `sh` lookup fails on most Windows machines even though one is installed. The
 * git binary's own location is therefore the place to look: it is the one
 * executable this plugin is certain exists, and its neighbour `usr/bin/sh.exe`
 * is the one that has the POSIX tools beside it.
 *
 * @param {object} git the runner from `createGit`, for executable resolution
 * @param {AbortSignal} [signal]
 * @returns {Promise<readonly string[]>}
 */
async function scriptPrefix(git, signal) {
  if (scriptShell !== null) return scriptShell
  if (process.platform !== 'win32') {
    scriptShell = ['sh', '-c']
    return scriptShell
  }

  try {
    const gitPath = await git.executable('git', signal)
    const candidate = resolve(dirname(dirname(gitPath)), 'usr', 'bin', 'sh.exe')
    await stat(candidate)
    scriptShell = [candidate, '-c']
  } catch {
    scriptShell = ['cmd.exe', '/d', '/s', '/c']
  }
  return scriptShell
}

/**
 * Build the repository facade for one plugin instance.
 *
 * @param {object} git the runner from `createGit`
 * @param {object} config resolved plugin config
 */
export function createRepo(git, config) {
  /**
   * How often the panel should fetch on its own, in milliseconds, or 0 for
   * "never". Resolved once: the value rides along with every status payload,
   * because a client bundle cannot read the host's config.
   */
  const autoFetchMs = Number.isFinite(config.autoFetchMs) && config.autoFetchMs > 0 ? Math.floor(config.autoFetchMs) : 0

  /**
   * Identity, branch and working-tree status of one repository.
   *
   * @param {string} repoRoot
   * @param {AbortSignal} [signal]
   */
  async function readStatus(repoRoot, signal) {
    // The probes are independent, so they share one round of latency.
    // `GIT_OPTIONAL_LOCKS=0` (set by the runner) is what makes the index reads
    // safe to overlap.
    const [statusResult, numstatResult, remotesResult, headResult, gitDirResult] = await Promise.all([
      git.run(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], { cwd: repoRoot, signal }),
      git.run(['diff', '--numstat', '-z', '--find-renames', 'HEAD'], { cwd: repoRoot, signal }),
      git.run(['remote'], { cwd: repoRoot, signal }),
      git.run(['log', '-1', '--pretty=%H%x00%h%x00%s'], { cwd: repoRoot, signal }),
      // Where `.git` really is, so FETCH_HEAD can be found without assuming a
      // plain directory: a worktree's git directory lives somewhere else, and a
      // submodule's is inside the parent's.
      git.run(['rev-parse', '--absolute-git-dir'], { cwd: repoRoot, signal }),
    ])

    if (statusResult.exitCode !== 0) {
      throw classifyGitFailure({ ...statusResult, message: `git status failed: ${statusResult.stderr.trim()}` })
    }

    const { branch, files } = parseStatus(statusResult.stdout)
    const remotes =
      remotesResult.exitCode === 0
        ? remotesResult.stdout
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line !== '')
        : []

    let head = null
    if (headResult.exitCode === 0) {
      const [oid, short, ...rest] = headResult.stdout.replace(/\n$/, '').split('\0')
      if (typeof oid === 'string' && oid !== '') head = { oid, short, subject: rest.join('\0') }
    }

    // `git diff HEAD` cannot run in a repository with no commits, and every
    // untracked file is new anyway — the synthesized diffs carry the numbers.
    const stats = numstatResult.exitCode === 0 ? parseNumstat(numstatResult.stdout) : new Map()

    const untrackedPaths = files.filter((file) => file.untracked).map((file) => file.path)
    const untrackedDetails = await mapLimit(untrackedPaths, READ_CONCURRENCY, (path) =>
      readUntracked(repoRoot, path, config.maxFileBytes),
    )
    const untrackedByPath = new Map(untrackedPaths.map((path, index) => [path, untrackedDetails[index]]))

    const enriched = files.map((file) => {
      const fromGit = stats.get(file.path)
      const detail = untrackedByPath.get(file.path)
      const binary = fromGit?.binary === true || detail?.binary === true
      return {
        ...file,
        added: fromGit !== undefined ? fromGit.added : detail?.lines ?? 0,
        deleted: fromGit !== undefined ? fromGit.deleted : 0,
        binary,
        ...(file.untracked && detail?.oversized === true ? { oversized: true } : {}),
        ...(file.untracked ? { synthesized: true } : {}),
      }
    })

    // A rename done in a file manager is a delete plus an untracked file: git only
    // sees the two halves, because nothing told it they are the same file. GitHub
    // Desktop pairs them by content, and so does this: a deleted path and an
    // untracked path with identical (or nearly identical) content are one change,
    // and showing them as two rows would describe an edit to the user's work that
    // did not happen.
    const merged = await pairUntrackedRenames(git, repoRoot, enriched, config, signal)

    const counts = merged.reduce(
      (sum, file) => ({
        files: sum.files + 1,
        staged: sum.staged + (file.staged ? 1 : 0),
        partial: sum.partial + (file.partial ? 1 : 0),
        conflicted: sum.conflicted + (file.conflicted ? 1 : 0),
        additions: sum.additions + (file.added ?? 0),
        deletions: sum.deletions + (file.deleted ?? 0),
      }),
      { files: 0, staged: 0, partial: 0, conflicted: 0, additions: 0, deletions: 0 },
    )

    const primary = primaryActionFor(branch, remotes)

    // When the last fetch happened, asked of git rather than remembered by this
    // plugin: `git fetch` (and `git pull`) rewrites FETCH_HEAD every time, so a
    // fetch run in a terminal counts as well, and there is no state of ours to
    // lose or to disagree with the repository.
    const lastFetchAt = await fetchTimeOf(gitDirResult)

    // The branch menu's contents travel with the status rather than behind a
    // second action. The panel replaces its whole snapshot from one payload, so a
    // menu fetched separately could show a list that disagrees with the header it
    // sits under; and one more `git branch` in a read that already runs five
    // commands is cheaper than one more round trip per open. A repository with no
    // commits yet answers with an empty list, which is not an error.
    let branches = []
    try {
      branches = await listBranches(repoRoot, signal)
    } catch {
      // The list is a convenience: a repository whose refs are unreadable must
      // still show its changes, and the panel handles an empty menu fine.
      branches = []
    }

    // The remote branches with no local counterpart — the ones the menu offers as
    // "bring this one down". Filtered here rather than in the client because the
    // filter is the same rule the checkout uses to name the branch it creates,
    // and the two disagreeing is exactly what would produce a duplicate row.
    let remoteBranches = []
    try {
      remoteBranches = await listRemoteBranches(
        repoRoot,
        remotes,
        branches.map((row) => row.name),
        signal,
      )
    } catch {
      remoteBranches = []
    }

    return {
      repoRoot,
      repoName: basename(repoRoot),
      branch,
      branches,
      remoteBranches,
      head,
      remotes,
      files: merged,
      counts,
      primary,
      lastFetchAt,
      // The panel cannot read the host's config (a client bundle has no access to
      // it), so the rhythm it should fetch on travels with the status it is
      // already reading. Zero means "never, on your own".
      autoFetchMs,
      // ...and so does the script, so the panel can offer the button only when
      // there is a script to run.
      summaryScript: typeof config.summaryScript === 'string' ? config.summaryScript : '',
    }
  }

  /** The status entries for one repository, plus its branch info. */
  async function statusOf(repoRoot, signal) {
    const result = await git.run(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], {
      cwd: repoRoot,
      signal,
    })
    if (result.exitCode !== 0) {
      throw classifyGitFailure({ ...result, message: `git status failed: ${result.stderr.trim()}` })
    }
    return parseStatus(result.stdout)
  }

  /**
   * Commit exactly the ticked paths, leaving the user's index alone.
   *
   * This is GitHub Desktop's shape, and the reason the panel no longer needs to
   * write the real index: a temporary index is seeded from `HEAD`, the chosen
   * paths are added to *it*, and `git commit` runs against it through
   * `GIT_INDEX_FILE`. The real `.git/index` is never read for the commit and is
   * never rewritten by it, so whatever a terminal staged before the panel opened
   * is still staged afterwards. `git status` in that terminal therefore keeps
   * meaning the same thing it meant a moment ago.
   *
   * Two details are load-bearing:
   *
   *   - the temporary index lives inside the git directory, not in the OS temp
   *     directory. `git read-tree` writes it, and a cross-filesystem rename is
   *     not guaranteed to work; the git directory is also the one place an
   *     antivirus is least likely to hold a handle open.
   *   - `HEAD` may not exist in a repository with no commits yet, so the seed is
   *     `read-tree HEAD` when it does and `read-tree --empty` when it does not.
   *     An empty index plus `git add -A -- <paths>` produces exactly the commit
   *     the user asked for in either case.
   *
   * The message goes in over stdin (`-F -`) rather than as `-m`: a summary with
   * a quote, a newline or a leading dash is then just text, not an argument, and
   * a multi-line Description arrives as the commit body with no extra escaping.
   *
   * Both halves run `-c core.hooksPath=` style nothing: hooks are left to git's
   * own configuration, and `--no-verify` is deliberately NOT passed, because a
   * pre-commit hook is the user's rule and the panel has no business skipping it.
   *
   * @param {string} repoRoot
   * @param {{ summary: string, description?: string }} message
   * @param {readonly string[]} paths the ticked paths, in git's spelling
   * @param {AbortSignal} [signal]
   */
  async function commit(repoRoot, message, paths, signal) {
    const summary = String(message?.summary ?? '').trim()
    if (summary === '') throw new RepoError(ERROR_CODES.EMPTY_SUMMARY, 'Summary 不能为空。')
    const description = String(message?.description ?? '').trim()
    const text = description === '' ? `${summary}\n` : `${summary}\n\n${description}\n`

    const ticked = Array.isArray(paths) ? paths.filter((path) => typeof path === 'string' && path !== '') : []
    if (ticked.length === 0) throw new RepoError(ERROR_CODES.NOTHING_STAGED, '没有勾选任何改动：先在文件列表里勾上要提交的文件。')

    // A conflicted path must be refused, and it has to be refused *here* rather
    // than trusted from the panel's own exclusion rule.
    //
    // The reason is specific to this commit model: the temporary index is seeded
    // from HEAD, which has no unmerged entries, so `git add` on a conflicted path
    // there would happily stage the working-tree file — complete with its
    // `<<<<<<<` markers — and commit it. With the real index, git itself refuses
    // (`unmerged entries`); with a temporary one it cannot, because it never sees
    // the conflict. So the check is ours to make.
    const conflicted = await git.run(['diff', '--name-only', '--diff-filter=U', '-z'], { cwd: repoRoot, signal })
    if (conflicted.exitCode === 0) {
      const unmerged = new Set(conflicted.stdout.split('\0').filter((path) => path !== ''))
      const offending = ticked.filter((path) => unmerged.has(path))
      if (offending.length > 0) {
        throw new RepoError(
          ERROR_CODES.CONFLICT,
          `仓库里还有未解决的冲突（${offending.join('、')}），先解决它们再提交。`,
        )
      }
    }

    const gitDirResult = await git.run(['rev-parse', '--absolute-git-dir'], { cwd: repoRoot, signal })
    if (gitDirResult.exitCode !== 0) {
      throw classifyGitFailure({ ...gitDirResult, message: `git rev-parse --absolute-git-dir failed: ${gitDirResult.stderr.trim()}` })
    }
    const gitDir = gitDirResult.stdout.trim()
    if (gitDir === '') throw new RepoError(ERROR_CODES.GIT_FAILED, '找不到仓库的 git 目录。')

    // A name that cannot collide with a real index, and that a crashed run leaves
    // behind harmlessly: it is rewritten from scratch on every call.
    const temporary = join(gitDir, 'dsh-lite-git-index')
    // The environment rides on every call that must see the temporary index, and
    // is never set for the ones that must not (notably the status read after).
    const env = { GIT_INDEX_FILE: temporary }

    const cleanup = async () => {
      try {
        await rm(temporary, { force: true })
        await rm(`${temporary}.lock`, { force: true })
      } catch {
        // A leftover temporary index is inert; failing to delete it must not turn
        // a successful commit into an error.
      }
    }

    try {
      // Seed: the commit's parent tree, or nothing at all for the first commit.
      const seeded =
        (await git.run(['rev-parse', '--verify', 'HEAD'], { cwd: repoRoot, signal })).exitCode === 0
          ? await git.run(['read-tree', 'HEAD'], { cwd: repoRoot, signal, env })
          : await git.run(['read-tree', '--empty'], { cwd: repoRoot, signal, env })
      if (seeded.exitCode !== 0) {
        throw classifyGitFailure({ ...seeded, message: `git read-tree failed: ${seeded.stderr.trim()}` })
      }

      // `-A` so a ticked deletion is committed too: without it `git add` refuses
      // a path that no longer exists on disk.
      const added = await git.run(['add', '-A', '--', ...ticked.map(literal)], { cwd: repoRoot, signal, env })
      if (added.exitCode !== 0) {
        throw classifyGitFailure({ ...added, message: `git add failed: ${added.stderr.trim()}` })
      }

      // Refuse an empty commit rather than letting git print "nothing to commit"
      // and exit 1, which reads as a mysterious failure. `write-tree` on the
      // temporary index tells us what would be committed; comparing it with HEAD's
      // tree is the honest question.
      const written = await git.run(['write-tree'], { cwd: repoRoot, signal, env })
      if (written.exitCode === 0) {
        const headTree = await git.run(['rev-parse', 'HEAD^{tree}'], { cwd: repoRoot, signal })
        const tree = written.stdout.trim()
        if (headTree.exitCode === 0 && headTree.stdout.trim() === tree) {
          throw new RepoError(ERROR_CODES.NOTHING_STAGED, '勾选的文件相对 HEAD 没有任何改动，没什么可提交的。')
        }
      }

      const result = await git.run(['commit', '-F', '-'], { cwd: repoRoot, signal, stdin: text, env })
      if (result.exitCode !== 0) {
        throw classifyGitFailure({ ...result, message: `git commit failed: ${result.stderr.trim()}` })
      }
    } finally {
      await cleanup()
    }

    // Keep the real index honest about what just happened. A file that was staged
    // in a terminal now matches the new HEAD; leaving its old index entry behind
    // would show it as a staged change that no longer exists. `reset HEAD --` only
    // rewrites those entries to HEAD's version, so an unrelated staged change in
    // another path stays exactly as it was.
    const reset = await git.run(['reset', '-q', 'HEAD', '--', ...ticked.map(literal)], { cwd: repoRoot, signal })
    if (reset.exitCode !== 0) {
      // Not fatal: the commit landed, and the worst case is a stale index entry
      // that the next `git status` reports as a staged change. Reporting it as an
      // error would be a lie about the commit.
    }

    const head = await git.run(['log', '-1', '--pretty=%H%x00%h%x00%s'], { cwd: repoRoot, signal })
    if (head.exitCode !== 0) return { summary, oid: null, short: null, paths: ticked }
    const [oid, short, ...subject] = head.stdout.replace(/\n$/, '').split('\0')
    return { summary, oid: oid ?? null, short: short ?? null, subject: subject.join('\0'), paths: ticked }
  }

  /** The remote to push to: `origin` when it exists, else the first one. */
  function pickRemote(remotes) {
    if (remotes.length === 0) {
      throw new RepoError(ERROR_CODES.NO_REMOTE, '这个仓库没有配置远端（remote），没法 push 或 fetch。')
    }
    return remotes.includes('origin') ? 'origin' : remotes[0]
  }

  /**
   * Push the current branch, publishing it when it has no upstream yet.
   *
   * @param {string} repoRoot
   * @param {AbortSignal} [signal]
   */
  /**
   * Push the current branch, publishing it when it has no upstream yet.
   *
   * A fetch runs first. GitHub Desktop goes further — fetch, then pull, then push
   * — but a pull rewrites the working tree, and this panel's whole model is that
   * a tick is the real index: a merge commit appearing under the user between
   * their tick and their push would quietly invalidate what they selected. So the
   * fetch is followed by a check instead, and the push is refused with a sentence
   * when the branch has fallen behind.
   *
   * That refusal is the honest outcome, not a limitation: git never merges on
   * push, so a behind branch is rejected either way. What the fetch buys is that
   * the answer is known *before* the push attempt, and that the upstream tracking
   * ref the ahead/behind count is read from is current rather than however stale
   * it was when the panel opened.
   *
   * The fetch itself is best-effort: if it fails (offline, no credential) the
   * push still goes ahead, because the fetch's failure says nothing about whether
   * the push can work, and silently refusing to push would be worse.
   *
   * @param {string} repoRoot
   * @param {AbortSignal} [signal]
   */
  async function push(repoRoot, signal) {
    const remotesResult = await git.run(['remote'], { cwd: repoRoot, signal })
    const remotes =
      remotesResult.exitCode === 0
        ? remotesResult.stdout
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line !== '')
        : []
    const remote = pickRemote(remotes)

    let fetched = false
    const preFetch = await git.run(['fetch', '--prune', remote], { cwd: repoRoot, signal, maxBytes: 1024 * 1024 })
    if (preFetch.exitCode === 0) fetched = true

    // Re-read after the fetch: the branch's upstream and its ahead/behind counts
    // are exactly what the fetch may have changed.
    const { branch } = await statusOf(repoRoot, signal)

    // Only refuse when we *know* we are behind, which requires both an upstream
    // and a fetch that actually told us something. Without an upstream this is a
    // publish, and a failed fetch leaves the counts unknown — neither should be
    // turned into a refusal.
    if (fetched && branch.upstream !== null && branch.behind > 0) {
      const refusal = new RepoError(
        ERROR_CODES.PUSH_REJECTED,
        `远端有新提交（落后 ${branch.behind} 个），先 Pull 或 Rebase 再推。`,
      )
      // Carried on the error so the route can report "we did look" alongside the
      // refusal, rather than the caller having to guess whether a fetch happened.
      refusal.fetched = true
      throw refusal
    }

    const args =
      branch.upstream === null ? ['push', '--set-upstream', remote, 'HEAD'] : ['push', remote]
    const result = await git.run(args, { cwd: repoRoot, signal, maxBytes: 1024 * 1024 })
    if (result.exitCode !== 0) {
      throw classifyGitFailure({ ...result, message: `git push failed: ${result.stderr.trim()}` })
    }
    return { remote, published: branch.upstream === null, fetched, output: `${result.stdout}${result.stderr}`.trim() }
  }

  /**
   * Fetch, pruning remote-tracking branches the remote has deleted — the same
   * behaviour GitHub Desktop's Fetch has.
   *
   * @param {string} repoRoot
   * @param {AbortSignal} [signal]
   */
  async function fetch(repoRoot, signal) {
    const remotesResult = await git.run(['remote'], { cwd: repoRoot, signal })
    const remotes =
      remotesResult.exitCode === 0
        ? remotesResult.stdout
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line !== '')
        : []
    pickRemote(remotes)

    const result = await git.run(['fetch', '--prune'], { cwd: repoRoot, signal, maxBytes: 1024 * 1024 })
    if (result.exitCode !== 0) {
      throw classifyGitFailure({ ...result, message: `git fetch failed: ${result.stderr.trim()}` })
    }
    return { output: `${result.stdout}${result.stderr}`.trim() }
  }

  /**
   * Bring the upstream's commits into the current branch — fast-forward only.
   *
   * Why `--ff-only`, and why that is the feature rather than a limitation
   *
   * A merge changes a commit the user did not make, and this panel's whole model
   * is that the user's ticks describe the next commit: a merge commit appearing
   * under them between selecting files and pressing Commit would silently change
   * what they are looking at. GitHub Desktop merges; this does not, and says so in
   * a sentence with the two ways out (`E_PULL_DIVERGED`), which is honest in a way
   * that a merge performed behind a small button is not.
   *
   * What it therefore does, in the overwhelmingly common case: `git pull
   * --ff-only` moves the branch to the upstream and checks the files out, which is
   * exactly "the remote has moved on, catch up". When the two sides have diverged
   * git refuses before touching anything, which is the state the refusal reports.
   *
   * `--no-rebase` is passed explicitly even though `--ff-only` cannot rebase: a
   * user with `pull.rebase=true` in their config would otherwise get a rebase that
   * *rewrites their local commits*, which is the one thing worse than a merge
   * commit for a panel that promised not to rewrite history.
   *
   * @param {string} repoRoot
   * @param {AbortSignal} [signal]
   */
  async function pull(repoRoot, signal) {
    const before = await statusOf(repoRoot, signal)
    if (before.branch.upstream === null) {
      throw new RepoError(
        ERROR_CODES.NO_UPSTREAM,
        '这个分支还没有上游，没有可以拉取的东西。第一次推送之后就会有。',
      )
    }

    const result = await git.run(['pull', '--ff-only', '--no-rebase'], {
      cwd: repoRoot,
      signal,
      maxBytes: 1024 * 1024,
    })
    if (result.exitCode !== 0) throw classifyGitFailure({ ...result, message: `git pull failed: ${result.stderr.trim()}` })

    // Read afterwards, because the answer is what the user is about to see: the
    // branch is now level with its upstream, and reusing `ahead`/`behind` from the
    // pre-pull read would be describing a state that no longer exists.
    const after = await statusOf(repoRoot, signal)

    // How many files the fast-forward actually brought in, asked as a diff between
    // the two commits rather than parsed out of git's chatty pull summary (which
    // says "12 files changed" and then lists a truncated subset).
    let changed = 0
    if (typeof before.branch.oid === 'string' && before.branch.oid !== '' && after.branch.oid !== before.branch.oid) {
      const moved = await git.run(['diff', '--name-only', '-z', before.branch.oid, after.branch.oid], {
        cwd: repoRoot,
        signal,
      })
      if (moved.exitCode === 0) changed = parseNameOnly(moved.stdout).length
    }

    const text = `${result.stdout}${result.stderr}`.trim()
    return {
      upstream: before.branch.upstream,
      /** How many commits arrived: what the pre-pull read knew it was behind by. */
      behind: before.branch.behind,
      /** How many files those commits touched. */
      changed,
      output: text,
      branch: after.branch,
    }
  }

  /**
   * The local branches, current one first and the rest alphabetical.
   *
   * @param {string} repoRoot
   * @param {AbortSignal} [signal]
   */
  async function listBranches(repoRoot, signal) {
    const result = await git.run(['branch', `--format=${BRANCH_FORMAT}`], { cwd: repoRoot, signal })
    if (result.exitCode !== 0) {
      throw classifyGitFailure({ ...result, message: `git branch failed: ${result.stderr.trim()}` })
    }
    const branches = result.stdout
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line !== '')
      .map(parseBranchLine)
      .filter((row) => row !== undefined)
    // Current first, then by name: the menu opens under a header that already
    // names the current branch, so pinning it is what makes the list scannable
    // rather than leaving the eye to hunt for the tick.
    branches.sort((left, right) => {
      if (left.current !== right.current) return left.current ? -1 : 1
      return left.name.localeCompare(right.name)
    })
    return branches
  }

  /**
   * The remote-tracking branches that have no local counterpart — the ones a press
   * can actually do something with.
   *
   * This is the "pull a branch down" feature, and the filter is the whole of it:
   * a remote branch whose name is already a local branch is not offered, because
   * the useful action there is switching to the *local* one (which may be ahead,
   * behind, or diverged from the remote), not creating a second branch with the
   * same name — which git would refuse anyway. So the menu never has to explain a
   * duplicate, and the press always means "create the local branch, track this,
   * switch to it".
   *
   * `refs/remotes` is read with `for-each-ref` rather than `git branch -r` for the
   * `%(symref)` field alone: `origin/HEAD` is a symbolic ref that both commands
   * list under the short name `origin`, and it is not a branch. See `REMOTE_FORMAT`.
   *
   * @param {string} repoRoot
   * @param {readonly string[]} remotes configured remote names
   * @param {readonly string[]} [locals] local branch names, to exclude
   * @param {AbortSignal} [signal]
   */
  async function listRemoteBranches(repoRoot, remotes, locals, signal) {
    if (remotes.length === 0) return []
    const result = await git.run(
      ['for-each-ref', `--format=${REMOTE_FORMAT}`, 'refs/remotes'],
      { cwd: repoRoot, signal },
    )
    if (result.exitCode !== 0) {
      throw classifyGitFailure({ ...result, message: `git for-each-ref failed: ${result.stderr.trim()}` })
    }

    // Longest first, so `team/fork` wins over a hypothetical `team` remote for the
    // same ref — a slashed remote name must not be read as a branch name.
    const ordered = [...remotes].sort((left, right) => right.length - left.length)
    const taken = new Set(locals ?? [])
    const seen = new Set()

    const branches = []
    for (const line of result.stdout.split('\n')) {
      if (line.trim() === '') continue
      const row = parseRemoteBranchLine(line.trimEnd(), ordered)
      if (row === undefined) continue
      if (taken.has(row.name)) continue
      // Two remotes can both have `main`: the menu shows both, keyed by the full
      // ref, so neither is hidden behind the other.
      if (seen.has(row.ref)) continue
      seen.add(row.ref)
      branches.push(row)
    }

    branches.sort((left, right) => left.ref.localeCompare(right.ref))
    return branches
  }

  /**
   * Switch to a local branch, create one from the current HEAD, or bring one down
   * from a remote and switch to it.
   *
   * `git switch`, not `git checkout`: `checkout` takes a pathspec as well, so a
   * branch whose name also names a file is ambiguous — git resolves it in favour
   * of the branch and warns, which is the kind of near-miss that becomes a bug
   * report. `switch` only ever means "change branch".
   *
   * Three shapes, one command family:
   *
   *   - `{ name }`                 — switch to an existing local branch;
   *   - `{ name, create: true }`   — cut a new branch from the current HEAD;
   *   - `{ name, remoteRef }`      — create the local branch *tracking* that
   *                                  remote-tracking ref, then switch to it.
   *
   * `remoteRef` is spelled `origin/feature/x`, which is what `--track` takes and
   * the only spelling that cannot be confused with a local branch: it is a full
   * remote-tracking ref, not a bare name. The local branch is created under the
   * branch part alone (`feature/x`), which is what makes the resulting menu free
   * of a duplicate — and it is why `listRemoteBranches` filters by that same name.
   *
   * Uncommitted work is git's call, not ours: a switch that would overwrite a
   * dirty file is refused by git before anything moves, and that refusal is
   * classified into the sentence that fits (`E_CONFLICT` via "would be
   * overwritten by checkout"), so the panel never needs to predict it.
   *
   * @param {string} repoRoot
   * @param {{ name: string, create?: boolean, remoteRef?: string }} request
   * @param {AbortSignal} [signal]
   */
  async function checkout(repoRoot, request, signal) {
    const name = typeof request?.name === 'string' ? request.name.trim() : ''
    const remoteRef = typeof request?.remoteRef === 'string' ? request.remoteRef.trim() : ''
    const problem = branchNameProblem(name)
    if (problem !== undefined) throw new RepoError(ERROR_CODES.BAD_BRANCH, problem)

    // The remote-tracking spelling is validated as a ref rather than as a branch
    // name: `origin/feature/x` contains a slash, which a branch name may, but it
    // must still name a real remote-tracking ref, and git is the judge of that.
    // A `remoteRef` that is not one is a bad request, not a git failure, because
    // it can only come from a client that made it up.
    if (remoteRef !== '' && !/^[^\s~^:?*[\\]+$/.test(remoteRef)) {
      throw new RepoError(ERROR_CODES.BAD_REQUEST, `不是合法的远端分支：${remoteRef}`)
    }

    let args
    if (remoteRef !== '') {
      args = ['switch', '-c', name, '--track', remoteRef]
    } else if (request?.create === true) {
      args = ['switch', '-c', name]
    } else {
      args = ['switch', name]
    }

    const result = await git.run(args, { cwd: repoRoot, signal, maxBytes: 1024 * 1024 })
    if (result.exitCode !== 0) {
      const text = `${result.stderr}\n${result.stdout}`
      // A remote ref that no longer exists is the ordinary staleness of a menu
      // that was read a moment ago — someone deleted the branch, or a `fetch
      // --prune` already dropped the tracking ref. It is not an internal failure,
      // and the fix is to refresh, so it says so.
      if (/invalid reference|not a commit and a branch cannot be used|no such remote ref/i.test(text)) {
        throw new RepoError(ERROR_CODES.BAD_REQUEST, `远端已经没有这个分支了：${remoteRef !== '' ? remoteRef : name}，刷新一下再试。`)
      }
      // "already exists" is the one failure that is about the *name* rather than
      // about the repository, and it is the one a user can fix by typing another.
      if (/already exists|is not a valid branch name/i.test(text)) {
        throw new RepoError(ERROR_CODES.BAD_BRANCH, `这个分支名不能用或已经存在：${name}`)
      }
      if (/would be overwritten by checkout|please commit your changes|stash them/i.test(text)) {
        throw new RepoError(
          ERROR_CODES.CONFLICT,
          '有未提交的改动会被这次切换覆盖，先提交或舍弃它们再切分支。',
        )
      }
      throw classifyGitFailure({ ...result, message: `git switch failed: ${result.stderr.trim()}` })
    }

    const after = await statusOf(repoRoot, signal)
    return {
      name,
      created: request?.create === true || remoteRef !== '',
      /** Present only for the "brought down from a remote" shape. */
      tracked: remoteRef === '' ? null : remoteRef,
      branch: after.branch,
    }
  }

  /**
   * One path's unified diff against HEAD, for the preview tab.
   *
   * @param {string} repoRoot
   * @param {string} path
   * @param {AbortSignal} [signal]
   * @param {{ ignoreWhitespace?: boolean }} [options] `-w`, for "hide whitespace
   *   changes": git decides what still counts as a change, and the panel renders
   *   whatever comes back. Doing it here rather than in the client is the point —
   *   the client has the text, not the two file versions, so it could only guess.
   */
  async function fileDiff(repoRoot, path, signal, options = {}) {
    const scoped = await git.run(
      ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--', literal(path)],
      { cwd: repoRoot, signal },
    )
    if (scoped.exitCode !== 0) {
      throw classifyGitFailure({ ...scoped, message: `git status failed: ${scoped.stderr.trim()}` })
    }
    const { files } = parseStatus(scoped.stdout)
    const entry = files[0]

    if (entry === undefined) {
      return { path, kind: 'clean', text: '', truncated: false, added: 0, deleted: 0, binary: false }
    }
    if (entry.conflicted) {
      throw new RepoError(ERROR_CODES.CONFLICT, '这个文件有未解决的冲突，diff 不能作为一次更改来看。')
    }

    if (entry.untracked) {
      const detail = await readUntracked(repoRoot, path, config.maxFileBytes)
      const text = synthesizeNewFileDiff({
        path,
        content: detail.content,
        binary: detail.binary,
        mode: detail.mode,
      })
      const limited = limitDiff(text, config.maxDiffBytes)
      return {
        path,
        kind: FILE_STATUS.UNTRACKED,
        text: limited.text,
        truncated: limited.truncated,
        added: detail.lines,
        deleted: 0,
        binary: detail.binary,
      }
    }

    const args = [
      'diff',
      '--no-color',
      '--find-renames',
      ...(options.ignoreWhitespace === true ? ['-w'] : []),
      'HEAD',
      '--',
      ...entryPaths(entry).map(literal),
    ]
    const result = await git.run(args, { cwd: repoRoot, signal, maxBytes: config.maxDiffBytes + 64 * 1024 })
    if (result.exitCode !== 0) {
      throw classifyGitFailure({ ...result, message: `git diff failed: ${result.stderr.trim()}` })
    }
    const limited = limitDiff(result.stdout, config.maxDiffBytes)
    const totals = diffTotals(limited.text)
    return {
      path,
      kind: entry.kind,
      origPath: entry.origPath,
      text: limited.text,
      truncated: limited.truncated || result.truncated,
      added: totals.added,
      deleted: totals.deleted,
      binary: /^Binary files /m.test(result.stdout),
    }
  }

  /**
   * Unchanged lines of "both sides" of a file, by line range — for expanding the
   * context around a hunk.
   *
   * The gap between two hunks is, by definition, identical in the old and new
   * versions: if it were not, git would have put a hunk there. So one text is
   * enough for both gutters, and the host does not need to send two.
   *
   * The range is 1-based and **inclusive**, in *old-file* line numbers, and the
   * caller is expected to have clamped it to `[1, oldLineCount]` — the diff it is
   * expanding already carries that count in its hunk headers. Clamping again here
   * is cheap and means a stale client cannot ask for line 400 of a 30-line file
   * and get an empty answer by accident.
   *
   * @param {string} repoRoot
   * @param {string} path
   * @param {{ from: number, to: number }} range 1-based, inclusive
   * @param {AbortSignal} [signal]
   * @param {{ ignoreWhitespace?: boolean }} [options] must match the diff this is
   *   expanding, or the lines would not line up with the hunks around them
   * @returns {Promise<{ path: string, from: number, to: number, lines: string[] }>}
   */
  async function fileContext(repoRoot, path, range, signal, options = {}) {
    const from = Number.isInteger(range?.from) ? range.from : 1
    const to = Number.isInteger(range?.to) ? range.to : from
    if (from < 1 || to < from) {
      throw new RepoError(ERROR_CODES.BAD_REQUEST, '要展开的行区间不合法。')
    }

    // The whole file as HEAD has it: the lines being expanded are unchanged, so
    // HEAD's version is the version on both sides.
    const result = await git.run(['show', `HEAD:${path}`], {
      cwd: repoRoot,
      signal,
      maxBytes: config.maxFileBytes + 64 * 1024,
    })
    if (result.exitCode !== 0) {
      // A file that HEAD does not have (a new file) has no unchanged lines to
      // expand into; an empty answer is the honest one rather than an error the
      // user cannot act on.
      return { path, from, to: from - 1, lines: [] }
    }

    const all = result.stdout.split('\n')
    // A trailing newline produces one empty last element, which is not a line.
    if (all.length > 0 && all[all.length - 1] === '') all.pop()
    const lines = all.slice(from - 1, Math.min(to, all.length))
    return { path, from, to: from - 1 + lines.length, lines }
  }

  /**
   * Discard changes: archive the diff, then restore the files.
   *
   * @param {object} input
   * @param {string} input.repoRoot
   * @param {string} [input.workspacePath]
   * @param {string} [input.sessionId]
   * @param {readonly string[] | null} input.paths `null` means every changed file
   * @param {boolean} input.hardDelete skip the archive entirely
   * @param {(entry: object, diffText: string) => Promise<object>} input.archive
   * @param {AbortSignal} [input.signal]
   */
  async function discard(input) {
    const { repoRoot, paths, hardDelete, archive, signal } = input
    const status = await statusOf(repoRoot, signal)

    // A rename made outside git is two raw records; the list the user pressed on
    // was the *paired* one. So the pairing has to be applied here too, or naming
    // "moved third.txt" would match only the untracked half and leave `third.txt`
    // deleted — the tree would come back with the new name gone and the old one
    // still missing. Matching is done on the paired list, then expanded back to
    // the raw paths git needs.
    const paired = await pairUntrackedRenames(git, repoRoot, status.files, config, signal)
    const matched =
      paths === null
        ? paired
        : paired.filter((file) => paths.includes(file.path) || (file.origPath !== undefined && paths.includes(file.origPath)))
    const wanted = new Set(matched.flatMap(entryPaths))
    const chosen = status.files.filter((file) => wanted.has(file.path))

    if (chosen.length === 0) {
      throw new RepoError(ERROR_CODES.BAD_REQUEST, '没有匹配到任何要舍弃的更改（工作区可能已经干净了）。')
    }

    const conflicted = chosen.filter((file) => file.conflicted)
    if (conflicted.length > 0) {
      throw new RepoError(
        ERROR_CODES.CONFLICT,
        `有 ${conflicted.length} 个文件处于冲突状态，舍弃更改不能处理它们，请先解决冲突。`,
      )
    }

    const tracked = chosen.filter((file) => !file.untracked)
    const untracked = chosen.filter((file) => file.untracked)

    // ---- 1. Build the archive, before anything is destroyed. ----------------

    const trackedPathspec = tracked.flatMap(entryPaths).map(literal)

    // The blob and the per-file numbers come from two calls, not N: one diff for
    // the archive body, one numstat for the table the trash list shows. Asking
    // git once per file would be N process spawns on Windows for a table it can
    // already compute in one.
    let trackedDiff = ''
    let trackedStats = new Map()
    if (tracked.length > 0) {
      const [diffResult, numstatResult] = await Promise.all([
        git.run(['diff', '--no-color', '--find-renames', 'HEAD', '--', ...trackedPathspec], {
          cwd: repoRoot,
          signal,
          maxBytes: config.maxDiffBytes + 64 * 1024,
        }),
        git.run(['diff', '--numstat', '-z', '--find-renames', 'HEAD', '--', ...trackedPathspec], {
          cwd: repoRoot,
          signal,
          maxBytes: 1024 * 1024,
        }),
      ])
      if (diffResult.exitCode !== 0) {
        throw classifyGitFailure({ ...diffResult, message: `git diff failed: ${diffResult.stderr.trim()}` })
      }
      trackedDiff = diffResult.stdout
      if (numstatResult.exitCode === 0) trackedStats = parseNumstat(numstatResult.stdout)
    }

    // Untracked files are invisible to `git diff HEAD` but discarding one
    // deletes it, so their content is captured here or lost.
    const untrackedPaths = untracked.map((file) => file.path)
    const details = await mapLimit(untrackedPaths, READ_CONCURRENCY, (path) =>
      readUntracked(repoRoot, path, config.maxFileBytes),
    )
    const detailByPath = new Map(untrackedPaths.map((path, index) => [path, details[index]]))

    const parts = []
    if (trackedDiff !== '') parts.push({ path: '', text: trackedDiff })
    for (const file of untracked) {
      const detail = detailByPath.get(file.path)
      parts.push({
        path: file.path,
        text: synthesizeNewFileDiff({
          path: file.path,
          content: detail?.content ?? '',
          binary: detail?.binary === true,
          mode: detail?.mode ?? '100644',
        }),
      })
    }

    const assembled = joinDiffParts(parts)
    const limited = limitDiff(assembled, config.maxDiffBytes)

    // ---- 2. Record it (unless the user asked for it to be gone for good). --

    let entry = null
    if (!hardDelete) {
      const head = await git.run(['log', '-1', '--pretty=%H%x00%h%x00%s'], { cwd: repoRoot, signal })
      let base = null
      if (head.exitCode === 0) {
        const [oid, short, ...subject] = head.stdout.replace(/\n$/, '').split('\0')
        if (typeof oid === 'string' && oid !== '') base = { oid, short, subject: subject.join('\0') }
      }

      const files = chosen.map((file) => {
        if (file.untracked) {
          const detail = detailByPath.get(file.path)
          return {
            path: file.path,
            kind: file.kind,
            added: detail?.lines ?? 0,
            deleted: 0,
            binary: detail?.binary === true,
            synthesized: true,
            ...(detail?.oversized === true ? { oversized: true } : {}),
          }
        }
        const fromGit = trackedStats.get(file.path)
        return {
          path: file.path,
          ...(file.origPath === undefined ? {} : { origPath: file.origPath }),
          kind: file.kind,
          added: fromGit?.added ?? 0,
          deleted: fromGit?.deleted ?? 0,
          binary: fromGit?.binary === true,
        }
      })

      entry = await archive(
        {
          repoRoot,
          repoName: basename(repoRoot),
          workspacePath: input.workspacePath ?? null,
          sessionId: input.sessionId ?? null,
          scope: paths === null ? DISCARD_SCOPE.ALL : DISCARD_SCOPE.FILE,
          branch: { head: status.branch.head, detached: status.branch.detached },
          base,
          files,
          bytes: Buffer.byteLength(limited.text, 'utf8'),
          truncated: limited.truncated,
          droppedLines: limited.droppedLines,
        },
        limited.text,
      )
    }

    // ---- 3. Restore. -------------------------------------------------------

    if (tracked.length > 0) {
      const pathspec = tracked.flatMap(entryPaths).map(literal)
      const result = await git.run(['restore', '--source=HEAD', '--staged', '--worktree', '--', ...pathspec], {
        cwd: repoRoot,
        signal,
      })
      if (result.exitCode !== 0) {
        throw classifyGitFailure({ ...result, message: `git restore failed: ${result.stderr.trim()}` })
      }
    }

    // Untracked paths are not in HEAD, so `git restore` cannot reach them: a
    // mixed pathspec makes the whole command fail (verified), which is why they
    // are handled here instead of in one call.
    const deleted = []
    for (const file of untracked) {
      try {
        await rm(absoluteIn(repoRoot, file.path), { force: true })
        deleted.push(file.path)
      } catch (error) {
        throw new RepoError(ERROR_CODES.INTERNAL, `删除未跟踪文件失败：${file.path}（${String(error?.message ?? error)}）`)
      }
    }
    await pruneEmptyDirectories(repoRoot, untracked.map((file) => file.path))

    return {
      scope: paths === null ? DISCARD_SCOPE.ALL : DISCARD_SCOPE.FILE,
      hardDelete: hardDelete === true,
      restored: tracked.map((file) => file.path),
      deleted,
      trashed: entry,
    }
  }

  /**
   * Remove directories the discard just emptied, walking up to — but never
   * including — the repository root.
   */
  async function pruneEmptyDirectories(repoRoot, paths) {
    const root = resolve(repoRoot)
    const candidates = new Set()
    for (const path of paths) {
      let parent = resolve(root, path)
      for (;;) {
        parent = resolve(parent, '..')
        if (parent === root || !parent.startsWith(root)) break
        candidates.add(parent)
      }
    }
    const deepestFirst = [...candidates].sort((left, right) => right.length - left.length)
    for (const directory of deepestFirst) {
      try {
        const remaining = await readdir(directory)
        if (remaining.length === 0) await rm(directory, { force: true })
      } catch {
        // A directory that is gone, or not empty, or not ours to remove: all fine.
      }
    }
  }

  /**
   * Candidate repositories for the picker: the workspace root first, then
   * repositories anywhere beneath it, breadth-first and depth-capped.
   *
   * @param {string} workspacePath
   * @param {AbortSignal} [signal]
   * @param {{ descendRoot?: boolean }} [options] when the workspace itself is a
   *   repository, `descendRoot` also looks for repositories inside it, so a
   *   workspace-level binding can be changed to one of its sub-repositories.
   *   Nested repositories below the root are never descended into.
   */
  async function scanRepos(workspacePath, signal, options = {}) {
    const root = resolve(workspacePath)
    const depth = Number.isFinite(config.scanDepth) && config.scanDepth > 0 ? config.scanDepth : 3
    const descendRoot = options?.descendRoot === true
    const found = []
    const queue = [{ path: root, depth: 0 }]
    let visited = 0

    // The root itself may or may not be a repository; either way it is offered,
    // because "the workspace is a repository" is the common case and a wasted
    // probe costs one process.
    while (queue.length > 0 && visited < SCAN_VISIT_LIMIT) {
      const current = queue.shift()
      visited += 1
      let isRepo = false
      try {
        isRepo =
          (await stat(join(current.path, '.git')).then(
            () => true,
            () => false,
          )) === true
      } catch {
        isRepo = false
      }
      if (isRepo) {
        found.push({
          path: current.path,
          name: basename(current.path),
          isWorkspaceRoot: current.depth === 0,
        })
        // Nested repositories inside a repository are almost always vendored
        // checkouts; do not descend. The workspace root itself is the one
        // exception when a caller asks for its sub-repositories: it may hold
        // several real projects, and rebinding needs to be able to list them.
        if (current.depth > 0 || !descendRoot) continue
      }
      if (current.depth >= depth) continue
      let entries
      try {
        entries = await readdir(current.path, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        if (entry.name.startsWith('.')) continue
        if (SKIP_DIRECTORIES.has(entry.name)) continue
        queue.push({ path: join(current.path, entry.name), depth: current.depth + 1 })
      }
    }

    return { scanned: visited, truncated: queue.length > 0, repos: found }
  }

  /**
   * Whether one archived discard could be put back right now.
   *
   * The rule the panel promises, in one line: *the archive was taken against a
   * base, and restoring is offered only while that base is still what is on
   * disk.* Two things can make it untrue, and both have to be checked:
   *
   *   - **HEAD moved and took the file with it.** The archived diff was cut
   *     against `base.oid`; if the file has changed since, its context lines no
   *     longer match and `git apply` would fail (or, worse, apply in the wrong
   *     place). Comparing the recorded oid with the current HEAD catches the
   *     commit-level drift.
   *   - **The file was edited after the discard, without a commit.** HEAD is
   *     unchanged, so the oid still matches, but the working tree is not what the
   *     discard left. `git diff --quiet HEAD -- <paths>` is what catches that,
   *     and it is the check that actually protects the user's newer work.
   *
   * An archive whose diff is unusable — truncated on the way in, or a binary file
   * whose diff is only the words "Binary files differ" — is refused for that
   * reason instead, because applying it would restore something incomplete.
   *
   * @param {string} repoRoot
   * @param {object} entry the trash entry
   * @param {string | undefined} diffText the archived diff
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ ok: boolean, reason?: string }>}
   */
  async function canRestore(repoRoot, entry, diffText, signal) {
    // An entry recorded against a different repository cannot be restored into
    // this one: the paths mean something else there.
    if (typeof entry?.repoRoot === 'string' && entry.repoRoot !== '' && resolve(entry.repoRoot) !== resolve(repoRoot)) {
      return { ok: false, reason: 'other-repo' }
    }

    if (typeof diffText !== 'string' || diffText.trim() === '') return { ok: false, reason: 'no-diff' }
    // A diff we cut short cannot be replayed: the tail of the change is not in it.
    if (entry?.truncated === true) return { ok: false, reason: 'truncated' }
    if (/^Binary files .* differ$/m.test(diffText)) return { ok: false, reason: 'binary' }

    const paths = (Array.isArray(entry?.files) ? entry.files : []).flatMap(entryPaths).map(literal)
    if (paths.length === 0) return { ok: false, reason: 'no-diff' }

    // Commit-level drift: the base the diff was cut against is no longer HEAD.
    const baseOid = typeof entry?.base?.oid === 'string' && entry.base.oid !== '' ? entry.base.oid : null
    if (baseOid !== null) {
      const head = await git.run(['rev-parse', 'HEAD'], { cwd: repoRoot, signal })
      const current = head.exitCode === 0 ? head.stdout.trim() : ''
      if (current !== '' && current !== baseOid) return { ok: false, reason: 'moved' }
    }

    // Working-tree drift: nothing was committed, but the file was touched after
    // the discard, so putting the old change back would overwrite the newer one.
    const untouched = await git.run(['diff', '--quiet', 'HEAD', '--', ...paths], { cwd: repoRoot, signal })
    if (untouched.exitCode === 0) return { ok: true }
    if (untouched.exitCode === 1) return { ok: false, reason: 'changed' }
    return { ok: false, reason: 'unknown' }
  }

  /**
   * Put one archived discard back into the working tree.
   *
   * The archive is a diff, and a diff is what goes back: `git apply` replays it
   * against the working tree, which reproduces the exact bytes the user discarded
   * — including a new file that the discard deleted, because that case is
   * archived as a proper new-file diff.
   *
   * Nothing is written unless `canRestore` says the tree is still where the
   * archive was cut; that function is the single source of truth for both the
   * button's enabled state and this call, so a button that renders as available
   * cannot turn into a refusal, and a refused one cannot half-apply.
   *
   * **Nothing is staged.** Ticks are the panel's own choice now, and every
   * changed file — including one this replay just produced — starts ticked, so
   * there is no need to write the user's index to make the list read correctly.
   * Skipping it also means a restore cannot disturb whatever a terminal had
   * staged in the same repository.
   *
   * @param {string} repoRoot
   * @param {object} entry the trash entry
   * @param {string | undefined} diffText the archived diff
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ restored: string[] }>}
   */
  async function restore(repoRoot, entry, diffText, signal) {
    const eligibility = await canRestore(repoRoot, entry, diffText, signal)
    if (!eligibility.ok) {
      const message =
        eligibility.reason === 'changed'
          ? '这些文件在舍弃之后又被改过了，恢复会盖掉后来的改动。要恢复请先提交或再舍弃一次。'
          : eligibility.reason === 'moved'
            ? '这条记录基于的提交已经不是当前 HEAD 了，先把它应用到一个对得上的版本上。'
            : eligibility.reason === 'other-repo'
              ? '这条记录属于另一个仓库，不能恢复到当前仓库。'
              : eligibility.reason === 'truncated'
                ? '这条记录的 diff 在归档时被截断了，恢复出来会缺内容。'
                : eligibility.reason === 'binary'
                  ? '这是二进制文件的改动，diff 里没有内容，无法重放。'
                  : '这条记录里没有可应用的 diff。'
      throw new RepoError(ERROR_CODES.TRASH_NOT_RESTORABLE, message)
    }

    // `--whitespace=nowarn` keeps a harmless trailing-space difference from
    // turning a correct replay into a refusal on a repository with strict
    // settings; `--recount` tolerates a hunk header whose counts drifted, which is
    // what a diff that was stored and reloaded can legitimately have.
    const applied = await git.run(['apply', '--whitespace=nowarn', '--recount', '-'], {
      cwd: repoRoot,
      signal,
      stdin: diffText,
      maxBytes: 1024 * 1024,
    })
    if (applied.exitCode !== 0) {
      throw classifyGitFailure({ ...applied, message: `git apply failed: ${applied.stderr.trim()}` })
    }

    const restored = (Array.isArray(entry?.files) ? entry.files : []).map((file) => file.path)

    // Nothing is staged here any more.
    //
    // It used to be: the panel's tick was the index, so a restored file had to be
    // `git add`ed for the list to come back with it ticked. Ticks are now the
    // panel's own choice and every changed file starts ticked, so a restored file
    // is ticked for the same reason any other change is — without this function
    // touching the index the user shares with their terminal.
    return { restored }
  }

  /**
   * Run the user's Summary script and report what it printed.
   *
   * The script is text from the settings page, run with the repository root as
   * its working directory, so `grep -m1 '^## ' CHANGELOG.md | sed 's/^## //'` is
   * a valid script. It is handed nothing on stdin: the inputs worth naming in a
   * commit are files in the tree, and a script that wants the diff can ask git
   * for it itself.
   *
   * A non-zero exit is reported rather than thrown — a script that finds nothing
   * is an ordinary outcome, and the panel shows its stderr beside the button.
   *
   * @param {string} repoRoot
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ ran: boolean, exitCode?: number, stdout?: string, stderr?: string }>}
   */
  async function runScript(repoRoot, signal, scriptText) {
    // The caller passes the script: the panel edits it in place, so the stored
    // preference wins over the config default. `config.summaryScript` stays as the
    // fallback for a caller that has nothing better to offer.
    const source = typeof scriptText === 'string' ? scriptText : config.summaryScript
    const script = typeof source === 'string' ? source.trim() : ''
    if (script === '') return { ran: false }

    const shell = await scriptPrefix(git, signal)
    // Git for Windows' `sh` is a MinGW program whose tools (`grep`, `sed`, `awk`)
    // live in its own `usr/bin`, which git does *not* add to PATH — so a script
    // that uses them finds nothing unless that directory is put back. This is
    // what git's own `git-bash` wrapper does, and it is the difference between a
    // script that works and one that reports "grep: command not found".
    const env =
      process.platform === 'win32' && shell.length > 0 && shell[0].includes('usr')
        ? { PATH: `${dirname(shell[0])}${process.env.PATH === undefined ? '' : `;${process.env.PATH}`}` }
        : {}

    const result = await git.runAny([...shell, script], { cwd: repoRoot, signal, env })

    return {
      ran: true,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    }
  }

  return {
    readStatus,
    statusOf,
    commit,
    push,
    fetch,
    pull,
    listBranches,
    listRemoteBranches,
    checkout,
    fileDiff,
    fileContext,
    discard,
    restore,
    canRestore,
    scanRepos,
    runScript,
  }
}
