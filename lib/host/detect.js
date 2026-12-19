/**
 * Choosing a repository from what the conversation is about.
 *
 * In per-conversation binding mode a user does not have to pick a repository
 * before writing the first message. This module reads the user's own messages
 * (never the assistant's, never tool output) and scores every candidate
 * repository inside the workspace against what those messages mention:
 *
 *   - `@path` mentions of a file or folder inside a repository;
 *   - plain paths written in the text (`packages/api/src/server.ts`);
 *   - the repository's folder name or its workspace-relative path.
 *
 * The rule for answering is deliberately conservative: a repository is chosen
 * only when it has a positive score and clearly beats every other candidate. A
 * tie, or a message that names nothing in particular, leaves the conversation
 * unbound — the next message can supply the signal. Nothing here writes state;
 * a detected repository is an ephemeral answer recomputed from the content.
 *
 * @module dsh-lite-git/host/detect
 */

import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'

/** Minimum score a candidate must reach before it is trusted. */
export const DETECTION_MIN_SCORE = 6

/** How much better the best candidate must be than the runner-up. */
export const DETECTION_MARGIN = 1.5

const WINDOWS = process.platform === 'win32'

/**
 * Normalize a filesystem path for containment comparisons: resolved, forward
 * slashes, no trailing slash, and case-folded on Windows.
 *
 * @param {string} input
 */
export function comparablePath(input) {
  const absolute = resolve(String(input)).replace(/\\/g, '/').replace(/\/+$/, '')
  return WINDOWS ? absolute.toLowerCase() : absolute
}

/**
 * Whether `candidate` is `root` itself or sits inside it. Both arguments are
 * expected to come from `comparablePath`.
 */
export function isInside(root, candidate) {
  return candidate === root || candidate.startsWith(`${root}/`)
}

/**
 * The path of `target` relative to `workspace`, in display form: forward
 * slashes and `.` for the workspace itself.
 *
 * @param {string} workspace
 * @param {string} target
 */
export function workspaceRelativePath(workspace, target) {
  const from = comparablePath(workspace)
  const to = comparablePath(target)
  if (from === to) return '.'
  if (isInside(from, to)) return to.slice(from.length + 1)
  const fromParts = from.split('/')
  const toParts = to.split('/')
  let common = 0
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) common += 1
  const up = new Array(fromParts.length - common).fill('..')
  const down = toParts.slice(common)
  return [...up, ...down].join('/') || '.'
}

/**
 * Attach the workspace-relative display path to a scanned repository.
 *
 * @param {string} workspace
 * @param {{ path: string, name?: string, isWorkspaceRoot?: boolean }} repo
 */
export function withRelativePath(workspace, repo) {
  return { ...repo, relativePath: workspaceRelativePath(workspace, repo.path) }
}

/**
 * Pull the text of the user's own messages out of a session event log.
 *
 * Only `user/message` events whose source is the user count. Retries, system
 * reminders and tool results are deliberately ignored: a repository named in
 * a tool's output is not something the user asked about.
 *
 * @param {readonly any[]} events
 * @returns {string[]}
 */
export function userTextsFromEvents(events) {
  const texts = []
  if (!Array.isArray(events)) return texts
  for (const event of events) {
    if (event?.type !== 'user/message') continue
    const data = event.data
    const sourceKind = data?.source?.kind
    if (sourceKind !== undefined && sourceKind !== 'user') continue
    const content = data?.content
    if (!Array.isArray(content)) continue
    const pieces = []
    for (const part of content) {
      if (typeof part === 'string') pieces.push(part)
      else if (part?.type === 'text' && typeof part.text === 'string') pieces.push(part.text)
    }
    if (pieces.length > 0) texts.push(pieces.join('\n'))
  }
  return texts
}

/**
 * Extract `@` mentions and plain path-like tokens from one message.
 *
 * Mirrors the composer's own token rules: `@"quoted path"` or `@bare-token`.
 * Plain paths are only collected after URLs are removed, so a link in the text
 * cannot look like a file in the workspace.
 *
 * @param {string} text
 * @returns {{ mentions: string[], paths: string[] }}
 */
export function extractReferences(text) {
  const mentions = []
  const paths = []
  if (typeof text !== 'string' || text === '') return { mentions, paths }

  const mentionTokens = []
  const mentionPattern = /(?<!\S)(@"[^"\n]+"|@[^\s]+)/gu
  for (const match of text.matchAll(mentionPattern)) {
    const raw = match[0]
    let value = raw.slice(1)
    if (value.startsWith('"')) {
      value = value.replace(/^"|"$/gu, '')
    } else {
      value = value.replace(/[.,;:!?，。；：！？]+$/u, '')
    }
    if (value !== '') mentions.push(value)
    mentionTokens.push(raw)
  }

  // Remove URLs and mentions before hunting for plain paths, so neither an
  // `@folder/` mention nor `https://host/a/b` is counted twice or mistaken
  // for something in the workspace.
  let plain = text.replace(/\b(?:https?|ftp|file):\/\/\S+/giu, ' ')
  for (const token of mentionTokens) plain = plain.split(token).join(' ')
  const pathPattern = /(?:[A-Za-z]:[\\/][^\s"'`<>|(){}[\]]+|(?:\.{1,2}[\\/]|[A-Za-z0-9_.\-]+[\\/])[A-Za-z0-9_.\-\\/]*)/gu
  for (const match of plain.matchAll(pathPattern)) {
    const token = match[0].replace(/[.,;:!?，。；：！？]+$/u, '')
    if (token !== '') paths.push(token)
  }
  return { mentions, paths }
}

/** Strip mentions and path tokens, leaving prose for repository-name search. */
function proseOnly(text) {
  const { mentions, paths } = extractReferences(text)
  let prose = text.replace(/\b(?:https?|ftp|file):\/\/\S+/giu, ' ')
  const mentionPattern = /(?<!\S)(@"[^"\n]+"|@[^\s]+)/gu
  prose = prose.replace(mentionPattern, ' ')
  for (const token of paths) prose = prose.split(token).join(' ')
  return prose
}

/** Escape a string for a regular expression. */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Count non-overlapping occurrences of `name` as a whole token in `prose`. */
function countNameMentions(prose, name) {
  if (typeof name !== 'string' || name.length < 2) return 0
  const pattern = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(name)}(?![A-Za-z0-9_])`, 'giu')
  let count = 0
  for (const _match of prose.matchAll(pattern)) count += 1
  return count
}

/**
 * Resolve one token written by the user to an absolute path, or `undefined`
 * when it is not path-shaped enough to resolve. Relative tokens resolve
 * against the workspace root, which is the directory every conversation in it
 * starts from.
 */
function resolveToken(token, workspacePath) {
  const cleaned = token.replace(/\\/g, '/').replace(/^"(.*)"$/, '$1').trim()
  if (cleaned === '') return undefined
  if (/^[A-Za-z]:\//.test(cleaned) || cleaned.startsWith('/') || cleaned.startsWith('//')) return cleaned
  return `${workspacePath.replace(/\\/g, '/').replace(/\/+$/, '')}/${cleaned.replace(/^\.\//, '')}`
}

/** Index of the deepest candidate containing `target`, or `-1`. */
function deepestCandidate(candidates, target) {
  let best = -1
  let bestLength = -1
  for (let index = 0; index < candidates.length; index += 1) {
    const root = comparablePath(candidates[index].path)
    if (isInside(root, target) && root.length > bestLength) {
      best = index
      bestLength = root.length
    }
  }
  return best
}

/**
 * Score every candidate against the user's messages.
 *
 * @param {string[]} texts user messages, in order
 * @param {{ path: string, name?: string, relativePath?: string }[]} candidates
 * @param {string} workspacePath
 * @param {{ exists?: (path: string) => Promise<boolean> }} [options] injectable for tests
 * @returns {Promise<Array<{ path: string, score: number, evidence: string[] }>>}
 */
export async function scoreCandidates(texts, candidates, workspacePath, options = {}) {
  const list = Array.isArray(candidates) ? candidates : []
  const scores = list.map((candidate) => ({ path: candidate.path, score: 0, evidence: [] }))
  if (list.length === 0 || !Array.isArray(texts) || texts.length === 0) return scores
  const exists = options.exists ?? (async (candidate) => {
    try {
      await stat(candidate)
      return true
    } catch {
      return false
    }
  })

  const roots = list.map((candidate) => comparablePath(candidate.path))
  const relativePaths = list.map((candidate) => {
    const rel = typeof candidate.relativePath === 'string' ? candidate.relativePath : workspaceRelativePath(workspacePath, candidate.path)
    return rel === '.' ? '' : rel.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  })
  const names = list.map((candidate) => {
    if (typeof candidate.name === 'string' && candidate.name !== '') return candidate.name
    const parts = String(candidate.path).replace(/\\/g, '/').replace(/\/+$/, '').split('/')
    return parts.at(-1) ?? ''
  })

  const mentionHits = list.map(() => new Set())
  const pathHits = list.map(() => new Set())
  const nameHits = list.map(() => 0)
  const relativeHits = list.map(() => false)
  const combinedText = texts.join('\n')
  const combinedProse = texts.map(proseOnly).join('\n')
  const normalizedText = combinedText.replace(/\\/g, '/').toLowerCase()

  for (const text of texts) {
    const { mentions, paths } = extractReferences(text)
    for (const mention of mentions) {
      const absolute = resolveToken(mention, workspacePath)
      if (absolute === undefined) continue
      const target = comparablePath(absolute)
      const owner = deepestCandidate(list, target)
      if (owner < 0) continue
      // A mention of the repository root itself is stronger than a mention of
      // a single file inside it, but both identify the same repository.
      mentionHits[owner].add(target === roots[owner] ? 'root' : target)
    }
    for (const raw of paths) {
      const absolute = resolveToken(raw, workspacePath)
      if (absolute === undefined) continue
      const target = comparablePath(absolute)
      let owner = deepestCandidate(list, target)
      if (owner < 0) continue
      // A plain path counts for a sub-repository whenever it points inside it:
      // naming `packages/api/src/new.ts` is evidence about that repository even
      // before the file exists. For the workspace root as a candidate, only a
      // path that really exists counts — otherwise any `foo/bar` in prose would
      // bind the workspace to itself.
      const looksReal = await exists(resolveToken(raw, workspacePath))
      const subRepository = relativePaths[owner] !== ''
      if (!looksReal && !subRepository) continue
      pathHits[owner].add(target)
    }
  }

  for (let index = 0; index < list.length; index += 1) {
    nameHits[index] = countNameMentions(combinedProse, names[index])
    if (relativePaths[index] !== '') {
      // The relative path must appear as a path-like token, not merely as a
      // substring: `docs/api` inside `https://host/docs/api/x` is not a mention
      // of the workspace's `docs/api` repository.
      const rel = relativePaths[index]
      const pattern = new RegExp(`(?<![A-Za-z0-9_.\\-/])${escapeRegExp(rel)}(?![A-Za-z0-9_\\-/])`, 'u')
      relativeHits[index] = pattern.test(proseOnly(combinedText).replace(/\\/g, '/').toLowerCase())
    }
  }

  for (let index = 0; index < list.length; index += 1) {
    let score = 0
    const evidence = []
    const mentions = [...mentionHits[index]]
    if (mentions.length > 0) {
      const rootMentioned = mentions.includes('root')
      score += Math.min(mentions.length, 3) * (rootMentioned ? 12 : 10)
      evidence.push('mention')
    }
    const paths = [...pathHits[index]]
    if (paths.length > 0) {
      score += Math.min(paths.length, 2) * 6
      evidence.push('path')
    }
    if (nameHits[index] > 0) {
      score += Math.min(nameHits[index], 2) * 6
      evidence.push('name')
    }
    if (relativeHits[index]) {
      score += 8
      evidence.push('relativePath')
    }
    scores[index].score = score
    scores[index].evidence = evidence
  }
  return scores
}

/**
 * Choose a repository from the conversation, or `undefined` when there is no
 * confident answer. Ties and weak signals stay unbound by design.
 *
 * @param {string[]} texts
 * @param {{ path: string, name?: string, relativePath?: string }[]} candidates
 * @param {string} workspacePath
 * @param {{ exists?: (path: string) => Promise<boolean> }} [options]
 * @returns {Promise<{ repoRoot: string, score: number, evidence: string[], scores: Array<{ path: string, score: number }> } | undefined>}
 */
export async function detectRepository(texts, candidates, workspacePath, options = {}) {
  const scored = await scoreCandidates(texts, candidates, workspacePath, options)
  if (scored.length === 0) return undefined
  const ranked = [...scored].sort((left, right) => right.score - left.score)
  const top = ranked[0]
  const runnerUp = ranked[1]
  if (top.score < DETECTION_MIN_SCORE) return undefined
  if (runnerUp !== undefined && runnerUp.score > 0 && top.score < runnerUp.score * DETECTION_MARGIN) return undefined
  return {
    repoRoot: top.path,
    score: top.score,
    evidence: top.evidence,
    scores: scored.map((entry) => ({ path: entry.path, score: entry.score })),
  }
}

/**
 * A reader for one session's user messages with a small per-session cache
 * keyed by the log position, so repeated status reads on an unchanged
 * conversation do not re-read its log.
 *
 * @param {object} ctx host context
 */
export function createTextReader(ctx) {
  const cache = new Map()

  return async function readUserTexts(sessionId, signal) {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    try {
      const live = ctx.sessions?.get?.(sessionId)
      if (live !== undefined && live !== null) {
        if (typeof live.snapshotEvents !== 'function') return []
        const events = live.snapshotEvents()
        const fingerprint = `live:${live.seq ?? events.length}`
        const hit = cache.get(sessionId)
        if (hit !== undefined && hit.fingerprint === fingerprint) return hit.texts
        const texts = userTextsFromEvents(events)
        cache.set(sessionId, { fingerprint, texts })
        return texts
      }
      const persistence = ctx.get?.('sessionPersistence', false)
      if (persistence === undefined || typeof persistence.stat !== 'function' || typeof persistence.open !== 'function') return []
      const stat = await persistence.stat(sessionId, { signal })
      if (stat === undefined || stat === null) return []
      const fingerprint = `stored:${String(stat.revision ?? '')}:${String(stat.sizeBytes ?? '')}`
      const hit = cache.get(sessionId)
      if (hit !== undefined && hit.fingerprint === fingerprint) return hit.texts
      const handle = await persistence.open(sessionId, 'read', { signal })
      let events = []
      try {
        const read = await handle.read(0, undefined, { signal })
        events = Array.isArray(read?.events) ? read.events : []
      } finally {
        try {
          await handle.close()
        } catch {
          // A handle that cannot be closed must not fail a status read.
        }
      }
      const texts = userTextsFromEvents(events)
      cache.set(sessionId, { fingerprint, texts })
      return texts
    } catch {
      // Detection is best-effort: a missing or unreadable log means "no signal".
      return []
    }
  }
}
