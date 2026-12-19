/**
 * dsh-lite-git — wire contract, shared by the two halves.
 *
 * The browser half is a hand-written classic-script bundle and therefore cannot
 * `import` this module; it repeats these literals verbatim. `test/check.mjs`
 * asserts the repetition rather than trusting it — a drifted route or action
 * name fails silently at runtime (the client would `fetch` a path nobody
 * serves), which is exactly the failure this file exists to prevent.
 *
 * @module dsh-lite-git/shared
 */

/** Package name; also the client module-loader id and the settings namespace. */
export const PLUGIN_ID = 'dsh-lite-git'

/** The single exact Fetch route both halves speak over. */
export const RPC_ROUTE = '/api/dsh-lite-git/rpc'

/** Every RPC action. The client sends `{ action, ...payload }`. */
export const ACTIONS = {
  /** Repository identity + working-tree status + branch/ahead-behind. */
  STATUS: 'status',
  /** Persist (or clear) this workspace's bound repository. */
  BIND: 'bind',
  /**
   * Choose how repositories are bound for this workspace: one binding for the
   * whole workspace (`workspace`, the default) or one per conversation
   * (`session`). The choice is remembered per workspace; switching to
   * `session` clears that workspace's repository binding.
   */
  SET_MODE: 'setMode',
  /** Candidate repositories under the workspace, for the picker. */
  REPOS: 'repos',
  /**
   * Commit the given paths.
   *
   * `paths` is the ticked set and is required. The host builds a temporary index
   * from HEAD plus those paths and commits from it, so the user's real index is
   * neither read nor rewritten — GitHub Desktop's model, where a tick is a choice
   * about the next commit rather than a `git add`.
   */
  COMMIT: 'commit',
  /** Commit the ticked paths, then push. */
  COMMIT_PUSH: 'commitAndPush',
  /** Push the current branch. */
  PUSH: 'push',
  /** Fetch from the upstream's remote. */
  FETCH: 'fetch',
  /**
   * Bring the upstream's commits into the current branch.
   *
   * The one thing Fetch cannot do, and the reason the context button has a third
   * verb: a fetch moves `origin/main` and changes nothing in the working tree, so
   * a panel that only fetched left the user to finish the job in a terminal.
   */
  PULL: 'pull',
  /**
   * Switch to a local branch, optionally creating it from the current HEAD.
   *
   * The branch list itself is not a separate action: it rides along with every
   * status payload, because the panel replaces its whole snapshot from one
   * payload and a menu that had to be fetched separately could disagree with the
   * header it sits under.
   *
   * `create` is the whole "new branch" feature: the branch is cut from whatever
   * is checked out now, which is the only base a panel this size can offer
   * without inventing a commit picker.
   */
  CHECKOUT: 'checkout',
  /** Discard changes: archive the diff, then restore. `paths: null` means all. */
  DISCARD: 'discard',
  /** One file's unified diff against HEAD, for the preview tab. */
  FILE_DIFF: 'fileDiff',
  /**
   * The unchanged lines a diff left out, for "expand the context" in the tab.
   *
   * A range of the file that is identical on both sides — which is what a gap
   * between hunks is — so one text covers both gutters. Asking for the *ranges*
   * rather than widening the whole diff with `-U<n>` is what lets one hunk be
   * expanded while the others stay folded, which is how GitHub Desktop behaves.
   */
  FILE_CONTEXT: 'fileContext',
  /** Archived trash entries for the bound repository. */
  TRASH_LIST: 'trashList',
  /** One archived entry's diff text. */
  TRASH_DIFF: 'trashDiff',
  /** Drop one archived entry (and its diff on disk). */
  TRASH_DELETE: 'trashDelete',
  /** Drop every archived entry. */
  TRASH_CLEAR: 'trashClear',
  /**
   * Put one archived entry's changes back into the working tree.
   *
   * Refused with `E_TRASH_NOT_RESTORABLE` when the files it touched have moved on
   * since the discard, because writing back then would silently destroy work
   * that happened after the archive was taken.
   */
  TRASH_RESTORE: 'trashRestore',
  /**
   * Run the user's summary script and return what it printed.
   *
   * The script is the user's own text from the config, run with the repository
   * root as its working directory. The panel turns its output into a Summary
   * (and a Description), which is why this returns the output rather than
   * writing it anywhere itself.
   */
  RUN_SCRIPT: 'runScript',
  /**
   * Store this repository's Summary script, or clear it with an empty string.
   *
   * Separate from `PREFS` because the script belongs to a repository and a
   * preference belongs to the user: one shared value would run a Vue project's
   * script in a Rust one.
   */
  SAVE_SCRIPT: 'saveScript',
  /** Read or write the small persisted UI preferences. */
  PREFS: 'prefs',
  /**
   * The external programs this machine can open a working-tree file with.
   *
   * Answered without touching the repository: the list is the platform's own
   * built-ins plus whatever `openWith` adds, which is why it needs no session and
   * no bound repository.
   */
  OPENERS: 'openers',
  /**
   * Open one working-tree file in one of those programs.
   *
   * The program runs on the *host*, which is the machine the file lives on — the
   * thing the browser half cannot do for itself, and the reason this is an action
   * rather than a link.
   */
  OPEN_FILE: 'openFile',
}

/**
 * Machine-readable failure codes. The client shows `message` and branches on
 * `code` only where the recovery differs (a conflict, a rejected push, a
 * missing credential).
 */
export const ERROR_CODES = {
  BAD_REQUEST: 'E_BAD_REQUEST',
  UNKNOWN_ACTION: 'E_UNKNOWN_ACTION',
  NO_WORKSPACE: 'E_NO_WORKSPACE',
  NO_REPO: 'E_NO_REPO',
  NO_GIT: 'E_NO_GIT',
  EMPTY_SUMMARY: 'E_EMPTY_SUMMARY',
  NOTHING_STAGED: 'E_NOTHING_STAGED',
  CONFLICT: 'E_CONFLICT',
  GIT_FAILED: 'E_GIT_FAILED',
  NO_REMOTE: 'E_NO_REMOTE',
  NO_UPSTREAM: 'E_NO_UPSTREAM',
  AUTH: 'E_AUTH',
  PUSH_REJECTED: 'E_PUSH_REJECTED',
  /**
   * A pull was attempted that would need a merge, and the panel does not merge.
   *
   * The branch is diverged — some commits on each side — and the pull runs
   * `--ff-only`. Git's own message says "Not possible to fast-forward", which is
   * accurate and tells a terminal user nothing about what to do here; this code
   * exists so the panel can say what the two honest options are (merge or rebase
   * in a terminal) without pretending the panel can do either.
   *
   * A pull over a *dirty* working tree is deliberately not this: git refuses
   * before doing anything there, and `classifyGitFailure` already turns "would be
   * overwritten by merge" into `E_CONFLICT` with the sentence that fits — commit
   * or discard those files first. One sentence for one situation.
   */
  PULL_DIVERGED: 'E_PULL_DIVERGED',
  /** A branch name git will not accept, or one that is already taken. */
  BAD_BRANCH: 'E_BAD_BRANCH',
  TRASH_NOT_FOUND: 'E_TRASH_NOT_FOUND',
  /**
   * The archive is real but the working tree has moved on since it was taken, so
   * putting it back would overwrite something newer.
   */
  TRASH_NOT_RESTORABLE: 'E_TRASH_NOT_RESTORABLE',
  /**
   * The file the panel is showing is not on disk any more.
   *
   * Ordinary rather than exceptional: the diff tab can be looking at a deletion,
   * or at a file that was discarded since the list was read.
   */
  NO_FILE: 'E_NO_FILE',
  /** The chosen program could not be started at all (missing binary, bad argv). */
  NO_OPENER: 'E_NO_OPENER',
  INTERNAL: 'E_INTERNAL',
}

/**
 * Which label the single context button wears. The client maps these to copy;
 * the host decides by looking at the branch, the way GitHub Desktop does.
 */
export const PRIMARY_ACTIONS = {
  /** Local commits exist that the upstream does not have. */
  PUSH: 'push',
  /** The branch has no upstream yet, so the first push has to set one. */
  PUBLISH: 'publish',
  /**
   * The upstream has commits this branch does not.
   *
   * GitHub Desktop's precedence, and the one that makes the button useful: being
   * behind is the state in which a push is *going* to be rejected (see `push`,
   * which fetches and then refuses), so the button offers the way out instead of
   * the thing that cannot work. Ahead-and-behind at once still offers Pull, for
   * the same reason: a push from there is refused until the branch is brought up
   * to date, and a pull leaves the local commits alone.
   */
  PULL: 'pull',
  /** Nothing to push and nothing to pull: the button fetches. */
  FETCH: 'fetch',
}

/**
 * Per-file status buckets. `untracked` and `conflicted` are the two cases where
 * a plain `git restore` is not the right verb.
 */
export const FILE_STATUS = {
  MODIFIED: 'modified',
  ADDED: 'added',
  DELETED: 'deleted',
  RENAMED: 'renamed',
  UNTRACKED: 'untracked',
  CONFLICTED: 'conflicted',
}

/** Trash entry origin: one path, or a whole working tree. */
export const DISCARD_SCOPE = {
  FILE: 'file',
  ALL: 'all',
}

/** State-file names inside the plugin's own directory under DSH_HOME. */
export const STATE_FILES = {
  BINDINGS: 'bindings.json',
  MODES: 'modes.json',
  SESSION_BINDINGS: 'session-bindings.json',
  PREFS: 'prefs.json',
  SCRIPTS: 'scripts.json',
  TRASH_INDEX: 'trash/index.json',
}

/**
 * How repositories are bound inside a workspace.
 *
 * `workspace` is the default and the historical behaviour: one binding for the
 * whole workspace. `session` gives every conversation its own binding, with an
 * automatic choice derived from the conversation's content when the user has
 * not picked one by hand.
 */
export const BINDING_MODES = {
  WORKSPACE: 'workspace',
  SESSION: 'session',
  /** Only accepted by `setMode`: clear a conversation's manual/unbind choice so detection decides again. */
  AUTO: 'auto',
}

/** Directory the plugin owns under DSH_HOME. */
export const STATE_DIR_NAME = 'dsh-lite-git'

/** Environment for every git child: no prompts, no locks, stable locale. */
export const GIT_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_COUNT: '0',
  GIT_PAGER: 'cat',
  LC_ALL: 'C',
}
