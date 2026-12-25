'use strict'
// 织梭 Shuttle — zero-token Node worker (JSON-RPC 2.0 over stdio).
// Owns deterministic batch PR state primitives: stable fingerprinting, bucket classification,
// and safe reusable worktree slot switching plans.

const readline = require('node:readline')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')

const DEFAULT_CLEAN_PATHS = [
  'packages/*/dist',
  'apps/desktop/out',
  '**/*.tsbuildinfo'
]

function normalizeCheckConclusions(checks) {
  if (!Array.isArray(checks)) return []
  return checks
    .map(c => ({
      name: String(c?.name || c?.context || '').trim(),
      status: String(c?.status || '').toUpperCase(),
      conclusion: String(c?.conclusion || c?.state || '').toUpperCase()
    }))
    .filter(c => c.name)
    .sort((a, b) => a.name.localeCompare(b.name))
}

// Computes a deterministic fingerprint across PR heads, labels, review/thread counts,
// and check conclusions while intentionally excluding mainHead and transient
// mergeable=UNKNOWN jitter caused by rapid base branch pushes.
function computeStableFingerprint(prs) {
  const normalized = (Array.isArray(prs) ? prs : [])
    .map(pr => {
      const mergeable = String(pr?.mergeable || 'UNKNOWN').toUpperCase()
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
        checks: normalizeCheckConclusions(pr?.checks)
      }
    })
    .filter(pr => pr.number > 0)
    .sort((a, b) => a.number - b.number)

  const digest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16)
  return { fingerprint: digest, count: normalized.length, normalized }
}

function classifyPrBucket(pr, policy = {}) {
  const num = Number(pr?.number || 0)
  const excluded = new Set((policy.excludedPrs || []).map(Number))
  if (excluded.has(num)) return { bucket: 'excluded', reason: 'excluded-by-policy' }

  const paused = policy.pausedPrs && policy.pausedPrs[String(num)]
  if (paused) return { bucket: 'blocked', reason: paused.reason || 'paused' }

  if (pr?.isDraft) return { bucket: 'waiting_human', reason: 'draft' }

  const holdLabels = new Set((policy.holdLabels || ['awaiting-discussion']).map(s => String(s).toLowerCase()))
  const labels = (Array.isArray(pr?.labels) ? pr.labels : [])
    .map(l => String(typeof l === 'string' ? l : l?.name || '').toLowerCase())
  const matchedHold = labels.find(l => holdLabels.has(l))
  if (matchedHold) return { bucket: 'waiting_human', reason: `label:${matchedHold}` }

  const checks = normalizeCheckConclusions(pr?.checks)
  const hasFailedCheck = checks.some(c => ['FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR'].includes(c.conclusion))
  const hasPendingCheck = checks.some(c => c.status && c.status !== 'COMPLETED' && !c.conclusion) || String(pr?.rollupState || '').toUpperCase() === 'PENDING'
  const isConflicting = String(pr?.mergeable || '').toUpperCase() === 'CONFLICTING'
  const unresolvedThreads = Number(pr?.unresolvedThreads || 0)

  if (isConflicting) return { bucket: 'actionable', reason: 'merge-conflict' }
  if (hasFailedCheck) return { bucket: 'actionable', reason: 'ci-failed' }
  if (unresolvedThreads > 0) return { bucket: 'actionable', reason: 'unresolved-threads' }
  if (hasPendingCheck) return { bucket: 'waiting_ci', reason: 'checks-pending' }
  if (String(pr?.reviewDecision || '').toUpperCase() === 'CHANGES_REQUESTED') {
    return { bucket: 'actionable', reason: 'changes-requested' }
  }
  if (String(pr?.reviewDecision || '').toUpperCase() === 'APPROVED') {
    return { bucket: 'ready', reason: 'approved-and-green' }
  }
  return { bucket: 'waiting_human', reason: 'awaiting-review' }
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
  cleanPaths = DEFAULT_CLEAN_PATHS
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
    steps.push({ kind: 'install-deps', command: 'pnpm install --frozen-lockfile --prefer-offline' })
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
  if (method === 'shuttle/fingerprint') {
    return computeStableFingerprint(params.prs || [])
  }
  if (method === 'shuttle/classify') {
    const prs = Array.isArray(params.prs) ? params.prs : []
    return {
      items: prs.map(pr => ({ number: pr.number, ...classifyPrBucket(pr, params.policy || {}) }))
    }
  }
  if (method === 'shuttle/plan-switch') {
    return planWorktreeSwitch(params)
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
  computeStableFingerprint,
  classifyPrBucket,
  planWorktreeSwitch,
  handleRpc
}
