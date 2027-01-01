import { test } from 'node:test'
import assert from 'node:assert/strict'
import main from '../shuttle/main.js'

const now = 1800000000000
const config = {
  repo: 'example/repo', repoPath: '/repo', worktreeRoot: '/slots', slotCount: 1,
  route: { agentKind: 'acp', model: 'test' }, permissionMode: 'bypassPermissions'
}
const item = { number: 1, title: '修复', headRefOid: 'a'.repeat(40), bucket: 'actionable', prFingerprint: 'abc' }

function runtime(t, { state = {}, settings = {}, write = () => {}, prepare, tasks = {}, send, clock = () => now } = {}) {
  const saved = { config: { ...config, ...settings }, state: { items: [item], ...state } }
  const host = {
    send,
    node: { request: prepare || (async () => ({ ok: true, result: { ok: true, branch: 'test', slotPath: '/slots/1' } })) },
    tasks: { create: async () => ({ taskId: 'task' }), send: async () => ({ runId: 'run' }), ...tasks }
  }
  const rt = main.createRuntime(host, {
    enableTimer: false, now: clock,
    fetch: async (_, init) => {
      if (!init) return { ok: true, json: async () => structuredClone(saved) }
      const data = JSON.parse(init.body)
      write(data)
      Object.assign(saved, data)
      return { ok: true, status: 204 }
    }
  })
  t.after(() => rt.dispose())
  return { rt, saved }
}

test('large all-actionable queues fit the whole UTF-8 KV envelope and retain live debounce and controls', async t => {
  const items = Array.from({ length: 110 }, (_, i) => ({ ...item, number: i + 1, title: '🛠修'.repeat(60) }))
  const dispatchedPrs = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [i + 1, {
    at: i < 72 ? now : 1, prFingerprint: 'abc', runId: 'r'.repeat(80), status: 'completed'
  }]))
  const { rt, saved } = runtime(t, {
    settings: { policyPrompt: '测'.repeat(2000), notifyInstruction: '测'.repeat(1000) },
    state: { items, dispatchedPrs, pausedPrs: { 2: true }, slots: [{ id: 'slot-1', pr: 110, status: 'running', runId: 'active' }],
      recentRuns: Array.from({ length: 20 }, () => ({ summary: '测'.repeat(180) })) }
  })
  await rt.handleSchedulePreRun({ trigger: 'manual' })
  const bytes = Buffer.byteLength(JSON.stringify(saved))
  assert.ok(bytes <= 56000, String(bytes))
  assert.equal(saved.state.slots[0].runId, 'active')
  assert.equal(saved.state.pausedPrs[2], true)
  assert.ok(saved.state.dispatchedPrs[110])
  assert.ok(saved.state.items.some(it => it.number === 110))
  assert.equal(saved.state.dispatchedPrs[500], undefined)
  assert.ok(main.isPrDebounced(saved.state, saved.config, item, now))
  assert.equal(rt.publicSnapshot().items.length, 110)
})

test('preparation write failure rolls back without worker and still answers schedule hook', async t => {
  let requests = 0
  const { rt } = runtime(t, { write() { throw Error('TOO_LARGE') }, prepare() { requests++ } })
  await rt.load()
  const res = await rt.dispatchFixRound()
  assert.equal(res.ok, false)
  assert.equal(requests, 0)
  assert.equal(rt.publicSnapshot().slots[0].status, 'idle')
  assert.match(rt.publicSnapshot().lastError, /TOO_LARGE/)
  assert.equal((await rt.handleSchedulePreRun({ trigger: 'cron' })).action, 'allow')
})

test('confirmed worker failure rolls back a fresh reservation on disk', async t => {
  let start
  const { rt, saved } = runtime(t, {
    state: { slots: [{ id: 'slot-1', startedAt: 1 }] },
    write(data) { if (data.state.slots[0].status === 'preparing') start = data.state.slots[0].startedAt },
    prepare() { return { ok: true, result: { ok: false, preparationEnded: true, message: 'worker gone' } } }
  })
  await rt.load()
  assert.equal((await rt.dispatchFixRound()).ok, false)
  assert.equal(start, now)
  assert.equal(saved.state.slots[0].status, 'idle')
  assert.match(saved.state.lastError, /worker gone/)
})

test('failure after send keeps the live run reserved', async t => {
  let offline = true
  const { rt, saved } = runtime(t, {
    write(data) { if (offline && data.state.slots[0].status === 'running') throw Error('offline') }
  })
  await rt.load()
  await rt.dispatchFixRound()
  assert.equal(rt.publicSnapshot().slots[0].runId, 'run')
  assert.equal(rt.publicSnapshot().slots[0].status, 'running')
  assert.match(rt.publicSnapshot().lastError, /offline/)
  offline = false
  await rt.watchTick()
  assert.equal(saved.state.slots[0].runId, 'run')
})

test('load and reconciliation recover only stale taskless preparations, after matching worker confirmation', async t => {
  let clock = now
  const { rt, saved } = runtime(t, {
    settings: { slotCount: 2 }, clock: () => clock,
    prepare({ method, params }) {
      assert.equal(method, 'shuttle/preparation-ended')
      return { ok: true, result: { ended: params.preparationId === params.slotId } }
    },
    state: { slots: [1, 2].map(i => ({ id: 'slot-' + i, preparationRoot: '/slots', preparationId: 'slot-' + i, status: 'preparing', pr: i, startedAt: 1, updatedAt: i === 1 ? 1 : now })) }
  })
  await rt.load()
  assert.deepEqual(rt.publicSnapshot().slots.map(s => s.status), ['idle', 'preparing'])
  clock += 11 * 60000
  await rt.reconcileActiveSlots()
  assert.deepEqual(saved.state.slots.map(s => s.status), ['idle', 'idle'])
})

test('native KV bounds oversized history and refuses oversized protected data before any write', async t => {
  const data = { config, state: {
    dispatchedPrs: Object.fromEntries(Array.from({ length: 800 }, (_, i) => [i + 1, {
      finishedAt: now - i, prFingerprint: 'abc', taskId: 'x'.repeat(150), status: 'completed'
    }])),
    slots: [{ id: 'slot-1', status: 'running', pr: 800, runId: 'live' }]
  } }
  let writes = 0
  const host = { kv: { get: async key => structuredClone(data[key]), set: async (key, value) => {
    writes++
    data[key] = value
  } } }
  const rt = main.createRuntime(host, { enableTimer: false, now: () => now })
  t.after(() => rt.dispose())
  await rt.handleSchedulePreRun({ trigger: 'manual' })
  assert.equal(writes, 2)
  assert.ok(Buffer.byteLength(JSON.stringify(data)) <= 56000)
  assert.ok(data.state.dispatchedPrs[800].taskId)
  assert.ok(main.isPrDebounced(data.state, config, item, now))
  data.config = { ...config, repoPath: 'a'.repeat(66000) }
  const oversized = main.createRuntime(host, { enableTimer: false })
  t.after(() => oversized.dispose())
  await oversized.handleSchedulePreRun({ trigger: 'manual' })
  assert.match(oversized.publicSnapshot().lastError, /KV_SAVE_FAILED/)
  assert.equal(writes, 2)
})

test('preparing slots carrying task or run identifiers are never reclaimed on timeout', async t => {
  const slots = [{ taskId: 'task' }, { runId: 'run' }].map((ids, i) => ({
    id: 'slot-' + (i + 1), status: 'preparing', startedAt: 1, ...ids
  }))
  const { rt } = runtime(t, { settings: { slotCount: 2 }, state: { slots } })
  await rt.load()
  await rt.reconcileActiveSlots()
  assert.deepEqual(rt.publicSnapshot().slots.map(s => s.status), ['preparing', 'running'])
  assert.deepEqual(rt.publicSnapshot().health.uncertainSlots, ['slot-1', 'slot-2'])
})

const minute = 60_000

test('idle and no-completion clocks survive restarts and ignore read-only queues', async t => {
  let clock = now
  const settings = { autoDispatch: true, slotCount: 2, intervalMinutes: 60 }
  const { rt, saved } = runtime(t, { settings, state: { lastScanAt: now }, clock: () => clock })
  await rt.handleSchedulePreRun({ trigger: 'manual' })
  const health = () => rt.publicSnapshot().health
  clock += 29 * minute
  assert.equal(health().dispatchStalled, false)
  clock += minute
  assert.equal(health().dispatchStalled, true)
  assert.equal(health().status, 'warning')
  assert.equal(health().queueStalled, false)
  clock += 15 * minute
  assert.equal(health().queueStalled, true)
  clock += 45 * minute
  const reboot = runtime(t, { settings, state: saved.state, clock: () => clock }).rt
  await reboot.load()
  assert.equal(reboot.publicSnapshot().health.queueCritical, true)
  assert.equal(health().status, 'error')
  assert.deepEqual(health().starvedPrs, [])
  assert.equal(main.summarizeHealth(saved.state, config, clock).queueStalled, false)
  await rt.handleTool('shuttle_control', { action: 'pause', pr: 1 })
  assert.equal(health().oldestEligibleAgeMs, 0)
  assert.equal(health().dispatchStalled, false)
  await rt.handleTool('shuttle_control', { action: 'resume', pr: 1 })
  assert.equal(health().queueStalled, false)
})

test('starvation needs other completions and continuous eligibility under dispatch filters', async t => {
  let clock = now
  const items = Array.from({ length: 9 }, (_, i) => ({ ...item, number: i + 1 }))
  items[4].bucket = 'waiting_ci'
  items[5].bucket = 'waiting_human'
  const { rt } = runtime(t, {
    settings: { autoDispatch: true, managedPrs: [1,2,3,4,5,6,7,8], excludedPrs: [2] },
    state: {
      items, pausedPrs: { 3: true }, autoExcludedPrs: [4],
      dispatchedPrs: { 7: { at: now, prFingerprint: 'abc' } },
      slots: [{ id: 'slot-1', status: 'running', runId: 'r8', pr: 8, startedAt: now }]
    },
    tasks: { getRun: async () => ({ status: clock === now ? 'running' : 'completed' }) },
    clock: () => clock
  })
  await rt.load()
  clock += 91 * minute
  assert.equal(rt.publicSnapshot().health.dispatchStalled, false)
  await rt.reconcileActiveSlots()
  const h = rt.publicSnapshot().health
  assert.equal(h.lastCompletedAt, clock)
  assert.equal(h.queueStalled, false)
  assert.deepEqual(h.starvedPrs, [1])
  assert.equal(h.oldestEligibleAgeMs, 91 * minute)
})

test('lost worker responses and legacy reservations cannot be reclaimed by elapsed time', async t => {
  let clock = now
  const { rt } = runtime(t, {
    settings: { slotCount: 2 }, clock: () => clock,
    state: { slots: [{ id: 'slot-2', pr: 2, status: 'preparing', startedAt: 1 }] },
    prepare() { throw Error('RPC timeout') }
  })
  await rt.load()
  await rt.dispatchFixRound()
  clock += 11 * minute
  await rt.reconcileActiveSlots()
  assert.deepEqual(rt.publicSnapshot().health.uncertainSlots, ['slot-1', 'slot-2'])
  await rt.handleTool('shuttle_configure', { slotCount: 1 })
  assert.equal(rt.publicSnapshot().slots.length, 2)
})

test('lost create/send receipts and KV failure before send survive restart without a second task', async t => {
  for (const fault of ['create', 'send', 'missingRun', 'saveTask']) {
    let sends = 0
    const { rt, saved } = runtime(t, {
      write(data) {
        if (fault === 'saveTask' && data.state.slots[0].taskId) throw Error('offline')
      },
      tasks: {
        async create() {
          assert.equal(saved.state.slots[0].creatingTask, true)
          if (fault === 'create') throw Error('ambiguous create')
          return { taskId: 't1' }
        },
        async send() {
          sends++
          assert.equal(saved.state.slots[0].taskId, 't1')
          if (fault === 'send') throw Error('ambiguous send')
          return {}
        }
      }
    })
    await rt.load()
    assert.equal((await rt.dispatchFixRound()).ok, false)
    assert.equal(sends, ['create', 'saveTask'].includes(fault) ? 0 : 1)
    const reboot = runtime(t, { state: saved.state, clock: () => now + 60 * minute }).rt
    await reboot.load()
    assert.deepEqual(reboot.publicSnapshot().health.uncertainSlots, ['slot-1'])
    assert.equal((await reboot.dispatchFixRound({ pr: 1 })).errorCode, 'PR_ALREADY_ACTIVE')
  }
})

test('automatic retries back off after confirmed failures, warn and reset on successful send', async t => {
  let clock = now
  let calls = 0
  const events = []
  const { rt } = runtime(t, {
    settings: { autoDispatch: true }, clock: () => clock, send: event => events.push(event),
    prepare() {
      calls++
      return { ok: true, result: { ok: calls > 2, preparationEnded: true, slotPath: '/slot' } }
    }
  })
  await rt.watchTick()
  await rt.watchTick()
  assert.equal(calls, 1)
  clock += minute
  await rt.watchTick()
  assert.equal(rt.publicSnapshot().health.dispatchFailures, 2)
  assert.ok(events.some(e => e.type === 'notify' && e.text.includes('连续派发失败')))
  clock += minute
  await rt.watchTick()
  assert.equal(calls, 2)
  clock += minute
  await rt.watchTick()
  assert.equal(calls, 3)
  assert.equal(rt.publicSnapshot().health.lastDispatchAt, clock)
  assert.equal(rt.publicSnapshot().health.dispatchFailures, 0)
})

test('scan regression persists until timestamp catches up', async t => {
  let scannedAt = now - minute
  const { rt } = runtime(t, { state: { lastScanAt: now },
    prepare: () => ({ ok: true, result: { ok: true, scannedAt, items: [] } }) })
  await rt.load()
  await rt.runScan()
  assert.equal(rt.publicSnapshot().health.scanRegressed, true)
  scannedAt = now
  await rt.runScan()
  assert.equal(rt.publicSnapshot().health.scanRegressed, false)
})

test('restart reconciles the exact run and never releases an unknown or mismatched run', async t => {
  let answer = { runId: 'other', status: 'completed' }
  const { rt, saved } = runtime(t, {
    state: { slots: [{ id: 'slot-1', pr: 1, status: 'preparing', taskId: 't', runId: 'r' }] },
    tasks: { getRun: async () => answer }
  })
  await rt.load()
  assert.equal(saved.state.slots[0].runId, 'r')
  assert.equal((await rt.handleTool('shuttle_control', { action: 'release_slot', pr: 1 })).ok, false)
  answer = { runId: 'r', status: 'running' }
  await rt.reconcileActiveSlots()
  assert.equal(rt.publicSnapshot().slots[0].status, 'running')
  answer = { runId: 'r', status: 'completed' }
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].status, 'idle')
  assert.equal(saved.state.recentRuns.length, 1)
})

test('worker completion proof is specific to the preparation and slot', async t => {
  const { default: worker } = await import('../shuttle/node/worker.cjs')
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const worktreeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-proof-'))
  t.after(() => fs.rmSync(worktreeRoot, { recursive: true, force: true }))
  const args = { worktreeRoot, slotId: 'slot-1', preparationId: 'one', targetPr: -1 }
  const ended = async params => (await worker.handleRpcAsync('shuttle/preparation-ended', params)).ended
  assert.equal(await ended(args), false)
  assert.equal((await worker.handleRpcAsync('shuttle/prepare-slot', args)).preparationEnded, true)
  assert.equal(await ended(args), true)
  assert.equal(await ended({ ...args, preparationId: 'new' }), false)
  assert.equal(await ended({ ...args, slotId: 'slot-2' }), false)
})

test('failed KV reads cannot overwrite live ownership with empty defaults', async t => {
  let writes = 0
  const rt = main.createRuntime({ kv: {
    get: async () => { throw Error('offline') },
    set: async () => { writes++ }
  } }, { enableTimer: false })
  t.after(() => rt.dispose())
  await assert.rejects(rt.handleTool('shuttle_configure', { slotCount: 1 }), /offline/)
  assert.equal(writes, 0)
})

test('interrupted host run settles as terminal failure, anchors unpushed commits, and reveals hidden task', async t => {
  const revealed = []
  const releaseCalls = []
  const { rt, saved } = runtime(t, {
    state: {
      slots: [{
        id: 'slot-1', pr: 1, status: 'running', taskId: 'task-int', runId: 'run-int',
        slotPath: '/slots/slot-1', expectedHeadSha: 'a'.repeat(40), prFingerprint: 'abc',
        hidden: true, startedAt: now - 60000
      }],
      dispatchedPrs: { 1: { prFingerprint: 'abc', at: now - 60000, taskId: 'task-int', runId: 'run-int', status: 'running' } }
    },
    prepare({ method, params }) {
      if (method === 'shuttle/release-slot') {
        releaseCalls.push(params)
        return { ok: true, result: { ok: true, heldRef: 'refs/shuttle/held/1', lockfileHash: 'lh-1' } }
      }
      return { ok: true, result: { ok: true } }
    },
    tasks: {
      getRun: async () => ({ runId: 'run-int', status: 'interrupted', error: 'App exited mid-turn' }),
      setHidden: async ({ taskId, hidden }) => { revealed.push({ taskId, hidden }) }
    }
  })
  await rt.load()
  assert.equal(saved.state.slots[0].status, 'idle')
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(saved.state.slots[0].runStatus, null)
  assert.equal(releaseCalls.length, 1)
  assert.equal(releaseCalls[0].anchorHeld, true)
  assert.deepEqual(revealed, [{ taskId: 'task-int', hidden: false }])
  assert.equal(saved.state.dispatchedPrs[1].status, 'interrupted')
  assert.equal(saved.state.dispatchedPrs[1].ok, false)
  assert.equal(saved.state.dispatchedPrs[1].failureCount, 1)
  assert.equal(saved.state.recentRuns[0].status, 'interrupted')
  assert.equal(saved.state.recentRuns[0].heldRef, 'refs/shuttle/held/1')
})

test('reconciling run surfaces status immediately, observes before alerting, and blocks auto-release on missing/mismatched/stale receipts, TASK_BUSY, or dirty worktree', async t => {
  const sha = 'b'.repeat(40)
  let clock = now
  let runResp = { runId: 'run-rec', status: 'reconciling', error: 'No matching live execution or pending input' }
  let messages = []
  let dirty = false
  let archiveMode = 'busy'
  const releaseCalls = []

  const { rt, saved } = runtime(t, {
    clock: () => clock,
    state: {
      lastScanAt: now,
      slots: [{
        id: 'slot-1', pr: 27672, status: 'running', taskId: 'task-27672', runId: 'run-rec',
        slotPath: '/slots/slot-1', expectedHeadSha: sha, prFingerprint: 'fp-27672',
        hidden: true, startedAt: now - 120000
      }]
    },
    prepare({ method, params }) {
      if (method === 'shuttle/inspect-slot') {
        return { ok: true, result: { exists: true, isGitWorktree: true, dirty, unpushedCommits: 1 } }
      }
      if (method === 'shuttle/release-slot') {
        releaseCalls.push(params)
        return { ok: true, result: { ok: true, heldRef: 'refs/shuttle/held/27672' } }
      }
      return { ok: true, result: { ok: true } }
    },
    tasks: {
      getRun: async () => runResp,
      readMessages: async () => ({ items: messages, nextCursor: null }),
      archive: async () => {
        if (archiveMode === 'busy') throw Object.assign(new Error('The task is still working'), { code: 'TASK_BUSY' })
        if (archiveMode === 'error') throw new Error('HOST_NOT_READY')
        return { status: 'archived' }
      }
    }
  })

  // 1) First reconciling without receipt -> surfaces runStatus/runError and enters 5m observation without alerting.
  await rt.load()
  assert.equal(saved.state.slots[0].status, 'running')
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(saved.state.slots[0].runStatus, 'reconciling')
  assert.equal(saved.state.slots[0].reconcilingSince, clock)
  assert.equal(saved.state.slots[0].lastActivityAt, clock)
  assert.match(saved.state.slots[0].runError, /No matching live execution/)
  assert.equal(rt.publicSnapshot().health.status, 'ok')
  assert.deepEqual(rt.publicSnapshot().health.uncertainSlots, [])
  assert.equal(rt.publicSnapshot().health.observingSlots.length, 1)
  assert.equal(rt.publicSnapshot().health.observingSlots[0].slotId, 'slot-1')

  // 2) Mismatched PR or stale timestamp receipt -> rejected; after 5m without new activity, escalates to needsReview.
  messages = [
    { id: 'm1', role: 'assistant', createdAt: now - 500000, content: '```shuttle-receipt\n' + JSON.stringify({ pr: 27672, expectedHeadSha: sha, outcome: 'verified_local', summary: 'stale' }) + '\n```' },
    { id: 'm2', role: 'assistant', createdAt: now - 10000, content: '```shuttle-receipt\n' + JSON.stringify({ pr: 99999, expectedHeadSha: sha, outcome: 'pushed', summary: 'wrong pr' }) + '\n```' }
  ]
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].status, 'running')
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(releaseCalls.length, 0)

  clock += main.RECONCILING_REVIEW_GRACE_MS
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].status, 'running')
  assert.equal(saved.state.slots[0].needsReview, true)
  assert.equal(rt.publicSnapshot().health.status, 'error')
  assert.deepEqual(rt.publicSnapshot().health.uncertainSlots, ['slot-1'])
  assert.equal((await rt.handleSchedulePreRun({ trigger: 'cron' })).action, 'allow')
  assert.equal(releaseCalls.length, 0)

  // 3) Host explicitly says taskBusy: true -> clears needsReview, refreshes activity, and keeps waiting.
  runResp = { runId: 'run-rec', status: 'reconciling', taskBusy: true, error: 'Resumed turn running' }
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].status, 'running')
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(saved.state.slots[0].lastActivityAt, clock)

  // 4) Valid receipt + clean worktree + archive throws TASK_BUSY -> still running, never touches worktree.
  runResp = { runId: 'run-rec', status: 'reconciling', error: 'No matching live execution' }
  messages = [
    { id: 'm3', role: 'assistant', createdAt: now - 5000, content: 'Done.\n```shuttle-receipt\n' + JSON.stringify({ pr: 27672, expectedHeadSha: sha.slice(0, 12), finalHeadSha: '025483d11c', outcome: 'verified_local', summary: '87 tests passed' }) + '\n```' }
  ]
  archiveMode = 'busy'
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].status, 'running')
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(releaseCalls.length, 0)

  // 5) Valid receipt + dirty worktree -> refuses archive and release, flags needsReview immediately.
  dirty = true
  archiveMode = 'ok'
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].status, 'running')
  assert.equal(saved.state.slots[0].needsReview, true)
  assert.match(saved.state.slots[0].runError, /uncommitted changes/)
  assert.equal(releaseCalls.length, 0)

  // 6) Clean worktree + archive succeeds -> safely auto-reconciles, anchors heldRef, frees slot, clears observation state, preserves 12h debounce.
  dirty = false
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].status, 'idle')
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(saved.state.slots[0].runStatus, null)
  assert.equal(saved.state.slots[0].reconcilingSince, null)
  assert.equal(saved.state.slots[0].lastActivityAt, null)
  assert.equal(saved.state.slots[0].activitySignature, null)
  assert.equal(releaseCalls.length, 1)
  assert.equal(releaseCalls[0].anchorHeld, true)
  assert.equal(saved.state.recentRuns[0].status, 'completed')
  assert.equal(saved.state.recentRuns[0].reconciledFrom, 'reconciling')
  assert.equal(saved.state.recentRuns[0].outcome, 'verified_local')
  assert.equal(saved.state.recentRuns[0].heldRef, 'refs/shuttle/held/27672')
  assert.equal(saved.state.dispatchedPrs[27672].status, 'completed')
  assert.equal(saved.state.dispatchedPrs[27672].ok, true)
  assert.equal(main.isPrDebounced(saved.state, config, { number: 27672, prFingerprint: 'fp-27672' }, clock + 3600000), true)
})

test('reconciling blocked_human reveals hidden task and holds slot until host confirms idle', async t => {
  const sha = 'c'.repeat(40)
  const revealed = []
  let archivedCount = 0
  let runResp = { runId: 'run-blk', status: 'reconciling' }
  const { rt, saved } = runtime(t, {
    state: {
      slots: [{
        id: 'slot-1', pr: 42, status: 'running', taskId: 'task-42', runId: 'run-blk',
        slotPath: '/slots/slot-1', expectedHeadSha: sha, prFingerprint: 'fp-42',
        hidden: true, startedAt: now - 30000
      }]
    },
    prepare({ method }) {
      if (method === 'shuttle/inspect-slot') return { ok: true, result: { exists: true, isGitWorktree: true, dirty: false } }
      if (method === 'shuttle/release-slot') return { ok: true, result: { ok: true, heldRef: 'refs/shuttle/held/42' } }
      return { ok: true, result: { ok: true } }
    },
    tasks: {
      getRun: async () => runResp,
      readMessages: async () => ({
        items: [{
          id: 'm-blk', role: 'assistant', createdAt: now - 1000,
          content: '```shuttle-receipt\n' + JSON.stringify({ pr: 42, expectedHeadSha: sha, outcome: 'blocked_human', summary: 'Need product decision' }) + '\n```'
        }],
        nextCursor: null
      }),
      archive: async () => { archivedCount++ },
      setHidden: async ({ taskId, hidden }) => { revealed.push({ taskId, hidden }) }
    }
  })

  await rt.load()
  assert.equal(archivedCount, 0)
  assert.deepEqual(revealed, [{ taskId: 'task-42', hidden: false }])
  assert.equal(saved.state.slots[0].status, 'running')
  assert.equal(saved.state.slots[0].needsReview, true)

  // Once host explicitly confirms taskBusy: false, blocked_human reconciles and releases without archiving.
  runResp = { runId: 'run-blk', status: 'reconciling', taskBusy: false }
  await rt.reconcileActiveSlots()
  assert.equal(archivedCount, 0)
  assert.equal(saved.state.slots[0].status, 'idle')
  assert.equal(saved.state.recentRuns[0].outcome, 'blocked_human')
  assert.equal(saved.state.recentRuns[0].reconciledFrom, 'reconciling')
})

test('parseFixReceipt takes the last valid receipt block and readMessages paginates past 10 pages', async t => {
  const sha = 'd'.repeat(40)
  const parsed = main.parseFixReceipt([
    'Template example:',
    '```shuttle-receipt',
    JSON.stringify({ pr: 1, expectedHeadSha: sha, outcome: 'pushed | verified_local', summary: 'template' }),
    '```',
    'Actual final result:',
    '```shuttle-receipt',
    JSON.stringify({ pr: 25998, expectedHeadSha: sha, finalHeadSha: 'e'.repeat(40), outcome: 'pushed', summary: '170 tests passed' }),
    '```'
  ].join('\n'))
  assert.equal(parsed.parsed, true)
  assert.equal(parsed.pr, 25998)
  assert.equal(parsed.outcome, 'pushed')
  assert.equal(main.isVerifiedReceiptForSlot(parsed, { pr: 25998, expectedHeadSha: sha }), true)
  assert.equal(main.isVerifiedReceiptForSlot(parsed, { pr: 25998, expectedHeadSha: 'f'.repeat(40) }), false)

  let pagesRead = 0
  const { rt, saved } = runtime(t, {
    state: {
      slots: [{
        id: 'slot-1', pr: 25998, status: 'running', taskId: 'task-long', runId: 'run-long',
        slotPath: '/slots/slot-1', expectedHeadSha: sha, prFingerprint: 'fp-25998', startedAt: now - 60000
      }]
    },
    prepare({ method }) {
      if (method === 'shuttle/inspect-slot') return { ok: true, result: { exists: true, isGitWorktree: true, dirty: false } }
      return { ok: true, result: { ok: true } }
    },
    tasks: {
      getRun: async () => ({ runId: 'run-long', status: 'reconciling' }),
      archive: async () => ({ status: 'archived' }),
      readMessages: async ({ after }) => {
        pagesRead++
        const page = Number(after || 0)
        if (page < 11) {
          return { items: [{ id: `p-${page}`, role: 'assistant', createdAt: now - 10000, content: `step ${page}` }], nextCursor: String(page + 1) }
        }
        return {
          items: [{
            id: 'p-final', role: 'assistant', createdAt: now - 1000,
            content: '```shuttle-receipt\n' + JSON.stringify({ pr: 25998, expectedHeadSha: sha, outcome: 'pushed', summary: 'page 12 receipt' }) + '\n```'
          }],
          nextCursor: null
        }
      }
    }
  })

  await rt.load()
  assert.equal(pagesRead, 12)
  assert.equal(saved.state.slots[0].status, 'idle')
  assert.equal(saved.state.recentRuns[0].summary, 'page 12 receipt')
})

test('shuttle_control release_slot reconciles first, blocks force on active runs, and force-releases stuck reconciling slots with heldRef', async t => {
  let runResp = { runId: 'run-1', status: 'running' }
  const releaseCalls = []
  const { rt, saved } = runtime(t, {
    state: {
      slots: [{
        id: 'slot-1', pr: 1, status: 'running', taskId: 'task-1', runId: 'run-1',
        slotPath: '/slots/slot-1', expectedHeadSha: 'a'.repeat(40), prFingerprint: 'abc',
        startedAt: now - 60000
      }],
      dispatchedPrs: { 1: { prFingerprint: 'abc', at: now - 60000, taskId: 'task-1', runId: 'run-1', status: 'running' } }
    },
    prepare({ method, params }) {
      if (method === 'shuttle/release-slot') {
        releaseCalls.push(params)
        return { ok: true, result: { ok: true, heldRef: 'refs/shuttle/held/1', lockfileHash: 'lh-manual' } }
      }
      return { ok: true, result: { ok: true } }
    },
    tasks: {
      getRun: async () => runResp,
      readMessages: async () => ({ items: [], nextCursor: null })
    }
  })

  await rt.load()
  // Even force: true refuses while host confirms run is actively running.
  const activeRes = await rt.handleTool('shuttle_control', { action: 'release_slot', pr: 1, force: true })
  assert.equal(activeRes.ok, false)
  assert.equal(activeRes.errorCode, 'RUN_STILL_ACTIVE')

  // Host transitions to reconciling without receipt -> non-force still guarded, force: true safely releases + anchors heldRef.
  runResp = { runId: 'run-1', status: 'reconciling', error: 'Orphaned after restart' }
  const guardedRes = await rt.handleTool('shuttle_control', { action: 'release_slot', pr: 1 })
  assert.equal(guardedRes.ok, false)
  assert.equal(guardedRes.errorCode, 'RUN_STILL_RESERVED')

  const forcedRes = await rt.handleTool('shuttle_control', { action: 'release_slot', pr: 1, force: true, reason: 'Verified idle after restart' })
  assert.equal(forcedRes.ok, true)
  assert.equal(forcedRes.forced, true)
  assert.equal(forcedRes.heldRef, 'refs/shuttle/held/1')
  assert.equal(releaseCalls.length, 1)
  assert.equal(releaseCalls[0].anchorHeld, true)
  assert.equal(saved.state.slots[0].status, 'idle')
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(saved.state.slots[0].runStatus, null)
  assert.equal(saved.state.dispatchedPrs[1].status, 'released_manually')
  assert.equal(saved.state.recentRuns[0].outcome, 'released_manually')
  assert.equal(saved.state.recentRuns[0].heldRef, 'refs/shuttle/held/1')
})

test('reconciling observation resets on message/progress/preview/metadata activity, ignores transient read errors, clears on running recovery, and preserves 15m stall alert', async t => {
  const sha = 'e'.repeat(40)
  let clock = now
  let runResp = { runId: 'run-obs', status: 'reconciling', error: 'Transient reconnect' }
  let messages = [{ id: 'u1', role: 'user', createdAt: now - 2 * minute, content: 'Fix PR #1' }]
  let progressItems = []
  let taskMeta = { taskId: 'task-obs', status: 'active', lastActivityAt: now - 2 * minute, revision: 1 }
  let failReads = false

  const { rt, saved } = runtime(t, {
    clock: () => clock,
    state: {
      lastScanAt: now,
      slots: [{
        id: 'slot-1', pr: 1, status: 'running', taskId: 'task-obs', runId: 'run-obs',
        slotPath: '/slots/slot-1', expectedHeadSha: sha, prFingerprint: 'abc',
        startedAt: now - 2 * minute
      }]
    },
    tasks: {
      capabilities: async () => ({ runProgress: true, runPreview: true }),
      getRun: async () => runResp,
      get: async () => {
        if (failReads) throw new Error('TEMP_READ_ERR')
        return taskMeta
      },
      readMessages: async req => {
        if (failReads) throw new Error('TEMP_READ_ERR')
        if (req.progressForRun) return { items: progressItems, nextCursor: null }
        return { items: messages, nextCursor: null }
      }
    }
  })

  // First reconciling at 2m runtime -> observation period, no alert, no duplicate dispatch.
  await rt.load()
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(saved.state.slots[0].reconcilingSince, clock)
  assert.equal(saved.state.slots[0].lastActivityAt, clock)
  assert.equal(rt.publicSnapshot().health.status, 'ok')
  assert.equal(rt.publicSnapshot().health.alert, '')
  assert.equal((await rt.dispatchFixRound({ pr: 1 })).errorCode, 'PR_ALREADY_ACTIVE')

  // 4 minutes quiet -> still observing.
  clock += 4 * minute
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(saved.state.slots[0].lastActivityAt, now)

  // New message activity at +4.5m -> resets quiet clock, stays observing past 5m total reconciling time.
  clock += 30000
  messages = [...messages, { id: 'a1', role: 'assistant', createdAt: clock, content: 'Inspecting failing test' }]
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(saved.state.slots[0].lastActivityAt, clock)

  // +3.5m later (8m since reconcilingSince, 3.5m since last message) -> new runProgress item keeps observing.
  clock += 3.5 * minute
  progressItems = [{ id: 'p1', role: 'assistant', createdAt: clock, content: 'Running npm test' }]
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(saved.state.slots[0].lastActivityAt, clock)

  // +4m later (12m since reconcilingSince) -> run.preview text updates activity clock.
  clock += 4 * minute
  runResp = { runId: 'run-obs', status: 'reconciling', preview: { text: 'Applying fix...' } }
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(saved.state.slots[0].lastActivityAt, clock)

  // +1m later -> total runtime is now 15m (startedAt was now - 2m, elapsed = 15m) -> 15m stall warning still fires!
  clock += minute
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(rt.publicSnapshot().health.stalledSlots.length, 1)
  assert.equal(rt.publicSnapshot().health.status, 'warning')
  assert.match(main.formatBadgePayload(saved.state, config, clock).summary, /槽位超时/)

  // Transient read errors at +2m must NOT falsely count as new activity or reset lastActivityAt.
  const prevLastActivity = saved.state.slots[0].lastActivityAt
  clock += 2 * minute
  failReads = true
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].lastActivityAt, prevLastActivity)
  assert.equal(saved.state.slots[0].needsReview, false)

  // +2m later (5m continuous quiet since preview update) -> escalates to needsReview, never auto-releases slot.
  failReads = false
  clock += 2 * minute
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].status, 'running')
  assert.equal(saved.state.slots[0].needsReview, true)
  assert.equal(rt.publicSnapshot().health.status, 'error')
  assert.deepEqual(rt.publicSnapshot().health.uncertainSlots, ['slot-1'])
  assert.match(main.formatBadgePayload(saved.state, config, clock).summary, /需人工核实/)

  // Task metadata lastActivityAt advance clears needsReview back to observation.
  clock += minute
  taskMeta = { taskId: 'task-obs', status: 'active', lastActivityAt: clock, revision: 2 }
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(saved.state.slots[0].lastActivityAt, clock)

  // Recovering to running clears reconciling observation clocks completely.
  clock += minute
  runResp = { runId: 'run-obs', status: 'running' }
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.slots[0].needsReview, false)
  assert.equal(saved.state.slots[0].reconcilingSince, null)
  assert.equal(saved.state.slots[0].lastActivityAt, null)
  assert.equal(saved.state.slots[0].activitySignature, null)
})

test('reconciling observation clock survives restart and escalates after 5m inactivity', async t => {
  const sha = 'f'.repeat(40)
  let clock = now
  const tasks = {
    getRun: async () => ({ runId: 'run-persist', status: 'reconciling' }),
    readMessages: async () => ({ items: [{ id: 'u1', role: 'user', createdAt: now - minute, content: 'Fix PR #1' }], nextCursor: null })
  }
  const first = runtime(t, {
    clock: () => clock,
    state: {
      lastScanAt: now,
      slots: [{
        id: 'slot-1', pr: 1, status: 'running', taskId: 'task-persist', runId: 'run-persist',
        slotPath: '/slots/slot-1', expectedHeadSha: sha, prFingerprint: 'abc',
        startedAt: now - minute
      }]
    },
    tasks
  })
  await first.rt.load()
  assert.equal(first.saved.state.slots[0].needsReview, false)
  assert.equal(first.saved.state.slots[0].reconcilingSince, clock)
  assert.ok(first.saved.state.slots[0].activitySignature)

  // Simulate restart 5 minutes later with no new messages -> escalates immediately without resetting timer.
  clock += main.RECONCILING_REVIEW_GRACE_MS
  const reboot = runtime(t, {
    clock: () => clock,
    state: structuredClone(first.saved.state),
    tasks
  })
  await reboot.rt.load()
  assert.equal(reboot.saved.state.slots[0].status, 'running')
  assert.equal(reboot.saved.state.slots[0].needsReview, true)
  assert.equal(reboot.rt.publicSnapshot().health.status, 'error')
  assert.deepEqual(reboot.rt.publicSnapshot().health.uncertainSlots, ['slot-1'])
})

const hour = 3600_000
const ciOnly = { ...item, baseRefName: 'main', headRefName: 'fix/one', mergeable: 'MERGEABLE',
  reason: 'ci-failed', actionKinds: ['ci-failed'], failedChecks: ['verify'], labels: [] }
const comparison = { sha: 'b'.repeat(40), behind: 5, mergeBaseAt: now - 72 * hour }
const syncConfig = { ...config, baseSync: true, allowPush: true, debounceHours: 6 }
const candidate = (state = {}, pr = ciOnly, cfg = syncConfig) => main.baseSyncCandidate(state, cfg, pr, cfg.repo)
const waitReceipt = { parsed: true, pr: 1, expectedHeadSha: item.headRefOid,
  outcome: 'baseline_wait', baselineCause: 'checkout-timeout' }

test('sync requires a pure CI failure, no holds and fresh, positive comparison at 72h', () => {
  assert.equal(main.normalizeConfig({}).baseSync, false)
  assert.equal(candidate({}, ciOnly, config), null)
  for (const patch of [{ isDraft: true }, { labels: ['awaiting-discussion'] }, { labels: ['WIP'] },
    { unresolvedThreads: 1 }, { pendingChecks: ['lint'] }, { pendingCheckCount: 1 },
    { mergeable: 'UNKNOWN' }, { mergeable: 'CONFLICTING' }, { reviewDecision: 'CHANGES_REQUESTED' },
    { bucket: 'excluded' }, { actionKinds: ['ci-failed', 'merge-conflict'] }]) {
    assert.equal(candidate({}, { ...ciOnly, ...patch }, { ...syncConfig, holdLabels: ['wip'] }), null)
  }
  assert.equal(candidate({ pausedPrs: { 1: true } }), null)
  assert.equal(candidate({ autoExcludedPrs: [1] }), null)
  assert.equal(candidate({}, ciOnly, { ...syncConfig, managedPrs: [2] }), null)
  assert.equal(candidate({}, ciOnly, { ...syncConfig, excludedPrs: [1] }), null)
  const assess = (cmp, time = now, push = true) => main.assessBaseSync(candidate(), cmp, time, push)
  for (const cmp of [null, { ...comparison, behind: 0 }, { ...comparison, sha: 'bad' },
    { ...comparison, mergeBaseAt: now + 1 }, { ...comparison, mergeBaseAt: 0 }]) assert.equal(assess(cmp).baseSha, '')
  assert.equal(assess(comparison, now - 1).baseSha, '')
  assert.equal(assess(comparison, now, false).baseSha, '')
  assert.equal(assess(comparison).baseSha, comparison.sha)
})

test('three same-cause waits persist, cap cooldown at eligibility and reset on changed evidence', () => {
  const state = { dispatchedPrs: {} }
  for (let i = 1; i <= 3; i++) {
    const at = now - (9 - i * 2) * hour
    const plan = main.assessBaseSync(candidate(state), comparison, at, true)
    const sync = main.finishBaseSync(plan, waitReceipt, true, 1, at)
    assert.equal(sync.waits, i)
    state.dispatchedPrs[1] = { ok: true, outcome: 'baseline_wait', prFingerprint: item.prFingerprint, finishedAt: at, sync }
  }
  const restored = main.compactStateForKv(state)
  assert.equal(candidate(restored).waits, 3)
  assert.equal(main.isPrDebounced(restored, syncConfig, ciOnly, now - 1), true)
  assert.equal(main.isPrDebounced(restored, syncConfig, ciOnly, now), false)
  assert.equal(candidate(state, { ...ciOnly, prFingerprint: 'changed' }).waits, 0)
  assert.equal(candidate(state, ciOnly, { ...syncConfig, repo: 'owner/other' }).waits, 0)
  assert.equal(candidate(state, { ...ciOnly, failedChecks: ['lint'] }).waits, 0)
  const plan = main.assessBaseSync(candidate(state), comparison, now, true)
  assert.equal(main.finishBaseSync(plan, { ...waitReceipt, baselineCause: 'different' }, true, 1, now).waits, 1)
  assert.equal(main.finishBaseSync(plan, waitReceipt, false, 1, now), null)
  assert.equal(main.finishBaseSync(plan, waitReceipt, true, 2, now), null)
})

test('dispatch to receipt honors expected base and source SHA and slows only same-cause recurrences', async t => {
  const next = 'c'.repeat(40)
  const pushed = { ...waitReceipt, outcome: 'pushed', finalHeadSha: next, syncedBaseSha: comparison.sha }
  let sent, base
  const { rt, saved } = runtime(t, {
    state: { items: [ciOnly] },
    prepare({ method, params }) {
      if (method === 'shuttle/prepare-slot') base = params.syncBaseRef
      return { ok: true, result: { ok: true, branch: 'test', slotPath: '/slots/1', pushRemote: 'fork',
        headSha: item.headRefOid, baseComparison: comparison, syncPushRepo: config.repo } }
    },
    tasks: {
      async send({ text }) { sent = text; return { runId: 'r' } },
      async getRun() { return { status: 'completed', outputMessageId: 'm' } },
      async readMessages() { return { items: [{ id: 'm', role: 'assistant',
        text: '```shuttle-receipt\n' + JSON.stringify(pushed) + '\n```' }] } }
    }
  })
  await rt.load()
  await rt.handleTool('shuttle_configure', { baseSync: true, allowPush: true })
  assert.equal((await rt.dispatchFixRound()).dispatched, true)
  assert.equal(base, 'main')
  assert.ok(sent.includes(comparison.sha))
  assert.doesNotMatch(sent, /--force/)
  assert.match(sent, /禁止强推/)
  const plan = saved.state.dispatchedPrs[1].sync
  assert.equal(main.finishBaseSync(plan, { ...pushed, syncedBaseSha: 'wrong' }, true, 1, now), null)
  await rt.reconcileActiveSlots()
  assert.equal(saved.state.dispatchedPrs[1].sync.head, next)
  const updated = { ...ciOnly, headRefOid: next, prFingerprint: 'after' }
  const again = main.assessBaseSync(candidate(saved.state, updated), comparison, now + hour, true)
  assert.equal(again.baseSha, '')
  assert.equal(again.synced, true)
  const sync = main.finishBaseSync(again, { ...waitReceipt, expectedHeadSha: next }, true, 1, now + hour)
  const state = { dispatchedPrs: { 1: { ok: true, outcome: 'baseline_wait', prFingerprint: 'after', finishedAt: now + hour, sync } } }
  assert.equal(main.isPrDebounced(state, syncConfig, updated, now + 12 * hour), true)
  assert.equal(main.isPrDebounced(state, syncConfig, updated, now + 13 * hour), false)
  assert.equal(main.isPrDebounced(state, syncConfig, { ...updated, prFingerprint: 'new' }, now + 4 * hour), false)
})

test('a fork with a mismatched push URL never receives a base sync authorization', async t => {
  let sent
  const { rt } = runtime(t, {
    state: { items: [{ ...ciOnly, headRepository: 'contributor/repo', isCrossRepository: true }] },
    settings: { baseSync: true, allowPush: true },
    prepare: () => ({ ok: true, result: { ok: true, branch: 'test', slotPath: '/slots/1', pushRemote: 'origin',
      headSha: item.headRefOid, baseComparison: comparison, syncPushRepo: config.repo } }),
    tasks: { async send({ text }) { sent = text; return { runId: 'r' } } }
  })
  await rt.load()
  assert.equal((await rt.dispatchFixRound()).dispatched, true)
  assert.ok(!sent.includes(comparison.sha))
  assert.match(sent, /未满足独立同步条件/)
})

function brokenSlot(params) {
  return { ok: true, result: { ok: false, preparationEnded: true, errorCode: 'SLOT_WORKTREE_INVALID',
    slotPath: params.worktreeRoot + '/' + params.slotId, message: 'missing .git' } }
}

test('confirmed worktree damage quarantines only that slot and sends the same PR once, including after restart', async t => {
  for (const mode of ['automatic', 'explicit', 'batch']) {
    const calls = []
    let sends = 0
    const settings = { slotCount: 2, autoDispatch: mode === 'automatic' }
    const { rt, saved } = runtime(t, { settings, state: { lastScanAt: now },
      tasks: { send: () => ({ runId: 'run-' + ++sends }) },
      prepare({ params }) {
        calls.push([params.slotId, params.targetPr])
        if (params.slotId === 'slot-1') return brokenSlot(params)
        return { ok: true, result: { ok: true, slotPath: '/slots/slot-2' } }
      }
    })
    await rt.load()
    if (mode === 'automatic') await rt.watchTick()
    else await rt.dispatchFixRound(mode === 'explicit' ? { pr: 1 } : { batchCount: 2 })
    assert.deepEqual(calls, [['slot-1', 1], ['slot-2', 1]])
    assert.equal(sends, 1)
    assert.deepEqual(saved.state.slots.map(s => s.status), ['quarantined', 'running'])
    assert.equal(saved.state.nextRetryAt, null)
    assert.equal(saved.state.recentRuns.length, 0)
    assert.equal(saved.state.batch.failed, 0)
    const reboot = runtime(t, { settings, state: saved.state }).rt
    await reboot.load()
    const { health, queueSummary } = reboot.publicSnapshot()
    assert.equal(queueSummary.running, 1)
    assert.equal(health.status, 'error')
    assert.deepEqual(health.quarantinedSlots.map(s => s.slotId), ['slot-1'])
    assert.deepEqual(health.stalledSlots, [])
    assert.equal(health.lastDispatchError, 'missing .git')
    assert.equal(health.lastDispatchErrorSlot, 'slot-1')
    assert.equal(health.lastScanError, null)
    assert.equal((await reboot.dispatchFixRound({ pr: 1 })).errorCode, 'PR_ALREADY_ACTIVE')
  }
})

test('all slots damaged stops retries, preview is read-only, repair switches only a verified slot and survives reboot', async t => {
  const settings = { slotCount: 2, autoDispatch: true }
  const calls = []
  let verified = false
  const { rt, saved } = runtime(t, { settings, prepare({ method, params }) {
    calls.push(method)
    if (method === 'shuttle/prepare-slot') return brokenSlot(params)
    assert.equal(method, 'shuttle/repair-slot')
    return { ok: true, result: { ok: true, slotId: params.slotId, dryRun: !params.apply, preservedPath: '/slots/slot-1',
      ...(verified ? { root: '/recovered/new', slotPath: '/recovered/new/slot-1' } : {}) } }
  } })
  await rt.watchTick()
  await rt.watchTick()
  assert.equal(calls.length, 2)
  assert.equal((await rt.dispatchFixRound()).errorCode, 'SLOTS_QUARANTINED')
  const before = structuredClone(saved)
  const repair = apply => rt.handleTool('shuttle_repair_slot', { slotId: 'slot-1', apply })
  assert.equal((await repair()).dryRun, true)
  assert.equal((await repair(true)).ok, false)
  assert.deepEqual(saved, before)
  verified = true
  assert.equal((await repair(true)).ok, true)
  assert.deepEqual(saved.state.slots.map(s => s.status), ['idle', 'quarantined'])
  assert.equal((await repair(true)).errorCode, 'SLOT_NOT_REPAIRABLE')
  const reboot = runtime(t, { settings, state: saved.state, prepare({ params }) {
    assert.equal(params.worktreeRoot, '/recovered/new')
    return { ok: true, result: { ok: true, slotPath: '/recovered/new/slot-1' } }
  } }).rt
  assert.equal((await reboot.watchTick()).advanced.slotId, 'slot-1')
  assert.equal(reboot.publicSnapshot().lastDispatchErrorSlot, 'slot-2')
})

test('uncertain preparation and shared failures do not replay on the other slot', async t => {
  for (const ended of [false, true]) {
    let calls = 0
    const { rt } = runtime(t, { settings: { slotCount: 2, autoDispatch: true },
      prepare() {
        calls++
        return { ok: true, result: { ok: false, preparationEnded: ended,
          errorCode: ended ? 'FETCH_FAILED' : 'SLOT_WORKTREE_INVALID', message: 'offline' } }
      }
    })
    await rt.watchTick()
    assert.equal(calls, 1)
    assert.equal(rt.publicSnapshot().slots[0].status, ended ? 'idle' : 'preparing')
    assert.equal(rt.publicSnapshot().health.nextRetryAt, now + minute)
    assert.equal((await rt.handleTool('shuttle_repair_slot', { slotId: 'slot-1', apply: true })).ok, false)
  }
})

test('scan success and dispatch success clear only their own errors', async t => {
  let badScan = true
  let badDispatch = true
  const { rt, saved } = runtime(t, { prepare({ method }) {
    if (method === 'shuttle/scan') {
      if (badScan) throw Error('scan failed')
      return { ok: true, result: { ok: true, scannedAt: now, items: [item] } }
    }
    return { ok: true, result: { ok: !badDispatch, preparationEnded: true, message: 'dispatch failed', slotPath: '/slot' } }
  } })
  await rt.load()
  await rt.runScan()
  await rt.dispatchFixRound()
  assert.equal(saved.state.lastScanError, 'scan failed')
  assert.equal(saved.state.lastDispatchError, 'dispatch failed')
  badScan = false
  await rt.runScan()
  assert.equal(rt.publicSnapshot().health.lastScanError, null)
  assert.equal(rt.publicSnapshot().health.lastDispatchError, 'dispatch failed')
  assert.equal(saved.state.lastError, 'dispatch failed')
  badScan = true
  badDispatch = false
  await rt.runScan()
  await rt.dispatchFixRound()
  assert.equal(saved.state.lastDispatchError, null)
  assert.equal(saved.state.lastError, 'scan failed')
  assert.equal(saved.state.consecutiveScanFailures, 1)
})

test('failed repair save keeps the quarantined slot and never dispatches the replacement', async t => {
  let failed = false
  const { rt, saved } = runtime(t, {
    write({ state }) {
      if (state.slots[0].lastOutcome === 'repaired') {
        failed = true
        throw Error('save offline')
      }
    },
    prepare({ method, params }) {
      if (method === 'shuttle/prepare-slot') return brokenSlot(params)
      return { ok: true, result: { ok: true, dryRun: false, slotId: 'slot-1', root: '/new',
        preservedPath: '/slots/slot-1', slotPath: '/new/slot-1' } }
    }
  })
  await rt.load()
  await rt.dispatchFixRound()
  await assert.rejects(rt.handleTool('shuttle_repair_slot', { slotId: 'slot-1', apply: true }), /save offline/)
  assert.ok(failed)
  assert.equal(rt.publicSnapshot().slots[0].status, 'quarantined')
  assert.equal(saved.state.slots[0].status, 'quarantined')
  assert.equal((await rt.dispatchFixRound()).errorCode, 'SLOTS_QUARANTINED')
  assert.equal(rt.publicSnapshot().lastDispatchError, 'missing .git')
})

test('quarantine does not carry over to a new configured worktree root', async t => {
  const { rt } = runtime(t, { prepare: ({ params }) => brokenSlot(params) })
  await rt.load()
  await rt.dispatchFixRound()
  await rt.handleTool('shuttle_configure', { allowPush: true })
  assert.equal(rt.publicSnapshot().slots[0].status, 'quarantined')
  await rt.handleTool('shuttle_configure', { worktreeRoot: '/other' })
  assert.equal(rt.publicSnapshot().slots[0].status, 'idle')
  assert.equal(rt.publicSnapshot().lastDispatchError, null)
})

test('an upgraded snapshot exposes the legacy dispatch error and the first confirmed retry bypasses the broken slot', async t => {
  let clock = now
  const { rt } = runtime(t, {
    clock: () => clock, settings: { slotCount: 2, autoDispatch: true },
    state: { lastError: null, dispatchFailures: 15, nextRetryAt: now + minute,
      slots: [{ id: 'slot-1', status: 'idle', lastOutcome: 'prepare_failed', lastSummary: 'lost .git', updatedAt: now }] },
    prepare: ({ params }) => params.slotId === 'slot-1' ? brokenSlot(params)
      : { ok: true, result: { ok: true, slotPath: '/slots/slot-2' } }
  })
  await rt.load()
  assert.equal(rt.publicSnapshot().health.lastDispatchError, 'lost .git')
  assert.equal(rt.publicSnapshot().health.lastScanError, null)
  assert.equal((await rt.watchTick()).advanced.reason, 'dispatch-backoff')
  clock += minute
  assert.equal((await rt.watchTick()).advanced.slotId, 'slot-2')
  assert.equal(rt.publicSnapshot().slots[0].status, 'quarantined')
})

test('legacy slot recovery requires matching completion marker and missing .git, preview never mutates state', async t => {
  const { default: worker } = await import('../shuttle/node/worker.cjs')
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-shuttle-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const slotId = 'slot-1'
  const slotPath = path.join(root, slotId)
  fs.mkdirSync(slotPath)
  const marker = path.join(root, '.shuttle-slot-1.ended')
  const { rt, saved } = runtime(t, {
    settings: { worktreeRoot: root },
    state: { dispatchFailures: 18, slots: [{ id: slotId, slotPath, status: 'idle', lastOutcome: 'prepare_failed',
      preparationRoot: root, preparationId: 'done', lastSummary: 'legacy error' }] },
    prepare({ method, params, timeoutMs }) {
      assert.ok(timeoutMs >= 1000 && timeoutMs <= 120000)
      if (method === 'shuttle/verify-legacy-slot') return { ok: true, result: worker.handleRpc(method, params) }
      assert.equal(method, 'shuttle/repair-slot')
      if (params.apply) assert.equal(saved.state.slots[0].status, 'quarantined')
      return { ok: true, result: { ok: true, slotId, preservedPath: slotPath, dryRun: !params.apply,
        root: '/replacement', slotPath: '/replacement/slot-1' } }
    }
  })
  const repair = apply => rt.handleTool('shuttle_repair_slot', { slotId, apply })
  fs.writeFileSync(marker, 'wrong')
  assert.equal((await repair(true)).ok, false)
  fs.writeFileSync(marker, 'done')
  fs.writeFileSync(path.join(slotPath, '.git'), 'exists')
  assert.equal((await repair(true)).ok, false)
  fs.unlinkSync(path.join(slotPath, '.git'))
  assert.equal((await repair(false)).dryRun, true)
  assert.equal(rt.publicSnapshot().slots[0].status, 'idle')
  assert.equal((await repair(true)).ok, true)
  assert.equal(saved.state.slots[0].lastOutcome, 'repaired')
  assert.equal(saved.state.lastDispatchError, null)
})

test('configuration restore preserves the replacement directory and base sync across restart and failover', async t => {
  const route = { agentKind: 'acp', providerId: 'test', model: 'sample', modelGroup: 'group-1',
    agentDeviceId: 'provider-1', effort: 'high', fastMode: false }
  const recovery = { root: '/replacement', preservedPath: '/slots/slot-1',
    scope: JSON.stringify([config.repo, config.repoPath, config.worktreeRoot]) }
  const { rt, saved } = runtime(t, {
    settings: { route: null, permissionMode: '', slotCount: 1 },
    state: { items: [ciOnly], slots: [{ id: 'slot-1', status: 'idle', recovery, lastOutcome: 'prepare_failed' }],
      dispatchFailures: 4, nextRetryAt: now - 1 }
  })
  await rt.load()
  const patch = { route, slotCount: 2, allowPush: true, autoDispatch: true, baseSync: true,
    intervalMinutes: 15, debounceHours: 6, notifyInstruction: 'human only', permissionMode: 'auto' }
  assert.ok((await rt.handleTool('shuttle_configure', patch)).ok)
  assert.equal((await rt.handleTool('shuttle_configure', { route: {}, slotCount: 1 })).ok, false)
  const calls = []
  const messages = []
  const reloaded = runtime(t, {
    state: saved.state, settings: saved.config,
    prepare({ params }) {
      calls.push([params.worktreeRoot, params.slotId, params.syncBaseRef])
      if (params.slotId === 'slot-1') return brokenSlot(params)
      return { ok: true, result: { ok: true, slotPath: '/slots/slot-2', branch: 'test',
        headSha: ciOnly.headRefOid, pushRemote: 'origin', syncPushRepo: config.repo, baseComparison: comparison } }
    },
    tasks: { async send({ text }) { messages.push(text); return { runId: 'run' } } }
  }).rt
  await reloaded.load()
  const snapshot = reloaded.publicSnapshot()
  for (const [key, value] of Object.entries(patch)) assert.deepEqual(snapshot.config[key], value)
  assert.ok(snapshot.dispatchReady)
  await reloaded.watchTick()
  assert.deepEqual(calls, [['/replacement', 'slot-1', 'main'], ['/slots', 'slot-2', 'main']])
  assert.equal(messages.length, 1)
  assert.ok(messages[0].includes(comparison.sha))
  assert.equal(reloaded.publicSnapshot().health.dispatchFailures, 0)
  assert.deepEqual(reloaded.publicSnapshot().slots.map(s => s.status), ['quarantined', 'running'])
})
