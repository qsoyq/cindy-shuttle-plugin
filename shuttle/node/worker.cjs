'use strict'
// 织梭 Shuttle — zero-token Node worker (JSON-RPC 2.0 over stdio).
// Owns deterministic batch PR scanning (GraphQL), 12h stable fingerprinting & debounce,
// sibling PR file-collision detection, 6-bucket classification, and safe reusable
// 1–2 worktree slot management (never `git clean -fdx`, anchors unpushed commits,
// gates dependency reinstall on lockfile fingerprint, enforces --force-with-lease).

const readline = require('node:readline')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash, randomBytes } = require('node:crypto')
const { execFileSync, spawn } = require('node:child_process')

function expandHome(p) {
  const s = String(p || '').trim()
  if (!s) return ''
  if (s === '~') return os.homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(os.homedir(), s.slice(2))
  return s
}

const DEFAULT_CLEAN_PATHS = [
  'packages/*/dist',
  'apps/desktop/out',
  '**/*.tsbuildinfo'
]

const LOCKFILE_NAMES = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb'
]

const DEFAULT_DEBOUNCE_HOURS = 12
const DEFAULT_HOLD_LABELS = ['do-not-merge', 'wip', 'on-hold']
const FAILED_CONCLUSIONS = new Set([
  'FAILURE',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
  'ERROR',
  'STALE'
])

const BUCKET_ORDER = {
  actionable: 0,
  waiting_ci: 1,
  blocked: 2,
  ready: 3,
  waiting_human: 4,
  excluded: 5
}

const ACTION_SEVERITY = {
  'merge-conflict': 0,
  'ci-failed': 1,
  'unresolved-threads': 2,
  'changes-requested': 3
}

const BATCH_PR_SEARCH_QUERY = `
query ShuttleBatchPrScan($searchQuery: String!, $pageSize: Int!, $cursor: String) {
  search(query: $searchQuery, type: ISSUE, first: $pageSize, after: $cursor) {
    issueCount
    pageInfo {
      hasNextPage
      endCursor
    }
    nodes {
      ... on PullRequest {
        number
        title
        body
        url
        state
        isDraft
        createdAt
        updatedAt
        baseRefName
        headRefName
        headRefOid
        isCrossRepository
        mergeable
        mergeStateStatus
        reviewDecision
        author { login }
        headRepository { nameWithOwner }
        headRepositoryOwner { login }
        labels(first: 15) {
          nodes { name }
        }
        comments(last: 5) {
          totalCount
          nodes {
            body
            updatedAt
          }
        }
        reviews { totalCount }
        reviewThreads(first: 100) {
          totalCount
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            isResolved
            isOutdated
            path
            comments(last: 1) {
              totalCount
              nodes {
                updatedAt
              }
            }
          }
        }
        files(first: 30) {
          nodes { path }
        }
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                state
                contexts(first: 100) {
                  pageInfo {
                    hasNextPage
                    endCursor
                  }
                  nodes {
                    __typename
                    ... on CheckRun {
                      name
                      status
                      conclusion
                    }
                    ... on StatusContext {
                      context
                      state
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`

const PR_OVERFLOW_CHECKS_QUERY = `
query ShuttlePrOverflowChecks($owner: String!, $name: String!, $number: Int!, $cursor: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100, after: $cursor) {
                pageInfo {
                  hasNextPage
                  endCursor
                }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                  }
                  ... on StatusContext {
                    context
                    state
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
`

const PR_OVERFLOW_THREADS_QUERY = `
query ShuttlePrOverflowThreads($owner: String!, $name: String!, $number: Int!, $cursor: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          isResolved
          isOutdated
          path
          comments(last: 1) {
            totalCount
            nodes {
              updatedAt
            }
          }
        }
      }
    }
  }
}
`

function normalizeCheckConclusions(checks) {
  if (!Array.isArray(checks)) return []
  return checks
    .map(c => ({
      name: String(c?.name || c?.context || '').trim(),
      status: String(c?.status || (c?.state ? 'COMPLETED' : '')).toUpperCase(),
      conclusion: String(c?.conclusion || c?.state || '').toUpperCase(),
      url: String(c?.url || c?.detailsUrl || c?.targetUrl || '')
    }))
    .filter(c => c.name)
    .sort((a, b) => a.name.localeCompare(b.name))
}

function normalizeGraphqlPr(node) {
  if (!node || typeof node !== 'object' || !node.number) return null
  const labels = Array.isArray(node.labels?.nodes)
    ? node.labels.nodes.map(l => String(l?.name || '').trim()).filter(Boolean)
    : Array.isArray(node.labels)
      ? node.labels.map(l => String(typeof l === 'string' ? l : l?.name || '').trim()).filter(Boolean)
      : []

  const threadNodes = Array.isArray(node.reviewThreads?.nodes) ? node.reviewThreads.nodes : []
  let unresolvedThreads = 0
  let outdatedUnresolvedThreads = 0
  let unresolvedThreadCommentCount = 0
  let latestUnresolvedThreadUpdatedAt = ''
  const unresolvedPaths = new Set()
  for (const t of threadNodes) {
    if (!t || t.isResolved) continue
    const tc = Number(t.comments?.totalCount ?? (Array.isArray(t.comments?.nodes) ? t.comments.nodes.length : 0))
    if (Number.isFinite(tc) && tc > 0) unresolvedThreadCommentCount += tc
    const threadCommentNodes = Array.isArray(t.comments?.nodes) ? t.comments.nodes : []
    for (const c of threadCommentNodes) {
      const ts = typeof c?.updatedAt === 'string' ? c.updatedAt.trim() : ''
      if (ts && ts > latestUnresolvedThreadUpdatedAt) latestUnresolvedThreadUpdatedAt = ts
    }
    if (t.isOutdated) {
      outdatedUnresolvedThreads++
    } else {
      unresolvedThreads++
      if (t.path) unresolvedPaths.add(String(t.path))
    }
  }
  // Allow pre-normalized objects to keep explicit unresolvedThreads / inline-reply fields.
  if (threadNodes.length === 0 && typeof node.unresolvedThreads === 'number') {
    unresolvedThreads = node.unresolvedThreads
  }
  if (threadNodes.length === 0 && typeof node.unresolvedThreadCommentCount === 'number') {
    unresolvedThreadCommentCount = node.unresolvedThreadCommentCount
  }
  if (!latestUnresolvedThreadUpdatedAt && typeof node.latestUnresolvedThreadUpdatedAt === 'string') {
    latestUnresolvedThreadUpdatedAt = node.latestUnresolvedThreadUpdatedAt.trim()
  }

  const lastCommit = Array.isArray(node.commits?.nodes) ? node.commits.nodes[0]?.commit : null
  const rollup = lastCommit?.statusCheckRollup || null
  const rawContexts = Array.isArray(rollup?.contexts?.nodes)
    ? rollup.contexts.nodes
    : Array.isArray(node.checks)
      ? node.checks
      : []
  const checks = normalizeCheckConclusions(rawContexts)
  const rollupState = String(rollup?.state || node.rollupState || '').toUpperCase()

  const files = Array.isArray(node.files?.nodes)
    ? node.files.nodes.map(f => String(f?.path || '').trim()).filter(Boolean).sort()
    : Array.isArray(node.files)
      ? node.files.map(f => String(f || '').trim()).filter(Boolean).sort()
      : []

  const commentNodes = Array.isArray(node.comments?.nodes) ? node.comments.nodes : []
  const recentCommentBodies = commentNodes.length > 0
    ? commentNodes.map(c => String(c?.body || '').slice(0, 2000)).filter(Boolean)
    : Array.isArray(node.recentCommentBodies)
      ? node.recentCommentBodies.map(b => String(b || '').slice(0, 2000)).filter(Boolean)
      : []
  let latestCommentUpdatedAt = ''
  for (const c of commentNodes) {
    const ts = typeof c?.updatedAt === 'string' ? c.updatedAt.trim() : ''
    if (ts && ts > latestCommentUpdatedAt) latestCommentUpdatedAt = ts
  }
  if (!latestCommentUpdatedAt && typeof node.latestCommentUpdatedAt === 'string') {
    latestCommentUpdatedAt = node.latestCommentUpdatedAt.trim()
  }

  const bodyDigest = typeof node.bodyDigest === 'string' && node.bodyDigest
    ? node.bodyDigest
    : (typeof node.body === 'string' && node.body.length > 0
        ? createHash('sha256').update(node.body).digest('hex').slice(0, 12)
        : '')

  return {
    number: Number(node.number),
    title: String(node.title || '').trim(),
    url: String(node.url || '').trim(),
    state: String(node.state || 'OPEN').toUpperCase(),
    isDraft: Boolean(node.isDraft),
    createdAt: node.createdAt || null,
    updatedAt: node.updatedAt || null,
    author: typeof node.author === 'string' ? node.author : String(node.author?.login || ''),
    baseRefName: String(node.baseRefName || ''),
    headRefName: String(node.headRefName || ''),
    headRefOid: String(node.headRefOid || lastCommit?.oid || ''),
    isCrossRepository: Boolean(node.isCrossRepository),
    headRepository: String(node.headRepository?.nameWithOwner || node.headRepository || ''),
    headRepositoryOwner: String(node.headRepositoryOwner?.login || node.headRepositoryOwner || ''),
    mergeable: String(node.mergeable || 'UNKNOWN').toUpperCase(),
    mergeStateStatus: String(node.mergeStateStatus || '').toUpperCase(),
    reviewDecision: String(node.reviewDecision || '').toUpperCase(),
    labels,
    commentCount: Number(node.comments?.totalCount ?? node.commentCount ?? 0),
    recentCommentBodies,
    latestCommentUpdatedAt,
    bodyDigest,
    reviewCount: Number(node.reviews?.totalCount ?? node.reviewCount ?? 0),
    unresolvedThreads,
    outdatedUnresolvedThreads,
    totalUnresolvedThreads: unresolvedThreads + outdatedUnresolvedThreads,
    unresolvedThreadCommentCount,
    latestUnresolvedThreadUpdatedAt,
    unresolvedPaths: [...unresolvedPaths].sort(),
    files,
    rollupState,
    checks
  }
}

function stablePrProjection(pr) {
  const mergeable = String(pr?.mergeable || 'UNKNOWN').toUpperCase()
  const checks = normalizeCheckConclusions(pr?.checks).map(c => ({
    name: c.name,
    status: c.status,
    conclusion: c.conclusion
  }))
  return {
    number: Number(pr?.number || 0),
    state: String(pr?.state || '').toUpperCase(),
    isDraft: Boolean(pr?.isDraft),
    baseRefName: String(pr?.baseRefName || ''),
    headRefOid: String(pr?.headRefOid || ''),
    reviewDecision: String(pr?.reviewDecision || ''),
    // Ignore transient MERGEABLE <-> UNKNOWN recalculation jitter when base branch moves;
    // only a real CONFLICTING transition changes the stable fingerprint.
    isConflicting: mergeable === 'CONFLICTING',
    labels: (Array.isArray(pr?.labels) ? pr.labels : [])
      .map(l => String(typeof l === 'string' ? l : l?.name || '').trim().toLowerCase())
      .filter(Boolean)
      .sort(),
    unresolvedThreads: Number(pr?.unresolvedThreads || 0),
    unresolvedThreadCommentCount: Number(pr?.unresolvedThreadCommentCount || 0),
    latestUnresolvedThreadUpdatedAt: String(pr?.latestUnresolvedThreadUpdatedAt || ''),
    commentCount: Number(pr?.commentCount || 0),
    latestCommentUpdatedAt: String(pr?.latestCommentUpdatedAt || ''),
    bodyDigest: String(pr?.bodyDigest || ''),
    reviewCount: Number(pr?.reviewCount || 0),
    rollupState: String(pr?.rollupState || '').toUpperCase(),
    checks
  }
}

function computePrFingerprint(pr) {
  const projected = stablePrProjection(pr)
  return createHash('sha256').update(JSON.stringify(projected)).digest('hex').slice(0, 16)
}

// Computes a deterministic fingerprint across PR heads, labels, review/thread counts,
// and check conclusions while intentionally excluding mainHead and transient
// mergeable=UNKNOWN jitter caused by rapid base branch pushes.
function computeStableFingerprint(prs) {
  const normalized = (Array.isArray(prs) ? prs : [])
    .map(stablePrProjection)
    .filter(pr => pr.number > 0)
    .sort((a, b) => a.number - b.number)

  const digest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16)
  return { fingerprint: digest, count: normalized.length, normalized }
}

// 12h stable fingerprint debounce: prevents repeated wakeups/dispatches when the queue
// (or an individual PR) has the exact same stable fingerprint within the debounce window.
function evaluateDebounce({
  fingerprint,
  previousFingerprint = null,
  previousFingerprintAt = null,
  debounceHours = DEFAULT_DEBOUNCE_HOURS,
  now = Date.now(),
  force = false
} = {}) {
  const hours = Number.isFinite(Number(debounceHours)) && Number(debounceHours) >= 0
    ? Number(debounceHours)
    : DEFAULT_DEBOUNCE_HOURS
  const windowMs = Math.round(hours * 3600 * 1000)
  const changed = !previousFingerprint || fingerprint !== previousFingerprint
  if (force || changed || !previousFingerprintAt || windowMs === 0) {
    return {
      changed,
      debounced: false,
      debounceHours: hours,
      elapsedMs: previousFingerprintAt ? Math.max(0, now - Number(previousFingerprintAt)) : 0,
      remainingMs: 0,
      nextWakeAt: now + windowMs
    }
  }
  const elapsedMs = Math.max(0, now - Number(previousFingerprintAt))
  const debounced = elapsedMs < windowMs
  return {
    changed: false,
    debounced,
    debounceHours: hours,
    elapsedMs,
    remainingMs: debounced ? windowMs - elapsedMs : 0,
    nextWakeAt: Number(previousFingerprintAt) + windowMs
  }
}

// Detects overlapping modified files across open PRs so serial fixes can be aware of sibling collisions.
function detectFileCollisions(prs) {
  const byFile = new Map()
  for (const pr of Array.isArray(prs) ? prs : []) {
    const num = Number(pr?.number || 0)
    if (!num) continue
    for (const filePath of Array.isArray(pr?.files) ? pr.files : []) {
      const clean = String(filePath || '').trim()
      if (!clean) continue
      let list = byFile.get(clean)
      if (!list) {
        list = []
        byFile.set(clean, list)
      }
      if (!list.includes(num)) list.push(num)
    }
  }
  const collisions = []
  const siblingsByPr = new Map()
  for (const [filePath, prNums] of byFile.entries()) {
    if (prNums.length < 2) continue
    const sorted = [...prNums].sort((a, b) => a - b)
    collisions.push({ path: filePath, prs: sorted })
    for (const num of sorted) {
      let set = siblingsByPr.get(num)
      if (!set) {
        set = new Set()
        siblingsByPr.set(num, set)
      }
      for (const other of sorted) {
        if (other !== num) set.add(other)
      }
    }
  }
  collisions.sort((a, b) => b.prs.length - a.prs.length || a.path.localeCompare(b.path))
  const byPr = {}
  for (const [num, set] of siblingsByPr.entries()) {
    byPr[num] = [...set].sort((a, b) => a - b)
  }
  return { collisions, byPr }
}

function defaultCindyDataDirs() {
  const dirs = []
  if (process.env.CINDY_DATA_DIR) dirs.push(expandHome(process.env.CINDY_DATA_DIR))
  const home = os.homedir()
  if (process.platform === 'darwin') {
    dirs.push(path.join(home, 'Library', 'Application Support', 'Cindy'))
  } else if (process.platform === 'win32') {
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'Cindy'))
    if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Cindy'))
  } else {
    if (process.env.XDG_CONFIG_HOME) dirs.push(path.join(process.env.XDG_CONFIG_HOME, 'Cindy'))
    dirs.push(path.join(home, '.config', 'Cindy'))
  }
  return [...new Set(dirs.filter(Boolean))]
}

function parseGitHubPrUrl(url) {
  const m = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#]|$)/i.exec(String(url || '').trim())
  if (!m) return null
  return { repo: `${m[1]}/${m[2]}`.toLowerCase(), pr: Number(m[3]) }
}

// Zero-token discovery of PRs already actively followed by Cindy's native prTrigger schedules
// (e.g. cindy-github PR cards), so Shuttle automatically avoids conflicting with them.
function discoverActivePrTriggers({ repo, dataDirs = null } = {}) {
  const targetRepo = String(repo || '').trim().toLowerCase()
  if (!targetRepo) return []
  let DatabaseSync
  try {
    ({ DatabaseSync } = require('node:sqlite'))
  } catch {
    return []
  }
  if (typeof DatabaseSync !== 'function') return []

  const dirs = Array.isArray(dataDirs) && dataDirs.length > 0 ? dataDirs : defaultCindyDataDirs()
  const found = new Set()
  for (const dir of dirs) {
    let entries
    try {
      entries = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const name of entries) {
      if (!/^cindy-.*\.db$/i.test(name)) continue
      const dbPath = path.join(dir, name)
      let db
      try {
        db = new DatabaseSync(dbPath, { readOnly: true })
        const rows = db.prepare(
          "SELECT pr_trigger FROM schedules WHERE status = 'active' AND pr_trigger IS NOT NULL AND pr_trigger != ''"
        ).all()
        for (const row of rows) {
          try {
            const trig = JSON.parse(String(row.pr_trigger || ''))
            const parsed = parseGitHubPrUrl(trig?.url)
            if (parsed && parsed.repo === targetRepo && Number.isInteger(parsed.pr) && parsed.pr >= 1) {
              found.add(parsed.pr)
            }
          } catch {}
        }
      } catch {
        // Ignore locked/foreign/corrupt DB files and degrade cleanly.
      } finally {
        try { if (db) db.close() } catch {}
      }
    }
  }
  return [...found].sort((a, b) => a - b)
}

function matchHoldPattern(pr, patterns) {
  const cleanPatterns = (Array.isArray(patterns) ? patterns : [])
    .map(p => String(p || '').trim())
    .filter(Boolean)
  if (cleanPatterns.length === 0) return null

  const labels = (Array.isArray(pr?.labels) ? pr.labels : [])
    .map(l => String(typeof l === 'string' ? l : l?.name || '').toLowerCase())
    .filter(Boolean)
  const checkNames = normalizeCheckConclusions(pr?.checks)
    .map(c => String(c.name || '').toLowerCase())
    .filter(Boolean)
  const comments = (Array.isArray(pr?.recentCommentBodies) ? pr.recentCommentBodies : [])
    .map(b => String(b || '').toLowerCase())
    .filter(Boolean)

  for (const rawPattern of cleanPatterns) {
    const needle = rawPattern.toLowerCase()
    if (labels.some(l => l.includes(needle))) return { source: 'label', pattern: rawPattern }
    if (checkNames.some(n => n.includes(needle))) return { source: 'check', pattern: rawPattern }
    if (comments.some(b => b.includes(needle))) return { source: 'comment', pattern: rawPattern }
  }
  return null
}

function classifyPrBucket(pr, policy = {}) {
  const num = Number(pr?.number || 0)
  const excluded = new Set((policy.excludedPrs || []).map(Number))
  if (excluded.has(num)) return { bucket: 'excluded', reason: 'excluded-by-policy', actionKinds: [] }

  const externalActive = new Set((policy.externalActivePrs || []).map(Number))
  if (externalActive.has(num)) return { bucket: 'excluded', reason: 'external-pr-trigger', actionKinds: [] }

  const managed = Array.isArray(policy.managedPrs)
    ? policy.managedPrs.map(Number).filter(n => Number.isFinite(n) && n >= 1)
    : []
  if (managed.length > 0 && !managed.includes(num)) {
    return { bucket: 'excluded', reason: 'not-in-managed-prs', actionKinds: [] }
  }

  const paused = policy.pausedPrs && policy.pausedPrs[String(num)]
  if (paused) return { bucket: 'blocked', reason: paused.reason || 'paused', actionKinds: [] }

  if (pr?.isDraft) return { bucket: 'waiting_human', reason: 'draft', actionKinds: [] }

  const rawHoldLabels = Array.isArray(policy.holdLabels) ? policy.holdLabels : DEFAULT_HOLD_LABELS
  const holdLabels = new Set(rawHoldLabels.map(s => String(s).toLowerCase()).filter(Boolean))
  if (holdLabels.size > 0) {
    const labels = (Array.isArray(pr?.labels) ? pr.labels : [])
      .map(l => String(typeof l === 'string' ? l : l?.name || '').toLowerCase())
    const matchedHold = labels.find(l => holdLabels.has(l))
    if (matchedHold) return { bucket: 'waiting_human', reason: `label:${matchedHold}`, actionKinds: [] }
  }

  const patternHit = matchHoldPattern(pr, policy.holdPatterns)
  if (patternHit) {
    return { bucket: 'waiting_human', reason: `hold:${patternHit.source}:${patternHit.pattern}`, actionKinds: [] }
  }

  const checks = normalizeCheckConclusions(pr?.checks)
  const failedChecks = checks.filter(c => FAILED_CONCLUSIONS.has(c.conclusion))
  const pendingChecks = checks.filter(c => c.status && c.status !== 'COMPLETED' && !c.conclusion)
  const rollupState = String(pr?.rollupState || '').toUpperCase()
  const hasFailedCheck = failedChecks.length > 0
  const hasPendingCheck = pendingChecks.length > 0 || rollupState === 'PENDING' || rollupState === 'EXPECTED'
  const mergeable = String(pr?.mergeable || 'UNKNOWN').toUpperCase()
  const isConflicting = mergeable === 'CONFLICTING'
  const unresolvedThreads = Number(pr?.unresolvedThreads || 0)
  const reviewDecision = String(pr?.reviewDecision || '').toUpperCase()

  const actionKinds = []
  if (isConflicting) actionKinds.push('merge-conflict')
  if (hasFailedCheck) actionKinds.push('ci-failed')
  if (unresolvedThreads > 0) actionKinds.push('unresolved-threads')
  if (reviewDecision === 'CHANGES_REQUESTED') actionKinds.push('changes-requested')

  if (isConflicting) return { bucket: 'actionable', reason: 'merge-conflict', actionKinds }
  if (hasFailedCheck) return { bucket: 'actionable', reason: 'ci-failed', actionKinds }
  if (unresolvedThreads > 0) return { bucket: 'actionable', reason: 'unresolved-threads', actionKinds }
  if (hasPendingCheck) return { bucket: 'waiting_ci', reason: 'checks-pending', actionKinds }
  if (reviewDecision === 'CHANGES_REQUESTED') {
    return { bucket: 'actionable', reason: 'changes-requested', actionKinds }
  }
  if (reviewDecision === 'APPROVED') {
    return { bucket: 'ready', reason: 'approved-and-green', actionKinds }
  }
  return { bucket: 'waiting_human', reason: 'awaiting-review', actionKinds }
}

function rankQueueItems(items, priorityPrs = []) {
  const prioIndex = new Map()
  ;(Array.isArray(priorityPrs) ? priorityPrs : []).forEach((pr, idx) => {
    prioIndex.set(Number(pr), idx)
  })
  return [...(Array.isArray(items) ? items : [])].sort((a, b) => {
    const ba = BUCKET_ORDER[a.bucket] ?? 99
    const bb = BUCKET_ORDER[b.bucket] ?? 99
    if (ba !== bb) return ba - bb
    const pa = prioIndex.has(a.number) ? prioIndex.get(a.number) : Number.MAX_SAFE_INTEGER
    const pb = prioIndex.has(b.number) ? prioIndex.get(b.number) : Number.MAX_SAFE_INTEGER
    if (pa !== pb) return pa - pb
    if (a.bucket === 'actionable') {
      const sa = ACTION_SEVERITY[a.reason] ?? 99
      const sb = ACTION_SEVERITY[b.reason] ?? 99
      if (sa !== sb) return sa - sb
    }
    return a.number - b.number
  })
}

function runGhGraphql(query, variables) {
  const args = ['api', 'graphql', '-f', `query=${query}`]
  for (const [k, v] of Object.entries(variables || {})) {
    if (v === undefined || v === null) continue
    if (typeof v === 'number' || typeof v === 'boolean') {
      args.push('-F', `${k}=${v}`)
    } else {
      args.push('-f', `${k}=${String(v)}`)
    }
  }
  const out = execFileSync('gh', args, {
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const parsed = JSON.parse(out)
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0 && !parsed.data) {
    throw new Error(parsed.errors.map(e => e.message).join('; '))
  }
  return parsed
}

function buildSearchQuery({ repo, author }) {
  const cleanRepo = String(repo || '').trim()
  if (!/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(cleanRepo)) {
    throw new Error(`Invalid repository (expected owner/repo): ${cleanRepo || '<empty>'}`)
  }
  const parts = [`repo:${cleanRepo}`, 'is:pr', 'is:open']
  const cleanAuthor = String(author || '').trim().replace(/^@/, '')
  if (cleanAuthor) {
    if (!/^[a-z0-9-]+$/i.test(cleanAuthor)) {
      throw new Error(`Invalid GitHub author login: ${cleanAuthor}`)
    }
    parts.push(`author:${cleanAuthor}`)
  }
  return parts.join(' ')
}

function hydratePrOverflow(node, repoSlug, graphqlRunner) {
  if (!node || typeof node !== 'object' || !node.number || typeof graphqlRunner !== 'function') return node
  const parts = String(repoSlug || '').trim().split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return node
  const [owner, name] = parts
  const number = Number(node.number)
  let hydrated = node

  const commitNode = Array.isArray(node.commits?.nodes) ? node.commits.nodes[0] : null
  const rollup = commitNode?.commit?.statusCheckRollup
  if (rollup?.contexts?.pageInfo?.hasNextPage && rollup.contexts.pageInfo.endCursor) {
    const mergedChecks = Array.isArray(rollup.contexts.nodes) ? [...rollup.contexts.nodes] : []
    let cursor = rollup.contexts.pageInfo.endCursor
    for (let page = 0; page < 3 && cursor; page++) {
      try {
        const res = graphqlRunner(PR_OVERFLOW_CHECKS_QUERY, { owner, name, number, cursor })
        const nextCtx = res?.data?.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts
        if (!nextCtx || !Array.isArray(nextCtx.nodes) || nextCtx.nodes.length === 0) break
        mergedChecks.push(...nextCtx.nodes)
        cursor = nextCtx.pageInfo?.hasNextPage ? nextCtx.pageInfo.endCursor : null
      } catch {
        break
      }
    }
    hydrated = {
      ...hydrated,
      commits: {
        nodes: [{
          ...commitNode,
          commit: {
            ...commitNode.commit,
            statusCheckRollup: {
              ...rollup,
              contexts: { ...rollup.contexts, nodes: mergedChecks }
            }
          }
        }]
      }
    }
  }

  const threads = hydrated.reviewThreads
  if (threads?.pageInfo?.hasNextPage && threads.pageInfo.endCursor) {
    const mergedThreads = Array.isArray(threads.nodes) ? [...threads.nodes] : []
    let cursor = threads.pageInfo.endCursor
    for (let page = 0; page < 3 && cursor; page++) {
      try {
        const res = graphqlRunner(PR_OVERFLOW_THREADS_QUERY, { owner, name, number, cursor })
        const nextThreads = res?.data?.repository?.pullRequest?.reviewThreads
        if (!nextThreads || !Array.isArray(nextThreads.nodes) || nextThreads.nodes.length === 0) break
        mergedThreads.push(...nextThreads.nodes)
        cursor = nextThreads.pageInfo?.hasNextPage ? nextThreads.pageInfo.endCursor : null
      } catch {
        break
      }
    }
    hydrated = {
      ...hydrated,
      reviewThreads: { ...threads, nodes: mergedThreads }
    }
  }

  return hydrated
}

function scanRepository({
  repo,
  author = '',
  maxPrs = 100,
  policy = {},
  debounce = {},
  now = Date.now(),
  graphqlRunner = runGhGraphql,
  activePrTriggersProvider = discoverActivePrTriggers
} = {}) {
  const searchQuery = buildSearchQuery({ repo, author })
  const limit = Math.min(200, Math.max(1, Math.floor(Number(maxPrs) || 100)))
  const rawNodes = []
  let cursor = null
  let pagesFetched = 0
  let totalOpenPrs = 0
  let hasNextPage = false

  let preferredPageSize = 20

  while (rawNodes.length < limit) {
    let pageSize = Math.min(preferredPageSize, limit - rawNodes.length)
    let res
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = graphqlRunner(BATCH_PR_SEARCH_QUERY, { searchQuery, pageSize, cursor })
        break
      } catch (err) {
        const msg = String(err?.stderr || err?.message || '')
        const transient = /502|503|504|ETIMEDOUT|timeout/i.test(msg)
        if (!transient || attempt === 2) throw err
        pageSize = Math.max(10, Math.floor(pageSize / 2))
        preferredPageSize = pageSize
      }
    }
    const search = res?.data?.search
    if (!search) throw new Error('Unexpected GraphQL response: missing data.search')
    pagesFetched++
    totalOpenPrs = Number(search.issueCount ?? rawNodes.length)
    const nodes = Array.isArray(search.nodes) ? search.nodes : []
    for (const node of nodes) {
      const hydrated = hydratePrOverflow(node, repo, graphqlRunner)
      const normalized = normalizeGraphqlPr(hydrated)
      if (normalized) rawNodes.push(normalized)
    }
    hasNextPage = Boolean(search.pageInfo?.hasNextPage)
    cursor = search.pageInfo?.endCursor || null
    if (!hasNextPage || !cursor || nodes.length === 0) break
  }

  const fp = computeStableFingerprint(rawNodes)
  const debounceResult = evaluateDebounce({
    fingerprint: fp.fingerprint,
    previousFingerprint: debounce.previousFingerprint || null,
    previousFingerprintAt: debounce.previousFingerprintAt || null,
    debounceHours: debounce.debounceHours ?? DEFAULT_DEBOUNCE_HOURS,
    now,
    force: Boolean(debounce.force)
  })
  const collisionInfo = detectFileCollisions(rawNodes)

  const autoAvoid = policy.autoAvoidExternalPrTriggers !== false
  let discoveredExternal = []
  if (autoAvoid && typeof activePrTriggersProvider === 'function') {
    try {
      const resPrs = activePrTriggersProvider({ repo })
      if (Array.isArray(resPrs)) {
        discoveredExternal = [...new Set(resPrs.map(Number).filter(n => Number.isInteger(n) && n >= 1))].sort((a, b) => a - b)
      }
    } catch {}
  }
  const mergedExternal = [...new Set([
    ...((Array.isArray(policy.externalActivePrs) ? policy.externalActivePrs : []).map(Number).filter(n => Number.isInteger(n) && n >= 1)),
    ...discoveredExternal
  ])].sort((a, b) => a - b)
  const effectivePolicy = { ...policy, externalActivePrs: mergedExternal }

  const counts = { actionable: 0, waiting_ci: 0, waiting_human: 0, blocked: 0, ready: 0, excluded: 0 }
  const classified = rawNodes.map(pr => {
    const cls = classifyPrBucket(pr, effectivePolicy)
    if (Object.prototype.hasOwnProperty.call(counts, cls.bucket)) counts[cls.bucket]++
    const failedChecks = pr.checks.filter(c => FAILED_CONCLUSIONS.has(c.conclusion)).map(c => c.name)
    const pendingChecks = pr.checks.filter(c => c.status && c.status !== 'COMPLETED' && !c.conclusion).map(c => c.name)
    return {
      number: pr.number,
      title: pr.title,
      url: pr.url,
      author: pr.author,
      isDraft: pr.isDraft,
      baseRefName: pr.baseRefName,
      headRefName: pr.headRefName,
      headRefOid: pr.headRefOid,
      isCrossRepository: pr.isCrossRepository,
      headRepository: pr.headRepository,
      mergeable: pr.mergeable,
      mergeableUnknown: pr.mergeable === 'UNKNOWN',
      mergeStateStatus: pr.mergeStateStatus,
      reviewDecision: pr.reviewDecision,
      labels: pr.labels,
      unresolvedThreads: pr.unresolvedThreads,
      outdatedUnresolvedThreads: pr.outdatedUnresolvedThreads,
      unresolvedPaths: pr.unresolvedPaths,
      commentCount: pr.commentCount,
      reviewCount: pr.reviewCount,
      rollupState: pr.rollupState,
      failedChecks,
      pendingChecks,
      fileCount: pr.files.length,
      siblingPrs: collisionInfo.byPr[pr.number] || [],
      prFingerprint: computePrFingerprint(pr),
      bucket: cls.bucket,
      reason: cls.reason,
      actionKinds: cls.actionKinds
    }
  })

  const items = rankQueueItems(classified, policy.priorityPrs || [])
  return {
    ok: true,
    repo: String(repo).trim(),
    author: String(author || '').trim().replace(/^@/, '') || null,
    scannedAt: now,
    pagesFetched,
    totalOpenPrs,
    fetchedPrs: items.length,
    truncated: hasNextPage,
    fingerprint: fp.fingerprint,
    debounce: debounceResult,
    counts,
    autoExcludedPrs: mergedExternal,
    collisions: collisionInfo.collisions.slice(0, 40),
    items
  }
}

// Plans the exact sequence to switch a reusable worktree slot safely:
// 1) Never use `git clean -fdx` (preserves hoisted node_modules).
// 2) Anchor any unpushed local commits under `refs/shuttle/held/<prevPr>` before resetting.
// 3) Clean untracked files + build artifacts, checkout deterministic `shuttle/pr-<num>` branch.
// 4) Reinstall dependencies only when the lockfile fingerprint actually changed.
function planWorktreeSwitch({
  slotId,
  previousPr = null,
  hasUnpushedCommits = false,
  targetPr,
  targetSha,
  branch = `shuttle/pr-${Number(targetPr)}`,
  lockfileHashBefore = null,
  lockfileHashAfter = null,
  cleanPaths = DEFAULT_CLEAN_PATHS,
  installCommand = 'pnpm install --frozen-lockfile --prefer-offline'
}) {
  const num = Number(targetPr)
  if (!Number.isInteger(num) || num < 1) throw new Error('targetPr must be a positive integer')
  if (typeof targetSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(targetSha)) {
    throw new Error('targetSha must be a git commit SHA')
  }
  const steps = []
  if (previousPr && hasUnpushedCommits) {
    steps.push({ kind: 'anchor-held-ref', ref: `refs/shuttle/held/${previousPr}` })
  }
  steps.push({ kind: 'git-reset-hard' })
  steps.push({ kind: 'git-clean-untracked', args: ['clean', '-fd'] })
  steps.push({ kind: 'clean-build-artifacts', paths: [...cleanPaths] })
  steps.push({ kind: 'checkout-branch', branch, commit: targetSha })
  const needsInstall = Boolean(lockfileHashAfter && lockfileHashBefore !== lockfileHashAfter)
  if (needsInstall) {
    steps.push({ kind: 'install-deps', command: installCommand })
  }
  return {
    slotId: String(slotId || 'slot-1'),
    branch,
    targetSha,
    needsInstall,
    usesCleanFdx: false,
    steps
  }
}

function computeLockfileHash(worktreeDir) {
  if (!worktreeDir || !fs.existsSync(worktreeDir)) return null
  const hash = createHash('sha256')
  let found = 0
  for (const name of LOCKFILE_NAMES) {
    const filePath = path.join(worktreeDir, name)
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      hash.update(name + '\0')
      hash.update(fs.readFileSync(filePath))
      hash.update('\0')
      found++
    }
  }
  return found > 0 ? hash.digest('hex').slice(0, 16) : null
}

function detectInstallCommand(worktreeDir, customCommand = null) {
  if (typeof customCommand === 'string' && customCommand.trim()) return customCommand.trim()
  if (fs.existsSync(path.join(worktreeDir, 'pnpm-lock.yaml'))) {
    return 'pnpm install --frozen-lockfile --prefer-offline'
  }
  if (fs.existsSync(path.join(worktreeDir, 'package-lock.json'))) {
    return 'npm ci --prefer-offline'
  }
  if (fs.existsSync(path.join(worktreeDir, 'yarn.lock'))) {
    return 'yarn install --frozen-lockfile'
  }
  if (fs.existsSync(path.join(worktreeDir, 'bun.lock')) || fs.existsSync(path.join(worktreeDir, 'bun.lockb'))) {
    return 'bun install --frozen-lockfile'
  }
  return null
}

function walkMatchRecursiveSuffix(rootDir, suffix, removed, baseRoot) {
  let entries
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = path.join(rootDir, entry.name)
    if (entry.isDirectory()) {
      walkMatchRecursiveSuffix(full, suffix, removed, baseRoot)
    } else if (entry.isFile() && entry.name.endsWith(suffix)) {
      fs.rmSync(full, { force: true })
      removed.push(path.relative(baseRoot, full).replace(/\\/g, '/'))
    }
  }
}

function removeMatchingArtifacts(worktreeDir, cleanPaths = DEFAULT_CLEAN_PATHS) {
  const removed = []
  if (!worktreeDir || !fs.existsSync(worktreeDir)) return removed
  const rootResolved = path.resolve(worktreeDir)

  for (const rawPattern of Array.isArray(cleanPaths) ? cleanPaths : []) {
    const pattern = String(rawPattern || '').trim().replace(/\\/g, '/')
    if (!pattern || pattern.includes('..') || pattern.includes('node_modules')) continue

    if (pattern.startsWith('**/*')) {
      const suffix = pattern.slice(4)
      if (suffix) walkMatchRecursiveSuffix(rootResolved, suffix, removed, rootResolved)
      continue
    }

    const parts = pattern.split('/').filter(Boolean)
    let candidates = [rootResolved]
    for (const part of parts) {
      if (part === 'node_modules' || part === '.git') {
        candidates = []
        break
      }
      const next = []
      for (const dir of candidates) {
        if (part === '*') {
          let entries = []
          try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch {}
          for (const e of entries) {
            if (e.name === 'node_modules' || e.name === '.git') continue
            if (e.isDirectory()) next.push(path.join(dir, e.name))
          }
        } else {
          const target = path.join(dir, part)
          if (fs.existsSync(target)) next.push(target)
        }
      }
      candidates = next
    }

    for (const target of candidates) {
      const rel = path.relative(rootResolved, target).replace(/\\/g, '/')
      if (!rel || rel.startsWith('..') || rel.includes('node_modules')) continue
      fs.rmSync(target, { recursive: true, force: true })
      removed.push(rel)
    }
  }
  return removed.sort()
}

function runGit(cwd, args, opts = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: opts.timeout || 60000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim()
}

function gitCommitExists(cwd, rev) {
  try {
    runGit(cwd, ['cat-file', '-e', `${rev}^{commit}`])
    return true
  } catch {
    return false
  }
}

function parseGithubRepoSlug(remoteUrl) {
  const raw = String(remoteUrl || '').trim()
  if (!raw) return null
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/]([a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}?)(?:\.git)?\/?$/i.exec(raw)
  if (ssh) return ssh[1].toLowerCase()
  const https = /^https?:\/\/(?:[^@/\s]+@)?github\.com\/([a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}?)(?:\.git)?\/?$/i.exec(raw)
  if (https) return https[1].toLowerCase()
  return null
}

function listGitRemotes(cwd) {
  let out = ''
  try {
    out = runGit(cwd, ['remote', '-v'])
  } catch {
    return []
  }
  const map = new Map()
  for (const line of out.split(/\r?\n/)) {
    const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)\s*$/.exec(line.trim())
    if (!m) continue
    const [, name, url, kind] = m
    const rec = map.get(name) || { name, fetchUrl: '', pushUrl: '', fetchSlug: null, pushSlug: null }
    if (kind === 'fetch') {
      rec.fetchUrl = url
      rec.fetchSlug = parseGithubRepoSlug(url)
    } else {
      rec.pushUrl = url
      rec.pushSlug = parseGithubRepoSlug(url)
    }
    map.set(name, rec)
  }
  return [...map.values()]
}

function resolveRemoteForRepo(cwd, repoSlug, fallback = 'origin') {
  const target = String(repoSlug || '').trim().toLowerCase()
  if (target && cwd) {
    const remotes = listGitRemotes(cwd)
    const exact = remotes.find(r => r.fetchSlug === target || r.pushSlug === target)
    if (exact) return exact.name
  }
  return fallback
}

function emitProgress(msg) {
  try {
    process.stderr.write(`[shuttle] ${String(msg || '')}\n`)
  } catch {}
}

function parseSlotNumberFromBranch(branch) {
  const m = /^shuttle\/pr-(\d+)(?:-slot-[12]-[a-f0-9]{12})?$/.exec(String(branch || '').trim())
  return m ? Number(m[1]) : null
}

function inspectSlot(slotPath) {
  if (!slotPath || !fs.existsSync(slotPath)) {
    return { exists: false, isGitWorktree: false, branch: null, headSha: null, dirty: false, unpushedCommits: 0, lockfileHash: null }
  }
  const dotGit = path.join(slotPath, '.git')
  if (!fs.existsSync(dotGit)) {
    return { exists: true, isGitWorktree: false, branch: null, headSha: null, dirty: false, unpushedCommits: 0, lockfileHash: computeLockfileHash(slotPath) }
  }
  let branch = ''
  let headSha = ''
  try {
    branch = runGit(slotPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
    headSha = runGit(slotPath, ['rev-parse', 'HEAD'])
  } catch {
    return { exists: true, isGitWorktree: false, branch: null, headSha: null, dirty: false, unpushedCommits: 0, lockfileHash: computeLockfileHash(slotPath) }
  }
  const porcelain = runGit(slotPath, ['status', '--porcelain'])
  const dirty = porcelain.length > 0

  let unpushedCommits = 0
  try {
    // Count commits on HEAD that are not reachable from any remote tracking ref or held ref.
    const unpushed = runGit(slotPath, ['rev-list', 'HEAD', '--not', '--remotes', '--glob=refs/shuttle/held/*'])
    unpushedCommits = unpushed ? unpushed.split(/\r?\n/).filter(Boolean).length : 0
  } catch {
    unpushedCommits = 0
  }

  return {
    exists: true,
    isGitWorktree: true,
    branch,
    prFromBranch: parseSlotNumberFromBranch(branch),
    headSha,
    dirty,
    unpushedCommits,
    lockfileHash: computeLockfileHash(slotPath)
  }
}

function resolveSlotPath(worktreeRoot, slotId) {
  const cleanId = String(slotId || 'slot-1').trim()
  if (!/^slot-[12]$/.test(cleanId)) {
    throw new Error(`Invalid slotId (must be slot-1 or slot-2): ${cleanId}`)
  }
  const root = expandHome(worktreeRoot)
  if (!root || !path.isAbsolute(root)) {
    throw new Error('worktreeRoot must be an absolute directory path')
  }
  const resolvedRoot = path.resolve(root)
  if (resolvedRoot === path.parse(resolvedRoot).root) {
    throw new Error('worktreeRoot cannot be filesystem root')
  }
  return { slotId: cleanId, root: resolvedRoot, slotPath: path.join(resolvedRoot, cleanId) }
}

function runInstallCommandAsync(cmd, cmdArgs, cwd, label, timeoutMs = 360000, heartbeatMs = 15000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const child = spawn(cmd, cmdArgs, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env
    })
    let stderrTail = ''
    let stdoutTail = ''
    let settled = false
    const finish = (err) => {
      if (settled) return
      settled = true
      clearInterval(heartbeat)
      clearTimeout(timer)
      if (err) reject(err)
      else resolve()
    }
    const appendTail = (prev, chunk) => (prev + String(chunk || '')).slice(-2000)
    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdoutTail = appendTail(stdoutTail, chunk)
      })
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderrTail = appendTail(stderrTail, chunk)
      })
    }
    const heartbeat = setInterval(() => {
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000)
      emitProgress(`${label} still running (${elapsedSec}s)`)
    }, Math.max(50, Number(heartbeatMs) || 15000))
    if (typeof heartbeat.unref === 'function') heartbeat.unref()

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGTERM') } catch {}
      setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 3000).unref?.()
      // Wait for close before acknowledging that preparation is over.
    }, Math.max(1000, Number(timeoutMs) || 360000))
    if (typeof timer.unref === 'function') timer.unref()

    child.on('error', (err) => finish(err))
    child.on('close', (code, signal) => {
      if (timedOut) return finish(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`))
      if (code === 0) return finish(null)
      const detail = (stderrTail || stdoutTail).trim().split(/\r?\n/).slice(-4).join(' | ')
      finish(new Error(`${label} exited with ${signal ? `signal ${signal}` : `code ${code}`}${detail ? `: ${detail}` : ''}`))
    })
  })
}

// Compare the live upstream branch to the pinned PR head. Never infer age
// from PR creation, comments, the fork's default branch or the last scan.
function compareBase(repo, base, head, run = execFileSync) {
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo) || !/^[a-f0-9]{40}$/i.test(head) ||
      !/^[a-z0-9_][a-z0-9_.\/-]*$/i.test(base) || base.includes('..')) return null
  try {
    const endpoint = `repos/${repo}/compare/${encodeURIComponent(base)}...${head}?per_page=1`
    const raw = run('gh', ['api', endpoint, '--jq',
      '{sha:.base_commit.sha, behind:.behind_by, mergedAt:.merge_base_commit.commit.committer.date}'],
      { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] })
    const { sha, behind, mergedAt } = JSON.parse(raw)
    const mergeBaseAt = Date.parse(mergedAt)
    if (/^[a-f0-9]{40}$/i.test(sha) && Number.isSafeInteger(behind) && behind >= 0 && mergeBaseAt > 0) {
      return { sha, behind, mergeBaseAt }
    }
  } catch { /* A comparison outage must not prevent a normal repair. */ }
  return null
}

// Only confirmed local worktree faults may bypass the queue-wide retry policy.
function invalidWorktree(slotPath, reason) {
  return Object.assign(new Error(`Invalid Shuttle worktree at ${slotPath}: ${reason}`),
    { code: 'SLOT_WORKTREE_INVALID', slotPath })
}

function checkSlotWorktree(slotPath, baseRepo) {
  const stat = fs.lstatSync(slotPath, { throwIfNoEntry: false })
  if (!stat) {
    if (baseRepo && fs.existsSync(baseRepo)) {
      const registered = runGit(baseRepo, ['worktree', 'list', '--porcelain', '-z']).split('\0')
      const canonical = fs.existsSync(path.dirname(slotPath))
        ? path.join(fs.realpathSync(path.dirname(slotPath)), path.basename(slotPath)) : slotPath
      if (registered.includes('worktree ' + canonical)) throw invalidWorktree(slotPath, 'registered directory missing')
    }
    return inspectSlot(slotPath)
  }
  if (!stat.isDirectory() || !fs.lstatSync(path.join(slotPath, '.git'), { throwIfNoEntry: false })?.isFile()) {
    throw invalidWorktree(slotPath, 'missing or unsafe linked .git file')
  }
  const commonDir = cwd => fs.realpathSync(runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']))
  const expected = baseRepo && commonDir(baseRepo)
  try {
    const gitDir = runGit(slotPath, ['rev-parse', '--absolute-git-dir'])
    if (!fs.lstatSync(path.join(gitDir, 'index'), { throwIfNoEntry: false })?.isFile()) throw Error('missing worktree index')
    const backlink = fs.readFileSync(path.join(gitDir, 'gitdir'), 'utf8').trim()
    if (fs.realpathSync(path.resolve(gitDir, backlink)) !== fs.realpathSync(path.join(slotPath, '.git')) ||
        (expected && commonDir(slotPath) !== expected)) throw Error('worktree ownership mismatch')
    const info = inspectSlot(slotPath)
    if (!info.isGitWorktree) throw Error('unreadable HEAD')
    if (info.branch !== 'HEAD' && !info.prFromBranch) throw Error('not a Shuttle branch')
    return info
  } catch (err) {
    throw invalidWorktree(slotPath, err.message)
  }
}

// Leave the original files, index, branch and registration untouched, even after a lost reply.
function repairSlot({ repoPath, worktreeRoot, slotId, apply = false }) {
  const base = expandHome(repoPath)
  if (!base || !path.isAbsolute(base)) throw Error('Repair requires an absolute local repoPath')
  const { slotPath: preservedPath } = resolveSlotPath(worktreeRoot, slotId)
  const head = runGit(base, ['rev-parse', '--verify', 'HEAD^{commit}'])
  const parent = path.join(os.homedir(), '.cindy-shuttle', 'recovered')
  const preview = { slotId, preservedPath, parent, head }
  if (apply !== true) return { ok: true, dryRun: true, ...preview }
  fs.mkdirSync(parent, { recursive: true })
  const root = fs.mkdtempSync(path.join(parent, 'replacement-'))
  const { slotPath } = resolveSlotPath(root, slotId)
  try {
    runGit(base, ['-c', 'core.hooksPath=' + path.join(root, 'no-hooks'), 'worktree', 'add', '--detach', slotPath, head], { timeout: 120000 })
    const info = checkSlotWorktree(slotPath, base)
    if (!info.isGitWorktree || info.headSha !== head || info.dirty) throw Error('Replacement verification failed')
    return { ok: true, dryRun: false, ...preview, root, slotPath }
  } catch (err) {
    throw Error(`Replacement at ${slotPath} not activated: ${err.message}`)
  }
}

function prepareSlotWorktree({
  repoPath,
  worktreeRoot,
  slotId = 'slot-1',
  previousPr = null,
  targetPr,
  targetSha,
  repo = null,
  headRepository = null,
  syncBaseRef = null,
  cleanPaths = DEFAULT_CLEAN_PATHS,
  installCommand = null,
  skipInstall = false,
  fetchRemote = true,
  remote = null
} = {}) {
  const num = Number(targetPr)
  if (!Number.isInteger(num) || num < 1) throw new Error('targetPr must be a positive integer')
  if (typeof targetSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(targetSha)) {
    throw new Error('targetSha must be a git commit SHA')
  }

  const { slotId: cleanSlotId, root, slotPath } = resolveSlotPath(worktreeRoot, slotId)
  const baseRepo = expandHome(repoPath)
  const before = checkSlotWorktree(slotPath, baseRepo)
  const gitBase = before.isGitWorktree ? slotPath : baseRepo
  if (!gitBase || !fs.existsSync(gitBase)) {
    throw new Error('repoPath must point to an existing local git repository when initializing a slot')
  }

  const resolvedFetchRemote = (typeof remote === 'string' && remote.trim())
    ? remote.trim()
    : resolveRemoteForRepo(gitBase, repo, 'origin')

  if (fetchRemote && !gitCommitExists(gitBase, targetSha)) {
    emitProgress(`fetching PR #${num} from ${resolvedFetchRemote}`)
    runGit(gitBase, ['fetch', '--no-tags', resolvedFetchRemote, `pull/${num}/head:refs/remotes/${resolvedFetchRemote}/shuttle-pr-${num}`], { timeout: 120000 })
  }
  if (!gitCommitExists(gitBase, targetSha)) {
    throw new Error(`Target commit ${targetSha} not found in local repository after fetch`)
  }

  let previousHeldRef = null
  const effectivePrevPr = previousPr || before.prFromBranch
  const hasUnpushed = Boolean(before.isGitWorktree && before.unpushedCommits > 0 && before.headSha)

  if (!before.isGitWorktree) {
    fs.mkdirSync(root, { recursive: true })
    if (fs.existsSync(slotPath)) {
      throw invalidWorktree(slotPath, 'unexpected path during creation')
    }
    emitProgress(`creating worktree ${cleanSlotId} for PR #${num}`)
    runGit(baseRepo, ['worktree', 'add', '--detach', slotPath, targetSha], { timeout: 120000 })
  } else {
    if (effectivePrevPr && hasUnpushed) {
      previousHeldRef = `refs/shuttle/held/${effectivePrevPr}`
      runGit(slotPath, ['update-ref', previousHeldRef, before.headSha])
    }
    try {
      runGit(slotPath, ['reset', '--hard'])
      runGit(slotPath, ['clean', '-fd'])
    } catch (err) {
      throw invalidWorktree(slotPath, err.message)
    }
  }

  const removedArtifacts = removeMatchingArtifacts(slotPath, cleanPaths)
  // Never reset a branch still owned by another (possibly quarantined) slot.
  let branch = `shuttle/pr-${num}`
  if (before.branch !== branch && gitCommitExists(slotPath, 'refs/heads/' + branch)) {
    // The old registration may already be pruned while its unpushed branch still exists.
    const suffix = '-' + cleanSlotId + '-'
    branch = before.branch?.startsWith(branch + suffix) && before.prFromBranch === num
      ? before.branch : branch + suffix + randomBytes(6).toString('hex')
  }
  runGit(slotPath, ['checkout', before.branch === branch ? '-B' : '-b', branch, targetSha])
  const headSha = runGit(slotPath, ['rev-parse', 'HEAD'])
  const lockfileHashAfter = computeLockfileHash(slotPath)
  const effectiveInstallCmd = detectInstallCommand(slotPath, installCommand)

  const plan = planWorktreeSwitch({
    slotId: cleanSlotId,
    branch,
    previousPr: effectivePrevPr,
    hasUnpushedCommits: hasUnpushed,
    targetPr: num,
    targetSha,
    lockfileHashBefore: before.branch === 'HEAD' ? null : before.lockfileHash,
    lockfileHashAfter,
    cleanPaths,
    installCommand: effectiveInstallCmd || 'pnpm install --frozen-lockfile --prefer-offline'
  })

  const resolvedPushRemote = headRepository
    ? resolveRemoteForRepo(slotPath, headRepository, null)
    : resolvedFetchRemote

  return {
    cleanSlotId,
    slotPath,
    branch,
    headSha,
    resolvedFetchRemote,
    resolvedPushRemote,
    syncPushRepo: syncBaseRef ? listGitRemotes(slotPath).find(r => r.name === resolvedPushRemote)?.pushSlug?.toLowerCase() : null,
    baseComparison: syncBaseRef ? compareBase(repo, syncBaseRef, headSha) : null,
    previousHeldRef,
    before,
    lockfileHashAfter,
    effectiveInstallCmd,
    skipInstall,
    removedArtifacts,
    plan
  }
}

function buildPrepareResult(ctx, installed) {
  return {
    ok: true,
    slotId: ctx.cleanSlotId,
    slotPath: ctx.slotPath,
    branch: ctx.branch,
    headSha: ctx.headSha,
    fetchRemote: ctx.resolvedFetchRemote,
    baseComparison: ctx.baseComparison,
    syncPushRepo: ctx.syncPushRepo,
    pushRemote: ctx.resolvedPushRemote,
    previousHeldRef: ctx.previousHeldRef,
    lockfileHashBefore: ctx.before.lockfileHash,
    lockfileHashAfter: ctx.lockfileHashAfter,
    needsInstall: ctx.plan.needsInstall,
    installed,
    removedArtifacts: ctx.removedArtifacts,
    plan: ctx.plan
  }
}

function prepareSlot(params = {}) {
  const ctx = prepareSlotWorktree(params)
  let installed = false
  if (ctx.plan.needsInstall && !ctx.skipInstall && ctx.effectiveInstallCmd) {
    emitProgress(`installing dependencies in ${ctx.cleanSlotId}: ${ctx.effectiveInstallCmd}`)
    const [cmd, ...cmdArgs] = ctx.effectiveInstallCmd.split(/\s+/).filter(Boolean)
    execFileSync(cmd, cmdArgs, {
      cwd: ctx.slotPath,
      encoding: 'utf8',
      timeout: 360000,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    installed = true
  }
  return buildPrepareResult(ctx, installed)
}

async function prepareSlotAsync(params = {}) {
  const ctx = prepareSlotWorktree(params)
  let installed = false
  if (ctx.plan.needsInstall && !ctx.skipInstall && ctx.effectiveInstallCmd) {
    const label = `installing dependencies in ${ctx.cleanSlotId}: ${ctx.effectiveInstallCmd}`
    emitProgress(label)
    const [cmd, ...cmdArgs] = ctx.effectiveInstallCmd.split(/\s+/).filter(Boolean)
    await runInstallCommandAsync(cmd, cmdArgs, ctx.slotPath, label, 360000, params.heartbeatMs || 15000)
    installed = true
  }
  return buildPrepareResult(ctx, installed)
}

function releaseSlot({ slotPath, pr = null, anchorHeld = false } = {}) {
  const info = inspectSlot(slotPath)
  if (!info.isGitWorktree) {
    return { ok: false, errorCode: 'SLOT_NOT_WORKTREE', message: `Slot is not a git worktree: ${slotPath}` }
  }
  let heldRef = null
  const num = Number(pr || info.prFromBranch || 0)
  if (anchorHeld && num >= 1 && info.unpushedCommits > 0 && info.headSha) {
    heldRef = `refs/shuttle/held/${num}`
    runGit(slotPath, ['update-ref', heldRef, info.headSha])
  }
  return {
    ok: true,
    slotPath,
    branch: info.branch,
    headSha: info.headSha,
    dirty: info.dirty,
    unpushedCommits: info.unpushedCommits,
    lockfileHash: info.lockfileHash,
    heldRef
  }
}

function pushSlotLease({
  slotPath,
  pr,
  headRefName,
  expectedHeadSha,
  headRepository = null,
  isCrossRepository = false,
  allowCrossRepoPush = false,
  remote = null
} = {}) {
  const num = Number(pr)
  if (!Number.isInteger(num) || num < 1) throw new Error('pr must be a positive integer')
  if (typeof headRefName !== 'string' || !headRefName.trim() || /\s|\.\.|^\/|\/$/.test(headRefName)) {
    throw new Error('Invalid headRefName')
  }
  if (typeof expectedHeadSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(expectedHeadSha)) {
    throw new Error('expectedHeadSha must be a git commit SHA')
  }
  const matchedHeadRemote = headRepository && slotPath && fs.existsSync(slotPath)
    ? resolveRemoteForRepo(slotPath, headRepository, null)
    : null
  if (isCrossRepository && !allowCrossRepoPush && !matchedHeadRemote) {
    return { ok: false, errorCode: 'CROSS_REPO_PUSH_BLOCKED', message: 'Cross-repository fork push requires a matching local remote or explicit allowCrossRepoPush' }
  }
  const info = inspectSlot(slotPath)
  if (!info.isGitWorktree) {
    return { ok: false, errorCode: 'SLOT_NOT_WORKTREE', message: `Slot is not a git worktree: ${slotPath}` }
  }
  if (info.prFromBranch !== num) {
    return { ok: false, errorCode: 'BRANCH_MISMATCH', message: `Expected branch shuttle/pr-${num}, got ${info.branch}` }
  }
  if (info.dirty) {
    return { ok: false, errorCode: 'WORKTREE_DIRTY', message: 'Refusing to push while worktree has uncommitted changes' }
  }
  if (info.headSha.toLowerCase().startsWith(expectedHeadSha.toLowerCase())) {
    return { ok: true, pushed: false, reason: 'no-new-commits', pr: num, headRefName, headSha: info.headSha }
  }
  const cleanRef = headRefName.trim()
  const targetRemote = (typeof remote === 'string' && remote.trim())
    ? remote.trim()
    : (matchedHeadRemote || 'origin')
  runGit(slotPath, [
    'push',
    `--force-with-lease=refs/heads/${cleanRef}:${expectedHeadSha}`,
    targetRemote,
    `HEAD:refs/heads/${cleanRef}`
  ], { timeout: 120000 })
  return {
    ok: true,
    pushed: true,
    pr: num,
    remote: targetRemote,
    headRefName: cleanRef,
    previousHeadSha: expectedHeadSha,
    pushedHeadSha: info.headSha
  }
}

function probeBinary(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return { available: true, version: out.split('\n')[0] || '' }
  } catch {
    return { available: false, version: '' }
  }
}

function deriveDefaultWorktreeRoot({ repo = '', repoPath = '' } = {}) {
  const cleanRepo = String(repo || '').trim().replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '')
  if (cleanRepo) return `~/.cindy-shuttle/slots/${cleanRepo.toLowerCase()}`
  const cleanPath = String(repoPath || '').trim().replace(/[\\/]+$/, '')
  const base = cleanPath ? path.basename(cleanPath).replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '') : ''
  if (base) return `~/.cindy-shuttle/slots/${base.toLowerCase()}`
  return ''
}

function detectRepoInfo({ repoPath = '' } = {}) {
  let repo = ''
  let author = ''
  const expanded = expandHome(repoPath)
  if (expanded && fs.existsSync(expanded)) {
    for (const remote of ['upstream', 'origin']) {
      try {
        const url = execFileSync('git', ['-C', expanded, 'remote', 'get-url', remote], {
          encoding: 'utf8',
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore']
        }).trim()
        const m = /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(url)
        if (m) {
          repo = `${m[1]}/${m[2]}`
          break
        }
      } catch {}
    }
  }
  try {
    const login = execFileSync('gh', ['api', 'user', '--jq', '.login'], {
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    if (/^[a-z0-9-]+$/i.test(login)) author = login
  } catch {}
  return {
    ok: true,
    repo,
    author,
    defaultWorktreeRoot: deriveDefaultWorktreeRoot({ repo, repoPath })
  }
}

function handleRpc(method, params = {}) {
  if (method === 'shuttle/detect-repo') {
    return detectRepoInfo(params)
  }
  if (method === 'shuttle/health') {
    return {
      ok: true,
      node: process.version,
      git: probeBinary('git', ['--version']),
      gh: probeBinary('gh', ['--version']),
      repo: params.repo || null,
      slotCount: Number(params.slotCount || 1)
    }
  }
  if (method === 'shuttle/scan') {
    return scanRepository(params)
  }
  if (method === 'shuttle/fingerprint') {
    return computeStableFingerprint(params.prs || [])
  }
  if (method === 'shuttle/debounce') {
    return evaluateDebounce(params)
  }
  if (method === 'shuttle/classify') {
    const prs = Array.isArray(params.prs) ? params.prs : []
    return {
      items: rankQueueItems(
        prs.map(pr => ({ number: pr.number, ...classifyPrBucket(pr, params.policy || {}) })),
        params.policy?.priorityPrs || []
      )
    }
  }
  if (method === 'shuttle/plan-switch') {
    return planWorktreeSwitch(params)
  }
  if (method === 'shuttle/verify-legacy-slot') {
    const { root, slotPath, slotId } = resolveSlotPath(params.worktreeRoot, params.slotId)
    const marker = path.join(root, '.shuttle-' + slotId + '.ended')
    if (params.slotPath !== slotPath || !params.preparationId ||
        !fs.lstatSync(slotPath, { throwIfNoEntry: false })?.isDirectory() ||
        fs.lstatSync(path.join(slotPath, '.git'), { throwIfNoEntry: false }) ||
        !fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile() ||
        fs.readFileSync(marker, 'utf8') !== params.preparationId) return { verified: false }
    return { verified: true, slotPath, preparationId: params.preparationId }
  }
  if (method === 'shuttle/repair-slot') return repairSlot(params)
  if (method === 'shuttle/inspect-slot') {
    return inspectSlot(params.slotPath)
  }
  if (method === 'shuttle/prepare-slot') {
    return prepareSlot(params)
  }
  if (method === 'shuttle/release-slot') {
    return releaseSlot(params)
  }
  if (method === 'shuttle/push-lease') {
    return pushSlotLease(params)
  }
  const err = new Error(`Method not found: ${method}`)
  err.code = -32601
  throw err
}

async function handleRpcAsync(method, params = {}) {
  if (method === 'shuttle/preparation-ended' || (method === 'shuttle/prepare-slot' && params.preparationId)) {
    const { root, slotId } = resolveSlotPath(params.worktreeRoot, params.slotId)
    const marker = path.join(root, '.shuttle-' + slotId + '.ended')
    if (method === 'shuttle/preparation-ended') {
      let ended = false
      try { ended = fs.readFileSync(marker, 'utf8') === params.preparationId } catch {}
      return { ended }
    }
    let result
    try {
      result = await prepareSlotAsync(params)
    } catch (err) {
      result = { ok: false, message: err.message, preparationEnded: true,
        ...(err.code === 'SLOT_WORKTREE_INVALID' ? { errorCode: err.code, slotPath: err.slotPath } : {}) }
    }
    // A lost RPC response is not proof that the worker stopped. Keep one receipt per slot.
    try {
      const tmp = marker + '.' + process.pid
      fs.writeFileSync(tmp, params.preparationId, { flag: 'wx' })
      fs.renameSync(tmp, marker)
    } catch {} // Missing receipt requires manual verification after a lost response.
    return result
  }
  if (method === 'shuttle/prepare-slot') return await prepareSlotAsync(params)
  return handleRpc(method, params)
}

function startStdioServer() {
  const reply = (payload) => process.stdout.write(JSON.stringify(payload) + '\n')
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let req
    try {
      req = JSON.parse(trimmed)
    } catch {
      reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    Promise.resolve()
      .then(() => handleRpcAsync(req.method, req.params || {}))
      .then((result) => {
        reply({ jsonrpc: '2.0', id: req.id ?? null, result })
      })
      .catch((err) => {
        reply({
          jsonrpc: '2.0',
          id: req.id ?? null,
          error: { code: err?.code || -32000, message: err?.message || String(err) }
        })
      })
  })
}

function shouldAutoStartStdioServer(
  isMain = require.main === module,
  hasCindyNodeBridge = Boolean(typeof globalThis !== 'undefined' && globalThis.__CINDY_NODE__)
) {
  return Boolean(isMain || hasCindyNodeBridge)
}

if (shouldAutoStartStdioServer()) {
  startStdioServer()
}

module.exports = {
  DEFAULT_CLEAN_PATHS,
  LOCKFILE_NAMES,
  DEFAULT_DEBOUNCE_HOURS,
  DEFAULT_HOLD_LABELS,
  matchHoldPattern,
  discoverActivePrTriggers,
  parseGitHubPrUrl,
  deriveDefaultWorktreeRoot,
  detectRepoInfo,
  BATCH_PR_SEARCH_QUERY,
  normalizeCheckConclusions,
  normalizeGraphqlPr,
  computePrFingerprint,
  computeStableFingerprint,
  evaluateDebounce,
  detectFileCollisions,
  classifyPrBucket,
  rankQueueItems,
  buildSearchQuery,
  scanRepository,
  planWorktreeSwitch,
  computeLockfileHash,
  removeMatchingArtifacts,
  parseGithubRepoSlug,
  listGitRemotes,
  resolveRemoteForRepo,
  inspectSlot,
  compareBase,
  prepareSlot,
  prepareSlotAsync,
  runInstallCommandAsync,
  releaseSlot,
  pushSlotLease,
  shouldAutoStartStdioServer,
  handleRpc,
  handleRpcAsync
}
