'use strict'
// 织梭 Shuttle — zero-token Node worker (JSON-RPC 2.0 over stdio).
// Owns deterministic batch PR scanning (GraphQL), 12h stable fingerprinting & debounce,
// sibling PR file-collision detection, 6-bucket classification, and safe reusable
// 1–2 worktree slot management (never `git clean -fdx`, anchors unpushed commits,
// gates dependency reinstall on lockfile fingerprint, enforces --force-with-lease).

const readline = require('node:readline')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')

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
        comments { totalCount }
        reviews { totalCount }
        reviewThreads(first: 30) {
          totalCount
          nodes {
            isResolved
            isOutdated
            path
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
                contexts(first: 50) {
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
  const unresolvedPaths = new Set()
  for (const t of threadNodes) {
    if (!t || t.isResolved) continue
    if (t.isOutdated) {
      outdatedUnresolvedThreads++
    } else {
      unresolvedThreads++
      if (t.path) unresolvedPaths.add(String(t.path))
    }
  }
  // Allow pre-normalized objects to keep explicit unresolvedThreads count.
  if (threadNodes.length === 0 && typeof node.unresolvedThreads === 'number') {
    unresolvedThreads = node.unresolvedThreads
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
    reviewCount: Number(node.reviews?.totalCount ?? node.reviewCount ?? 0),
    unresolvedThreads,
    outdatedUnresolvedThreads,
    totalUnresolvedThreads: unresolvedThreads + outdatedUnresolvedThreads,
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
    mergeable: mergeable === 'UNKNOWN' ? 'STABLE_IGNORED' : mergeable,
    labels: (Array.isArray(pr?.labels) ? pr.labels : [])
      .map(l => String(typeof l === 'string' ? l : l?.name || '').trim().toLowerCase())
      .filter(Boolean)
      .sort(),
    unresolvedThreads: Number(pr?.unresolvedThreads || 0),
    commentCount: Number(pr?.commentCount || 0),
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

function classifyPrBucket(pr, policy = {}) {
  const num = Number(pr?.number || 0)
  const excluded = new Set((policy.excludedPrs || []).map(Number))
  if (excluded.has(num)) return { bucket: 'excluded', reason: 'excluded-by-policy', actionKinds: [] }

  const paused = policy.pausedPrs && policy.pausedPrs[String(num)]
  if (paused) return { bucket: 'blocked', reason: paused.reason || 'paused', actionKinds: [] }

  if (pr?.isDraft) return { bucket: 'waiting_human', reason: 'draft', actionKinds: [] }

  const holdLabels = new Set((policy.holdLabels || ['awaiting-discussion']).map(s => String(s).toLowerCase()))
  const labels = (Array.isArray(pr?.labels) ? pr.labels : [])
    .map(l => String(typeof l === 'string' ? l : l?.name || '').toLowerCase())
  const matchedHold = labels.find(l => holdLabels.has(l))
  if (matchedHold) return { bucket: 'waiting_human', reason: `label:${matchedHold}`, actionKinds: [] }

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

function scanRepository({
  repo,
  author = '',
  maxPrs = 100,
  policy = {},
  debounce = {},
  now = Date.now(),
  graphqlRunner = runGhGraphql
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
      const normalized = normalizeGraphqlPr(node)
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

  const counts = { actionable: 0, waiting_ci: 0, waiting_human: 0, blocked: 0, ready: 0, excluded: 0 }
  const classified = rawNodes.map(pr => {
    const cls = classifyPrBucket(pr, policy)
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
  steps.push({ kind: 'checkout-branch', branch: `shuttle/pr-${num}`, commit: targetSha })
  const needsInstall = Boolean(lockfileHashAfter && lockfileHashBefore !== lockfileHashAfter)
  if (needsInstall) {
    steps.push({ kind: 'install-deps', command: installCommand })
  }
  return {
    slotId: String(slotId || 'slot-1'),
    branch: `shuttle/pr-${num}`,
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

function parseSlotNumberFromBranch(branch) {
  const m = /^shuttle\/pr-(\d+)$/.exec(String(branch || '').trim())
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
  const root = String(worktreeRoot || '').trim()
  if (!root || !path.isAbsolute(root)) {
    throw new Error('worktreeRoot must be an absolute directory path')
  }
  const resolvedRoot = path.resolve(root)
  if (resolvedRoot === path.parse(resolvedRoot).root) {
    throw new Error('worktreeRoot cannot be filesystem root')
  }
  return { slotId: cleanId, root: resolvedRoot, slotPath: path.join(resolvedRoot, cleanId) }
}

function prepareSlot({
  repoPath,
  worktreeRoot,
  slotId = 'slot-1',
  previousPr = null,
  targetPr,
  targetSha,
  cleanPaths = DEFAULT_CLEAN_PATHS,
  installCommand = null,
  skipInstall = false,
  fetchRemote = true,
  remote = 'origin'
} = {}) {
  const num = Number(targetPr)
  if (!Number.isInteger(num) || num < 1) throw new Error('targetPr must be a positive integer')
  if (typeof targetSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(targetSha)) {
    throw new Error('targetSha must be a git commit SHA')
  }

  const { slotId: cleanSlotId, root, slotPath } = resolveSlotPath(worktreeRoot, slotId)
  const baseRepo = String(repoPath || '').trim()
  const before = inspectSlot(slotPath)
  const gitBase = before.isGitWorktree ? slotPath : baseRepo
  if (!gitBase || !fs.existsSync(gitBase)) {
    throw new Error('repoPath must point to an existing local git repository when initializing a slot')
  }

  if (fetchRemote && !gitCommitExists(gitBase, targetSha)) {
    runGit(gitBase, ['fetch', '--no-tags', remote, `pull/${num}/head:refs/remotes/${remote}/shuttle-pr-${num}`], { timeout: 120000 })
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
      throw new Error(`Slot path exists but is not a git worktree: ${slotPath}`)
    }
    runGit(baseRepo, ['worktree', 'add', '--detach', slotPath, targetSha], { timeout: 120000 })
  } else {
    if (effectivePrevPr && hasUnpushed) {
      previousHeldRef = `refs/shuttle/held/${effectivePrevPr}`
      runGit(slotPath, ['update-ref', previousHeldRef, before.headSha])
    }
    runGit(slotPath, ['reset', '--hard'])
    runGit(slotPath, ['clean', '-fd'])
  }

  const removedArtifacts = removeMatchingArtifacts(slotPath, cleanPaths)
  const branch = `shuttle/pr-${num}`
  runGit(slotPath, ['checkout', '-B', branch, targetSha])
  const headSha = runGit(slotPath, ['rev-parse', 'HEAD'])
  const lockfileHashAfter = computeLockfileHash(slotPath)
  const effectiveInstallCmd = detectInstallCommand(slotPath, installCommand)

  const plan = planWorktreeSwitch({
    slotId: cleanSlotId,
    previousPr: effectivePrevPr,
    hasUnpushedCommits: hasUnpushed,
    targetPr: num,
    targetSha,
    lockfileHashBefore: before.lockfileHash,
    lockfileHashAfter,
    cleanPaths,
    installCommand: effectiveInstallCmd || 'pnpm install --frozen-lockfile --prefer-offline'
  })

  let installed = false
  if (plan.needsInstall && !skipInstall && effectiveInstallCmd) {
    const [cmd, ...cmdArgs] = effectiveInstallCmd.split(/\s+/).filter(Boolean)
    execFileSync(cmd, cmdArgs, {
      cwd: slotPath,
      encoding: 'utf8',
      timeout: 300000,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    installed = true
  }

  return {
    ok: true,
    slotId: cleanSlotId,
    slotPath,
    branch,
    headSha,
    previousHeldRef,
    lockfileHashBefore: before.lockfileHash,
    lockfileHashAfter,
    needsInstall: plan.needsInstall,
    installed,
    removedArtifacts,
    plan
  }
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
  isCrossRepository = false,
  allowCrossRepoPush = false,
  remote = 'origin'
} = {}) {
  const num = Number(pr)
  if (!Number.isInteger(num) || num < 1) throw new Error('pr must be a positive integer')
  if (typeof headRefName !== 'string' || !headRefName.trim() || /\s|\.\.|^\/|\/$/.test(headRefName)) {
    throw new Error('Invalid headRefName')
  }
  if (typeof expectedHeadSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(expectedHeadSha)) {
    throw new Error('expectedHeadSha must be a git commit SHA')
  }
  if (isCrossRepository && !allowCrossRepoPush) {
    return { ok: false, errorCode: 'CROSS_REPO_PUSH_BLOCKED', message: 'Cross-repository fork push requires explicit allowCrossRepoPush' }
  }
  const info = inspectSlot(slotPath)
  if (!info.isGitWorktree) {
    return { ok: false, errorCode: 'SLOT_NOT_WORKTREE', message: `Slot is not a git worktree: ${slotPath}` }
  }
  if (info.branch !== `shuttle/pr-${num}`) {
    return { ok: false, errorCode: 'BRANCH_MISMATCH', message: `Expected branch shuttle/pr-${num}, got ${info.branch}` }
  }
  if (info.dirty) {
    return { ok: false, errorCode: 'WORKTREE_DIRTY', message: 'Refusing to push while worktree has uncommitted changes' }
  }
  if (info.headSha.toLowerCase().startsWith(expectedHeadSha.toLowerCase())) {
    return { ok: true, pushed: false, reason: 'no-new-commits', pr: num, headRefName, headSha: info.headSha }
  }
  const cleanRef = headRefName.trim()
  runGit(slotPath, [
    'push',
    `--force-with-lease=refs/heads/${cleanRef}:${expectedHeadSha}`,
    remote,
    `HEAD:refs/heads/${cleanRef}`
  ], { timeout: 120000 })
  return {
    ok: true,
    pushed: true,
    pr: num,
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

function handleRpc(method, params = {}) {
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
    try {
      const result = handleRpc(req.method, req.params || {})
      reply({ jsonrpc: '2.0', id: req.id ?? null, result })
    } catch (err) {
      reply({
        jsonrpc: '2.0',
        id: req.id ?? null,
        error: { code: err.code || -32000, message: err.message || String(err) }
      })
    }
  })
}

if (require.main === module) {
  startStdioServer()
}

module.exports = {
  DEFAULT_CLEAN_PATHS,
  LOCKFILE_NAMES,
  DEFAULT_DEBOUNCE_HOURS,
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
  inspectSlot,
  prepareSlot,
  releaseSlot,
  pushSlotLease,
  handleRpc
}
