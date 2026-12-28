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
