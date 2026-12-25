/* 织梭 Shuttle — shared helpers for settings and panel pages (no inline scripts allowed). */
(function () {
  'use strict'
  var zh = String(navigator.language || 'zh').toLowerCase().indexOf('zh') === 0
  var DICT = {
    zh: {
      saved: '已保存', saving: '保存中…', saveFailed: '保存失败：', loading: '读取中…', loadFailed: '读取失败：',
      repoTitle: '目标仓库与作者', repoPlaceholder: '例如：makecindy/cindy', authorPlaceholder: 'PR 作者（例如：qsoyq）',
      repoHint: '一次配置后由织梭后台统一接管该仓库的开放 PR 队列。',
      slotTitle: '可复用工作树槽位', worktreePlaceholder: '本地工作树槽位根目录绝对路径',
      slotCountLabel: '槽位数（1–2，默认 1）', intervalLabel: '扫描间隔（分钟，5–1440）',
      slotHint: '切换 PR 时复用已装依赖并按锁文件指纹按需增量更新，禁用 git clean -fdx。',
      policyTitle: '集中式等待与豁免策略',
      holdLabelsPlaceholder: '等待标签，逗号分隔（默认：awaiting-discussion）',
      excludedPlaceholder: '排除 PR 编号，逗号分隔（如：15463, 20996）',
      modelTitle: '执行模型', modelNone: '未选择：仅只读扫描与分桶，不派发修复任务', modelPick: '选择模型', modelClear: '清除',
      notifyTitle: '通知方式说明', notifyPlaceholder: '可选：例如调用 bark-push 通知需要人工介入的阻塞。',
      save: '保存配置',
      panelTitle: '织梭队列概览', phaseLabel: '阶段', repoLabel: '目标仓库', modelLabel: '执行模型',
      lastScanLabel: '最近扫描', never: '尚未扫描', unset: '未配置',
      slotsTitle: '工作树槽位', bucketsTitle: '队列分桶',
      scanNow: '立即只读扫描', scanning: '扫描中…',
      chatTip: '提示：日常可直接对 Cindy 说「查看织梭状态」「暂停 PR #123」「把 PR #456 插队」，无需频繁打开面板。',
      b_actionable: '待修', b_waiting_ci: '等 CI', b_waiting_human: '等维护者', b_blocked: '已暂停/阻塞', b_ready: '就绪', b_excluded: '已排除'
    },
    en: {
      saved: 'Saved', saving: 'Saving…', saveFailed: 'Save failed: ', loading: 'Loading…', loadFailed: 'Load failed: ',
      repoTitle: 'Target repository & author', repoPlaceholder: 'e.g. makecindy/cindy', authorPlaceholder: 'PR author (e.g. qsoyq)',
      repoHint: 'Configure once; Shuttle manages open PRs for this repository in the background.',
      slotTitle: 'Reusable worktree slots', worktreePlaceholder: 'Absolute local directory for reusable worktree slots',
      slotCountLabel: 'Slot count (1–2, default 1)', intervalLabel: 'Scan interval (minutes, 5–1440)',
      slotHint: 'Preserves dependencies across switches and reinstalls only when the lockfile fingerprint changes (never git clean -fdx).',
      policyTitle: 'Shared hold & exclude policy',
      holdLabelsPlaceholder: 'Hold labels, comma-separated (default: awaiting-discussion)',
      excludedPlaceholder: 'Excluded PR numbers, comma-separated (e.g. 15463, 20996)',
      modelTitle: 'Execution model', modelNone: 'Not set: read-only scanning only, no fix dispatch', modelPick: 'Choose model', modelClear: 'Clear',
      notifyTitle: 'Notification instruction', notifyPlaceholder: 'Optional: how to notify on human-actionable blockers.',
      save: 'Save settings',
      panelTitle: 'Shuttle Queue Overview', phaseLabel: 'Stage', repoLabel: 'Repository', modelLabel: 'Model',
      lastScanLabel: 'Last scan', never: 'Never', unset: 'Not set',
      slotsTitle: 'Worktree slots', bucketsTitle: 'Queue buckets',
      scanNow: 'Scan now (read-only)', scanning: 'Scanning…',
      chatTip: 'Tip: check status, pause, or prioritize PRs directly from chat without opening this panel.',
      b_actionable: 'Actionable', b_waiting_ci: 'Waiting CI', b_waiting_human: 'Waiting Human', b_blocked: 'Paused/Blocked', b_ready: 'Ready', b_excluded: 'Excluded'
    }
  }

  function t(key) { return (DICT[zh ? 'zh' : 'en'][key]) || key }
  function el(tag, attrs, children) {
    var node = document.createElement(tag)
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'text') node.textContent = attrs[k]
        else if (k === 'class') node.className = attrs[k]
        else if (k === 'onclick') node.addEventListener('click', attrs[k])
        else node.setAttribute(k, attrs[k])
      })
    }
    ;(children || []).forEach(function (c) { if (c) node.appendChild(c) })
    return node
  }
  function fmtTime(ts) {
    if (!ts) return t('never')
    try { return new Date(ts).toLocaleString(zh ? 'zh-CN' : 'en-US', { hour12: false }) } catch { return String(ts) }
  }

  var bc = new BroadcastChannel('shuttle')
  var pending = Object.create(null)
  var stateListeners = []
  var seq = 0

  bc.onmessage = function (ev) {
    var msg = ev && ev.data
    if (!msg) return
    if (msg.type === 'state') {
      stateListeners.forEach(function (fn) { try { fn(msg.state) } catch {} })
      return
    }
    if (msg.type === 'response' && pending[msg.id]) {
      var entry = pending[msg.id]
      delete pending[msg.id]
      clearTimeout(entry.timer)
      if (msg.ok) entry.resolve(msg.result)
      else entry.reject(Object.assign(new Error(msg.message || 'Request failed'), { code: msg.code || 'ERROR' }))
    }
  }

  function wake() { return fetch('/wake').catch(function () {}) }
  function request(action, payload, timeoutMs) {
    return wake().then(function () {
      return new Promise(function (resolve, reject) {
        var id = 'req-' + (++seq) + '-' + Date.now()
        var timer = setTimeout(function () {
          delete pending[id]
          reject(Object.assign(new Error('Request timed out'), { code: 'TIMEOUT' }))
        }, timeoutMs || 15000)
        pending[id] = { resolve: resolve, reject: reject, timer: timer }
        bc.postMessage({ type: 'request', id: id, action: action, payload: payload })
      })
    })
  }
  function onState(fn) { stateListeners.push(fn) }

  window.ShuttleUI = { t: t, el: el, fmtTime: fmtTime, request: request, onState: onState }
})()
