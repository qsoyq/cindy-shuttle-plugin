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
  assert.equal(manifest.showTaskPreferences, false)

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
  assert.equal(manifest.agent.hiddenTasks, true)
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

  // MERGEABLE <-> UNKNOWN recalculation jitter must NOT change either queue or per-PR fingerprint.
  const asMergeable = { ...basePr, mergeable: 'MERGEABLE' }
  assert.equal(worker.computeStableFingerprint([asMergeable]).fingerprint, fp1.fingerprint)
  assert.equal(worker.computePrFingerprint(asMergeable), worker.computePrFingerprint(basePr))

  // Only an actual CONFLICTING state transition changes the stable fingerprint.
  const asConflicting = { ...basePr, mergeable: 'CONFLICTING' }
  assert.notEqual(worker.computeStableFingerprint([asConflicting]).fingerprint, fp1.fingerprint)
  assert.notEqual(worker.computePrFingerprint(asConflicting), worker.computePrFingerprint(basePr))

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
    graphqlRunner: fakeGraphql,
    activePrTriggersProvider: () => []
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

    // Real dispatch is rejected until permissionMode is explicitly chosen.
    const noPerm = await rt.handleTool('shuttle_dispatch', { allowPush: true })
    assert.equal(noPerm.ok, false)
    assert.equal(noPerm.errorCode, 'PERMISSION_NOT_CONFIGURED')

    await rt.handleUiRequest({ action: 'save-config', payload: { permissionMode: 'auto' } })

    // Real dispatch locks slot-1 and starts task-1 / run-1.
    const disp = await rt.handleTool('shuttle_dispatch', { allowPush: true })
    assert.equal(disp.ok, true)
    assert.equal(disp.dispatched, true)
    assert.equal(disp.taskId, 'task-1')

    // Second explicit dispatch for the same active PR is rejected with PR_ALREADY_ACTIVE.
    const busy = await rt.handleTool('shuttle_dispatch', { pr: 23292 })
    assert.equal(busy.ok, false)
    assert.equal(busy.errorCode, 'PR_ALREADY_ACTIVE')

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

test('worker auto-starts JSON-RPC stdio server when loaded via createRequire under __CINDY_NODE__', () => {
  assert.equal(worker.shouldAutoStartStdioServer(false, false), false)
  assert.equal(worker.shouldAutoStartStdioServer(true, false), true)
  assert.equal(worker.shouldAutoStartStdioServer(false, true), true)

  // End-to-end simulation of Cindy Desktop nodeRuntimeWorkerProcess.ts loading worker.cjs via createRequire.
  const workerPath = join(process.cwd(), PLUGIN_DIR, 'node', 'worker.cjs')
  const script = `
    const { createRequire } = require('node:module');
    globalThis.__CINDY_NODE__ = {};
    createRequire(${JSON.stringify(workerPath)})(${JSON.stringify(workerPath)});
  `
  const stdout = execFileSync(process.execPath, ['-e', script], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'shuttle/health', params: {} }) + '\n',
    encoding: 'utf8',
    timeout: 10000
  })
  const reply = JSON.parse(stdout.trim())
  assert.equal(reply.jsonrpc, '2.0')
  assert.equal(reply.id, 7)
  assert.equal(reply.result.ok, true)
})

test('fork-aware remote resolution picks upstream for PR fetch and origin for fork push', () => {
  assert.equal(worker.parseGithubRepoSlug('git@github.com:makecindy/cindy.git'), 'makecindy/cindy')
  assert.equal(worker.parseGithubRepoSlug('https://github.com/qsoyq/cindy'), 'qsoyq/cindy')
  assert.equal(worker.parseGithubRepoSlug('ssh://git@github.com/Org/Repo.git'), 'org/repo')

  const tmpRoot = mkdtempSync(join(tmpdir(), 'shuttle-fork-'))
  try {
    const upstreamBare = join(tmpRoot, 'upstream.git')
    const originBare = join(tmpRoot, 'origin.git')
    const localRepo = join(tmpRoot, 'local')
    const slotsRoot = join(tmpRoot, 'slots')
    const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

    mkdirSync(upstreamBare)
    mkdirSync(originBare)
    git(upstreamBare, ['init', '--bare'])
    git(originBare, ['init', '--bare'])

    // Create seed commit + PR commit only in upstream refs/pull/42/head (simulating fork workflow).
    const seed = join(tmpRoot, 'seed')
    mkdirSync(seed)
    git(seed, ['init', '-b', 'main'])
    git(seed, ['config', 'user.email', 'test@example.com'])
    git(seed, ['config', 'user.name', 'Test'])
    writeFileSync(join(seed, 'index.js'), 'console.log("base")\n')
    git(seed, ['add', '.'])
    git(seed, ['commit', '-m', 'base'])
    git(seed, ['remote', 'add', 'upstream', upstreamBare])
    git(seed, ['remote', 'add', 'origin', originBare])
    git(seed, ['push', 'upstream', 'main'])
    git(seed, ['push', 'origin', 'main'])

    git(seed, ['checkout', '-b', 'feat/fork-fix'])
    writeFileSync(join(seed, 'index.js'), 'console.log("pr-42")\n')
    git(seed, ['commit', '-am', 'pr 42 commit'])
    const pr42Sha = git(seed, ['rev-parse', 'HEAD'])
    git(seed, ['push', 'upstream', 'HEAD:refs/pull/42/head'])
    git(seed, ['push', 'origin', 'HEAD:refs/heads/feat/fork-fix'])

    // Clone originBare locally, add upstreamBare, and also test slug matching via URL config.
    git(tmpRoot, ['clone', originBare, localRepo])
    git(localRepo, ['remote', 'add', 'upstream', upstreamBare])
    git(localRepo, ['config', 'user.email', 'test@example.com'])
    git(localRepo, ['config', 'user.name', 'Test'])

    // Verify parseGithubRepoSlug + resolveRemoteForRepo with GitHub URLs.
    const urlRepo = join(tmpRoot, 'url-check')
    mkdirSync(urlRepo)
    git(urlRepo, ['init', '-b', 'main'])
    git(urlRepo, ['remote', 'add', 'origin', 'git@github.com:qsoyq/cindy.git'])
    git(urlRepo, ['remote', 'add', 'upstream', 'git@github.com:makecindy/cindy.git'])
    assert.equal(worker.resolveRemoteForRepo(urlRepo, 'makecindy/cindy', 'origin'), 'upstream')
    assert.equal(worker.resolveRemoteForRepo(urlRepo, 'qsoyq/cindy', null), 'origin')

    // Prepare slot fetching refs/pull/42/head from explicit upstream remote.
    const prep = worker.prepareSlot({
      repoPath: localRepo,
      worktreeRoot: slotsRoot,
      slotId: 'slot-1',
      targetPr: 42,
      targetSha: pr42Sha,
      remote: 'upstream',
      skipInstall: true
    })
    assert.equal(prep.ok, true)
    assert.equal(prep.fetchRemote, 'upstream')
    assert.equal(prep.headSha, pr42Sha)

    // Make a fix commit inside slot and push to fork origin with lease.
    writeFileSync(join(prep.slotPath, 'index.js'), 'console.log("pr-42-fixed")\n')
    git(prep.slotPath, ['commit', '-am', 'fix pr 42'])
    const pushed = worker.pushSlotLease({
      slotPath: prep.slotPath,
      pr: 42,
      headRefName: 'feat/fork-fix',
      expectedHeadSha: pr42Sha,
      isCrossRepository: true,
      allowCrossRepoPush: true,
      remote: 'origin'
    })
    assert.equal(pushed.ok, true)
    assert.equal(pushed.pushed, true)
    assert.equal(pushed.remote, 'origin')
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('pause/exclude immediately block dispatch without rescan, lastRepo flows to dryRun, and compactStateForKv stays under 64KB', async () => {
  let kvState = {}
  const fakeFetch = async (url, init) => {
    if (url === '/kv' && (!init || init.method === 'GET')) {
      return { ok: true, status: 200, async json() { return kvState } }
    }
    if (url === '/kv' && init?.method === 'PUT') {
      kvState = JSON.parse(init.body)
      return { ok: true, status: 204 }
    }
    return { ok: false, status: 404 }
  }
  const host = {
    async send() { return { ok: true } },
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          return {
            ok: true,
            result: worker.scanRepository({
              repo: params.repo,
              author: params.author,
              policy: params.policy,
              debounce: params.debounce,
              graphqlRunner: () => ({
                data: {
                  search: {
                    issueCount: 1,
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{
                      number: 23292,
                      title: 'Already tracked by XD-Win schedule',
                      url: 'https://github.com/makecindy/cindy/pull/23292',
                      state: 'OPEN',
                      isDraft: false,
                      baseRefName: 'main',
                      headRefName: 'cindy/optimistic-torvalds',
                      headRefOid: 'ab7b66483b808201970de90b2b16a4ac9e2d12f2',
                      isCrossRepository: true,
                      headRepository: { nameWithOwner: 'qsoyq/cindy' },
                      mergeable: 'UNKNOWN',
                      reviewDecision: 'REVIEW_REQUIRED',
                      author: { login: 'qsoyq' },
                      labels: { nodes: [] },
                      comments: { totalCount: 1 },
                      reviews: { totalCount: 0 },
                      reviewThreads: { totalCount: 0, nodes: [] },
                      files: { nodes: [{ path: 'apps/desktop/src/a.ts' }] },
                      commits: {
                        nodes: [{
                          commit: {
                            oid: 'ab7b66483b808201970de90b2b16a4ac9e2d12f2',
                            statusCheckRollup: {
                              state: 'FAILURE',
                              contexts: { nodes: [{ name: 'verify-checks', status: 'COMPLETED', conclusion: 'FAILURE' }] }
                            }
                          }
                        }]
                      }
                    }]
                  }
                }
              })
            })
          }
        }
        return { ok: true, result: worker.handleRpc(method, params) }
      }
    }
  }

  const rt = main.createRuntime(host, { fetch: fakeFetch, enableTimer: false })
  try {
    // Scan with explicit repo param while config.repo is still unset.
    const scan = await rt.handleTool('shuttle_scan', { repo: 'makecindy/cindy', author: 'qsoyq' })
    assert.equal(scan.ok, true)
    assert.equal(scan.counts.actionable, 1)

    // dryRun uses state.lastRepo fallback and includes fork repo info in prompt.
    const dry = await rt.handleTool('shuttle_dispatch', { pr: 23292, dryRun: true })
    assert.equal(dry.ok, true)
    assert.match(dry.prompt, /仓库：makecindy\/cindy/)
    assert.match(dry.prompt, /qsoyq\/cindy/)

    // Excluding PR #23292 immediately moves it out of actionable and blocks dispatch without rescanning.
    const excl = await rt.handleTool('shuttle_control', { action: 'exclude', pr: 23292, reason: 'owned by XD-Win schedule' })
    assert.equal(excl.ok, true)
    const statusAfterExcl = await rt.handleTool('shuttle_status', {})
    assert.equal(statusAfterExcl.counts.actionable, 0)
    assert.equal(statusAfterExcl.counts.excluded, 1)

    const autoDisp = await rt.handleTool('shuttle_dispatch', {})
    assert.equal(autoDisp.ok, true)
    assert.equal(autoDisp.dispatched, false)
    assert.equal(autoDisp.reason, 'no-eligible-actionable-pr')

    const explicitDisp = await rt.handleTool('shuttle_dispatch', { pr: 23292, dryRun: true })
    assert.equal(explicitDisp.ok, false)
    assert.equal(explicitDisp.errorCode, 'PR_EXCLUDED')
  } finally {
    rt.dispose()
  }

  // Verify KV byte-budget guard keeps 100 heavy PRs strictly under 54KB (well below Cindy's 64KB limit).
  const heavyItems = Array.from({ length: 100 }, (_, i) => ({
    number: 20000 + i,
    title: 'fix(desktop): '.repeat(10) + i,
    url: `https://github.com/makecindy/cindy/pull/${20000 + i}`,
    author: 'qsoyq',
    baseRefName: 'main',
    headRefName: `fix/very-long-branch-name-for-pr-${20000 + i}`,
    headRefOid: '0123456789abcdef0123456789abcdef01234567',
    isCrossRepository: true,
    headRepository: 'qsoyq/cindy',
    mergeable: 'UNKNOWN',
    reviewDecision: 'REVIEW_REQUIRED',
    labels: ['awaiting-discussion', 'touches:core', 'touches:security', 'touches:product-ui'],
    unresolvedPaths: ['apps/desktop/src/main/some/deeply/nested/path/file.ts'],
    failedChecks: i < 3 ? ['verify-checks', 'Linux desktop unit tests (1/8)'] : [],
    pendingChecks: ['Host regressions (ubuntu-latest, 1/8)', 'Windows desktop unit tests (1/8)'],
    siblingPrs: [10001, 10002, 10003, 10004, 10005],
    prFingerprint: 'abcdef0123456789',
    bucket: i < 3 ? 'actionable' : 'waiting_human',
    reason: i < 3 ? 'ci-failed' : 'awaiting-review',
    actionKinds: i < 3 ? ['ci-failed'] : []
  }))
  const compacted = main.compactStateForKv({ ...main.defaultState(), items: heavyItems })
  const bytes = Buffer.byteLength(JSON.stringify(compacted), 'utf8')
  assert.ok(bytes <= 54000, `Expected compact state <= 54000 bytes, got ${bytes}`)
  assert.equal(compacted.items.filter(it => it.bucket === 'actionable').length, 3)
})

test('managedPrs allowlist mode restricts classification and dispatch to pilot PRs via manage/unmanage', async () => {
  const prA = {
    number: 101,
    title: 'Pilot PR',
    url: 'https://github.com/makecindy/cindy/pull/101',
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    headRefName: 'fix/pilot-101',
    headRefOid: '1111111111111111111111111111111111111111',
    isCrossRepository: true,
    headRepository: { nameWithOwner: 'qsoyq/cindy' },
    mergeable: 'MERGEABLE',
    reviewDecision: 'REVIEW_REQUIRED',
    author: { login: 'qsoyq' },
    labels: { nodes: [] },
    comments: { totalCount: 0 },
    reviews: { totalCount: 0 },
    reviewThreads: { totalCount: 0, nodes: [] },
    files: { nodes: [{ path: 'src/shared.ts' }] },
    commits: {
      nodes: [{
        commit: {
          oid: '1111111111111111111111111111111111111111',
          statusCheckRollup: {
            state: 'FAILURE',
            contexts: { nodes: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }] }
          }
        }
      }]
    }
  }
  const prB = {
    ...prA,
    number: 102,
    title: 'Externally tracked PR',
    url: 'https://github.com/makecindy/cindy/pull/102',
    headRefName: 'fix/external-102',
    headRefOid: '2222222222222222222222222222222222222222'
  }

  // Worker classifyPrBucket respects managedPrs allowlist.
  assert.equal(worker.classifyPrBucket(worker.normalizeGraphqlPr(prA), { managedPrs: [101] }).bucket, 'actionable')
  const clsB = worker.classifyPrBucket(worker.normalizeGraphqlPr(prB), { managedPrs: [101] })
  assert.equal(clsB.bucket, 'excluded')
  assert.equal(clsB.reason, 'not-in-managed-prs')

  // Runtime manage/unmanage control flow + sibling collision preserved across all PRs.
  let kvState = {}
  const fakeFetch = async (url, init) => {
    if (url === '/kv' && (!init || init.method === 'GET')) return { ok: true, status: 200, async json() { return kvState } }
    if (url === '/kv' && init?.method === 'PUT') { kvState = JSON.parse(init.body); return { ok: true, status: 204 } }
    return { ok: false, status: 404 }
  }
  const host = {
    async send() { return { ok: true } },
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          return {
            ok: true,
            result: worker.scanRepository({
              repo: params.repo,
              author: params.author,
              policy: params.policy,
              debounce: params.debounce,
              graphqlRunner: () => ({
                data: { search: { issueCount: 2, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [prA, prB] } }
              })
            })
          }
        }
        return { ok: true, result: worker.handleRpc(method, params) }
      }
    }
  }
  const rt = main.createRuntime(host, { fetch: fakeFetch, enableTimer: false })
  try {
    const scan1 = await rt.handleTool('shuttle_scan', { repo: 'makecindy/cindy', author: 'qsoyq' })
    assert.equal(scan1.counts.actionable, 2)

    // Enable pilot allowlist with PR #101 only.
    const managed = await rt.handleTool('shuttle_control', { action: 'manage', pr: 101 })
    assert.equal(managed.ok, true)
    assert.deepEqual(managed.managedPrs, [101])

    // Without rescan, PR #102 is immediately excluded and blocked from dispatch.
    const blocked = await rt.handleTool('shuttle_dispatch', { pr: 102, dryRun: true })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.errorCode, 'PR_NOT_MANAGED')

    // PR #101 remains dispatchable and still sees sibling collision with #102 after rescan.
    const scan2 = await rt.handleTool('shuttle_scan', { repo: 'makecindy/cindy', author: 'qsoyq', force: true })
    assert.equal(scan2.counts.actionable, 1)
    assert.equal(scan2.counts.excluded, 1)
    const item101 = scan2.items.find(i => i.number === 101)
    assert.deepEqual(item101.siblingPrs, [102])

    const dry101 = await rt.handleTool('shuttle_dispatch', { dryRun: true })
    assert.equal(dry101.ok, true)
    assert.equal(dry101.pr, 101)

    // Removing the last PR from managedPrs exits allowlist mode cleanly.
    const unmanaged = await rt.handleTool('shuttle_control', { action: 'unmanage', pr: 101 })
    assert.equal(unmanaged.ok, true)
    assert.deepEqual(unmanaged.managedPrs, [])
  } finally {
    rt.dispose()
  }
})

test('continuous batchCount chains PRs serially via watchTick, reads Cindy items/outputMessageId, anchors verified_local, and enforces unified holdLabels', async () => {
  // Default generic holdLabels (do-not-merge / wip / on-hold) zero-token skip in both full-repo and managedPrs modes,
  // while leaving repo-specific labels actionable unless configured.
  const doNotMergePr = worker.normalizeGraphqlPr({
    number: 300,
    title: 'Do-not-merge PR with CI failure',
    state: 'OPEN',
    labels: { nodes: [{ name: 'do-not-merge' }] },
    mergeable: 'MERGEABLE',
    commits: { nodes: [{ commit: { oid: 'aaaaaaa0', statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }] } } } }] }
  })
  assert.equal(worker.classifyPrBucket(doNotMergePr, { managedPrs: [] }).bucket, 'waiting_human')
  assert.equal(worker.classifyPrBucket(doNotMergePr, { managedPrs: [300] }).bucket, 'waiting_human')

  const discussionOnlyPr = worker.normalizeGraphqlPr({
    number: 301,
    title: 'Technical PR with awaiting-discussion only',
    state: 'OPEN',
    labels: { nodes: [{ name: 'awaiting-discussion' }] },
    mergeable: 'MERGEABLE',
    commits: { nodes: [{ commit: { oid: 'aaaaaaa1', statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }] } } } }] }
  })
  assert.equal(worker.classifyPrBucket(discussionOnlyPr, { managedPrs: [301] }).bucket, 'actionable')
  assert.equal(worker.classifyPrBucket(discussionOnlyPr, { holdLabels: ['awaiting-discussion'], managedPrs: [301] }).bucket, 'waiting_human')

  let kvBody = {}
  const fakeFetch = async (url, init) => {
    if (url === '/kv' && (!init || init.method === 'GET')) return { ok: true, status: 200, async json() { return kvBody } }
    if (url === '/kv' && init?.method === 'PUT') { kvBody = JSON.parse(init.body); return { ok: true, status: 204 } }
    return { ok: false, status: 404 }
  }

  const prs = [301, 302, 303].map((num, idx) => ({
    number: num,
    title: `Batch PR #${num}`,
    url: `https://github.com/makecindy/cindy/pull/${num}`,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    headRefName: `fix/batch-${num}`,
    headRefOid: `${idx + 1}`.repeat(40),
    isCrossRepository: true,
    headRepository: { nameWithOwner: 'qsoyq/cindy' },
    mergeable: 'MERGEABLE',
    reviewDecision: 'REVIEW_REQUIRED',
    author: { login: 'qsoyq' },
    labels: { nodes: [{ name: 'awaiting-discussion' }] },
    comments: { totalCount: 0 },
    reviews: { totalCount: 0 },
    reviewThreads: { totalCount: 0, nodes: [] },
    files: { nodes: [{ path: `src/f${num}.ts` }] },
    commits: {
      nodes: [{
        commit: {
          oid: `${idx + 1}`.repeat(40),
          statusCheckRollup: {
            state: 'FAILURE',
            contexts: { nodes: [{ name: 'verify-checks', status: 'COMPLETED', conclusion: 'FAILURE' }] }
          }
        }
      }]
    }
  }))

  let seq = 0
  let currentRun = null
  const createdPermissions = []
  const releasedCalls = []
  const host = {
    async send() { return { ok: true } },
    tasks: {
      async capabilities() { return { createPermissionMode: true } },
      async create(args) {
        seq++
        createdPermissions.push(args.permissionMode)
        return { taskId: `t-${seq}`, revision: 1 }
      },
      async send({ taskId }) {
        currentRun = { runId: `r-${seq}`, taskId, status: 'running', outputMessageId: `out-${seq}` }
        return { runId: currentRun.runId }
      },
      async getRun({ runId }) {
        assert.equal(runId, currentRun.runId)
        return { ...currentRun }
      },
      async readMessages({ after }) {
        if (!after) {
          return { items: [{ id: 'u-1', role: 'user', content: 'start' }], nextCursor: 'page-2' }
        }
        const prNum = 300 + seq
        return {
          items: [{
            id: `out-${seq}`,
            role: 'assistant',
            content: [{ type: 'text', text: `Fixed locally.\n\`\`\`shuttle-receipt\n{"pr":${prNum},"finalHeadSha":"deadbeef","outcome":"verified_local","summary":"local test green for #${prNum}"}\n\`\`\`` }]
          }],
          nextCursor: null
        }
      }
    },
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          return {
            ok: true,
            result: worker.scanRepository({
              repo: params.repo,
              author: params.author,
              policy: params.policy,
              debounce: params.debounce,
              graphqlRunner: () => ({
                data: { search: { issueCount: prs.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: prs } }
              })
            })
          }
        }
        if (method === 'shuttle/prepare-slot') {
          return {
            ok: true,
            result: {
              ok: true,
              slotId: params.slotId,
              slotPath: `/tmp/slots/${params.slotId}`,
              branch: `shuttle/pr-${params.targetPr}`,
              headSha: params.targetSha,
              fetchRemote: 'upstream',
              pushRemote: 'origin',
              previousHeldRef: null,
              lockfileHashAfter: 'lock-abc',
              needsInstall: false,
              installed: false
            }
          }
        }
        if (method === 'shuttle/release-slot') {
          releasedCalls.push(params)
          return { ok: true, result: { ok: true, lockfileHash: 'lock-abc', heldRef: params.anchorHeld ? `refs/shuttle/held/${params.pr}` : null } }
        }
        return { ok: true, result: worker.handleRpc(method, params) }
      }
    }
  }

  let now = 1_700_000_000_000
  const rt = main.createRuntime(host, { fetch: fakeFetch, now: () => now, enableTimer: false })
  try {
    const cfg = await rt.handleTool('shuttle_configure', {
      repo: 'makecindy/cindy',
      author: 'qsoyq',
      repoPath: '~/works/github/cindy',
      worktreeRoot: '/private/tmp/shuttle-slots-cindy',
      slotCount: 1,
      managedPrs: [301, 302, 303],
      permissionMode: 'auto',
      allowPush: false
    })
    assert.equal(cfg.ok, true)
    assert.deepEqual(cfg.config.managedPrs, [301, 302, 303])

    const scan = await rt.handleTool('shuttle_scan', { force: true })
    assert.equal(scan.counts.actionable, 3)

    // Without a model selected, real batch dispatch is refused and does not leave batch active.
    const noModel = await rt.handleTool('shuttle_dispatch', { batchCount: 3, allowPush: false })
    assert.equal(noModel.ok, false)
    assert.equal(noModel.errorCode, 'MODEL_NOT_CONFIGURED')
    assert.equal((await rt.handleTool('shuttle_status', {})).batch.active, false)

    // Select model + effort on plugin page, then start a 3-PR continuous batch.
    await rt.handleUiRequest({
      action: 'save-config',
      payload: { route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5', effort: 'high' } }
    })
    const d1 = await rt.handleTool('shuttle_dispatch', { batchCount: 3, allowPush: false })
    assert.equal(d1.ok, true)
    assert.equal(d1.pr, 301)
    assert.equal(d1.batch.active, true)
    assert.equal(d1.batch.target, 3)

    // Complete PR #301 -> watchTick reconciles, anchors heldRef, and immediately dispatches #302.
    currentRun.status = 'completed'
    now += 30_000
    const tick1 = await rt.watchTick()
    assert.equal(tick1.reconciled.length, 1)
    assert.equal(tick1.reconciled[0].receipt.outcome, 'verified_local')
    assert.equal(tick1.reconciled[0].heldRef, 'refs/shuttle/held/301')
    assert.equal(tick1.advanced.pr, 302)

    // Complete PR #302 -> watchTick immediately dispatches #303.
    currentRun.status = 'completed'
    now += 30_000
    const tick2 = await rt.watchTick()
    assert.equal(tick2.reconciled[0].pr, 302)
    assert.equal(tick2.advanced.pr, 303)

    // Complete PR #303 -> watchTick finishes batch cleanly with no further dispatch.
    currentRun.status = 'completed'
    now += 30_000
    const tick3 = await rt.watchTick()
    assert.equal(tick3.reconciled[0].pr, 303)
    assert.equal(tick3.advanced, null)

    const finalStatus = await rt.handleTool('shuttle_status', {})
    assert.equal(finalStatus.batch.active, false)
    assert.equal(finalStatus.batch.completed, 3)
    assert.equal(finalStatus.batch.failed, 0)
    assert.deepEqual(finalStatus.batch.prs, [301, 302, 303])
    assert.equal(finalStatus.recentRuns.length, 3)
    assert.deepEqual(createdPermissions, ['auto', 'auto', 'auto'])
    assert.equal(releasedCalls.every(c => c.anchorHeld === true), true)
  } finally {
    rt.dispose()
  }
})

test('sessionMode switches between unattended (hidden + auto-archive + reveal blockers) and debug (visible + auto-archive), with open-task UI action', async () => {
  let kvData = {}
  const fakeFetch = async (url, init = {}) => {
    if (url === '/kv' && (!init.method || init.method === 'GET')) {
      return { ok: true, status: 200, async json() { return kvData } }
    }
    if (url === '/kv' && init.method === 'PUT') {
      kvData = JSON.parse(init.body)
      return { ok: true, status: 204, async json() { return {} } }
    }
    throw new Error(`Unexpected fetch: ${url}`)
  }

  const createCalls = []
  const archivedIds = []
  const hiddenUpdates = []
  const openedIds = []
  let seq = 0
  let currentRun = null
  let nextOutcome = 'verified_local'

  const makePr = (num) => ({
    number: num,
    title: `fix(core): session mode test #${num}`,
    url: `https://github.com/makecindy/cindy/pull/${num}`,
    author: 'qsoyq',
    isDraft: false,
    baseRefName: 'main',
    headRefName: `fix/sm-${num}`,
    headRefOid: `${String(num).padStart(7, '0')}abcdef0123456789abcdef0123456789a`,
    isCrossRepository: true,
    headRepository: 'qsoyq/cindy',
    mergeable: 'MERGEABLE',
    mergeableUnknown: false,
    reviewDecision: 'REVIEW_REQUIRED',
    labels: [],
    unresolvedThreads: 0,
    unresolvedPaths: [],
    failedChecks: ['unit-test'],
    pendingChecks: [],
    pendingCheckCount: 0,
    siblingPrs: [],
    prFingerprint: `fp-sm-${num}`,
    bucket: 'actionable',
    reason: 'ci-failed',
    actionKinds: ['ci-failed']
  })

  const host = {
    async send() {},
    tasks: {
      async capabilities() { return { createPermissionMode: true } },
      async create(args) {
        seq++
        createCalls.push({ ...args })
        return { taskId: `task-sm-${seq}`, revision: 1 }
      },
      async send({ taskId }) {
        currentRun = { runId: `run-sm-${seq}`, taskId, status: 'running', outputMessageId: `msg-sm-${seq}` }
        return { runId: currentRun.runId }
      },
      async getRun({ runId }) {
        if (currentRun && currentRun.runId === runId) return { ...currentRun }
        return { runId, status: 'completed', outputMessageId: `msg-sm-${seq}` }
      },
      async readMessages({ taskId }) {
        return {
          items: [
            {
              id: `msg-sm-${seq}`,
              role: 'assistant',
              text: '```shuttle-receipt\n' + JSON.stringify({ outcome: nextOutcome, finalHeadSha: 'deadbeef', summary: `done ${taskId}` }) + '\n```'
            }
          ]
        }
      },
      async archive({ taskId }) { archivedIds.push(taskId); return { ok: true } },
      async setHidden({ taskId, hidden }) { hiddenUpdates.push({ taskId, hidden }); return { ok: true } },
      async open({ taskId }) { openedIds.push(taskId); return { opened: true, taskId } }
    },
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          const items = [401, 402, 403, 404].map(makePr)
          return {
            ok: true,
            result: {
              ok: true,
              repo: 'makecindy/cindy',
              author: 'qsoyq',
              totalOpenPrs: 4,
              counts: { actionable: 4, waiting_ci: 0, waiting_human: 0, blocked: 0, ready: 0, excluded: 0 },
              fingerprint: 'fp-sm-batch',
              debounce: { changed: true, debounced: false, debounceHours: 12, elapsedMs: 0, remainingMs: 0 },
              collisions: [],
              items
            }
          }
        }
        if (method === 'shuttle/prepare-slot') {
          return {
            ok: true,
            result: {
              ok: true,
              slotId: params.slotId,
              slotPath: `/tmp/slots/${params.slotId}`,
              branch: `shuttle/pr-${params.targetPr}`,
              headSha: params.targetSha,
              fetchRemote: 'upstream',
              pushRemote: 'origin',
              previousHeldRef: null,
              lockfileHashAfter: 'lock-sm',
              needsInstall: false,
              installed: false
            }
          }
        }
        if (method === 'shuttle/release-slot') {
          return { ok: true, result: { ok: true, lockfileHash: 'lock-sm', heldRef: null } }
        }
        return { ok: true, result: worker.handleRpc(method, params) }
      }
    }
  }

  let now = 1_700_000_000_000
  const rt = main.createRuntime(host, { fetch: fakeFetch, now: () => now, enableTimer: false })
  try {
    await rt.handleTool('shuttle_configure', {
      repo: 'makecindy/cindy',
      author: 'qsoyq',
      worktreeRoot: '/private/tmp/shuttle-slots-cindy',
      permissionMode: 'bypassPermissions',
      sessionMode: 'unattended'
    })
    await rt.handleUiRequest({
      action: 'save-config',
      payload: { route: { agentKind: 'acp', providerId: 'agy', model: 'gemini-4-neon', effort: 'high' } }
    })
    await rt.handleTool('shuttle_scan', { force: true })

    // 1) Mode A (unattended) + clean finish -> hidden: true on create, archived on finish, not revealed.
    nextOutcome = 'verified_local'
    const d1 = await rt.handleTool('shuttle_dispatch', { pr: 401, allowPush: false })
    assert.equal(d1.ok, true)
    assert.equal(d1.sessionMode, 'unattended')
    assert.equal(d1.hidden, true)
    assert.equal(createCalls[0].hidden, true)
    currentRun.status = 'completed'
    now += 20_000
    const r1 = await rt.reconcileActiveSlots()
    assert.equal(r1[0].archived, true)
    assert.equal(r1[0].revealed, false)
    assert.deepEqual(archivedIds, ['task-sm-1'])
    assert.deepEqual(hiddenUpdates, [])

    // 2) Mode A (unattended) + blocked_human -> hidden: true on create, revealed (setHidden: false) and NOT archived.
    nextOutcome = 'blocked_human'
    const d2 = await rt.handleTool('shuttle_dispatch', { pr: 402, allowPush: false })
    assert.equal(d2.ok, true)
    assert.equal(createCalls[1].hidden, true)
    currentRun.status = 'completed'
    now += 20_000
    const r2 = await rt.reconcileActiveSlots()
    assert.equal(r2[0].archived, false)
    assert.equal(r2[0].revealed, true)
    assert.deepEqual(archivedIds, ['task-sm-1'])
    assert.deepEqual(hiddenUpdates, [{ taskId: 'task-sm-2', hidden: false }])

    // 3) Switch to Mode B (debug) + clean finish -> visible on create (no hidden flag), auto-archived on finish.
    const cfgDebug = await rt.handleTool('shuttle_configure', { sessionMode: 'debug' })
    assert.equal(cfgDebug.config.sessionMode, 'debug')
    nextOutcome = 'verified_local'
    const d3 = await rt.handleTool('shuttle_dispatch', { pr: 403, allowPush: false })
    assert.equal(d3.ok, true)
    assert.equal(d3.sessionMode, 'debug')
    assert.equal(d3.hidden, false)
    assert.equal(createCalls[2].hidden, undefined)
    currentRun.status = 'completed'
    now += 20_000
    const r3 = await rt.reconcileActiveSlots()
    assert.equal(r3[0].archived, true)
    assert.equal(r3[0].revealed, false)
    assert.deepEqual(archivedIds, ['task-sm-1', 'task-sm-3'])

    // 4) Mode B (debug) + blocked_human -> visible on create, stays visible and NOT archived.
    nextOutcome = 'blocked_human'
    const d4 = await rt.handleTool('shuttle_dispatch', { pr: 404, allowPush: false })
    assert.equal(d4.ok, true)
    assert.equal(createCalls[3].hidden, undefined)
    currentRun.status = 'completed'
    now += 20_000
    const r4 = await rt.reconcileActiveSlots()
    assert.equal(r4[0].archived, false)
    assert.equal(r4[0].revealed, false)
    assert.deepEqual(archivedIds, ['task-sm-1', 'task-sm-3'])

    // 5) open-task UI action delegates to host.tasks.open.
    const openRes = await rt.handleUiRequest({ action: 'open-task', payload: { taskId: 'task-sm-1' } })
    assert.deepEqual(openRes, { ok: true, taskId: 'task-sm-1' })
    assert.deepEqual(openedIds, ['task-sm-1'])
  } finally {
    rt.dispose()
  }
})

test('0.2.6: discoverActivePrTriggers, zero-token external prTrigger avoidance, cindy-github pr delegation prompt, and 2-slot concurrent batching with sibling avoidance', async () => {
  // 1) Real SQLite read-only discovery of active Cindy prTrigger schedules.
  const tmpDir = mkdtempSync(join(tmpdir(), 'shuttle-sqlite-'))
  try {
    const { DatabaseSync } = require('node:sqlite')
    const dbPath = join(tmpDir, 'cindy-test-owner.db')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE schedules (id TEXT PRIMARY KEY, status TEXT, pr_trigger TEXT)')
    const ins = db.prepare('INSERT INTO schedules (id, status, pr_trigger) VALUES (?, ?, ?)')
    ins.run('s1', 'active', JSON.stringify({ url: 'https://github.com/makecindy/cindy/pull/504', change: 'any' }))
    ins.run('s2', 'paused', JSON.stringify({ url: 'https://github.com/makecindy/cindy/pull/501', change: 'any' }))
    ins.run('s3', 'active', JSON.stringify({ url: 'https://github.com/other/repo/pull/502', change: 'any' }))
    db.close()

    const discovered = worker.discoverActivePrTriggers({ repo: 'makecindy/cindy', dataDirs: [tmpDir] })
    assert.deepEqual(discovered, [504])
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }

  // 2) Verify shuttle-fix SKILL.md and buildFixPrompt delegate to cindy-github pr Skill with speed constraints.
  const skillMd = readFileSync('shuttle/skills/shuttle-fix/SKILL.md', 'utf8')
  assert.ok(skillMd.includes('cindy-github'), 'SKILL.md should delegate to cindy-github pr Skill')
  assert.ok(skillMd.includes('references/fix-round.md'), 'SKILL.md should reference fix-round.md')
  assert.ok(skillMd.includes('pr-snapshot.mjs'), 'SKILL.md should mention pr-snapshot.mjs')
  assert.ok(skillMd.includes('3–5 minute'), 'SKILL.md should specify 3-5 minute budget')

  // 3) True 2-slot concurrent batching + sibling collision avoidance + external prTrigger avoidance.
  let kvBody = {}
  const fakeFetch = async (url, init) => {
    if (url === '/kv' && (!init || init.method === 'GET')) return { ok: true, status: 200, async json() { return kvBody } }
    if (url === '/kv' && init?.method === 'PUT') { kvBody = JSON.parse(init.body); return { ok: true, status: 204 } }
    return { ok: false, status: 404 }
  }

  // #501 and #502 touch the same file (sibling collision); #503 touches a disjoint file;
  // #504 is externally followed by an active prTrigger; #505 has review-pr:product-gate hold label.
  const makePr = (num, files, labels = ['awaiting-discussion']) => ({
    number: num,
    title: `Concurrent PR #${num}`,
    url: `https://github.com/makecindy/cindy/pull/${num}`,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    headRefName: `fix/pr-${num}`,
    headRefOid: `${num}`.padEnd(40, 'a'),
    isCrossRepository: true,
    headRepository: { nameWithOwner: 'qsoyq/cindy' },
    mergeable: 'MERGEABLE',
    reviewDecision: 'REVIEW_REQUIRED',
    author: { login: 'qsoyq' },
    labels: { nodes: labels.map(name => ({ name })) },
    comments: { totalCount: 0 },
    reviews: { totalCount: 0 },
    reviewThreads: { totalCount: 0, nodes: [] },
    files: { nodes: files.map(path => ({ path })) },
    commits: {
      nodes: [{
        commit: {
          oid: `${num}`.padEnd(40, 'a'),
          statusCheckRollup: {
            state: 'FAILURE',
            contexts: { nodes: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }] }
          }
        }
      }]
    }
  })

  const rawNodes = [
    makePr(501, ['src/shared.ts']),
    makePr(502, ['src/shared.ts']),
    makePr(503, ['src/independent.ts']),
    makePr(504, ['src/external.ts']),
    makePr(505, ['src/gated.ts'], ['do-not-merge'])
  ]

  let seq = 0
  const runsById = new Map()
  const promptsByPr = new Map()
  const host = {
    send: async () => {},
    tasks: {
      async capabilities() { return { createPermissionMode: true } },
      async create(args) { seq++; return { taskId: `task-c-${seq}`, revision: 1, title: args.title } },
      async send(args) {
        const runId = `run-c-${seq}`
        const m = /PR：#(\d+)/.exec(args.text)
        const prNum = m ? Number(m[1]) : 0
        promptsByPr.set(prNum, args.text)
        runsById.set(runId, { runId, taskId: args.taskId, pr: prNum, status: 'running', outputMessageId: `msg-c-${seq}` })
        return { runId }
      },
      async getRun({ runId }) { return runsById.get(runId) || { status: 'running' } },
      async readMessages({ taskId }) {
        const run = [...runsById.values()].find(r => r.taskId === taskId)
        return {
          items: [{
            id: run.outputMessageId,
            role: 'assistant',
            text: `Done\n\`\`\`shuttle-receipt\n{"pr":${run.pr},"expectedHeadSha":"a","finalHeadSha":"b","outcome":"verified_local","summary":"Targeted fix ok"}\n\`\`\``
          }]
        }
      },
      async archive() { return { ok: true } },
      async setHidden() { return { ok: true } }
    },
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          return {
            ok: true,
            result: worker.scanRepository({
              ...params,
              graphqlRunner: () => ({ data: { search: { issueCount: rawNodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: rawNodes } } }),
              activePrTriggersProvider: () => [504]
            })
          }
        }
        if (method === 'shuttle/prepare-slot') {
          return {
            ok: true,
            result: {
              ok: true,
              slotId: params.slotId,
              slotPath: `/tmp/slots/${params.slotId}`,
              branch: `shuttle/pr-${params.targetPr}`,
              headSha: params.targetSha,
              fetchRemote: 'upstream',
              pushRemote: 'origin',
              previousHeldRef: null,
              lockfileHashAfter: 'lock-c',
              needsInstall: false,
              installed: false
            }
          }
        }
        if (method === 'shuttle/release-slot') {
          return { ok: true, result: { ok: true, lockfileHash: 'lock-c', heldRef: `refs/shuttle/held/${params.pr}` } }
        }
        return { ok: true, result: worker.handleRpc(method, params) }
      }
    }
  }

  let now = 1_700_000_000_000
  const rt = main.createRuntime(host, { fetch: fakeFetch, now: () => now, enableTimer: false })
  try {
    // Default slotCount is now 2 and autoAvoidExternalPrTriggers is true.
    await rt.handleTool('shuttle_configure', {
      repo: 'makecindy/cindy',
      author: 'qsoyq',
      repoPath: '~/works/github/cindy',
      worktreeRoot: '/private/tmp/shuttle-slots-cindy',
      permissionMode: 'auto',
      allowPush: false
    })
    await rt.handleUiRequest({
      action: 'save-config',
      payload: { route: { agentKind: 'acp', providerId: 'agy', model: 'gemini-4-neon', effort: 'medium' } }
    })

    const scan = await rt.handleTool('shuttle_scan', { force: true })
    assert.deepEqual(scan.autoExcludedPrs, [504])
    assert.equal(scan.counts.actionable, 3) // #501, #502, #503
    assert.equal(scan.counts.excluded, 1) // #504 auto-avoided
    assert.equal(scan.counts.waiting_human, 1) // #505 product-gate zero-token skipped
    assert.equal(scan.items.find(i => i.number === 504).reason, 'external-pr-trigger')
    assert.equal(scan.items.find(i => i.number === 505).reason, 'label:do-not-merge')

    // Explicitly dispatching externally-followed PR #504 without force is refused.
    const blockedExt = await rt.handleTool('shuttle_dispatch', { pr: 504, allowPush: false })
    assert.equal(blockedExt.ok, false)
    assert.equal(blockedExt.errorCode, 'PR_EXTERNALLY_FOLLOWED')

    // Starting batchCount: 3 with slotCount: 2 immediately fills BOTH slot-1 and slot-2,
    // smartly pairing #501 with non-colliding #503 instead of sibling #502.
    const dBatch = await rt.handleTool('shuttle_dispatch', { batchCount: 3, allowPush: false })
    assert.equal(dBatch.ok, true)
    assert.equal(dBatch.dispatchedSlots.length, 2)
    assert.deepEqual(dBatch.dispatchedSlots.map(s => s.pr), [501, 503])
    assert.deepEqual(dBatch.dispatchedSlots.map(s => s.slotId), ['slot-1', 'slot-2'])
    assert.ok(promptsByPr.get(501).includes('cindy-github'), 'dispatch prompt should delegate to cindy-github pr Skill')
    assert.ok(promptsByPr.get(501).includes('3–5 分钟'), 'dispatch prompt should include 3-5 min speed budget')

    // Complete slot-1 (#501) while slot-2 (#503) is still running -> watchTick dispatches #502 into slot-1.
    const run501 = [...runsById.values()].find(r => r.pr === 501)
    run501.status = 'completed'
    now += 20_000
    const tick1 = await rt.watchTick()
    assert.equal(tick1.reconciled.length, 1)
    assert.equal(tick1.reconciled[0].pr, 501)
    assert.equal(tick1.advancedList.length, 1)
    assert.equal(tick1.advancedList[0].pr, 502)
    assert.equal(tick1.advancedList[0].slotId, 'slot-1')

    // Complete slot-2 (#503) while slot-1 (#502) is STILL running -> batch must STAY active (do not close early!).
    const run503 = [...runsById.values()].find(r => r.pr === 503)
    run503.status = 'completed'
    now += 20_000
    const tick2 = await rt.watchTick()
    assert.equal(tick2.reconciled[0].pr, 503)
    assert.equal(tick2.advancedList.length, 0)
    assert.equal((await rt.handleTool('shuttle_status', {})).batch.active, true)

    // Complete slot-1 (#502) -> now all 3 done and 0 active slots -> batch closes cleanly.
    const run502 = [...runsById.values()].find(r => r.pr === 502)
    run502.status = 'completed'
    now += 20_000
    const tick3 = await rt.watchTick()
    assert.equal(tick3.reconciled[0].pr, 502)
    const st = await rt.handleTool('shuttle_status', {})
    assert.equal(st.batch.active, false)
    assert.equal(st.batch.completed, 3)
    assert.equal(st.batch.failed, 0)
    assert.deepEqual([...st.batch.prs].sort((a, b) => a - b), [501, 502, 503])
  } finally {
    rt.dispose()
  }
})

test('0.2.7: repo-agnostic defaults, configurable holdPatterns (label/check/comment), policyPrompt injection, and searchable task titles', async () => {
  // 1) Defaults stay repo-agnostic (no repo-specific gate names hard-coded).
  assert.deepEqual(worker.DEFAULT_HOLD_LABELS, ['do-not-merge', 'wip', 'on-hold'])
  assert.deepEqual(main.defaultConfig().holdLabels, ['do-not-merge', 'wip', 'on-hold'])
  assert.deepEqual(main.defaultConfig().holdPatterns, [])
  assert.equal(main.defaultConfig().policyPrompt, '')

  // 2) Generic holdPatterns match across labels, check names, and recent comments only when configured.
  const commentGatedPr = worker.normalizeGraphqlPr({
    number: 601,
    title: 'Comment-gated PR',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    labels: { nodes: [] },
    comments: { totalCount: 1, nodes: [{ body: '<!-- gate:needs-design-signoff --> waiting for owner' }] },
    commits: { nodes: [{ commit: { oid: '601'.padEnd(40, 'b'), statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ name: 'unit-tests', status: 'COMPLETED', conclusion: 'FAILURE' }] } } } }] }
  })
  const checkGatedPr = worker.normalizeGraphqlPr({
    number: 602,
    title: 'Check-gated PR',
    state: 'OPEN',
    mergeable: 'UNKNOWN',
    labels: { nodes: [] },
    comments: { totalCount: 0, nodes: [] },
    commits: { nodes: [{ commit: { oid: '602'.padEnd(40, 'c'), statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ name: 'Policy / architecture-gate', status: 'COMPLETED', conclusion: 'FAILURE' }] } } } }] }
  })

  // With default empty holdPatterns, neither PR is hard-coded skipped.
  assert.equal(worker.classifyPrBucket(commentGatedPr, { holdPatterns: [] }).bucket, 'actionable')
  assert.equal(worker.classifyPrBucket(checkGatedPr, { holdPatterns: [] }).bucket, 'actionable')

  // With user-configured holdPatterns, both are zero-token routed to waiting_human.
  const cHit = worker.classifyPrBucket(commentGatedPr, { holdPatterns: ['needs-design-signoff', 'architecture-gate'] })
  assert.equal(cHit.bucket, 'waiting_human')
  assert.equal(cHit.reason, 'hold:comment:needs-design-signoff')

  const kHit = worker.classifyPrBucket(checkGatedPr, { holdPatterns: ['needs-design-signoff', 'architecture-gate'] })
  assert.equal(kHit.bucket, 'waiting_human')
  assert.equal(kHit.reason, 'hold:check:architecture-gate')

  // 3) Searchable standardized task title format.
  assert.equal(
    main.formatTaskTitle({ repo: 'acme/demo', pr: { number: 603, title: 'fix: handle edge case' }, slotId: 'slot-2' }),
    '[Shuttle/织梭] acme/demo#603 [slot-2] fix: handle edge case'
  )

  // 4) Runtime passes policyPrompt into buildFixPrompt and searchable title into host.tasks.create,
  // and MERGEABLE -> UNKNOWN rescan does NOT break 12h per-PR debounce.
  let kvBody = {}
  const fakeFetch = async (url, init) => {
    if (url === '/kv' && (!init || init.method === 'GET')) return { ok: true, status: 200, async json() { return kvBody } }
    if (url === '/kv' && init?.method === 'PUT') { kvBody = JSON.parse(init.body); return { ok: true, status: 204 } }
    return { ok: false, status: 404 }
  }

  let mergeableState = 'MERGEABLE'
  const createdTitles = []
  const sentPrompts = []
  const host = {
    send: async () => {},
    tasks: {
      async capabilities() { return { createPermissionMode: true } },
      async create(args) { createdTitles.push(args.title); return { taskId: `task-027-${createdTitles.length}`, revision: 1 } },
      async send(args) { sentPrompts.push(args.text); return { runId: `run-027-${sentPrompts.length}` } },
      async getRun() { return { status: 'completed', outputMessageId: 'msg-027' } },
      async readMessages() {
        return {
          items: [{
            id: 'msg-027',
            role: 'assistant',
            text: '```shuttle-receipt\n{"pr":603,"expectedHeadSha":"603","finalHeadSha":"603","outcome":"no_change","summary":"done"}\n```'
          }]
        }
      },
      async archive() { return { ok: true } },
      async setHidden() { return { ok: true } }
    },
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          const node = {
            number: 603,
            title: 'fix(core): stabilize queue debounce',
            url: 'https://github.com/acme/demo/pull/603',
            state: 'OPEN',
            isDraft: false,
            baseRefName: 'main',
            headRefName: 'fix/debounce',
            headRefOid: '603'.padEnd(40, 'd'),
            isCrossRepository: false,
            headRepository: { nameWithOwner: 'acme/demo' },
            mergeable: mergeableState,
            reviewDecision: 'REVIEW_REQUIRED',
            author: { login: 'dev' },
            labels: { nodes: [] },
            comments: { totalCount: 0, nodes: [] },
            reviews: { totalCount: 0 },
            reviewThreads: { totalCount: 0, nodes: [] },
            files: { nodes: [{ path: 'src/queue.ts' }] },
            commits: { nodes: [{ commit: { oid: '603'.padEnd(40, 'd'), statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }] } } } }] }
          }
          return {
            ok: true,
            result: worker.scanRepository({
              ...params,
              graphqlRunner: () => ({ data: { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node] } } }),
              activePrTriggersProvider: () => []
            })
          }
        }
        if (method === 'shuttle/prepare-slot') {
          return {
            ok: true,
            result: {
              ok: true,
              slotId: params.slotId,
              slotPath: `/tmp/slots/${params.slotId}`,
              branch: `shuttle/pr-${params.targetPr}`,
              headSha: params.targetSha,
              fetchRemote: 'origin',
              pushRemote: 'origin',
              previousHeldRef: null,
              lockfileHashAfter: 'lock-027',
              needsInstall: false,
              installed: false
            }
          }
        }
        if (method === 'shuttle/release-slot') {
          return { ok: true, result: { ok: true, lockfileHash: 'lock-027', heldRef: null } }
        }
        return { ok: true, result: worker.handleRpc(method, params) }
      }
    }
  }

  let now = 1_700_000_000_000
  const rt = main.createRuntime(host, { fetch: fakeFetch, now: () => now, enableTimer: false })
  try {
    await rt.handleTool('shuttle_configure', {
      repo: 'acme/demo',
      author: 'dev',
      repoPath: '/tmp/demo',
      worktreeRoot: '/tmp/demo-slots',
      permissionMode: 'auto',
      policyPrompt: 'If a PR comment asks for RFC sign-off, return blocked_human immediately.'
    })
    await rt.handleUiRequest({
      action: 'save-config',
      payload: { route: { agentKind: 'acp', providerId: 'agy', model: 'gemini-4-neon', effort: 'medium' } }
    })

    await rt.handleTool('shuttle_scan', { force: true })
    const d1 = await rt.handleTool('shuttle_dispatch', { allowPush: false })
    assert.equal(d1.ok, true)
    assert.equal(createdTitles[0], '[Shuttle/织梭] acme/demo#603 [slot-1] fix(core): stabilize queue debounce')
    assert.ok(sentPrompts[0].includes('RFC sign-off'), 'policyPrompt must be injected into dispatch prompt')

    // Reconcile slot back to idle, then simulate GitHub returning mergeable=UNKNOWN on next scan.
    now += 30_000
    await rt.reconcileActiveSlots()
    mergeableState = 'UNKNOWN'
    await rt.handleTool('shuttle_scan', { force: true })

    // Because MERGEABLE -> UNKNOWN keeps the exact same fingerprint, 12h debounce MUST prevent re-dispatch!
    const d2 = await rt.handleTool('shuttle_dispatch', { allowPush: false })
    assert.equal(d2.ok, true)
    assert.equal(d2.dispatched, false)
    assert.equal(d2.reason, 'no-eligible-actionable-pr')
  } finally {
    rt.dispose()
  }
})

test('0.2.8: worktreeRoot auto-derivation, detect-repo RPC, and streamlined settings/panel markup', () => {
  // 1) worktreeRoot auto-derives cleanly when left blank.
  assert.equal(
    main.resolveEffectiveWorktreeRoot({ repo: 'Acme/My-Repo', repoPath: '/tmp/my-repo', worktreeRoot: '' }),
    '~/.cindy-shuttle/slots/acme-my-repo'
  )
  assert.equal(
    main.resolveEffectiveWorktreeRoot({ repo: '', repoPath: '~/works/demo-app/', worktreeRoot: '' }),
    '~/.cindy-shuttle/slots/demo-app'
  )
  assert.equal(
    main.resolveEffectiveWorktreeRoot({ repo: 'acme/demo', worktreeRoot: '/custom/slots' }),
    '/custom/slots'
  )
  assert.equal(worker.deriveDefaultWorktreeRoot({ repo: 'Acme/Demo' }), '~/.cindy-shuttle/slots/acme-demo')

  // 2) detectRepoInfo extracts owner/repo from a real local git repository remote.
  const tmpRepo = mkdtempSync(join(tmpdir(), 'shuttle-detect-'))
  try {
    execFileSync('git', ['init', tmpRepo], { stdio: 'ignore' })
    execFileSync('git', ['-C', tmpRepo, 'remote', 'add', 'upstream', 'https://github.com/acme/widget.git'], { stdio: 'ignore' })
    const info = worker.detectRepoInfo({ repoPath: tmpRepo })
    assert.equal(info.ok, true)
    assert.equal(info.repo, 'acme/widget')
    assert.equal(info.defaultWorktreeRoot, '~/.cindy-shuttle/slots/acme-widget')
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true })
  }

  // 3) Settings page folds advanced fields under <details class="advanced"> and exposes field labels + auto-detect + policy presets/Tab completion.
  const settingsHtml = readFileSync('shuttle/settings.html', 'utf8')
  const settingsJs = readFileSync('shuttle/settings.js', 'utf8')
  const uiJs = readFileSync('shuttle/ui.js', 'utf8')
  assert.ok(settingsHtml.includes('<details class="advanced"'), 'advanced settings should be collapsible')
  assert.ok(settingsHtml.includes('id="detect"'), 'settings should provide Auto-detect button')
  assert.ok(settingsHtml.includes('class="field-label"'), 'inputs should have explicit visible field labels')
  assert.ok(settingsHtml.includes('id="policyFillDefault"'), 'policyPrompt should provide one-click template fill button')
  assert.ok(settingsHtml.includes('id="policyPresets"'), 'policyPrompt should provide quick preset chips container')
  assert.ok(settingsJs.includes("ev.key === 'Tab'"), 'policyPrompt should support Tab completion when empty')
  assert.ok(uiJs.includes('policyPresets:') && !uiJs.includes('review-pr:product-gate'), 'policyPresets should stay generic and repo-agnostic')
})

test('0.2.10: withDispatchLock serializes concurrent dispatch/watchTick and blocks explicit dispatch of already-active PR (PR_ALREADY_ACTIVE)', async () => {
  let kvBody = {}
  const fakeFetch = async (url, init) => {
    if (url === '/kv' && (!init || init.method === 'GET')) return { ok: true, status: 200, async json() { return kvBody } }
    if (url === '/kv' && init?.method === 'PUT') { kvBody = JSON.parse(init.body); return { ok: true, status: 204 } }
    return { ok: false, status: 404 }
  }

  const makePr = (num) => ({
    number: num,
    title: `Lock test PR #${num}`,
    url: `https://github.com/acme/demo/pull/${num}`,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    headRefName: `fix/lock-${num}`,
    headRefOid: `${num}`.padEnd(40, 'e'),
    isCrossRepository: false,
    headRepository: { nameWithOwner: 'acme/demo' },
    mergeable: 'MERGEABLE',
    reviewDecision: 'REVIEW_REQUIRED',
    author: { login: 'dev' },
    labels: { nodes: [] },
    comments: { totalCount: 0, nodes: [] },
    reviews: { totalCount: 0 },
    reviewThreads: { totalCount: 0, nodes: [] },
    files: { nodes: [{ path: `src/f${num}.ts` }] },
    commits: { nodes: [{ commit: { oid: `${num}`.padEnd(40, 'e'), statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }] } } } }] }
  })

  const rawNodes = [makePr(701), makePr(702), makePr(703)]
  let seq = 0
  const preparedCalls = []
  const host = {
    send: async () => {},
    tasks: {
      async capabilities() { return { createPermissionMode: true } },
      async create(args) {
        await new Promise(r => setTimeout(r, 15))
        seq++
        return { taskId: `task-lock-${seq}`, revision: 1, title: args.title }
      },
      async send(args) { return { runId: `run-lock-${args.taskId}` } },
      async getRun() {
        await new Promise(r => setTimeout(r, 10))
        return { status: 'running' }
      },
      async archive() { return { ok: true } },
      async setHidden() { return { ok: true } }
    },
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          return {
            ok: true,
            result: worker.scanRepository({
              ...params,
              graphqlRunner: () => ({ data: { search: { issueCount: rawNodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: rawNodes } } }),
              activePrTriggersProvider: () => []
            })
          }
        }
        if (method === 'shuttle/prepare-slot') {
          preparedCalls.push({ slotId: params.slotId, pr: params.targetPr })
          await new Promise(r => setTimeout(r, 20))
          return {
            ok: true,
            result: {
              ok: true,
              slotId: params.slotId,
              slotPath: `/tmp/slots/${params.slotId}`,
              branch: `shuttle/pr-${params.targetPr}`,
              headSha: params.targetSha,
              fetchRemote: 'origin',
              pushRemote: 'origin',
              previousHeldRef: null,
              lockfileHashAfter: 'lock-700',
              needsInstall: false,
              installed: false
            }
          }
        }
        return { ok: true, result: worker.handleRpc(method, params) }
      }
    }
  }

  let now = 1_700_000_000_000
  const rt = main.createRuntime(host, { fetch: fakeFetch, now: () => now, enableTimer: false })
  try {
    await rt.handleTool('shuttle_configure', {
      repo: 'acme/demo',
      author: 'dev',
      repoPath: '/tmp/demo',
      worktreeRoot: '/tmp/demo-slots',
      slotCount: 2,
      permissionMode: 'auto',
      autoDispatch: true
    })
    await rt.handleUiRequest({
      action: 'save-config',
      payload: { route: { agentKind: 'acp', providerId: 'agy', model: 'gemini-4-neon', effort: 'medium' } }
    })
    await rt.handleTool('shuttle_scan', { force: true })

    // Fire overlapping concurrent dispatchFixRound + watchTick + explicit PR #701 dispatch simultaneously.
    // Whichever acquires withDispatchLock first fills slot-1 & slot-2 with [701, 702]; the other sees full slots.
    const [rBatch, rWatch, rDupForce] = await Promise.all([
      rt.handleTool('shuttle_dispatch', { batchCount: 2, allowPush: false }),
      rt.watchTick(),
      rt.handleTool('shuttle_dispatch', { pr: 701, force: true, allowPush: false })
    ])

    const batchWon = rBatch.ok === true
    if (batchWon) {
      assert.deepEqual(rBatch.dispatchedSlots.map(s => s.pr), [701, 702])
      assert.equal(rWatch.advancedList.length, 0, 'watchTick queued behind dispatch lock must not double-fill slots')
    } else {
      assert.equal(rBatch.errorCode, 'SLOTS_BUSY')
      assert.deepEqual(rWatch.advancedList.map(s => s.pr), [701, 702])
    }
    assert.equal(rDupForce.ok, false)
    assert.equal(rDupForce.errorCode, 'PR_ALREADY_ACTIVE')
    assert.equal(rDupForce.slotId, 'slot-1')

    // Dispatching a distinct PR #703 while both slots are occupied returns SLOTS_BUSY.
    const rSlotsBusy = await rt.handleTool('shuttle_dispatch', { pr: 703, allowPush: false })
    assert.equal(rSlotsBusy.ok, false)
    assert.equal(rSlotsBusy.errorCode, 'SLOTS_BUSY')

    // Ensure prepare-slot was called at most once per PR and never twice for the same PR.
    assert.deepEqual(preparedCalls, [
      { slotId: 'slot-1', pr: 701 },
      { slotId: 'slot-2', pr: 702 }
    ])
  } finally {
    rt.dispose()
  }
})

test('0.2.11: waiting_external auto-archives silently without warning notifications and enforces strict external notification gate in prompts', async () => {
  // 1) Verify prompt and SKILL.md separate waiting_external from blocked_human and forbid external alerts on normal waiting.
  const promptWithNotify = main.buildFixPrompt({
    pr: { number: 801, title: 'Normal waiting PR', headRefName: 'fix/x', headRefOid: 'a'.repeat(40), reason: 'ci-failed', actionKinds: ['ci-failed'] },
    repo: 'acme/demo',
    slot: { id: 'slot-1', slotPath: '/tmp/s1', branch: 'shuttle/pr-801' },
    allowPush: false,
    notifyInstruction: 'use bark-push on real blockers'
  })
  assert.ok(promptWithNotify.includes('waiting_external'), 'prompt should include waiting_external outcome')
  assert.ok(promptWithNotify.includes('严禁调用任何外部通知/推送工具'), 'prompt should strictly gate external notification calls')
  const skillMd = readFileSync('shuttle/skills/shuttle-fix/SKILL.md', 'utf8')
  assert.ok(skillMd.includes('waiting_external'), 'SKILL.md should define waiting_external')
  assert.ok(skillMd.includes('NOT a blocker'), 'SKILL.md should clarify routine external waiting is not a blocker')

  // 2) Runtime reconciles waiting_external silently: auto-archived, never revealed, zero desktop warning notifications.
  let kvBody = {}
  const fakeFetch = async (url, init) => {
    if (url === '/kv' && (!init || init.method === 'GET')) return { ok: true, status: 200, async json() { return kvBody } }
    if (url === '/kv' && init?.method === 'PUT') { kvBody = JSON.parse(init.body); return { ok: true, status: 204 } }
    return { ok: false, status: 404 }
  }

  const notifications = []
  const archivedIds = []
  const hiddenUpdates = []
  const host = {
    async send(msg) { if (msg?.type === 'notify') notifications.push(msg) },
    tasks: {
      async capabilities() { return { createPermissionMode: true } },
      async create() { return { taskId: 'task-801', revision: 1 } },
      async send() { return { runId: 'run-801' } },
      async getRun() { return { status: 'completed', outputMessageId: 'msg-801' } },
      async readMessages() {
        return {
          items: [{
            id: 'msg-801',
            role: 'assistant',
            text: '```shuttle-receipt\n{"pr":801,"expectedHeadSha":"a","finalHeadSha":"a","outcome":"waiting_external","summary":"Waiting for maintainer review"}\n```'
          }]
        }
      },
      async archive({ taskId }) { archivedIds.push(taskId); return { ok: true } },
      async setHidden(args) { hiddenUpdates.push(args); return { ok: true } }
    },
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          const node = {
            number: 801,
            title: 'Waiting external PR',
            url: 'https://github.com/acme/demo/pull/801',
            state: 'OPEN',
            isDraft: false,
            baseRefName: 'main',
            headRefName: 'fix/801',
            headRefOid: '801'.padEnd(40, 'f'),
            isCrossRepository: false,
            headRepository: { nameWithOwner: 'acme/demo' },
            mergeable: 'MERGEABLE',
            reviewDecision: 'REVIEW_REQUIRED',
            author: { login: 'dev' },
            labels: { nodes: [] },
            comments: { totalCount: 0, nodes: [] },
            reviews: { totalCount: 0 },
            reviewThreads: { totalCount: 0, nodes: [] },
            files: { nodes: [{ path: 'src/a.ts' }] },
            commits: { nodes: [{ commit: { oid: '801'.padEnd(40, 'f'), statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }] } } } }] }
          }
          return {
            ok: true,
            result: worker.scanRepository({
              ...params,
              graphqlRunner: () => ({ data: { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node] } } }),
              activePrTriggersProvider: () => []
            })
          }
        }
        if (method === 'shuttle/prepare-slot') {
          return {
            ok: true,
            result: {
              ok: true,
              slotId: params.slotId,
              slotPath: `/tmp/slots/${params.slotId}`,
              branch: `shuttle/pr-${params.targetPr}`,
              headSha: params.targetSha,
              fetchRemote: 'origin',
              pushRemote: 'origin',
              previousHeldRef: null,
              lockfileHashAfter: 'lock-801',
              needsInstall: false,
              installed: false
            }
          }
        }
        if (method === 'shuttle/release-slot') {
          return { ok: true, result: { ok: true, lockfileHash: 'lock-801', heldRef: null } }
        }
        return { ok: true, result: worker.handleRpc(method, params) }
      }
    }
  }

  let now = 1_700_000_000_000
  const rt = main.createRuntime(host, { fetch: fakeFetch, now: () => now, enableTimer: false })
  try {
    await rt.handleTool('shuttle_configure', {
      repo: 'acme/demo',
      author: 'dev',
      repoPath: '/tmp/demo',
      worktreeRoot: '/tmp/demo-slots',
      permissionMode: 'auto',
      sessionMode: 'unattended'
    })
    await rt.handleUiRequest({
      action: 'save-config',
      payload: { route: { agentKind: 'acp', providerId: 'agy', model: 'gemini-4-neon', effort: 'medium' } }
    })
    await rt.handleTool('shuttle_scan', { force: true })
    const d = await rt.handleTool('shuttle_dispatch', { allowPush: false })
    assert.equal(d.ok, true)
    assert.equal(d.hidden, true)

    now += 20_000
    const rec = await rt.reconcileActiveSlots()
    assert.equal(rec.length, 1)
    assert.equal(rec[0].receipt.outcome, 'waiting_external')
    assert.equal(rec[0].archived, true)
    assert.equal(rec[0].revealed, false)
    assert.deepEqual(archivedIds, ['task-801'])
    assert.deepEqual(hiddenUpdates, [])
    assert.deepEqual(notifications, [])
  } finally {
    rt.dispose()
  }
})




test('runInstallCommandAsync emits stderr progress heartbeats without writing to stdout', async () => {
  const writes = []
  const origWrite = process.stderr.write.bind(process.stderr)
  process.stderr.write = (chunk) => {
    writes.push(String(chunk))
    return true
  }
  try {
    await worker.runInstallCommandAsync(
      process.execPath,
      ['-e', 'setTimeout(() => console.log("ok"), 160)'],
      process.cwd(),
      'test-install',
      5000,
      50
    )
  } finally {
    process.stderr.write = origWrite
  }
  assert.ok(writes.some(w => w.includes('[shuttle] test-install still running')), 'expected stderr heartbeat line')
})

test('0.2.12 smart route normalization, passthrough, label formatting, and UI resolution', async () => {
  const vm = await import('node:vm')

  // 1. normalizeRoute preserves modelGroup, routeTaskEffort, and extra primitive fields while rejecting unsafe keys/objects.
  const rawSmartRoute = {
    agentKind: 'acp',
    providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
    model: 'gemini-4-neon',
    effort: 'high',
    fastMode: false,
    agentDeviceId: 'dev-123',
    modelGroup: 'a6722274-661f-4783-a513-6e8f1ed97c6b',
    routeTaskEffort: 'medium',
    futureFlag: true,
    futureTier: 2,
    futureTag: 'canary',
    ignoredNested: { x: 1 },
    ignoredEmpty: '',
    constructor: 'pollute'
  }
  const normalized = main.normalizeRoute(rawSmartRoute)
  assert.equal(normalized.modelGroup, 'a6722274-661f-4783-a513-6e8f1ed97c6b')
  assert.equal(normalized.routeTaskEffort, 'medium')
  assert.equal(normalized.agentDeviceId, 'dev-123')
  assert.equal(normalized.futureFlag, true)
  assert.equal(normalized.futureTier, 2)
  assert.equal(normalized.futureTag, 'canary')
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, 'ignoredNested'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, 'ignoredEmpty'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, 'constructor'), false)

  // 2. formatRouteLabel avoids showing fallback model as primary title for Smart Route.
  const smartLabel = main.formatRouteLabel(normalized)
  assert.equal(smartLabel, '智能路由 (a6722274…) · effort:medium')
  assert.equal(smartLabel.includes('gemini-4-neon'), false)
  assert.equal(
    main.formatRouteLabel({ agentKind: 'acp', providerId: 'agy', model: 'gemini-4-neon', effort: 'high', modelGroup: 'a6722274-661f-4783-a513-6e8f1ed97c6b' }),
    '智能路由 (a6722274…)'
  )
  assert.equal(
    main.formatRouteLabel({ agentKind: 'claude', providerId: 'anthropic', model: 'claude-sonnet', effort: 'high' }),
    'claude-sonnet · claude · effort:high'
  )

  // 3. Runtime persists and forwards smart route (with modelGroup + routeTaskEffort) verbatim to tasks.create.
  const kv = new Map()
  const fakeFetch = async (url, init = {}) => {
    const key = String(url).replace(/^\/kv\//, '')
    if (!init.method || init.method === 'GET') {
      if (!kv.has(key)) return { ok: false, status: 404, async text() { return '' } }
      return { ok: true, status: 200, async text() { return kv.get(key) } }
    }
    if (init.method === 'PUT') {
      kv.set(key, String(init.body || ''))
      return { ok: true, status: 200, async text() { return '' } }
    }
    return { ok: false, status: 405, async text() { return '' } }
  }
  let createdRoute = null
  const host = {
    tasks: {
      async capabilities() { return { createPermissionMode: true } },
      async create(args) { createdRoute = args.route; return { taskId: 'task-smart-1' } },
      async send() { return { runId: 'run-smart-1' } }
    },
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          const node = {
            number: 901,
            title: 'Smart route dispatch check',
            url: 'https://github.com/acme/demo/pull/901',
            state: 'OPEN',
            isDraft: false,
            baseRefName: 'main',
            headRefName: 'fix/901',
            headRefOid: '901'.padEnd(40, 'a'),
            isCrossRepository: false,
            headRepository: { nameWithOwner: 'acme/demo' },
            mergeable: 'CONFLICTING',
            reviewDecision: '',
            author: { login: 'dev' },
            labels: { nodes: [] },
            comments: { totalCount: 0, nodes: [] },
            reviews: { totalCount: 0 },
            reviewThreads: { totalCount: 0, nodes: [] },
            files: { nodes: [{ path: 'src/x.ts' }] },
            commits: { nodes: [{ commit: { oid: '901'.padEnd(40, 'a'), statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } }] }
          }
          return {
            ok: true,
            result: worker.scanRepository({
              ...params,
              graphqlRunner: () => ({ data: { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node] } } }),
              activePrTriggersProvider: () => []
            })
          }
        }
        if (method === 'shuttle/prepare-slot') {
          return {
            ok: true,
            result: {
              ok: true,
              slotId: params.slotId,
              slotPath: `/tmp/slots/${params.slotId}`,
              branch: `shuttle/pr-${params.targetPr}`,
              headSha: params.targetSha,
              fetchRemote: 'origin',
              pushRemote: 'origin',
              previousHeldRef: null,
              lockfileHashAfter: 'lock-901',
              needsInstall: false,
              installed: false
            }
          }
        }
        return { ok: true, result: worker.handleRpc(method, params) }
      }
    }
  }
  const rt = main.createRuntime(host, { fetch: fakeFetch, now: () => 1_700_000_000_000, enableTimer: false })
  try {
    await rt.handleTool('shuttle_configure', {
      repo: 'acme/demo',
      author: 'dev',
      repoPath: '/tmp/demo',
      worktreeRoot: '/tmp/demo-slots',
      permissionMode: 'auto'
    })
    const saved = await rt.handleUiRequest({ action: 'save-config', payload: { route: rawSmartRoute } })
    assert.equal(saved.routeLabel, '智能路由 (a6722274…) · effort:medium')
    assert.equal(saved.config.route.modelGroup, 'a6722274-661f-4783-a513-6e8f1ed97c6b')
    assert.equal(saved.config.route.routeTaskEffort, 'medium')
    await rt.handleTool('shuttle_scan', { force: true })
    const dispatched = await rt.handleTool('shuttle_dispatch', { allowPush: false })
    assert.equal(dispatched.ok, true)
    assert.equal(createdRoute.modelGroup, 'a6722274-661f-4783-a513-6e8f1ed97c6b')
    assert.equal(createdRoute.routeTaskEffort, 'medium')
    assert.equal(createdRoute.futureFlag, true)
  } finally {
    rt.dispose()
  }

  // 4. Execute ui.js in a sandboxed VM to verify modelGroups lookup, merged-route fallback, and effort select lock.
  const uiSrc = readFileSync(`${PLUGIN_DIR}/ui.js`, 'utf8')
  const fetchedUrls = []
  const makeSelect = () => ({
    children: [],
    value: '',
    disabled: false,
    title: '',
    set textContent(v) { if (v === '') this.children = [] },
    appendChild(opt) { this.children.push(opt) }
  })
  const sandbox = {
    window: {},
    document: {
      querySelectorAll: () => [],
      createElement: (tag) => ({ tag, value: '', textContent: '' })
    },
    BroadcastChannel: class { postMessage() {} },
    fetch: async (url) => {
      fetchedUrls.push(url)
      if (url === '/app-context') return { ok: true, json: async () => ({ context: { uiLocale: 'zh-CN' } }) }
      if (url === '/agent-models') {
        return {
          ok: true,
          json: async () => ({
            models: [{ id: 'gemini-4-neon', providerId: 'agy', efforts: ['low', 'high'], defaultEffort: 'high' }],
            modelGroups: [{ id: 'a6722274-661f-4783-a513-6e8f1ed97c6b', name: '高性价比智能路由' }]
          })
        }
      }
      return { ok: false }
    },
    setTimeout,
    clearTimeout
  }
  vm.runInNewContext(uiSrc, sandbox)
  const UI = sandbox.window.ShuttleUI
  await UI.initLocale()

  const resolvedNamed = await UI.resolveRouteDisplay({
    agentKind: 'acp',
    model: 'gemini-4-neon',
    modelGroup: 'a6722274-661f-4783-a513-6e8f1ed97c6b'
  }, '智能路由 (a6722274…)')
  assert.equal(resolvedNamed, '智能路由：高性价比智能路由')

  const resolvedWithTaskEffort = await UI.resolveRouteDisplay({
    agentKind: 'acp',
    model: 'gemini-4-neon',
    modelGroup: 'a6722274-661f-4783-a513-6e8f1ed97c6b',
    routeTaskEffort: 'medium'
  }, '智能路由 (a6722274…) · effort:medium')
  assert.equal(resolvedWithTaskEffort, '智能路由：高性价比智能路由 · 路由单任务：medium')

  const resolvedMerged = await UI.resolveRouteDisplay({
    agentKind: 'claude',
    model: 'claude-opus-4-6',
    modelGroup: 'merged-group-not-in-list'
  }, '智能路由 (merged-g…)')
  assert.equal(resolvedMerged, 'claude-opus-4-6（合并路由）')

  // fetchModelEfforts short-circuits for smart routes (never queries per-model effort for a modelGroup).
  assert.equal(await UI.fetchModelEfforts({ model: 'gemini-4-neon', modelGroup: 'a6722274-661f-4783-a513-6e8f1ed97c6b' }), null)
  assert.deepEqual(fetchedUrls.filter(u => u.startsWith('/agent-models')), ['/agent-models'])

  // fillEffortSelect locks the dropdown for smart routes and shows follow/task-effort text.
  const selFollow = makeSelect()
  UI.fillEffortSelect(selFollow, { model: 'gemini-4-neon', effort: 'high', modelGroup: 'a6722274-661f-4783-a513-6e8f1ed97c6b' }, null)
  assert.equal(selFollow.disabled, true)
  assert.equal(selFollow.children.length, 1)
  assert.equal(selFollow.children[0].textContent, '跟随智能路由')

  const selTask = makeSelect()
  UI.fillEffortSelect(selTask, { model: 'gemini-4-neon', effort: 'high', modelGroup: 'a6722274-661f-4783-a513-6e8f1ed97c6b', routeTaskEffort: 'medium' }, null)
  assert.equal(selTask.disabled, true)
  assert.equal(selTask.children[0].textContent, '路由单任务：medium')

  // Verify settings.js and panel.js guard effort mutation on modelGroup routes.
  const settingsSrc = readFileSync(`${PLUGIN_DIR}/settings.js`, 'utf8')
  const panelSrc = readFileSync(`${PLUGIN_DIR}/panel.js`, 'utf8')
  assert.ok(settingsSrc.includes('currentRoute.modelGroup\n        ? Object.assign({}, currentRoute)'))
  assert.ok(settingsSrc.includes('if (!currentRoute || currentRoute.modelGroup) return'))
  assert.ok(panelSrc.includes('if (!route || route.modelGroup) return'))
})

test('0.2.13 unlimited batchCount (0 and >20) and in-place batch expansion while slots are busy', async () => {
  assert.equal(main.normalizeBatchCount(undefined), 1)
  assert.equal(main.normalizeBatchCount(0), 0)
  assert.equal(main.normalizeBatchCount('all'), 0)
  assert.equal(main.normalizeBatchCount(35), 35)
  assert.equal(main.normalizeBatchCount(120), 120)

  const longTitle = main.formatTaskTitle({
    repo: 'makecindy/cindy',
    pr: { number: 18013, title: 'fix(plugin-harness): reject raw Gemini path traversal (#17443) with extra long suffix' },
    slotId: 'slot-1'
  })
  assert.ok(longTitle.length <= 96, `task title must stay <= 96 chars (got ${longTitle.length}): ${longTitle}`)
  assert.ok(longTitle.startsWith('[Shuttle/织梭] makecindy/cindy#18013 [slot-1] '))

  const manifest = JSON.parse(readFileSync(`${PLUGIN_DIR}/ghost.json`, 'utf8'))
  const dispatchTool = manifest.tools.find(t => t.name === 'shuttle_dispatch')
  assert.equal(dispatchTool.parameters.properties.batchCount.minimum, 0)
  assert.equal(dispatchTool.parameters.properties.batchCount.maximum, undefined)

  const makePr = (num) => ({
    number: num,
    title: `PR #${num}`,
    url: `https://github.com/owner/repo/pull/${num}`,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    headRefName: `fix/pr-${num}`,
    headRefOid: `${num}`.padEnd(40, 'a'),
    isCrossRepository: false,
    headRepository: { nameWithOwner: 'owner/repo' },
    mergeable: 'MERGEABLE',
    reviewDecision: 'REVIEW_REQUIRED',
    author: { login: 'alice' },
    labels: { nodes: [] },
    comments: { totalCount: 0, nodes: [] },
    reviews: { totalCount: 0 },
    reviewThreads: { totalCount: 0, nodes: [] },
    files: { nodes: [{ path: `src/p${num}.ts` }] },
    commits: { nodes: [{ commit: { oid: `${num}`.padEnd(40, 'a'), statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }] } } } }] }
  })
  const rawNodes = [makePr(901), makePr(902), makePr(903), makePr(904)]

  let now = 1_750_000_000_000
  let kvBody = {}
  const fakeFetch = async (url, init) => {
    if (url === '/kv' && (!init || init.method === 'GET')) return { ok: true, status: 200, async json() { return kvBody } }
    if (url === '/kv' && init?.method === 'PUT') { kvBody = JSON.parse(init.body); return { ok: true, status: 204 } }
    return { ok: false, status: 404 }
  }
  const runs = new Map()
  const taskPrs = new Map()
  let taskSeq = 0

  const host = {
    send: async () => {},
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          return {
            ok: true,
            result: worker.scanRepository({
              ...params,
              graphqlRunner: () => ({ data: { search: { issueCount: rawNodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: rawNodes } } }),
              activePrTriggersProvider: () => []
            })
          }
        }
        if (method === 'shuttle/prepare-slot') {
          return {
            ok: true,
            result: {
              ok: true,
              slotId: params.slotId,
              slotPath: `/tmp/slots/${params.slotId}`,
              branch: `shuttle/pr-${params.targetPr}`,
              headSha: params.targetSha,
              fetchRemote: 'origin',
              pushRemote: 'origin',
              previousHeldRef: null,
              needsInstall: false,
              installed: false,
              lockfileHashAfter: 'lh-1'
            }
          }
        }
        return { ok: true, result: {} }
      }
    },
    tasks: {
      capabilities: async () => ({ createPermissionMode: true }),
      create: async (args) => {
        const taskId = `task-${++taskSeq}`
        const m = String(args.title || '').match(/#(\d+)/)
        if (m) taskPrs.set(taskId, Number(m[1]))
        return { taskId, revision: 1, title: args.title }
      },
      send: async ({ taskId }) => {
        const runId = `run-${taskId}`
        runs.set(runId, { status: 'running', taskId, outputMessageId: `msg-${taskId}`, outputText: '' })
        return { runId }
      },
      getRun: async ({ runId }) => runs.get(runId) || { status: 'running' },
      readMessages: async ({ taskId }) => {
        const r = [...runs.values()].find(x => x.taskId === taskId)
        return { items: r && r.outputText ? [{ id: r.outputMessageId, role: 'assistant', text: r.outputText }] : [] }
      },
      archive: async () => ({ ok: true })
    }
  }

  const rt = main.createRuntime(host, { fetch: fakeFetch, enableTimer: false, now: () => now })
  await rt.handleUiRequest({
    action: 'save-config',
    payload: {
      repo: 'owner/repo',
      author: 'alice',
      repoPath: '/tmp/repo',
      slotCount: 2,
      permissionMode: 'bypassPermissions',
      route: { agentKind: 'acp', providerId: 'agy', model: 'gemini-4-neon', effort: 'high' }
    }
  })
  await rt.handleTool('shuttle_scan', { force: true })

  // Start with a high count > 20 (35) — must not be capped at 20.
  const d1 = await rt.handleTool('shuttle_dispatch', { batchCount: 35, allowPush: true })
  assert.equal(d1.ok, true)
  assert.equal(d1.batch.active, true)
  assert.equal(d1.batch.target, 35)
  assert.equal(d1.dispatchedSlots.length, 2)

  // While both slots are busy, expand active batch in-place to unlimited (batchCount: 0).
  const expand = await rt.handleTool('shuttle_dispatch', { batchCount: 0, allowPush: true })
  assert.equal(expand.ok, true)
  assert.equal(expand.updatedBatch, true)
  assert.equal(expand.batch.active, true)
  assert.equal(expand.batch.target, 0)

  // Drain all 4 PRs via watchTick; unlimited batch should finish cleanly when queue is drained.
  for (const r of runs.values()) {
    r.status = 'completed'
    const num = taskPrs.get(r.taskId)
    r.outputText = '```shuttle-receipt\n' + JSON.stringify({ pr: num, outcome: 'pushed', summary: 'ok' }) + '\n```'
  }
  now += 20_000
  const t1 = await rt.watchTick()
  assert.equal(t1.advancedList.length, 2)
  assert.deepEqual(t1.advancedList.map(x => x.pr), [903, 904])

  for (const r of runs.values()) {
    if (r.status === 'running') {
      r.status = 'completed'
      const num = taskPrs.get(r.taskId)
      r.outputText = '```shuttle-receipt\n' + JSON.stringify({ pr: num, outcome: 'pushed', summary: 'ok' }) + '\n```'
    }
  }
  now += 20_000
  const t2 = await rt.watchTick()
  assert.equal(t2.advancedList.length, 0)
  const finalSt = await rt.handleTool('shuttle_status', {})
  assert.equal(finalSt.batch.active, false)
  assert.equal(finalSt.batch.completed, 4)
  assert.equal(finalSt.batch.target, 0)
})

test('0.2.14 fingerprint & debounce reliability: allowPush switch, GraphQL 100+ overflow hydration, inline replies/edits, baseline_wait & failed backoff', async () => {
  // 1) GraphQL query raises limits to 100 and includes thread comments / comment updatedAt / body.
  assert.ok(worker.BATCH_PR_SEARCH_QUERY.includes('contexts(first: 100)'))
  assert.ok(worker.BATCH_PR_SEARCH_QUERY.includes('reviewThreads(first: 100)'))
  assert.ok(worker.BATCH_PR_SEARCH_QUERY.includes('updatedAt'))

  // 2) Overflow pagination hydrates >100 check contexts and >100 reviewThreads so tail failures are never missed.
  const overflowCalls = []
  const basePr = {
    number: 950,
    title: 'Big PR with >100 checks',
    body: 'Initial PR body v1',
    url: 'https://github.com/owner/repo/pull/950',
    state: 'OPEN',
    isDraft: false,
    updatedAt: '2026-12-25T10:00:00Z',
    baseRefName: 'main',
    headRefName: 'feat/big',
    headRefOid: 'a'.repeat(40),
    isCrossRepository: false,
    headRepository: { nameWithOwner: 'owner/repo' },
    mergeable: 'MERGEABLE',
    reviewDecision: 'REVIEW_REQUIRED',
    author: { login: 'alice' },
    labels: { nodes: [] },
    comments: { totalCount: 1, nodes: [{ body: 'hello', updatedAt: '2026-12-25T09:00:00Z' }] },
    reviews: { totalCount: 1 },
    reviewThreads: {
      totalCount: 2,
      pageInfo: { hasNextPage: true, endCursor: 'thr-cur-1' },
      nodes: [{
        isResolved: false,
        isOutdated: false,
        path: 'src/a.ts',
        comments: { totalCount: 1, nodes: [{ updatedAt: '2026-12-25T09:10:00Z' }] }
      }]
    },
    files: { nodes: [{ path: 'src/a.ts' }] },
    commits: {
      nodes: [{
        commit: {
          oid: 'a'.repeat(40),
          statusCheckRollup: {
            state: 'FAILURE',
            contexts: {
              pageInfo: { hasNextPage: true, endCursor: 'chk-cur-1' },
              nodes: [{ name: 'ci-1', status: 'COMPLETED', conclusion: 'SUCCESS' }]
            }
          }
        }
      }]
    }
  }

  const scanRes = worker.scanRepository({
    repo: 'owner/repo',
    author: 'alice',
    graphqlRunner: (query, vars) => {
      if (query.includes('ShuttleBatchPrScan')) {
        return { data: { search: { issueCount: 1, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [basePr] } } }
      }
      if (query.includes('ShuttlePrOverflowChecks')) {
        overflowCalls.push(['checks', vars.number, vars.cursor])
        return {
          data: {
            repository: {
              pullRequest: {
                commits: {
                  nodes: [{
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [{ name: 'ci-tail-101', status: 'COMPLETED', conclusion: 'FAILURE' }]
                        }
                      }
                    }
                  }]
                }
              }
            }
          }
        }
      }
      if (query.includes('ShuttlePrOverflowThreads')) {
        overflowCalls.push(['threads', vars.number, vars.cursor])
        return {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{
                    isResolved: false,
                    isOutdated: false,
                    path: 'src/tail.ts',
                    comments: { totalCount: 2, nodes: [{ updatedAt: '2026-12-25T09:20:00Z' }] }
                  }]
                }
              }
            }
          }
        }
      }
      throw new Error(`Unexpected query: ${query}`)
    },
    activePrTriggersProvider: () => []
  })

  assert.deepEqual(overflowCalls, [['checks', 950, 'chk-cur-1'], ['threads', 950, 'thr-cur-1']])
  assert.equal(scanRes.items.length, 1)
  assert.deepEqual(scanRes.items[0].failedChecks, ['ci-tail-101'])
  assert.equal(scanRes.items[0].unresolvedThreads, 2)
  assert.deepEqual(scanRes.items[0].unresolvedPaths, ['src/a.ts', 'src/tail.ts'])

  // 3) Inline review thread reply, comment edit, and PR body edit MUST change fingerprint;
  //    top-level PR updatedAt jitter alone MUST NOT change fingerprint.
  const prBase = worker.normalizeGraphqlPr({
    ...basePr,
    reviewThreads: {
      totalCount: 1,
      nodes: [{
        isResolved: false,
        isOutdated: false,
        path: 'src/a.ts',
        comments: { totalCount: 1, nodes: [{ updatedAt: '2026-12-25T09:10:00Z' }] }
      }]
    },
    commits: {
      nodes: [{
        commit: {
          oid: 'a'.repeat(40),
          statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [{ name: 'ci-1', status: 'COMPLETED', conclusion: 'SUCCESS' }] } }
        }
      }]
    }
  })
  const fp0 = worker.computePrFingerprint(prBase)

  const prTopUpdatedOnly = worker.normalizeGraphqlPr({ ...basePr, updatedAt: '2026-12-25T11:59:59Z', reviewThreads: { totalCount: 1, nodes: [{ isResolved: false, isOutdated: false, path: 'src/a.ts', comments: { totalCount: 1, nodes: [{ updatedAt: '2026-12-25T09:10:00Z' }] } }] }, commits: { nodes: [{ commit: { oid: 'a'.repeat(40), statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [{ name: 'ci-1', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] } })
  assert.equal(worker.computePrFingerprint(prTopUpdatedOnly), fp0, 'top-level PR updatedAt jitter alone must not bust fingerprint')

  const prInlineReply = worker.normalizeGraphqlPr({ ...basePr, reviewThreads: { totalCount: 1, nodes: [{ isResolved: false, isOutdated: false, path: 'src/a.ts', comments: { totalCount: 2, nodes: [{ updatedAt: '2026-12-25T09:35:00Z' }] } }] }, commits: { nodes: [{ commit: { oid: 'a'.repeat(40), statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [{ name: 'ci-1', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] } })
  assert.notEqual(worker.computePrFingerprint(prInlineReply), fp0, 'inline reply in existing unresolved thread must change fingerprint')

  const prCommentEdit = worker.normalizeGraphqlPr({ ...basePr, comments: { totalCount: 1, nodes: [{ body: 'hello edited', updatedAt: '2026-12-25T09:40:00Z' }] }, reviewThreads: { totalCount: 1, nodes: [{ isResolved: false, isOutdated: false, path: 'src/a.ts', comments: { totalCount: 1, nodes: [{ updatedAt: '2026-12-25T09:10:00Z' }] } }] }, commits: { nodes: [{ commit: { oid: 'a'.repeat(40), statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [{ name: 'ci-1', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] } })
  assert.notEqual(worker.computePrFingerprint(prCommentEdit), fp0, 'editing an existing comment must change fingerprint')

  const prBodyEdit = worker.normalizeGraphqlPr({ ...basePr, body: 'Updated PR body v2', reviewThreads: { totalCount: 1, nodes: [{ isResolved: false, isOutdated: false, path: 'src/a.ts', comments: { totalCount: 1, nodes: [{ updatedAt: '2026-12-25T09:10:00Z' }] } }] }, commits: { nodes: [{ commit: { oid: 'a'.repeat(40), statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [{ name: 'ci-1', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] } })
  assert.notEqual(worker.computePrFingerprint(prBodyEdit), fp0, 'editing PR description must change fingerprint')

  // 4) Debounce policy checks: allowPush false->true, baseline_wait 2h cooldown, and failed short backoff.
  const t0 = 1_760_000_000_000
  const cfg = { debounceHours: 12, allowPush: false }
  const item = { number: 951, prFingerprint: 'fp-951' }

  // 4a. verified_local under allowPush:false -> debounced under allowPush:false, NOT debounced when switching to allowPush:true.
  const stLocal = { dispatchedPrs: { '951': { prFingerprint: 'fp-951', at: t0, finishedAt: t0 + 60_000, allowPush: false, status: 'completed', outcome: 'verified_local', ok: true, failureCount: 0 } } }
  assert.equal(main.isPrDebounced(stLocal, cfg, item, t0 + 10 * 60_000, { allowPush: false }), true)
  assert.equal(main.isPrDebounced(stLocal, { ...cfg, allowPush: true }, item, t0 + 10 * 60_000, { allowPush: true }), false)

  // Already pushed under allowPush:true stays debounced for 12h.
  const stPushed = { dispatchedPrs: { '951': { prFingerprint: 'fp-951', at: t0, finishedAt: t0 + 60_000, allowPush: true, status: 'completed', outcome: 'pushed', ok: true, failureCount: 0 } } }
  assert.equal(main.isPrDebounced(stPushed, { ...cfg, allowPush: true }, item, t0 + 6 * 3600_000, { allowPush: true }), true)

  // 4b. baseline_wait uses 2h cooldown instead of 12h.
  const stBaseline = { dispatchedPrs: { '951': { prFingerprint: 'fp-951', at: t0, finishedAt: t0 + 60_000, allowPush: true, status: 'completed', outcome: 'baseline_wait', ok: true, failureCount: 0 } } }
  assert.equal(main.isPrDebounced(stBaseline, { ...cfg, allowPush: true }, item, t0 + 90 * 60_000, { allowPush: true }), true)
  assert.equal(main.isPrDebounced(stBaseline, { ...cfg, allowPush: true }, item, t0 + 122 * 60_000, { allowPush: true }), false)

  // 4c. failed / non-ok terminal status uses short exponential backoff (15m -> 30m -> 60m -> 120m).
  const stFail1 = { dispatchedPrs: { '951': { prFingerprint: 'fp-951', at: t0, finishedAt: t0, allowPush: true, status: 'failed', outcome: 'failed', ok: false, failureCount: 1 } } }
  assert.equal(main.isPrDebounced(stFail1, { ...cfg, allowPush: true }, item, t0 + 10 * 60_000, { allowPush: true }), true)
  assert.equal(main.isPrDebounced(stFail1, { ...cfg, allowPush: true }, item, t0 + 16 * 60_000, { allowPush: true }), false)

  const stFail2 = { dispatchedPrs: { '951': { prFingerprint: 'fp-951', at: t0, finishedAt: t0, allowPush: true, status: 'failed', outcome: 'failed', ok: false, failureCount: 2 } } }
  assert.equal(main.isPrDebounced(stFail2, { ...cfg, allowPush: true }, item, t0 + 20 * 60_000, { allowPush: true }), true)
  assert.equal(main.isPrDebounced(stFail2, { ...cfg, allowPush: true }, item, t0 + 31 * 60_000, { allowPush: true }), false)

  // 5) End-to-end runtime check: failed run writes back outcome/failureCount, retries after 15m, and resets failureCount on success.
  let now = t0
  let kvBody = {}
  const fakeFetch = async (url, init) => {
    if (url === '/kv' && (!init || init.method === 'GET')) return { ok: true, status: 200, async json() { return kvBody } }
    if (url === '/kv' && init?.method === 'PUT') { kvBody = JSON.parse(init.body); return { ok: true, status: 204 } }
    return { ok: false, status: 404 }
  }
  const runs = new Map()
  let seq = 0
  const host = {
    send: async () => {},
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          return {
            ok: true,
            result: worker.scanRepository({
              ...params,
              graphqlRunner: () => ({
                data: {
                  search: {
                    issueCount: 1,
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [{
                      number: 960,
                      title: 'Transient fail PR',
                      body: 'desc',
                      url: 'https://github.com/owner/repo/pull/960',
                      state: 'OPEN',
                      isDraft: false,
                      baseRefName: 'main',
                      headRefName: 'fix/960',
                      headRefOid: 'b'.repeat(40),
                      isCrossRepository: false,
                      headRepository: { nameWithOwner: 'owner/repo' },
                      mergeable: 'MERGEABLE',
                      reviewDecision: 'REVIEW_REQUIRED',
                      author: { login: 'alice' },
                      labels: { nodes: [] },
                      comments: { totalCount: 0, nodes: [] },
                      reviews: { totalCount: 0 },
                      reviewThreads: { totalCount: 0, nodes: [] },
                      files: { nodes: [{ path: 'src/x.ts' }] },
                      commits: { nodes: [{ commit: { oid: 'b'.repeat(40), statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }] } } } }] }
                    }]
                  }
                }
              }),
              activePrTriggersProvider: () => []
            })
          }
        }
        if (method === 'shuttle/prepare-slot') {
          return {
            ok: true,
            result: { ok: true, slotId: params.slotId, slotPath: `/tmp/slots/${params.slotId}`, branch: `shuttle/pr-${params.targetPr}`, headSha: params.targetSha, fetchRemote: 'origin', pushRemote: 'origin', previousHeldRef: null, needsInstall: false, installed: false, lockfileHashAfter: 'lh-960' }
          }
        }
        return { ok: true, result: {} }
      }
    },
    tasks: {
      capabilities: async () => ({ createPermissionMode: true }),
      create: async (args) => ({ taskId: `task-960-${++seq}`, revision: 1, title: args.title }),
      send: async ({ taskId }) => {
        const runId = `run-${taskId}`
        runs.set(runId, { status: 'running', taskId, outputMessageId: `msg-${taskId}`, outputText: '' })
        return { runId }
      },
      getRun: async ({ runId }) => runs.get(runId) || { status: 'running' },
      readMessages: async ({ taskId }) => {
        const r = [...runs.values()].find(x => x.taskId === taskId)
        return { items: r && r.outputText ? [{ id: r.outputMessageId, role: 'assistant', text: r.outputText }] : [] }
      },
      archive: async () => ({ ok: true })
    }
  }

  const rt = main.createRuntime(host, { fetch: fakeFetch, enableTimer: false, now: () => now })
  await rt.handleUiRequest({
    action: 'save-config',
    payload: {
      repo: 'owner/repo',
      author: 'alice',
      repoPath: '/tmp/repo',
      slotCount: 1,
      allowPush: true,
      permissionMode: 'bypassPermissions',
      route: { agentKind: 'acp', providerId: 'agy', model: 'gemini-4-neon', effort: 'high' }
    }
  })
  await rt.handleTool('shuttle_scan', { force: true })

  const r1 = await rt.handleTool('shuttle_dispatch', { allowPush: true })
  assert.equal(r1.ok, true)
  assert.equal(r1.pr, 960)

  // Simulate transient timeout failure -> reconcile writes failureCount=1.
  runs.get(r1.runId).status = 'failed'
  now += 60_000
  await rt.watchTick()

  // Within 15m backoff: debounced.
  now += 10 * 60_000
  const blockedSoon = await rt.handleTool('shuttle_dispatch', { allowPush: true })
  assert.equal(blockedSoon.dispatched, false)

  // After 15m backoff: eligible for retry without force!
  now += 6 * 60_000
  const r2 = await rt.handleTool('shuttle_dispatch', { allowPush: true })
  assert.equal(r2.ok, true)
  assert.equal(r2.dispatched, true)
  assert.equal(r2.pr, 960)

  // Complete with verified_local under allowPush:false? First finish r2 cleanly -> pushed resets failureCount to 0.
  runs.get(r2.runId).status = 'completed'
  runs.get(r2.runId).outputText = '```shuttle-receipt\n' + JSON.stringify({ pr: 960, outcome: 'pushed', summary: 'fixed' }) + '\n```'
  now += 60_000
  await rt.watchTick()
  const savedState = kvBody.state
  assert.equal(savedState.dispatchedPrs['960'].outcome, 'pushed')
  assert.equal(savedState.dispatchedPrs['960'].failureCount, 0)
  assert.equal(savedState.dispatchedPrs['960'].allowPush, true)
})

test('0.2.15 live badge summary distinguishes running, eligible, cooled-down, and suppressed PRs', async () => {
  const t0 = 1_760_000_000_000
  const mkItem = (number, fp) => ({
    number,
    title: `fix: pr #${number}`,
    url: `https://github.com/owner/repo/pull/${number}`,
    author: 'alice',
    isDraft: false,
    baseRefName: 'main',
    headRefName: `fix/pr-${number}`,
    headRefOid: `${String(number).padStart(8, '0')}aaaaaaaa`,
    isCrossRepository: false,
    mergeable: 'MERGEABLE',
    mergeableUnknown: false,
    reviewDecision: 'REVIEW_REQUIRED',
    labels: [],
    unresolvedThreads: 0,
    unresolvedPaths: [],
    failedChecks: ['unit'],
    pendingChecks: [],
    siblingPrs: [],
    prFingerprint: fp,
    bucket: 'actionable',
    reason: 'ci-failed',
    actionKinds: ['ci-failed']
  })

  // 1) Pure helper matrix: running + eligible + debounced + suppressed
  const cfg = main.normalizeConfig({ repo: 'owner/repo', allowPush: true, debounceHours: 12, excludedPrs: [105] })
  const st = {
    ...main.defaultState(),
    slots: [
      { id: 'slot-1', status: 'running', pr: 101 },
      { id: 'slot-2', status: 'idle', pr: null }
    ],
    pausedPrs: { '104': { reason: 'hold', at: t0 } },
    dispatchedPrs: {
      '103': { prFingerprint: 'fp-103', at: t0 - 60_000, finishedAt: t0 - 30_000, allowPush: true, status: 'completed', outcome: 'pushed', ok: true }
    },
    items: [
      mkItem(101, 'fp-101'), // running
      mkItem(102, 'fp-102'), // eligible
      mkItem(103, 'fp-103'), // debounced (pushed)
      mkItem(104, 'fp-104'), // paused (suppressed)
      mkItem(105, 'fp-105'), // excluded (suppressed)
      { ...mkItem(106, 'fp-106'), bucket: 'waiting_human' }
    ]
  }
  const q1 = main.summarizeActionableQueue(st, cfg, t0)
  assert.deepEqual(q1, {
    totalActionable: 5,
    running: 1,
    activeActionable: 1,
    eligible: 1,
    debounced: 1,
    suppressed: 2
  })
  assert.deepEqual(main.formatBadgePayload(st, cfg, t0), {
    type: 'badge',
    unread: true,
    summary: '运行中 1 · 待派发 1'
  })

  // Only running (no eligible left)
  const stOnlyRunning = { ...st, items: [mkItem(101, 'fp-101'), mkItem(103, 'fp-103')] }
  assert.deepEqual(main.formatBadgePayload(stOnlyRunning, cfg, t0), {
    type: 'badge',
    unread: true,
    summary: '运行中 1'
  })

  // Only eligible (nothing running)
  const stOnlyEligible = { ...st, slots: [{ id: 'slot-1', status: 'idle', pr: null }], items: [mkItem(102, 'fp-102')] }
  assert.deepEqual(main.formatBadgePayload(stOnlyEligible, cfg, t0), {
    type: 'badge',
    unread: true,
    summary: '待派发 1 条 PR'
  })

  // All cooled down / suppressed -> clears unread dot
  const stAllDone = { ...st, slots: [{ id: 'slot-1', status: 'idle', pr: null }], items: [mkItem(103, 'fp-103'), mkItem(104, 'fp-104')] }
  assert.deepEqual(main.formatBadgePayload(stAllDone, cfg, t0), {
    type: 'badge',
    unread: false
  })

  // allowPush false -> true wakes up verified_local PR in badge summary
  const stLocal = {
    ...main.defaultState(),
    slots: [{ id: 'slot-1', status: 'idle', pr: null }],
    dispatchedPrs: {
      '201': { prFingerprint: 'fp-201', at: t0 - 60_000, finishedAt: t0 - 30_000, allowPush: false, status: 'completed', outcome: 'verified_local', ok: true }
    },
    items: [mkItem(201, 'fp-201')]
  }
  assert.deepEqual(main.formatBadgePayload(stLocal, { ...cfg, allowPush: false }, t0), { type: 'badge', unread: false })
  assert.deepEqual(main.formatBadgePayload(stLocal, { ...cfg, allowPush: true }, t0), { type: 'badge', unread: true, summary: '待派发 1 条 PR' })

  // 2) Full runtime lifecycle: scan -> dispatch -> pause -> reconcile (clears badge) -> resume -> cooldown expiry
  let now = t0
  let kvBody = {}
  const badges = []
  const runs = new Map()
  let runSeq = 0
  const fakeFetch = async (url, init = {}) => {
    if (String(url).includes('/kv')) {
      if ((init.method || 'GET').toUpperCase() === 'PUT') {
        kvBody = JSON.parse(init.body)
        return { ok: true, async json() { return { ok: true } } }
      }
      return { ok: true, async json() { return kvBody } }
    }
    return { ok: false, status: 404, async json() { return {} } }
  }
  const host = {
    async send(msg) {
      if (msg.type === 'badge') badges.push(msg)
      return { ok: true }
    },
    tasks: {
      async capabilities() { return { remoteRoutes: true, createPermissionMode: true } },
      async create(args) { return { taskId: `task-${++runSeq}`, revision: 1, title: args.title } },
      async send({ taskId }) {
        const runId = `run-${taskId}`
        runs.set(runId, { status: 'running', outputText: '' })
        return { runId }
      },
      async getRun({ runId }) { return { runId, status: runs.get(runId)?.status || 'running' } },
      async readMessages({ taskId }) {
        const r = runs.get(`run-${taskId}`)
        return { items: [{ role: 'assistant', text: r?.outputText || '' }] }
      },
      async archive() { return { ok: true } }
    },
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          return {
            ok: true,
            result: {
              ok: true,
              repo: params.repo,
              author: params.author,
              scannedAt: now,
              pagesFetched: 1,
              totalOpenPrs: 2,
              fetchedPrs: 2,
              truncated: false,
              fingerprint: 'fp-badge-life',
              debounce: { changed: true, debounced: false, debounceHours: 12, elapsedMs: 0, remainingMs: 0, nextWakeAt: now + 12 * 3600_000 },
              counts: { actionable: 2, waiting_ci: 0, waiting_human: 0, blocked: 0, ready: 0, excluded: 0 },
              collisions: [],
              items: [mkItem(301, 'fp-301'), mkItem(302, 'fp-302')]
            }
          }
        }
        if (method === 'shuttle/prepare-slot') {
          return { ok: true, result: { ok: true, slotId: params.slotId, slotPath: '/tmp/slots/slot-1', branch: `shuttle/pr-${params.targetPr}`, headSha: params.targetSha, lockfileHashAfter: 'lh', needsInstall: false, installed: false } }
        }
        if (method === 'shuttle/release-slot') {
          return { ok: true, result: { ok: true, lockfileHash: 'lh', dirty: false } }
        }
        return { ok: true, result: {} }
      }
    }
  }

  const rt = main.createRuntime(host, { fetch: fakeFetch, now: () => now, enableTimer: false })
  await rt.handleUiRequest({
    action: 'save-config',
    payload: {
      repo: 'owner/repo',
      author: 'alice',
      repoPath: '/tmp/repo',
      slotCount: 1,
      allowPush: true,
      permissionMode: 'bypassPermissions',
      route: { agentKind: 'acp', providerId: 'agy', model: 'gemini-4-neon', effort: 'high' }
    }
  })
  assert.equal(badges.length, 0) // empty startup does not spam unread:false

  await rt.handleTool('shuttle_scan', { force: true })
  assert.deepEqual(badges.at(-1), { type: 'badge', unread: true, summary: '待派发 2 条 PR' })

  const d1 = await rt.handleTool('shuttle_dispatch', { allowPush: true })
  assert.equal(d1.pr, 301)
  assert.deepEqual(badges.at(-1), { type: 'badge', unread: true, summary: '运行中 1 · 待派发 1' })

  // Pause the second PR -> badge immediately narrows to 运行中 1
  await rt.handleTool('shuttle_control', { action: 'pause', pr: 302, reason: 'wait' })
  assert.deepEqual(badges.at(-1), { type: 'badge', unread: true, summary: '运行中 1' })

  // Finish PR #301 with baseline_wait (2h cooldown) -> badge clears completely
  runs.get(d1.runId).status = 'completed'
  runs.get(d1.runId).outputText = '```shuttle-receipt\n' + JSON.stringify({ pr: 301, outcome: 'baseline_wait', summary: 'main red' }) + '\n```'
  now += 60_000
  await rt.watchTick()
  assert.deepEqual(badges.at(-1), { type: 'badge', unread: false })

  const stSnap = await rt.handleTool('shuttle_status', {})
  assert.deepEqual(stSnap.queueSummary, {
    totalActionable: 1,
    running: 0,
    activeActionable: 0,
    eligible: 0,
    debounced: 1,
    suppressed: 0
  })

  // Resume #302 -> badge immediately returns to 待派发 1 条 PR
  await rt.handleTool('shuttle_control', { action: 'resume', pr: 302 })
  assert.deepEqual(badges.at(-1), { type: 'badge', unread: true, summary: '待派发 1 条 PR' })

  // After 2h baseline_wait cooldown expires on #301, shuttle_status refreshes badge to 待派发 2 条 PR
  now += 125 * 60_000
  await rt.handleTool('shuttle_status', {})
  assert.deepEqual(badges.at(-1), { type: 'badge', unread: true, summary: '待派发 2 条 PR' })
})

test('0.2.16 error/stalled badges, consecutive scan failure alerts, health summary, and will-schedule-run pre-run hook', async () => {
  const t0 = 1_765_000_000_000
  const cfg = main.normalizeConfig({ repo: 'owner/repo', author: 'alice', intervalMinutes: 15, allowPush: true })

  // 1) Error & stalled slot badges
  const stErr = { ...main.defaultState(), lastError: 'gh auth expired', lastScanAt: t0 - 5 * 60_000 }
  assert.deepEqual(main.formatBadgePayload(stErr, cfg, t0), {
    type: 'badge',
    unread: true,
    summary: '⚠️ 扫描异常（点开查看）'
  })
  const stErrRunning = { ...stErr, slots: [{ id: 'slot-1', status: 'running', pr: 12, startedAt: t0 - 60_000 }] }
  assert.deepEqual(main.formatBadgePayload(stErrRunning, cfg, t0), {
    type: 'badge',
    unread: true,
    summary: '⚠️ 扫描异常 · 运行中 1'
  })
  const stStalled = {
    ...main.defaultState(),
    lastScanAt: t0 - 5 * 60_000,
    slots: [{ id: 'slot-1', status: 'running', pr: 12, startedAt: t0 - 16 * 60_000 }]
  }
  assert.deepEqual(main.formatBadgePayload(stStalled, cfg, t0), {
    type: 'badge',
    unread: true,
    summary: '⚠️ 槽位超时 · 运行中 1'
  })

  // 2) summarizeHealth: ok vs stale vs stalled vs error
  const stHealthy = { ...main.defaultState(), lastScanAt: t0 - 10 * 60_000, slots: [{ id: 'slot-1', status: 'idle', pr: null }] }
  assert.equal(main.summarizeHealth(stHealthy, cfg, t0).status, 'ok')
  assert.equal(main.summarizeHealth(stHealthy, cfg, t0).scanStale, false)

  const stStale = { ...stHealthy, lastScanAt: t0 - 40 * 60_000 }
  assert.equal(main.summarizeHealth(stStale, cfg, t0).scanStale, true)
  assert.equal(main.summarizeHealth(stStale, cfg, t0).status, 'error')
  assert.equal(main.summarizeHealth(stStalled, cfg, t0).status, 'warning')
  assert.equal(main.summarizeHealth(stStalled, cfg, t0).stalledSlots.length, 1)

  // 3) Full runtime: consecutive scan failure notifications (2nd fail alerts, 3rd throttled, recovery alerts) + will-schedule-run verdicts
  let now = t0
  let kvBody = {}
  let scanShouldFail = true
  const sent = []
  let onHostMsg = null
  const fakeFetch = async (url, init = {}) => {
    if (String(url).includes('/kv')) {
      if ((init.method || 'GET').toUpperCase() === 'PUT') {
        kvBody = JSON.parse(init.body)
        return { ok: true, async json() { return { ok: true } } }
      }
      return { ok: true, async json() { return kvBody } }
    }
    return { ok: false, status: 404, async json() { return {} } }
  }
  const host = {
    onHostMessage(fn) { onHostMsg = fn },
    async send(msg) {
      sent.push(msg)
      return { ok: true }
    },
    node: {
      async request({ method, params }) {
        if (method === 'shuttle/scan') {
          if (scanShouldFail) return { ok: false, errorCode: 'GH_AUTH', message: 'GitHub token expired' }
          return {
            ok: true,
            result: {
              ok: true,
              repo: params.repo,
              author: params.author,
              scannedAt: now,
              pagesFetched: 1,
              totalOpenPrs: 0,
              fetchedPrs: 0,
              truncated: false,
              fingerprint: 'fp-clean',
              debounce: { changed: false, debounced: false, debounceHours: 12, elapsedMs: 0, remainingMs: 0, nextWakeAt: now + 12 * 3600_000 },
              counts: { actionable: 0, waiting_ci: 0, waiting_human: 0, blocked: 0, ready: 0, excluded: 0 },
              collisions: [],
              items: []
            }
          }
        }
        return { ok: true, result: {} }
      }
    }
  }

  const rt = main.createRuntime(host, { fetch: fakeFetch, now: () => now, enableTimer: false })
  main.bindHostMessages(rt, host)
  await rt.handleUiRequest({ action: 'save-config', payload: { repo: 'owner/repo', author: 'alice', intervalMinutes: 15 } })

  // 1st failure: sets error badge, does not toast yet
  await rt.handleTool('shuttle_scan', {})
  assert.deepEqual(sent.filter(m => m.type === 'badge').at(-1), { type: 'badge', unread: true, summary: '⚠️ 扫描异常（点开查看）' })
  assert.equal(sent.filter(m => m.type === 'notify').length, 0)

  // 2nd consecutive failure: emits error toast
  now += 60_000
  await rt.handleTool('shuttle_scan', {})
  const errToasts = sent.filter(m => m.type === 'notify' && m.tone === 'error')
  assert.equal(errToasts.length, 1)
  assert.match(errToasts[0].text, /连续失败 2 次/)

  // 3rd failure within 2h cooldown: no duplicate toast
  now += 10 * 60_000
  await rt.handleTool('shuttle_scan', {})
  assert.equal(sent.filter(m => m.type === 'notify' && m.tone === 'error').length, 1)

  // will-schedule-run during error -> allow
  await onHostMsg({ type: 'event', name: 'will-schedule-run', hookId: 'hk-1', data: { scheduleId: 'sched-1', trigger: 'cron' } })
  assert.equal(sent.filter(m => m.type === 'event-verdict').at(-1).action, 'allow')

  // Scan recovers -> clears badge and emits success toast
  scanShouldFail = false
  now += 60_000
  await rt.handleTool('shuttle_scan', {})
  assert.deepEqual(sent.filter(m => m.type === 'badge').at(-1), { type: 'badge', unread: false })
  assert.equal(sent.filter(m => m.type === 'notify' && m.tone === 'success').length, 1)

  // will-schedule-run after error recovery -> allow once to report recovery
  await onHostMsg({ type: 'event', name: 'will-schedule-run', hookId: 'hk-2', data: { scheduleId: 'sched-1', trigger: 'cron' } })
  const vRec = sent.filter(m => m.type === 'event-verdict').at(-1)
  assert.equal(vRec.action, 'allow')
  assert.match(vRec.reason, /恢复/)

  // 15m later, healthy & idle & recent scan -> skip (0 token!)
  now += 15 * 60_000
  await rt.handleTool('shuttle_scan', {})
  await onHostMsg({ type: 'event', name: 'will-schedule-run', hookId: 'hk-3', data: { scheduleId: 'sched-1', trigger: 'cron' } })
  assert.equal(sent.filter(m => m.type === 'event-verdict').at(-1).action, 'skip')

  // Manual trigger while idle -> always allow
  await onHostMsg({ type: 'event', name: 'will-schedule-run', hookId: 'hk-4', data: { scheduleId: 'sched-1', trigger: 'manual' } })
  assert.equal(sent.filter(m => m.type === 'event-verdict').at(-1).action, 'allow')

  // After 40m without a scan -> scanStale triggers allow (dead-man's switch!)
  now += 40 * 60_000
  await onHostMsg({ type: 'event', name: 'will-schedule-run', hookId: 'hk-5', data: { scheduleId: 'sched-1', trigger: 'cron' } })
  const vStale = sent.filter(m => m.type === 'event-verdict').at(-1)
  assert.equal(vStale.action, 'allow')
  assert.match(vStale.reason, /未扫描/)

  // Keep scan fresh every 15m, after 2h since last allow -> guaranteed 2h heartbeat allow!
  for (let i = 0; i < 8; i++) {
    now += 15 * 60_000
    await rt.handleTool('shuttle_scan', {})
  }
  await onHostMsg({ type: 'event', name: 'will-schedule-run', hookId: 'hk-6', data: { scheduleId: 'sched-1', trigger: 'cron' } })
  const vHb = sent.filter(m => m.type === 'event-verdict').at(-1)
  assert.equal(vHb.action, 'allow')
  assert.match(vHb.reason, /2 小时/)

  // Manifest declares will-schedule-run hook
  const manifest = JSON.parse(readFileSync('shuttle/ghost.json', 'utf8'))
  assert.ok(Array.isArray(manifest.subscribe?.hooks) && manifest.subscribe.hooks.includes('will-schedule-run'))
})

test('base comparison uses the upstream ref and pinned head and fails closed on partial evidence', () => {
  const head = 'a'.repeat(40)
  const sha = 'b'.repeat(40)
  const mergedAt = '2026-12-29T03:04:28Z'
  const result = worker.compareBase('owner/project', 'main', head, (cmd, args) => {
    assert.equal(cmd, 'gh')
    assert.equal(args[1], 'repos/owner/project/compare/main...' + head + '?per_page=1')
    return JSON.stringify({ sha, behind: 986, mergedAt })
  })
  assert.deepEqual(result, { sha, behind: 986, mergeBaseAt: Date.parse(mergedAt) })
  for (const value of ['garbage', '{}', JSON.stringify({ sha, behind: -1, mergedAt })]) {
    assert.equal(worker.compareBase('owner/project', 'main', head, () => value), null)
  }
  assert.equal(worker.compareBase('owner/project', 'main', head, () => { throw Error('timeout') }), null)
  assert.equal(worker.compareBase('owner/project', '../main', head, () => 'bad'), null)
})

test('missing .git preserves damaged files, local commits and registration during failover and replacement', async t => {
  const home = mkdtempSync(join(tmpdir(), 'shuttle-recovery-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const repoPath = join(home, 'repo')
  const worktreeRoot = join(home, 'slots')
  mkdirSync(repoPath)
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
  git(repoPath, 'init', '-b', 'main')
  git(repoPath, 'config', 'user.name', 'Shuttle')
  git(repoPath, 'config', 'user.email', 'shuttle@example.org')
  writeFileSync(join(repoPath, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0')
  git(repoPath, 'add', '.')
  git(repoPath, 'commit', '-m', 'base')
  const targetSha = git(repoPath, 'rev-parse', 'HEAD')
  const args = { repoPath, worktreeRoot, targetPr: 29, targetSha, slotId: 'slot-1', fetchRemote: false, skipInstall: true }
  const { slotPath } = worker.prepareSlot(args)
  git(slotPath, 'commit', '--allow-empty', '-m', 'unpushed')
  const local = git(slotPath, 'rev-parse', 'HEAD')
  writeFileSync(join(slotPath, 'unfinished'), 'keep')
  rmSync(join(slotPath, '.git'))
  const fault = await worker.handleRpcAsync('shuttle/prepare-slot', { ...args, preparationId: 'fault' })
  assert.equal(fault.errorCode, 'SLOT_WORKTREE_INVALID')
  assert.equal(fault.preparationEnded, true)
  assert.equal(fault.slotPath, slotPath)

  const healthy = worker.prepareSlot({ ...args, slotId: 'slot-2' })
  assert.match(healthy.branch, /^shuttle\/pr-29-slot-2-[0-9a-f]{12}$/)
  assert.equal(healthy.plan.branch, healthy.branch)
  assert.equal(healthy.headSha, targetSha)
  assert.equal(worker.pushSlotLease({ slotPath: healthy.slotPath, pr: 29, expectedHeadSha: targetSha, headRefName: 'example' }).reason, 'no-new-commits')
  // Use an isolated HOME for the persistent recovery location.
  const repair = apply => JSON.parse(execFileSync(process.execPath, ['-e',
    "const w = require('./shuttle/node/worker.cjs'); console.log(JSON.stringify(w.handleRpc('shuttle/repair-slot', JSON.parse(process.argv[1]))))",
    JSON.stringify({ ...args, apply })], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } }))
  const preview = repair(false)
  assert.equal(preview.preservedPath, slotPath)
  assert.equal(existsSync(preview.parent), false)
  const replacement = repair(true)
  assert.equal(replacement.ok, true)
  assert.equal(git(replacement.slotPath, 'rev-parse', 'HEAD'), targetSha)
  assert.equal(git(replacement.slotPath, 'status', '--porcelain'), '')
  const reused = worker.prepareSlot({ ...args, targetPr: 30, worktreeRoot: replacement.root })
  assert.equal(reused.needsInstall, true)
  assert.equal(reused.slotPath, replacement.slotPath)
  assert.equal(readFileSync(join(slotPath, 'unfinished'), 'utf8'), 'keep')
  assert.equal(existsSync(join(slotPath, '.git')), false)
  assert.equal(git(repoPath, 'rev-parse', 'shuttle/pr-29'), local)
  assert.match(git(repoPath, 'worktree', 'list', '--porcelain'), /prunable/)
})

test('settings cannot submit a blank loading form or overwrite unrelated settings on a toggle', async () => {
  const { runInNewContext } = await import('node:vm')
  const elements = new Map()
  function el(selector) {
    if (!elements.has(selector)) elements.set(selector, {
      value: '', checked: false, inert: true, addEventListener(type, cb) { this[type] = cb }
    })
    return elements.get(selector)
  }
  let resolveState
  const ready = new Promise(resolve => { resolveState = resolve })
  const writes = []
  const state = { config: { ...main.defaultConfig(), repo: 'owner/project', autoDispatch: true } }
  const UI = {
    t: key => key, initLocale: async () => {}, fillPermissionSelect() {}, fillSessionModeSelect() {}, fillEffortSelect() {},
    request(action, data) {
      if (action === 'get-state') return ready
      writes.push(JSON.parse(JSON.stringify(data)))
      return Promise.resolve(state)
    }
  }
  runInNewContext(readFileSync('shuttle/settings.js', 'utf8'), {
    window: { ShuttleUI: UI }, document: { querySelector: el }
  })
  el('#save').click()
  el('#slotCount').change()
  assert.deepEqual(writes, [])
  resolveState(state)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(el('.wrap').inert, false)
  el('#baseSync').checked = true
  el('#baseSync').change()
  assert.deepEqual(writes, [{ baseSync: true }])
})
