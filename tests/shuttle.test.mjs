import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { FILES, PLUGIN_DIR } from '../scripts/package.mjs'

const require = createRequire(import.meta.url)
const main = require('../shuttle/main.js')
const worker = require('../shuttle/node/worker.cjs')

const manifest = JSON.parse(readFileSync('shuttle/ghost.json', 'utf8'))

test('manifest, icon, locales, bundled skill, and package allowlist stay aligned', () => {
  assert.equal(manifest.schemaVersion, 3)
  assert.equal(manifest.id, 'shuttle')
  assert.equal(manifest.githubRelease, 'qsoyq/cindy-shuttle-plugin')

  for (const rel of FILES) {
    assert.ok(existsSync(`${PLUGIN_DIR}/${rel}`), `missing packaged file: ${rel}`)
  }

  const iconSize = statSync(`${PLUGIN_DIR}/${manifest.icon}`).size
  assert.ok(iconSize > 0 && iconSize <= 180 * 1024, `icon must be <= 180 KiB, got ${iconSize}`)

  const en = JSON.parse(readFileSync('shuttle/locales/en.json', 'utf8'))
  const zh = JSON.parse(readFileSync('shuttle/locales/zh-CN.json', 'utf8'))
  for (const tool of manifest.tools) {
    assert.ok(en.tools[tool.name]?.description, `en locale missing tool ${tool.name}`)
    assert.ok(zh.tools[tool.name]?.description, `zh-CN locale missing tool ${tool.name}`)
  }

  const skillItem = manifest.skill.items[0]
  const skillMd = readFileSync(`${PLUGIN_DIR}/${skillItem.dir}/SKILL.md`, 'utf8')
  assert.ok(skillMd.includes(`name: ${skillItem.name}\n`), 'SKILL.md name must match ghost.json verbatim')
  assert.ok(skillMd.includes(`description: ${skillItem.description}\n`), 'SKILL.md description must match ghost.json verbatim')
})

test('computeStableFingerprint ignores transient mergeable=UNKNOWN jitter and ordering', () => {
  const basePr = {
    number: 24060,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    headRefOid: 'abc1234',
    reviewDecision: '',
    mergeable: 'UNKNOWN',
    labels: ['touches:core', 'awaiting-discussion'],
    unresolvedThreads: 0,
    commentCount: 2,
    reviewCount: 1,
    rollupState: 'FAILURE',
    checks: [
      { name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE' },
      { name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }
    ]
  }
  const reordered = {
    ...basePr,
    labels: ['awaiting-discussion', 'touches:core'],
    checks: [...basePr.checks].reverse()
  }

  const fp1 = worker.computeStableFingerprint([basePr])
  const fp2 = worker.computeStableFingerprint([reordered])
  assert.equal(fp1.fingerprint, fp2.fingerprint)

  const changedHead = worker.computeStableFingerprint([{ ...basePr, headRefOid: 'def5678' }])
  assert.notEqual(fp1.fingerprint, changedHead.fingerprint)
})

test('classifyPrBucket separates excluded, hold-labeled, actionable, waiting_ci, and ready PRs', () => {
  const policy = { holdLabels: ['awaiting-discussion'], excludedPrs: [15463], pausedPrs: { '20875': { reason: 'manual' } } }

  assert.equal(worker.classifyPrBucket({ number: 15463 }, policy).bucket, 'excluded')
  assert.equal(worker.classifyPrBucket({ number: 20875 }, policy).bucket, 'blocked')
  assert.equal(worker.classifyPrBucket({ number: 21830, labels: ['awaiting-discussion'], mergeable: 'CONFLICTING' }, policy).bucket, 'waiting_human')
  assert.equal(worker.classifyPrBucket({ number: 24060, mergeable: 'CONFLICTING' }, policy).bucket, 'actionable')
  assert.equal(worker.classifyPrBucket({ number: 24061, checks: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }] }, policy).bucket, 'actionable')
  assert.equal(worker.classifyPrBucket({ number: 24062, rollupState: 'PENDING' }, policy).bucket, 'waiting_ci')
  assert.equal(worker.classifyPrBucket({ number: 25084, reviewDecision: 'APPROVED' }, policy).bucket, 'ready')
})

test('planWorktreeSwitch never uses git clean -fdx, anchors held commits, and gates pnpm install on lockfile hash', () => {
  const sameLock = worker.planWorktreeSwitch({
    slotId: 'slot-1',
    previousPr: 22875,
    hasUnpushedCommits: true,
    targetPr: 24060,
    targetSha: '1dc19910c0e9',
    lockfileHashBefore: 'sha-aaa',
    lockfileHashAfter: 'sha-aaa'
  })
  assert.equal(sameLock.usesCleanFdx, false)
  assert.equal(sameLock.needsInstall, false)
  assert.equal(sameLock.branch, 'shuttle/pr-24060')
  assert.equal(sameLock.steps[0].kind, 'anchor-held-ref')
  assert.equal(sameLock.steps[0].ref, 'refs/shuttle/held/22875')
  assert.ok(!sameLock.steps.some(s => s.kind === 'install-deps'))

  const changedLock = worker.planWorktreeSwitch({
    slotId: 'slot-1',
    targetPr: 21726,
    targetSha: 'ed0d6c2290ab',
    lockfileHashBefore: 'sha-aaa',
    lockfileHashAfter: 'sha-bbb'
  })
  assert.equal(changedLock.needsInstall, true)
  assert.ok(changedLock.steps.some(s => s.kind === 'install-deps'))
})

test('main runtime handles chat-first status, control, and worker health checks without model calls', async () => {
  const store = new Map()
  const host = {
    kv: {
      async get(k) { return store.get(k) },
      async set(k, v) { store.set(k, v) }
    },
    node: {
      async request({ method, params }) {
        return { ok: true, result: worker.handleRpc(method, params) }
      }
    }
  }
  const rt = main.createRuntime(host)
  try {
    const st0 = await rt.handleTool('shuttle_status', {})
    assert.equal(st0.ok, true)
    assert.equal(st0.slots.length, 1)

    const paused = await rt.handleTool('shuttle_control', { action: 'pause', pr: 22898, reason: 'wait' })
    assert.equal(paused.ok, true)
    assert.equal(paused.pausedPrs['22898'].reason, 'wait')

    const prio = await rt.handleTool('shuttle_control', { action: 'prioritize', pr: 24060 })
    assert.deepEqual(prio.priorityPrs, [24060])

    const excl = await rt.handleTool('shuttle_control', { action: 'exclude', pr: 20996 })
    assert.deepEqual(excl.excludedPrs, [20996])

    const scan = await rt.handleTool('shuttle_scan', { repo: 'makecindy/cindy' })
    assert.equal(scan.ok, true)
    assert.equal(scan.repo, 'makecindy/cindy')
    assert.equal(scan.worker.ok, true)
  } finally {
    rt.dispose()
  }
})
