import { test } from 'node:test'
import assert from 'node:assert/strict'
import main from '../shuttle/main.js'

const now = 1800000000000
const config = {
  repo: 'example/repo', repoPath: '/repo', worktreeRoot: '/slots', slotCount: 1,
  route: { agentKind: 'acp', model: 'test' }, permissionMode: 'bypassPermissions'
}
const item = { number: 1, title: '修复', headRefOid: 'a'.repeat(40), bucket: 'actionable', prFingerprint: 'abc' }

function runtime(t, { state = {}, settings = {}, write = () => {}, prepare, clock = () => now } = {}) {
  const saved = { config: { ...config, ...settings }, state: { items: [item], ...state } }
  const host = {
    node: { request: prepare || (async () => ({ ok: true, result: { ok: true, branch: 'test', slotPath: '/slots/1' } })) },
    tasks: { create: async () => ({ taskId: 'task' }), send: async () => ({ runId: 'run' }) }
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

test('worker exception rolls back a fresh reservation on disk', async t => {
  let start
  const { rt, saved } = runtime(t, {
    state: { slots: [{ id: 'slot-1', startedAt: 1 }] },
    write(data) { if (data.state.slots[0].status === 'preparing') start = data.state.slots[0].startedAt },
    prepare() { throw Error('worker gone') }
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

test('load and reconciliation recover only stale taskless preparations, using updatedAt for legacy slots', async t => {
  let clock = now
  const { rt, saved } = runtime(t, {
    settings: { slotCount: 2 }, clock: () => clock,
    state: { slots: [1, 2].map(i => ({ id: 'slot-' + i, status: 'preparing', pr: i, startedAt: 1, updatedAt: i === 1 ? 1 : now })) }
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
  assert.deepEqual(rt.publicSnapshot().slots.map(s => s.status), ['preparing', 'preparing'])
})
