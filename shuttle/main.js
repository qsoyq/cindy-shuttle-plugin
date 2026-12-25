'use strict'
// 织梭 Shuttle — sandbox logic page.
// Coordinates low-noise batch PR follow-up through a zero-token Node worker and 1–2 reusable
// worktree slots. Keeps UI interaction minimal: configure once, inspect/control from chat tools.

const CHANNEL = 'shuttle'
const SCHEMA = 1
const DEFAULT_INTERVAL = 15
const MIN_INTERVAL = 5
const MAX_INTERVAL = 1440
const DEFAULT_SLOTS = 1
const MAX_SLOTS = 2
const DEFAULT_HOLD_LABELS = ['awaiting-discussion']
const VALID_BUCKETS = new Set(['all', 'actionable', 'waiting_ci', 'waiting_human', 'blocked', 'ready', 'excluded'])
const VALID_ACTIONS = new Set(['pause', 'resume', 'prioritize', 'exclude', 'include'])

function defaultConfig() {
  return {
    repo: '',
    author: '',
    worktreeRoot: '',
    slotCount: DEFAULT_SLOTS,
    intervalMinutes: DEFAULT_INTERVAL,
    holdLabels: [...DEFAULT_HOLD_LABELS],
    excludedPrs: [],
    route: null,
    autoDispatch: false,
    notifyInstruction: ''
  }
}

function normalizeRoute(route) {
  if (!route || typeof route !== 'object') return null
  const { agentKind, providerId, model } = route
  if (typeof agentKind !== 'string' || !agentKind || typeof model !== 'string' || !model) return null
  const out = { agentKind, model, providerId: typeof providerId === 'string' ? providerId : '' }
  out.effort = typeof route.effort === 'string' ? route.effort : ''
  out.fastMode = route.fastMode === true || route.fastMode === 'ultrafast' ? route.fastMode : false
  if (typeof route.agentDeviceId === 'string' && route.agentDeviceId) out.agentDeviceId = route.agentDeviceId
  if (typeof route.modelGroup === 'string' && route.modelGroup) out.modelGroup = route.modelGroup
  return out
}

function normalizePrNumberList(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    const n = Math.floor(Number(raw))
    if (Number.isFinite(n) && n >= 1 && !seen.has(n)) {
      seen.add(n)
      out.push(n)
    }
  }
  return out.sort((a, b) => a - b)
}

function normalizeLabelList(list) {
  if (!Array.isArray(list)) return [...DEFAULT_HOLD_LABELS]
  const seen = new Set()
  const out = []
  for (const raw of list) {
    const s = String(raw || '').trim()
    if (s && !seen.has(s.toLowerCase())) {
      seen.add(s.toLowerCase())
      out.push(s)
    }
  }
  return out
}

function normalizeConfig(input, base = defaultConfig()) {
  const src = input && typeof input === 'object' ? input : {}
  const out = { ...defaultConfig(), ...base }
  if (typeof src.repo === 'string') out.repo = src.repo.trim()
  if (typeof src.author === 'string') out.author = src.author.trim()
  if (typeof src.worktreeRoot === 'string') out.worktreeRoot = src.worktreeRoot.trim()
  if (src.slotCount !== undefined) {
    const n = Math.round(Number(src.slotCount))
    if (Number.isFinite(n)) out.slotCount = Math.min(MAX_SLOTS, Math.max(1, n))
  }
  if (src.intervalMinutes !== undefined) {
    const n = Math.round(Number(src.intervalMinutes))
    if (Number.isFinite(n)) out.intervalMinutes = Math.min(MAX_INTERVAL, Math.max(MIN_INTERVAL, n))
  }
  if (src.holdLabels !== undefined) out.holdLabels = normalizeLabelList(src.holdLabels)
  if (src.excludedPrs !== undefined) out.excludedPrs = normalizePrNumberList(src.excludedPrs)
  if (src.route !== undefined) out.route = normalizeRoute(src.route)
  if (typeof src.autoDispatch === 'boolean') out.autoDispatch = src.autoDispatch
  if (typeof src.notifyInstruction === 'string') out.notifyInstruction = src.notifyInstruction.trim().slice(0, 1000)
  return out
}

function defaultState() {
  return {
    schema: SCHEMA,
    lastScanAt: null,
    lastFingerprint: null,
    phase: 'scaffold',
    pausedPrs: {},
    priorityPrs: [],
    slots: [{ id: 'slot-1', status: 'idle', pr: null, lockfileHash: null, updatedAt: null }],
    items: []
  }
}

function ensureSlots(slots, count) {
  const existing = Array.isArray(slots) ? slots : []
  const out = []
  for (let i = 1; i <= count; i++) {
    const id = `slot-${i}`
    const prev = existing.find(s => s && s.id === id)
    out.push(prev ? { ...prev, id } : { id, status: 'idle', pr: null, lockfileHash: null, updatedAt: null })
  }
  return out
}

function summarizeBuckets(items) {
  const counts = { actionable: 0, waiting_ci: 0, waiting_human: 0, blocked: 0, ready: 0, excluded: 0 }
  for (const item of items || []) {
    if (item && Object.prototype.hasOwnProperty.call(counts, item.bucket)) counts[item.bucket]++
  }
  return counts
}

function applyControlAction(config, state, { action, pr, reason = '' }, now = Date.now()) {
  if (!VALID_ACTIONS.has(action)) return { ok: false, errorCode: 'INVALID_ACTION', message: `Unsupported action: ${action}` }
  const num = Math.floor(Number(pr))
  if (!Number.isFinite(num) || num < 1) return { ok: false, errorCode: 'INVALID_PR', message: 'PR number must be a positive integer' }

  const nextConfig = normalizeConfig(config)
  const nextState = {
    ...defaultState(),
    ...(state || {}),
    pausedPrs: { ...(state?.pausedPrs || {}) },
    priorityPrs: Array.isArray(state?.priorityPrs) ? [...state.priorityPrs] : []
  }
  const cleanReason = String(reason || '').trim().slice(0, 240)

  if (action === 'pause') {
    nextState.pausedPrs[String(num)] = { at: now, reason: cleanReason || 'user-paused' }
  } else if (action === 'resume') {
    delete nextState.pausedPrs[String(num)]
  } else if (action === 'prioritize') {
    nextState.priorityPrs = [num, ...nextState.priorityPrs.filter(n => n !== num)]
  } else if (action === 'exclude') {
    nextConfig.excludedPrs = normalizePrNumberList([...nextConfig.excludedPrs, num])
    nextState.priorityPrs = nextState.priorityPrs.filter(n => n !== num)
  } else if (action === 'include') {
    nextConfig.excludedPrs = nextConfig.excludedPrs.filter(n => n !== num)
  }

  return { ok: true, config: nextConfig, state: nextState, pr: num, action }
}

function formatRouteLabel(route) {
  if (!route) return ''
  const parts = [route.model]
  if (route.effort) parts.push(route.effort)
  if (route.modelGroup) parts.push('route')
  return parts.join(' · ')
}

function createRuntime(host) {
  let config = defaultConfig()
  let state = defaultState()
  let loaded = false
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL) : null
  if (bc && typeof bc.unref === 'function') bc.unref()

  async function load() {
    if (loaded) return
    try {
      const savedConfig = await host.kv.get('config')
      if (savedConfig) config = normalizeConfig(savedConfig)
    } catch {}
    try {
      const savedState = await host.kv.get('state')
      if (savedState && typeof savedState === 'object') {
        state = { ...defaultState(), ...savedState }
      }
    } catch {}
    state.slots = ensureSlots(state.slots, config.slotCount)
    loaded = true
  }

  async function persist() {
    state.slots = ensureSlots(state.slots, config.slotCount)
    await host.kv.set('config', config)
    await host.kv.set('state', state)
    if (bc) bc.postMessage({ type: 'state', state: publicSnapshot() })
  }

  function publicSnapshot(bucket = 'all') {
    const safeBucket = VALID_BUCKETS.has(bucket) ? bucket : 'all'
    const items = safeBucket === 'all' ? state.items : state.items.filter(it => it.bucket === safeBucket)
    return {
      config,
      routeLabel: formatRouteLabel(config.route),
      phase: state.phase,
      lastScanAt: state.lastScanAt,
      lastFingerprint: state.lastFingerprint,
      counts: summarizeBuckets(state.items),
      slots: ensureSlots(state.slots, config.slotCount),
      pausedPrs: state.pausedPrs,
      priorityPrs: state.priorityPrs,
      items
    }
  }

  async function checkWorker(callId) {
    if (!host.node || typeof host.node.request !== 'function') {
      return { ok: false, errorCode: 'NODE_UNAVAILABLE', message: 'Node worker bridge unavailable' }
    }
    const res = await host.node.request({
      method: 'shuttle/health',
      params: { repo: config.repo, worktreeRoot: config.worktreeRoot, slotCount: config.slotCount },
      callId,
      timeoutMs: 15000
    })
    return res
  }

  async function handleTool(name, args, callId) {
    await load()
    if (name === 'shuttle_status') {
      const bucket = args && typeof args.bucket === 'string' ? args.bucket : 'all'
      return { ok: true, ...publicSnapshot(bucket) }
    }
    if (name === 'shuttle_scan') {
      const targetRepo = args && typeof args.repo === 'string' && args.repo.trim() ? args.repo.trim() : config.repo
      const health = await checkWorker(callId)
      return {
        ok: true,
        phase: state.phase,
        repo: targetRepo || null,
        scanned: false,
        worker: health && health.ok ? health.result : { ok: false, message: health?.message || 'unavailable' },
        note: 'Shuttle 0.1.0 scaffold is active. Phase 1 batch GraphQL scan will populate live PR buckets here.'
      }
    }
    if (name === 'shuttle_control') {
      const res = applyControlAction(config, state, args || {})
      if (!res.ok) return res
      config = res.config
      state = res.state
      await persist()
      return { ok: true, action: res.action, pr: res.pr, pausedPrs: state.pausedPrs, priorityPrs: state.priorityPrs, excludedPrs: config.excludedPrs }
    }
    return { ok: false, errorCode: 'UNKNOWN_TOOL', message: `Unknown tool: ${name}` }
  }

  async function handleUiRequest(msg) {
    await load()
    if (msg.action === 'get-state') return publicSnapshot('all')
    if (msg.action === 'save-config') {
      config = normalizeConfig(msg.payload, config)
      state.slots = ensureSlots(state.slots, config.slotCount)
      await persist()
      return publicSnapshot('all')
    }
    if (msg.action === 'pick-model') {
      if (!host.models || typeof host.models.pick !== 'function') {
        throw Object.assign(new Error('Model picker unsupported'), { code: 'UNSUPPORTED' })
      }
      const picked = await host.models.pick({ current: config.route })
      if (picked && picked.route) {
        config = normalizeConfig({ route: picked.route }, config)
        await persist()
      }
      return publicSnapshot('all')
    }
    if (msg.action === 'scan-now') {
      return await handleTool('shuttle_scan', {})
    }
    throw Object.assign(new Error(`Unknown action: ${msg.action}`), { code: 'UNKNOWN_ACTION' })
  }

  if (bc) {
    bc.onmessage = async (ev) => {
      const msg = ev && ev.data
      if (!msg || msg.type !== 'request') return
      try {
        const result = await handleUiRequest(msg)
        bc.postMessage({ type: 'response', id: msg.id, ok: true, result })
      } catch (err) {
        bc.postMessage({ type: 'response', id: msg.id, ok: false, code: err.code || 'ERROR', message: err.message || String(err) })
      }
    }
  }

  function dispose() {
    if (bc && typeof bc.close === 'function') bc.close()
  }

  return { load, publicSnapshot, handleTool, handleUiRequest, dispose }
}

if (typeof cindy !== 'undefined' && cindy && typeof cindy.onHostMessage === 'function') {
  const runtime = createRuntime(cindy)
  cindy.onHostMessage(async (msg) => {
    if (!msg || msg.type !== 'tool-call') return
    try {
      const result = await runtime.handleTool(msg.name, msg.args || {}, msg.callId)
      cindy.send({ type: 'tool-result', callId: msg.callId, result })
    } catch (err) {
      cindy.send({
        type: 'tool-result',
        callId: msg.callId,
        error: { code: err.code || 'INTERNAL', message: err.message || String(err) }
      })
    }
  })
  runtime.load().catch(() => {})
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    defaultConfig,
    defaultState,
    normalizeConfig,
    normalizeRoute,
    ensureSlots,
    summarizeBuckets,
    applyControlAction,
    formatRouteLabel,
    createRuntime
  }
}
