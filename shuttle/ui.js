/* 织梭 Shuttle — shared helpers for settings and panel pages (follows host locale via /app-context). */
(function () {
  'use strict'
  var locale = 'en'
  var DICT = {
    zh: {
      repairHint: '已隔离，可用 shuttle_repair_slot 预览恢复', scanIssue: '扫描异常：', dispatchIssue: '派发异常：',
      saved: '已保存', saving: '保存中…', saveFailed: '保存失败：', loading: '读取中…', loadFailed: '读取失败：',
      repoTitle: '目标仓库', repoPathLabel: '本地仓库目录', repoFieldLabel: 'GitHub 仓库', authorFieldLabel: 'PR 作者（留空=全部）',
      repoPlaceholder: 'owner/repo', authorPlaceholder: 'GitHub 用户名',
      repoHint: '填好本地目录可点「自动识别」补全仓库与账号；工作树槽位默认自动创建在 ~/.cindy-shuttle/slots/，无需手动填写。',
      detectRepo: '自动识别', detecting: '识别中…', detected: '已自动识别仓库与账号', detectEmpty: '未识别到远程或账号，请手动填写', detectFailed: '识别失败：',
      advancedTitle: '高级设置（槽位目录、过滤列表、扫描与通知）',
      worktreeRootLabel: '工作树槽位目录（选填）', installCmdLabel: '覆盖安装命令（选填）',
      repoPathPlaceholder: '例如：~/works/github/my-repo',
      worktreePlaceholder: '留空自动使用 ~/.cindy-shuttle/slots/<repo>',
      installCmdPlaceholder: '留空自动识别 pnpm / npm / yarn / bun',
      slotCountLabel: '并发槽位', intervalLabel: '扫描间隔（分）', debounceLabel: '防抖窗口（时）',
      holdLabelsLabel: '通用暂停标签', holdPatternsLabel: '扫描期门禁关键字（选填）',
      managedPrsLabel: '仅纳管白名单 PR（选填）', excludedPrsLabel: '排除 PR（选填）',
      holdLabelsPlaceholder: 'do-not-merge, wip, on-hold',
      holdPatternsPlaceholder: '匹配标签/Check/评论，逗号分隔',
      managedPlaceholder: '逗号分隔，留空处理全仓',
      excludedPlaceholder: '逗号分隔，如：123, 456',
      autoAvoidLabel: '自动避让已被本机 Cindy 活跃 prTrigger 跟进的 PR',
      autoDispatchLabel: '发现待修 PR 自动派发',
      baseSyncLabel: '仅基线 CI 失败时，落后 72 小时后同步基线',
      allowPushLabel: '验证通过后允许推送',
      modelTitle: '模型与运行方式',
      modelNone: '未选择（派发前必填）',
      modelPick: '选择模型', modelClear: '清除',
      effortLabel: '推理强度', effortDefault: '模型默认',
      effortSmartRoute: '跟随智能路由',
      effortSmartRouteTask: '路由单任务：',
      effortSmartRouteTitle: '智能路由的推理强度由路由策略或选模器路由行决定',
      smartRoutePrefix: '智能路由：',
      mergedRouteSuffix: '（合并路由）',
      permissionLabel: '任务权限',
      permUnset: '未选择',
      permAsk: '询问确认',
      permAuto: '自动审批（推荐）',
      permBypass: '完全访问',
      sessionModeLabel: '会话模式',
      sessionModeUnattended: '无人值守（后台隐藏 · 异常浮出）',
      sessionModeDebug: '调试（侧边栏可见 · 完结归档）',
      missingModelPermWarn: '派发前请先补全：',
      missing_model: '执行模型', missing_permissionMode: '任务权限', missing_repoPath: '本地仓库目录', missing_worktreeRoot: '工作树槽位目录',
      policyPromptTitle: '自定义跟进与门禁提示词（选填，交给 Agent 处理）',
      policyPromptPlaceholder: '按 Tab 一键填入推荐通用模板，或点击下方快捷标签按需组合；留空则使用默认规则。',
      policyFillDefault: '填入推荐模板',
      policyFilledHint: '已填入模板（可微调后点保存）',
      policyAlreadyHint: '已包含该条规则',
      policyPresets: [
        { label: '+ 等外部评审静默跳过', text: '- 若本 PR 无可修技术问题、仅在等待维护者评审或外部讨论排期，静默返回 waiting_external，严禁触发外部通知。' },
        { label: '+ 忽略无关 Flake', text: '- 若全部失败均属无关基线故障或环境抖动，不修无关代码。先按织梭本轮明确授权的独立主干同步规则评估，未同步则记录原因并返回 baseline_wait。维护者要求暂停或待讨论时禁止同步。' },
        { label: '+ 仅跑最小定向测试', text: '- 验证只跑与本 PR 改动文件直接相关的最小单测和失败检查，不跑全仓 typecheck 或重复整仓门禁。' },
        { label: '+ 冲突合基线不 Rebase', text: '- 遇合并冲突直接合入最新基线分支解决并验证，不对共享 PR 分支执行 rebase。' }
      ],
      notifyTitle: '人工介入通知方式（选填）', notifyPlaceholder: '例如：需要人工介入时通过 bark-push 通知。',
      save: '保存配置',
      lastScanLabel: '最近扫描', batchTag: '批处理', never: '尚未扫描', unset: '未配置仓库',
      slotsTitle: '工作树槽位', recentRunsTitle: '最近运行',
      openSession: '打开会话', openFailed: '打开会话失败：', archivedTag: '已归档', revealedTag: '已浮出',
      queueTitle: '待跟进队列', emptyQueue: '当前没有待修或等待 CI 的 PR。',
      scanNow: '立即扫描', scanning: '扫描中…',
      b_actionable: '待修', b_waiting_ci: '等 CI', b_waiting_human: '等人工', b_blocked: '已暂停', b_ready: '就绪', b_excluded: '已排除',
      q_running: '运行中', q_eligible: '待派发', q_cooldown: '冷却'
    },
    en: {
      repairHint: 'Quarantined, preview recovery with shuttle_repair_slot', scanIssue: 'Scan error: ', dispatchIssue: 'Dispatch error: ',
      saved: 'Saved', saving: 'Saving…', saveFailed: 'Save failed: ', loading: 'Loading…', loadFailed: 'Load failed: ',
      repoTitle: 'Target repository', repoPathLabel: 'Local repo directory', repoFieldLabel: 'GitHub repo', authorFieldLabel: 'PR author (blank = all)',
      repoPlaceholder: 'owner/repo', authorPlaceholder: 'GitHub username',
      repoHint: 'Click Auto-detect after entering the local path; slot worktrees default automatically to ~/.cindy-shuttle/slots/.',
      detectRepo: 'Auto-detect', detecting: 'Detecting…', detected: 'Detected repo & author', detectEmpty: 'Could not detect repo or login', detectFailed: 'Detect failed: ',
      advancedTitle: 'Advanced settings (slots, filters, scan & notifications)',
      worktreeRootLabel: 'Worktree slot directory (optional)', installCmdLabel: 'Install command override (optional)',
      repoPathPlaceholder: 'e.g. ~/works/my-repo',
      worktreePlaceholder: 'Blank = auto ~/.cindy-shuttle/slots/<repo>',
      installCmdPlaceholder: 'Blank = auto-detect pnpm/npm/yarn/bun',
      slotCountLabel: 'Concurrent slots', intervalLabel: 'Scan (min)', debounceLabel: 'Debounce (hr)',
      holdLabelsLabel: 'Hold labels', holdPatternsLabel: 'Scan hold patterns (optional)',
      managedPrsLabel: 'Allowlist PRs (optional)', excludedPrsLabel: 'Excluded PRs (optional)',
      holdLabelsPlaceholder: 'do-not-merge, wip, on-hold',
      holdPatternsPlaceholder: 'Matched in labels/checks/comments',
      managedPlaceholder: 'Comma-separated; blank = all',
      excludedPlaceholder: 'Comma-separated, e.g. 123, 456',
      autoAvoidLabel: 'Auto-avoid PRs followed by active local prTrigger schedules',
      autoDispatchLabel: 'Auto-dispatch actionable PRs',
      baseSyncLabel: 'Sync base after 72h for baseline-only CI failures',
      allowPushLabel: 'Allow push after verification',
      modelTitle: 'Model & execution',
      modelNone: 'Not set (required)',
      modelPick: 'Choose model', modelClear: 'Clear',
      effortLabel: 'Reasoning effort', effortDefault: 'Model default',
      effortSmartRoute: 'Managed by smart route',
      effortSmartRouteTask: 'Route task: ',
      effortSmartRouteTitle: 'Smart route effort is managed by the route policy or model picker route row',
      smartRoutePrefix: 'Smart route: ',
      mergedRouteSuffix: ' (merged route)',
      permissionLabel: 'Permission',
      permUnset: 'Not set',
      permAsk: 'Ask',
      permAuto: 'Auto-approve (recommended)',
      permBypass: 'Full access',
      sessionModeLabel: 'Session mode',
      sessionModeUnattended: 'Unattended (hidden · reveal blockers)',
      sessionModeDebug: 'Debug (visible · archive on finish)',
      missingModelPermWarn: 'Required before dispatch: ',
      missing_model: 'model', missing_permissionMode: 'permission', missing_repoPath: 'local repo directory', missing_worktreeRoot: 'worktree directory',
      policyPromptTitle: 'Custom follow-up & gate prompt (optional, handled by Agent)',
      policyPromptPlaceholder: 'Press Tab to insert a recommended generic template, or click quick chips below; leave blank for defaults.',
      policyFillDefault: 'Insert template',
      policyFilledHint: 'Template inserted (edit or click Save)',
      policyAlreadyHint: 'Rule already included',
      policyPresets: [
        { label: '+ Silent wait on review', text: '- If no technical fixes are needed and the PR is only waiting on maintainer review or external discussion, stop silently with waiting_external and do not send external notifications.' },
        { label: '+ Skip unrelated flakes', text: '- If failing CI checks are clearly unrelated baseline failures or environment flakes, assess explicitly authorized base sync first. Otherwise report baseline_wait without unrelated edits.' },
        { label: '+ Minimal targeted tests', text: '- Run only the narrowest unit tests or failing check covering changed files; avoid full-monorepo typecheck or repeated repo-wide gates.' },
        { label: '+ Merge base, no rebase', text: '- Resolve merge conflicts by merging the target base branch cleanly; never rebase a shared PR branch.' }
      ],
      notifyTitle: 'Notification instruction (optional)', notifyPlaceholder: 'e.g. Notify via bark-push when human input is needed.',
      save: 'Save',
      lastScanLabel: 'Last scan', batchTag: 'Batch', never: 'Never', unset: 'Repository not set',
      slotsTitle: 'Slots', recentRunsTitle: 'Recent runs',
      openSession: 'Open', openFailed: 'Open failed: ', archivedTag: 'archived', revealedTag: 'revealed',
      queueTitle: 'Queue', emptyQueue: 'No actionable or waiting-CI PRs right now.',
      scanNow: 'Scan now', scanning: 'Scanning…',
      b_actionable: 'Actionable', b_waiting_ci: 'Waiting CI', b_waiting_human: 'Waiting Human', b_blocked: 'Paused', b_ready: 'Ready', b_excluded: 'Excluded',
      q_running: 'Running', q_eligible: 'Pending', q_cooldown: 'Cooldown'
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

  var catalogCache = Object.create(null)

  function fetchAgentCatalog(agentDeviceId) {
    var dev = agentDeviceId ? String(agentDeviceId) : ''
    var cacheKey = dev || '__local__'
    if (catalogCache[cacheKey]) return Promise.resolve(catalogCache[cacheKey])
    return fetch(dev ? '/agent-models?agent_device_id=' + encodeURIComponent(dev) : '/agent-models')
      .then(function (r) { return r.ok ? r.json() : null })
      .then(function (data) {
        if (data && typeof data === 'object') {
          catalogCache[cacheKey] = data
          return data
        }
        return null
      })
      .catch(function () { return null })
  }

  function resolveRouteDisplay(route, fallbackLabel) {
    if (!route) return Promise.resolve(t('modelNone'))
    if (!route.modelGroup) {
      if (fallbackLabel) return Promise.resolve(fallbackLabel)
      var parts = [route.model]
      if (route.agentKind) parts.push(route.agentKind)
      if (route.effort) parts.push('effort:' + route.effort)
      return Promise.resolve(parts.join(' · '))
    }
    return fetchAgentCatalog('').then(function (data) {
      var groups = (data && Array.isArray(data.modelGroups)) ? data.modelGroups : []
      var matched = groups.find(function (g) { return g && g.id === route.modelGroup })
      var title = matched && matched.name
        ? t('smartRoutePrefix') + matched.name
        : (route.model ? route.model + t('mergedRouteSuffix') : t('smartRoutePrefix') + String(route.modelGroup).slice(0, 8) + '…')
      if (route.routeTaskEffort) title += ' · ' + t('effortSmartRouteTask') + route.routeTaskEffort
      return title
    })
  }

  function fetchModelEfforts(route) {
    if (!route || !route.model || route.modelGroup) return Promise.resolve(null)
    return fetchAgentCatalog(route.agentDeviceId).then(function (data) {
      var models = (data && Array.isArray(data.models)) ? data.models : null
      if (!Array.isArray(models)) return null
      var match = models.find(function (m) {
        return m && m.id === route.model && (!route.providerId || m.providerId === route.providerId)
      }) || models.find(function (m) { return m && m.id === route.model })
      if (!match) return null
      return {
        efforts: Array.isArray(match.efforts) ? match.efforts : [],
        defaultEffort: match.defaultEffort || '',
        effortDisplayNames: match.effortDisplayNames || null
      }
    })
  }

  function fillEffortSelect(selectEl, route, catalogInfo) {
    if (!selectEl) return
    selectEl.textContent = ''
    if (route && route.modelGroup) {
      var opt = document.createElement('option')
      opt.value = route.routeTaskEffort || ''
      opt.textContent = route.routeTaskEffort
        ? t('effortSmartRouteTask') + route.routeTaskEffort
        : t('effortSmartRoute')
      selectEl.appendChild(opt)
      selectEl.value = opt.value
      selectEl.disabled = true
      selectEl.title = t('effortSmartRouteTitle')
      return
    }
    selectEl.title = ''
    var currentEffort = route && typeof route.effort === 'string' ? route.effort : ''
    var list = (catalogInfo && Array.isArray(catalogInfo.efforts) && catalogInfo.efforts.length > 0)
      ? catalogInfo.efforts
      : ['low', 'medium', 'high', 'xhigh']
    var names = (catalogInfo && catalogInfo.effortDisplayNames) || {}
    var opts = [''].concat(list)
    if (currentEffort && opts.indexOf(currentEffort) === -1) opts.push(currentEffort)
    opts.forEach(function (val) {
      var label = !val
        ? t('effortDefault') + (catalogInfo && catalogInfo.defaultEffort ? ' (' + catalogInfo.defaultEffort + ')' : '')
        : (names[val] || val)
      var opt = document.createElement('option')
      opt.value = val
      opt.textContent = label
      selectEl.appendChild(opt)
    })
    selectEl.value = currentEffort
    selectEl.disabled = !route
  }

  function fillPermissionSelect(selectEl, currentMode) {
    if (!selectEl) return
    selectEl.textContent = ''
    var items = [
      ['', t('permUnset')],
      ['ask', t('permAsk')],
      ['auto', t('permAuto')],
      ['bypassPermissions', t('permBypass')]
    ]
    items.forEach(function (pair) {
      var opt = document.createElement('option')
      opt.value = pair[0]
      opt.textContent = pair[1]
      selectEl.appendChild(opt)
    })
    selectEl.value = currentMode || ''
  }

  function fillSessionModeSelect(selectEl, currentMode) {
    if (!selectEl) return
    selectEl.textContent = ''
    var items = [
      ['unattended', t('sessionModeUnattended')],
      ['debug', t('sessionModeDebug')]
    ]
    items.forEach(function (pair) {
      var opt = document.createElement('option')
      opt.value = pair[0]
      opt.textContent = pair[1]
      selectEl.appendChild(opt)
    })
    selectEl.value = currentMode === 'debug' ? 'debug' : 'unattended'
  }

  function openModelPicker(btn, currentRoute) {
    if (window.cindyUI && typeof window.cindyUI.pickModel === 'function') {
      var rect = btn.getBoundingClientRect()
      var opts = { anchor: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, allowRemote: true }
      if (currentRoute) opts.initial = currentRoute
      return window.cindyUI.pickModel(opts)
    }
    return request('pick-model', {}, 120000).then(function (state) {
      return { ok: true, fromChannel: true, state: state }
    })
  }

  window.ShuttleUI = {
    t: t, el: el, fmtTime: fmtTime, initLocale: initLocale, applyI18n: applyI18n,
    request: request, onState: onState,
    fetchModelEfforts: fetchModelEfforts, resolveRouteDisplay: resolveRouteDisplay, fillEffortSelect: fillEffortSelect,
    fillPermissionSelect: fillPermissionSelect, fillSessionModeSelect: fillSessionModeSelect,
    openModelPicker: openModelPicker
  }
})()
