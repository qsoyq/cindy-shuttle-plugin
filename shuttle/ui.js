/* 织梭 Shuttle — shared helpers for settings and panel pages (follows host locale via /app-context). */
(function () {
  'use strict'
  var locale = 'en'
  var DICT = {
    zh: {
      saved: '已保存', saving: '保存中…', saveFailed: '保存失败：', loading: '读取中…', loadFailed: '读取失败：',
      repoTitle: '目标仓库与作者', repoPlaceholder: '例如：makecindy/cindy', authorPlaceholder: 'PR 作者（例如：qsoyq）',
      repoHint: '一次配置后由织梭后台以零 Token 定期批量扫描并接管该仓库的开放 PR 队列。',
      slotTitle: '可复用工作树槽位',
      repoPathPlaceholder: '本地主仓库克隆绝对路径（用于首次创建工作树槽位）',
      worktreePlaceholder: '本地工作树槽位根目录绝对路径（其下存放 slot-1 / slot-2）',
      installCmdPlaceholder: '可选：覆盖依赖安装命令（留空则按锁文件自动识别 pnpm/npm/yarn/bun）',
      slotCountLabel: '槽位数（1–2）', intervalLabel: '扫描间隔（分）', debounceLabel: '防抖窗口（时）',
      slotHint: '切换 PR 时复用已装依赖并按锁文件指纹按需增量更新，严禁 git clean -fdx，未推提交先落 refs/shuttle/held/<pr>。',
      policyTitle: '集中式等待、豁免与自动派发',
      holdLabelsPlaceholder: '等待标签，逗号分隔（默认：awaiting-discussion）',
      excludedPlaceholder: '排除 PR 编号，逗号分隔（如：15463, 20996）',
      autoDispatchLabel: '扫描发现待修 PR 且槽位空闲时自动派发短轮次修复（默认关闭）',
      allowPushLabel: '授权修复任务在验证通过后使用 --force-with-lease 推送（默认仅本地验证）',
      modelTitle: '执行模型', modelNone: '未选择：仅只读扫描与分桶，不自动派发修复任务', modelPick: '选择模型', modelClear: '清除',
      notifyTitle: '通知方式说明', notifyPlaceholder: '可选：例如需要人工介入时通过 bark-push 提醒。',
      save: '保存配置',
      panelTitle: '织梭队列概览', phaseLabel: '阶段', repoLabel: '目标仓库', modelLabel: '执行模型',
      lastScanLabel: '最近扫描', fingerprintLabel: '稳定指纹', never: '尚未扫描', unset: '未配置',
      debouncedTag: '防抖命中', changedTag: '已更新',
      slotsTitle: '工作树槽位', bucketsTitle: '队列分桶', queueTitle: '重点关注 PR（待修 / 等 CI / 就绪）',
      emptyQueue: '当前没有待修或等待 CI 的 PR。',
      siblingsPrefix: '同文件兄弟 PR：',
      scanNow: '立即只读扫描', scanning: '扫描中…',
      chatTip: '提示：日常可直接对 Cindy 说「查看织梭状态」「立即扫描 PR」「派发修复下一条 PR」或「暂停 PR #123」。',
      b_actionable: '待修', b_waiting_ci: '等 CI', b_waiting_human: '等维护者', b_blocked: '已暂停/阻塞', b_ready: '就绪', b_excluded: '已排除'
    },
    en: {
      saved: 'Saved', saving: 'Saving…', saveFailed: 'Save failed: ', loading: 'Loading…', loadFailed: 'Load failed: ',
      repoTitle: 'Target repository & author', repoPlaceholder: 'e.g. makecindy/cindy', authorPlaceholder: 'PR author (e.g. qsoyq)',
      repoHint: 'Configure once; Shuttle scans open PRs in the background with zero LLM tokens.',
      slotTitle: 'Reusable worktree slots',
      repoPathPlaceholder: 'Absolute path to local git clone (used to initialize worktree slots)',
      worktreePlaceholder: 'Absolute local directory for reusable slots (hosts slot-1 / slot-2)',
      installCmdPlaceholder: 'Optional: override dependency install command (auto-detects pnpm/npm/yarn/bun)',
      slotCountLabel: 'Slots (1–2)', intervalLabel: 'Scan (min)', debounceLabel: 'Debounce (hr)',
      slotHint: 'Preserves dependencies across switches and reinstalls only when lockfile fingerprint changes (never git clean -fdx; anchors unpushed commits under refs/shuttle/held/<pr>).',
      policyTitle: 'Shared hold, exclude & dispatch policy',
      holdLabelsPlaceholder: 'Hold labels, comma-separated (default: awaiting-discussion)',
      excludedPlaceholder: 'Excluded PR numbers, comma-separated (e.g. 15463, 20996)',
      autoDispatchLabel: 'Auto-dispatch short fix rounds when an actionable PR and idle slot exist (off by default)',
      allowPushLabel: 'Authorize --force-with-lease push after verification (local verify only by default)',
      modelTitle: 'Execution model', modelNone: 'Not set: read-only scanning only, no auto fix dispatch', modelPick: 'Choose model', modelClear: 'Clear',
      notifyTitle: 'Notification instruction', notifyPlaceholder: 'Optional: how to notify on human-actionable blockers.',
      save: 'Save settings',
      panelTitle: 'Shuttle Queue Overview', phaseLabel: 'Stage', repoLabel: 'Repository', modelLabel: 'Model',
      lastScanLabel: 'Last scan', fingerprintLabel: 'Fingerprint', never: 'Never', unset: 'Not set',
      debouncedTag: 'debounced', changedTag: 'changed',
      slotsTitle: 'Worktree slots', bucketsTitle: 'Queue buckets', queueTitle: 'Highlighted PRs (Actionable / Waiting CI / Ready)',
      emptyQueue: 'No actionable or waiting-CI PRs right now.',
      siblingsPrefix: 'Sibling PRs: ',
      scanNow: 'Scan now (read-only)', scanning: 'Scanning…',
      chatTip: 'Tip: ask Cindy to check Shuttle status, run a scan, dispatch the next fix, or pause/prioritize a PR directly from chat.',
      b_actionable: 'Actionable', b_waiting_ci: 'Waiting CI', b_waiting_human: 'Waiting Human', b_blocked: 'Paused/Blocked', b_ready: 'Ready', b_excluded: 'Excluded'
    }
  }

  function isZh() { return String(locale || 'en').toLowerCase().indexOf('zh') === 0 }
  function t(key) { return (DICT[isZh() ? 'zh' : 'en'][key]) || key }

  function applyI18n() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-t]'), function (n) { n.textContent = t(n.getAttribute('data-t')) })
    Array.prototype.forEach.call(document.querySelectorAll('[data-ph]'), function (n) { n.placeholder = t(n.getAttribute('data-ph')) })
  }

  function initLocale() {
    return fetch('/app-context')
      .then(function (r) { return r.ok ? r.json() : null })
      .then(function (data) {
        var hostLocale = data && data.context && (data.context.uiLocale || data.context.locale)
        if (typeof hostLocale === 'string' && hostLocale) locale = hostLocale
      })
      .catch(function () {})
      .then(function () { applyI18n(); return locale })
  }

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
    try { return new Date(ts).toLocaleString(isZh() ? 'zh-CN' : 'en-US', { hour12: false }) } catch { return String(ts) }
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

  window.ShuttleUI = { t: t, el: el, fmtTime: fmtTime, initLocale: initLocale, applyI18n: applyI18n, request: request, onState: onState }
})()
