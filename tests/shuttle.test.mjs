import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FILES, PLUGIN_DIR } from '../scripts/package.mjs'

const require = createRequire(import.meta.url)
const main = require('../shuttle/main.js')
const worker = require('../shuttle/node/worker.cjs')

const manifest = JSON.parse(readFileSync('shuttle/ghost.json', 'utf8'))

test('manifest, icon, locales, bundled skill, and package allowlist stay aligned', () => {
  assert.equal(manifest.schemaVersion, 3)
  assert.equal(manifest.id, 'shuttle')
  assert.equal(manifest.githubRelease, 'qsoyq/cindy-shuttle-plugin')
  assert.equal(manifest.settingsHtml, 'settings.html')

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
  const skillMd = readFileSync(`${PLUGIN_DIR}/${skillItem.dir}/SKILL.md`, 'utf8').replace(/\r\n/g, '\n')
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

test('evaluateDebounce enforces 12h window for unchanged fingerprint and resets on change or force', () => {
  const t0 = 1_700_000_000_000
  const unchangedWithin = worker.evaluateDebounce({
    fingerprint: 'aaaa1111',
    previousFingerprint: 'aaaa1111',
    previousFingerprintAt: t0,
    debounceHours: 12,
    now: t0 + 3 * 3600_000
  })
  assert.equal(unchangedWithin.changed, false)
  assert.equal(unchangedWithin.debounced, true)
  assert.equal(unchangedWithin.remainingMs, 9 * 3600_000)

  const unchangedExpired = worker.evaluateDebounce({
    fingerprint: 'aaaa1111',
    previousFingerprint: 'aaaa1111',
    previousFingerprintAt: t0,
    debounceHours: 12,
    now: t0 + 12 * 3600_000 + 1
  })
  assert.equal(unchangedExpired.changed, false)
  assert.equal(unchangedExpired.debounced, false)

  const changed = worker.evaluateDebounce({
    fingerprint: 'bbbb2222',
    previousFingerprint: 'aaaa1111',
    previousFingerprintAt: t0,
    debounceHours: 12,
    now: t0 + 60_000
  })
  assert.equal(changed.changed, true)
  assert.equal(changed.debounced, false)

  const forced = worker.evaluateDebounce({
    fingerprint: 'aaaa1111',
    previousFingerprint: 'aaaa1111',
    previousFingerprintAt: t0,
    debounceHours: 12,
    now: t0 + 60_000,
    force: true
  })
  assert.equal(forced.debounced, false)
})

test('scanRepository normalizes GraphQL batch response, detects sibling file collisions, and ranks buckets', () => {
  const calls = []
  const fakeGraphql = (_query, vars) => {
    calls.push(vars)
    return {
      data: {
        search: {
          issueCount: 3,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              number: 23292,
              title: 'fix(desktop): ci failure',
              url: 'https://github.com/makecindy/cindy/pull/23292',
              state: 'OPEN',
              isDraft: false,
              baseRefName: 'main',
              headRefName: 'fix/ci-23292',
              headRefOid: '1111111111111111',
              isCrossRepository: false,
              mergeable: 'MERGEABLE',
              reviewDecision: 'REVIEW_REQUIRED',
              author: { login: 'qsoyq' },
              labels: { nodes: [] },
              comments: { totalCount: 1 },
              reviews: { totalCount: 0 },
              reviewThreads: { totalCount: 0, nodes: [] },
              files: { nodes: [{ path: 'apps/desktop/src/shared.ts' }] },
              commits: {
                nodes: [{
                  commit: {
                    oid: '1111111111111111',
                    statusCheckRollup: {
                      state: 'FAILURE',
                      contexts: {
                        nodes: [{ __typename: 'CheckRun', name: 'verify-checks', status: 'COMPLETED', conclusion: 'FAILURE' }]
                      }
                    }
                  }
                }]
              }
            },
            {
              number: 24060,
              title: 'fix(core): merge conflict',
              url: 'https://github.com/makecindy/cindy/pull/24060',
              state: 'OPEN',
              isDraft: false,
              baseRefName: 'main',
              headRefName: 'fix/conflict-24060',
              headRefOid: '2222222222222222',
              isCrossRepository: false,
              mergeable: 'CONFLICTING',
              reviewDecision: 'REVIEW_REQUIRED',
              author: { login: 'qsoyq' },
              labels: { nodes: [] },
              comments: { totalCount: 0 },
              reviews: { totalCount: 0 },
              reviewThreads: {
                totalCount: 2,
                nodes: [
                  { isResolved: false, isOutdated: false, path: 'apps/desktop/src/shared.ts' },
                  { isResolved: false, isOutdated: true, path: 'apps/desktop/src/old.ts' }
                ]
              },
              files: { nodes: [{ path: 'apps/desktop/src/shared.ts' }, { path: 'apps/desktop/src/extra.ts' }] },
              commits: { nodes: [{ commit: { oid: '2222222222222222', statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] }
            },
            {
              number: 25182,
              title: 'feat: waiting discussion',
              url: 'https://github.com/makecindy/cindy/pull/25182',
              state: 'OPEN',
              isDraft: false,
              baseRefName: 'main',
              headRefName: 'feat/hold',
              headRefOid: '3333333333333333',
              isCrossRepository: false,
              mergeable: 'UNKNOWN',
              reviewDecision: 'REVIEW_REQUIRED',
              author: { login: 'qsoyq' },
              labels: { nodes: [{ name: 'awaiting-discussion' }] },
              comments: { totalCount: 0 },
              reviews: { totalCount: 0 },
              reviewThreads: { totalCount: 0, nodes: [] },
              files: { nodes: [{ path: 'README.md' }] },
              commits: { nodes: [{ commit: { oid: '3333333333333333', statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] }
            }
          ]
        }
      }
    }
  }

  const res = worker.scanRepository({
    repo: 'makecindy/cindy',
    author: 'qsoyq',
    policy: { holdLabels: ['awaiting-discussion'], priorityPrs: [] },
    graphqlRunner: fakeGraphql
  })

  assert.equal(calls.length, 1)
  assert.equal(res.counts.actionable, 2)
  assert.equal(res.counts.waiting_human, 1)
  // Merge conflict ranks ahead of CI failure when no explicit priority override.
  assert.equal(res.items[0].number, 24060)
  assert.equal(res.items[0].unresolvedThreads, 1)
  assert.equal(res.items[0].outdatedUnresolvedThreads, 1)
  assert.deepEqual(res.items[0].siblingPrs, [23292])
  assert.equal(res.items[1].number, 23292)
  assert.deepEqual(res.items[1].siblingPrs, [24060])
  assert.equal(res.collisions.length, 1)
  assert.equal(res.collisions[0].path, 'apps/desktop/src/shared.ts')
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

test('prepareSlot executes real reusable worktree switch: preserves node_modules, anchors unpushed commits, cleans dist, and gates install on lockfile hash', () => {
  const sandbox = mkdtempSync(join(tmpdir(), 'shuttle-slot-test-'))
  const repoDir = join(sandbox, 'repo')
  const slotsRoot = join(sandbox, 'slots')
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

  try {
    mkdirSync(repoDir, { recursive: true })
    git(repoDir, ['init', '-b', 'main'])
    git(repoDir, ['config', 'user.email', 'shuttle-test@example.com'])
    git(repoDir, ['config', 'user.name', 'Shuttle Test'])

    writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\npackages/*/dist/\n*.tsbuildinfo\n')
    writeFileSync(join(repoDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n# v1\n')
    writeFileSync(join(repoDir, 'index.js'), 'console.log("base")\n')
    git(repoDir, ['add', '.'])
    git(repoDir, ['commit', '-m', 'base'])
    const baseSha = git(repoDir, ['rev-parse', 'HEAD'])

    // Create a second commit with a changed lockfile (simulating PR #200).
    git(repoDir, ['checkout', '-b', 'pr-200'])
    writeFileSync(join(repoDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n# v2\n')
    writeFileSync(join(repoDir, 'index.js'), 'console.log("pr-200")\n')
    git(repoDir, ['add', '.'])
    git(repoDir, ['commit', '-m', 'pr 200'])
    const pr200Sha = git(repoDir, ['rev-parse', 'HEAD'])
    git(repoDir, ['checkout', 'main'])

    // 1) Initialize slot-1 on baseSha (PR #100).
    const prep1 = worker.prepareSlot({
      repoPath: repoDir,
      worktreeRoot: slotsRoot,
      slotId: 'slot-1',
      targetPr: 100,
      targetSha: baseSha,
      fetchRemote: false,
      skipInstall: true
    })
    assert.equal(prep1.ok, true)
    assert.equal(prep1.branch, 'shuttle/pr-100')
    assert.equal(prep1.headSha, baseSha)

    // Populate ignored node_modules (MUST survive), dist + tsbuildinfo (MUST be cleaned),
    // and an unpushed local commit (MUST be anchored at refs/shuttle/held/100).
    mkdirSync(join(prep1.slotPath, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(prep1.slotPath, 'node_modules', 'pkg', 'marker.txt'), 'keep-me')
    mkdirSync(join(prep1.slotPath, 'packages', 'core', 'dist'), { recursive: true })
    writeFileSync(join(prep1.slotPath, 'packages', 'core', 'dist', 'out.js'), 'stale')
    writeFileSync(join(prep1.slotPath, 'tsconfig.tsbuildinfo'), 'stale-buildinfo')
    writeFileSync(join(prep1.slotPath, 'local-wip.js'), 'wip')
    git(prep1.slotPath, ['add', 'local-wip.js'])
    git(prep1.slotPath, ['commit', '-m', 'unpushed local wip'])
    const heldSha = git(prep1.slotPath, ['rev-parse', 'HEAD'])

    // 2) Switch slot-1 to PR #200 (different lockfile).
    const prep2 = worker.prepareSlot({
      repoPath: repoDir,
      worktreeRoot: slotsRoot,
      slotId: 'slot-1',
      previousPr: 100,
      targetPr: 200,
      targetSha: pr200Sha,
      fetchRemote: false,
      skipInstall: true
    })
    assert.equal(prep2.ok, true)
    assert.equal(prep2.branch, 'shuttle/pr-200')
    assert.equal(prep2.headSha, pr200Sha)
    assert.equal(prep2.previousHeldRef, 'refs/shuttle/held/100')
    assert.equal(git(repoDir, ['rev-parse', 'refs/shuttle/held/100']), heldSha)
    assert.equal(prep2.needsInstall, true)
    assert.equal(existsSync(join(prep2.slotPath, 'node_modules', 'pkg', 'marker.txt')), true, 'node_modules must be preserved')
    assert.equal(existsSync(join(prep2.slotPath, 'packages', 'core', 'dist')), false, 'dist artifact must be cleaned')
    assert.equal(existsSync(join(prep2.slotPath, 'tsconfig.tsbuildinfo')), false, 'tsbuildinfo must be cleaned')
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('main runtime handles /kv persistence, Phase 1 scan, Phase 2 serial dispatch, receipt parsing, slot release, and per-PR 12h debounce', async () => {
  let kvBody = {}
  const fakeFetch = async (url, init) => {
    if (url === '/kv' && (!init || init.method === 'GET')) {
      return { ok: true, status: 200, async json() { return kvBody } }
    }
    if (url === '/kv' && init?.method === 'PUT') {
      kvBody = JSON.parse(init.body)
      return { ok: true, status: 204 }
    }
    return { ok: false, status: 404 }
  }

  let runStatus = 'running'
  const notifications = []
  const badges = []
  let now = 1_700_000_000_000

  const host = {
    async send(msg) {
      if (msg.type === 'notify') notifications.push(msg)
      if (msg.type === 'badge') badges.push(msg)
      return { ok: true }
    },
    async pickModel() {
      return { ok: true, route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5', effort: 'medium', fastMode: false } }
    },
    tasks: {
      async capabilities() { return { remoteRoutes: true } },
      async create(args) { return { taskId: 'task-1', revision: 1, title: args.title } },
      async send() { return { runId: 'run-1' } },
      async getRun() { return { runId: 'run-1', status: runStatus } },
      async readMessages() {
        return {
          messages: [{
            role: 'assistant',
            text: 'Fixed check.\n```shuttle-receipt\n{"pr":23292,"expectedHeadSha":"aaaa1111","finalHeadSha":"bbbb2222","outcome":"pushed","summary":"Fixed verify-checks"}\n```'
          }]
        }
      }
    },
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          return {
            ok: true,
            result: {
              ok: true,
              repo: params.repo,
              author: params.author || null,
              scannedAt: now,
              pagesFetched: 1,
              totalOpenPrs: 1,
              fetchedPrs: 1,
              truncated: false,
              fingerprint: 'fp-scan-1',
              debounce: { changed: true, debounced: false, debounceHours: 12, elapsedMs: 0, remainingMs: 0, nextWakeAt: now + 12 * 3600_000 },
              counts: { actionable: 1, waiting_ci: 0, waiting_human: 0, blocked: 0, ready: 0, excluded: 0 },
              collisions: [],
              items: [{
                number: 23292,
                title: 'fix(desktop): ci check',
                url: 'https://github.com/makecindy/cindy/pull/23292',
                author: 'qsoyq',
                isDraft: false,
                baseRefName: 'main',
                headRefName: 'fix/23292',
                headRefOid: 'aaaa1111aaaa1111',
                isCrossRepository: false,
                mergeable: 'MERGEABLE',
                mergeableUnknown: false,
                reviewDecision: 'REVIEW_REQUIRED',
                labels: [],
                unresolvedThreads: 0,
                unresolvedPaths: [],
                failedChecks: ['verify-checks'],
                pendingChecks: [],
                siblingPrs: [17219],
                prFingerprint: 'prfp-23292-v1',
                bucket: 'actionable',
                reason: 'ci-failed',
                actionKinds: ['ci-failed']
              }]
            }
          }
        }
        if (method === 'shuttle/prepare-slot') {
          return {
            ok: true,
            result: {
              ok: true,
              slotId: params.slotId,
              slotPath: '/tmp/slots/slot-1',
              branch: `shuttle/pr-${params.targetPr}`,
              headSha: params.targetSha,
              previousHeldRef: null,
              lockfileHashAfter: 'lock-1',
              needsInstall: false,
              installed: false
            }
          }
        }
        if (method === 'shuttle/release-slot') {
          return { ok: true, result: { ok: true, lockfileHash: 'lock-1', dirty: false } }
        }
        return { ok: true, result: worker.handleRpc(method, params) }
      }
    }
  }

  const rt = main.createRuntime(host, { fetch: fakeFetch, now: () => now, enableTimer: false })
  try {
    await rt.handleUiRequest({
      action: 'save-config',
      payload: { repo: 'makecindy/cindy', author: 'qsoyq', worktreeRoot: '/tmp/slots', slotCount: 1 }
    })
    const picked = await rt.handleUiRequest({ action: 'pick-model' })
    assert.equal(picked.config.route.model, 'gpt-5')
    assert.equal(kvBody.config.repo, 'makecindy/cindy')

    const scan = await rt.handleTool('shuttle_scan', {})
    assert.equal(scan.ok, true)
    assert.equal(scan.counts.actionable, 1)
    assert.equal(badges.at(-1).unread, true)

    // Dry-run dispatch returns switch plan + prompt without consuming the slot.
    const dry = await rt.handleTool('shuttle_dispatch', { dryRun: true })
    assert.equal(dry.ok, true)
    assert.equal(dry.dryRun, true)
    assert.equal(dry.plan.branch, 'shuttle/pr-23292')
    assert.match(dry.prompt, /#17219/)

    // Real dispatch locks slot-1 and starts task-1 / run-1.
    const disp = await rt.handleTool('shuttle_dispatch', { allowPush: true })
    assert.equal(disp.ok, true)
    assert.equal(disp.dispatched, true)
    assert.equal(disp.taskId, 'task-1')

    // Second dispatch while running is rejected because all slots are busy.
    const busy = await rt.handleTool('shuttle_dispatch', { pr: 23292 })
    assert.equal(busy.ok, false)
    assert.equal(busy.errorCode, 'SLOTS_BUSY')

    // Complete run -> reconcile releases slot-1 and notifies user.
    runStatus = 'completed'
    now += 60_000
    const statusAfter = await rt.handleTool('shuttle_status', {})
    assert.equal(statusAfter.slots[0].status, 'idle')
    assert.equal(statusAfter.slots[0].lastOutcome, 'pushed')
    assert.equal(notifications.at(-1).tone, 'success')

    // Immediate re-dispatch on same unchanged prFingerprint is blocked by 12h per-PR debounce.
    const debounced = await rt.handleTool('shuttle_dispatch', {})
    assert.equal(debounced.ok, true)
    assert.equal(debounced.dispatched, false)
    assert.equal(debounced.reason, 'no-eligible-actionable-pr')
  } finally {
    rt.dispose()
  }
})

test('bindHostMessages reads msg.tool and emits valid Cindy tool-result payloads for success, business error, and reserved error codes', async () => {
  const sent = []
  let listener = null
  const host = {
    onHostMessage(fn) { listener = fn },
    async send(msg) { sent.push(msg); return { ok: true } }
  }
  const fakeFetch = async (url, init) => {
    if (url === '/kv' && (!init || init.method === 'GET')) {
      return { ok: true, status: 200, async json() { return {} } }
    }
    if (url === '/kv' && init?.method === 'PUT') {
      return { ok: true, status: 204 }
    }
    return { ok: false, status: 404 }
  }

  const rt = main.createRuntime(host, { fetch: fakeFetch, enableTimer: false })
  try {
    main.bindHostMessages(rt, host)
    assert.equal(typeof listener, 'function')

    // Non tool-call messages are ignored.
    await listener({ type: 'host-context-changed', context: { locale: 'zh-CN' } })
    assert.equal(sent.length, 0)

    // 1. Cindy host sends tool name in msg.tool (without msg.name).
    await listener({ type: 'tool-call', callId: 'call-status-1', tool: 'shuttle_status', args: {} })
    const okReply = sent.at(-1)
    assert.equal(okReply.type, 'tool-result')
    assert.equal(okReply.callId, 'call-status-1')
    assert.equal(okReply.ok, true)
    assert.equal('error' in okReply, false)
    assert.equal(okReply.result.counts.actionable, 0)

    // 2. Business error ({ ok: false, errorCode, message }) maps to flat Cindy error payload.
    await listener({ type: 'tool-call', callId: 'call-scan-1', tool: 'shuttle_scan', args: {} })
    const bizErr = sent.at(-1)
    assert.equal(bizErr.type, 'tool-result')
    assert.equal(bizErr.callId, 'call-scan-1')
    assert.equal(bizErr.ok, false)
    assert.equal(bizErr.errorCode, 'REPO_NOT_CONFIGURED')
    assert.match(bizErr.message, /Target repository is not configured/i)
    assert.equal('error' in bizErr, false)

    // 3. Thrown error with host-reserved code (INTERNAL / TIMEOUT) is sanitized to SHUTTLE_ERROR.
    const throwingRuntime = {
      async handleTool() {
        throw Object.assign(new Error('Worker pipe broken'), { code: 'INTERNAL' })
      }
    }
    let throwListener = null
    const throwSent = []
    main.bindHostMessages(throwingRuntime, {
      onHostMessage(fn) { throwListener = fn },
      async send(msg) { throwSent.push(msg); return { ok: true } }
    })
    await throwListener({ type: 'tool-call', callId: 'call-throw-1', tool: 'shuttle_status', args: {} })
    assert.deepEqual(throwSent[0], {
      type: 'tool-result',
      callId: 'call-throw-1',
      ok: false,
      errorCode: 'SHUTTLE_ERROR',
      message: 'Worker pipe broken'
    })
    assert.equal(main.sanitizeErrorCode('TIMEOUT'), 'SHUTTLE_ERROR')
    assert.equal(main.sanitizeErrorCode('GHOST_CRASHED'), 'SHUTTLE_ERROR')
    assert.equal(main.sanitizeErrorCode('CUSTOM_CODE'), 'CUSTOM_CODE')
  } finally {
    rt.dispose()
  }
})
