/* 织梭 Shuttle — minimal status panel. */
(function () {
  'use strict'
  var UI = window.ShuttleUI
  var t = UI.t, el = UI.el
  var $ = function (s) { return document.querySelector(s) }
  var lastState = null

  function setStatus(text, warn) {
    var s = $('#status')
    s.textContent = text || ''
    s.className = 'status' + (warn ? ' warn' : '')
  }

  function render(state) {
    if (!state) return
    lastState = state
    var cfg = state.config || {}
    var displayRepo = cfg.repo || state.lastRepo || ''
    var displayAuthor = cfg.author || state.lastAuthor || ''
    $('#repo').textContent = displayRepo ? (displayAuthor ? displayRepo + ' (@' + displayAuthor + ')' : displayRepo) : t('unset')
    var scanMeta = [t('lastScanLabel') + ': ' + UI.fmtTime(state.lastScanAt)]
    if (state.batch && state.batch.active) {
      var targetLabel = state.batch.target > 0 ? String(state.batch.target) : '∞'
      scanMeta.push(t('batchTag') + ' ' + (state.batch.completed || 0) + '/' + targetLabel)
    }
    $('#scanSummary').textContent = scanMeta.join(' · ')
    $('#model').textContent = state.routeLabel || t('modelNone')

    var currentRoute = cfg.route ? Object.assign({}, cfg.route) : null
    UI.fillPermissionSelect($('#panelPermission'), cfg.permissionMode || '')
    UI.fillSessionModeSelect($('#panelSessionMode'), cfg.sessionMode || state.sessionMode || 'unattended')
    UI.fillEffortSelect($('#panelEffort'), currentRoute, null)
    if (currentRoute) {
      var snapRoute = Object.assign({}, currentRoute)
      UI.resolveRouteDisplay(snapRoute, state.routeLabel).then(function (label) {
        if (lastState && lastState.config && lastState.config.route && lastState.config.route.model === snapRoute.model && lastState.config.route.modelGroup === snapRoute.modelGroup && lastState.config.route.routeTaskEffort === snapRoute.routeTaskEffort) {
          $('#model').textContent = label
        }
      })
      if (!snapRoute.modelGroup) {
        UI.fetchModelEfforts(snapRoute).then(function (info) {
          if (lastState && lastState.config && lastState.config.route && !lastState.config.route.modelGroup && lastState.config.route.model === snapRoute.model) {
            UI.fillEffortSelect($('#panelEffort'), lastState.config.route, info)
          }
        })
      }
    }
    var missing = Array.isArray(state.missingDispatchRequirements) ? state.missingDispatchRequirements : []
    var warnEl = $('#panelMissingWarn')
    if (missing.length > 0) {
      warnEl.hidden = false
      warnEl.textContent = t('missingModelPermWarn') + missing.map(function (k) { return t('missing_' + k) }).join(' / ')
    } else {
      warnEl.hidden = true
      warnEl.textContent = ''
    }

    var buckets = $('#buckets')
    buckets.textContent = ''
    var counts = state.counts || {}
    var qs = state.queueSummary || null
    ;['actionable', 'waiting_ci', 'waiting_human', 'blocked', 'ready', 'excluded'].forEach(function (key) {
      var n = counts[key] || 0
      if (n === 0 && key !== 'actionable') return
      var isLiveActionable = key === 'actionable' && (qs ? (qs.running > 0 || qs.eligible > 0) : n > 0)
      var cls = 'badge' + (isLiveActionable ? ' actionable' : '')
      var label = t('b_' + key) + ' ' + n
      if (key === 'actionable' && qs && n > 0 && (qs.eligible !== n || qs.running > 0)) {
        var sub = []
        if (qs.running > 0) sub.push(t('q_running') + ' ' + qs.running)
        if (qs.eligible > 0) sub.push(t('q_eligible') + ' ' + qs.eligible)
        if (qs.debounced > 0) sub.push(t('q_cooldown') + ' ' + qs.debounced)
        if (sub.length > 0) label += ' (' + sub.join(' · ') + ')'
      }
      buckets.appendChild(el('span', { class: cls, text: label }))
    })

    function makeOpenBtn(taskId) {
      var btn = el('button', { class: 'btn-sm', text: t('openSession') })
      btn.addEventListener('click', function () {
        UI.request('open-task', { taskId: taskId })
          .catch(function (err) { setStatus(t('openFailed') + (err.code || err.message), true) })
      })
      return btn
    }

    var slots = $('#slots')
    slots.textContent = ''
    ;(state.slots || []).forEach(function (slot) {
      var statusLabel = slot.status || 'idle'
      if (slot.status === 'running' && slot.runStatus && slot.runStatus !== 'running') {
        statusLabel += ' (' + slot.runStatus + ')'
      }
      if (slot.status !== 'idle' && slot.needsReview) {
        statusLabel += ' ⚠️'
      }
      var parts = [slot.id, statusLabel]
      if (slot.status === 'quarantined') parts.push(t('repairHint'))
      if (slot.pr) parts.push('#' + slot.pr)
      if (slot.lastOutcome && slot.status === 'idle') parts.push(slot.lastOutcome)
      var children = [el('span', { text: parts.join(' · ') })]
      if (slot.taskId) children.push(makeOpenBtn(slot.taskId))
      slots.appendChild(el('div', { class: 'slot-row' }, children))
    })

    var recentSection = $('#recentSection')
    var recentEl = $('#recentRuns')
    var runs = (state.recentRuns || []).slice(0, 5)
    if (recentSection && recentEl) {
      recentEl.textContent = ''
      recentSection.hidden = runs.length === 0
      runs.forEach(function (run) {
        var meta = []
        if (run.durationMs) meta.push(Math.round(run.durationMs / 1000) + 's')
        if (run.archived) meta.push(t('archivedTag'))
        if (run.revealed) meta.push(t('revealedTag'))
        if (run.heldRef) meta.push(run.heldRef)
        var headChildren = [
          el('strong', { text: '#' + run.pr }),
          el('span', { class: 'badge', text: run.outcome || run.status || '' })
        ]
        if (run.taskId) headChildren.push(makeOpenBtn(run.taskId))
        var rowChildren = [
          el('div', { class: 'pr-head' }, headChildren),
          el('div', { class: 'pr-meta', text: meta.join(' · ') })
        ]
        if (run.summary) rowChildren.push(el('div', { class: 'pr-meta', text: run.summary }))
        recentEl.appendChild(el('div', { class: 'pr-row' }, rowChildren))
      })
    }

    var queue = $('#queue')
    queue.textContent = ''
    var highlighted = (state.items || []).filter(function (it) {
      return it.bucket === 'actionable' || it.bucket === 'waiting_ci' || it.bucket === 'ready'
    }).slice(0, 8)

    if (highlighted.length === 0) {
      queue.appendChild(el('div', { class: 'hint', text: t('emptyQueue') }))
    } else {
      highlighted.forEach(function (it) {
        var metaParts = [it.reason || '']
        if (it.failedChecks && it.failedChecks.length) metaParts.push(it.failedChecks.slice(0, 2).join(', '))
        if (it.unresolvedThreads > 0) metaParts.push('threads: ' + it.unresolvedThreads)
        queue.appendChild(el('div', { class: 'pr-row' }, [
          el('div', { class: 'pr-head' }, [
            el('strong', { text: '#' + it.number }),
            el('span', { class: 'pr-title', text: it.title || '' }),
            el('span', { class: 'badge' + (it.bucket === 'actionable' ? ' actionable' : ''), text: t('b_' + it.bucket) })
          ]),
          el('div', { class: 'pr-meta', text: metaParts.filter(Boolean).join(' · ') })
        ]))
      })
    }

    var issues = [state.health && state.health.alert]
    if (state.lastScanError) issues.push(t('scanIssue') + state.lastScanError)
    if (state.lastDispatchError) issues.push(t('dispatchIssue') + state.lastDispatchError)
    if (state.lastError && state.lastError !== state.lastScanError && state.lastError !== state.lastDispatchError) issues.push(state.lastError)
    if (issues.some(Boolean)) {
      setStatus(issues.filter(Boolean).join(' · '), true)
    } else if (state.health && Array.isArray(state.health.stalledSlots) && state.health.stalledSlots.length > 0) {
      var stalledDesc = state.health.stalledSlots.map(function (s) {
        return s.slotId + ' (#' + s.pr + ', ' + Math.round((s.elapsedMs || 0) / 60000) + 'm)'
      }).join(', ')
      setStatus('⚠️ ' + stalledDesc, true)
    } else if ($('#status') && $('#status').className.indexOf('warn') >= 0) {
      setStatus('', false)
    }
  }

  function load() {
    return UI.request('get-state').then(render).catch(function (err) {
      setStatus(t('loadFailed') + (err.code || err.message), true)
    })
  }

  $('#panelPick').addEventListener('click', function () {
    var route = lastState && lastState.config ? lastState.config.route : null
    UI.openModelPicker($('#panelPick'), route)
      .then(function (result) {
        if (!result || !result.ok) return
        if (result.fromChannel && result.state) { render(result.state); setStatus(t('saved')); return }
        if (result.cleared) return UI.request('save-config', { route: null }).then(function (st) { render(st); setStatus(t('saved')) })
        if (result.route) return UI.request('save-config', { route: result.route }).then(function (st) { render(st); setStatus(t('saved')) })
      })
      .catch(function (err) { setStatus(t('saveFailed') + (err.code || err.message), true) })
  })

  $('#panelEffort').addEventListener('change', function () {
    var route = lastState && lastState.config ? lastState.config.route : null
    if (!route || route.modelGroup) return
    var nextRoute = Object.assign({}, route, { effort: $('#panelEffort').value || '' })
    UI.request('save-config', { route: nextRoute })
      .then(function (st) { render(st); setStatus(t('saved')) })
      .catch(function (err) { setStatus(t('saveFailed') + (err.code || err.message), true) })
  })

  $('#panelPermission').addEventListener('change', function () {
    UI.request('save-config', { permissionMode: $('#panelPermission').value || '' })
      .then(function (st) { render(st); setStatus(t('saved')) })
      .catch(function (err) { setStatus(t('saveFailed') + (err.code || err.message), true) })
  })

  $('#panelSessionMode').addEventListener('change', function () {
    UI.request('save-config', { sessionMode: $('#panelSessionMode').value || 'unattended' })
      .then(function (st) { render(st); setStatus(t('saved')) })
      .catch(function (err) { setStatus(t('saveFailed') + (err.code || err.message), true) })
  })

  $('#scan').addEventListener('click', function () {
    $('#scan').disabled = true
    $('#scan').textContent = t('scanning')
    UI.request('scan-now', {}, 95000)
      .then(function (res) {
        if (res && !res.ok) setStatus(res.message || res.errorCode, true)
        else setStatus('')
      })
      .catch(function (err) { setStatus(err.code || err.message, true) })
      .finally(function () {
        $('#scan').disabled = false
        $('#scan').textContent = t('scanNow')
        load()
      })
  })

  UI.onState(render)
  UI.initLocale().then(function () {
    if (lastState) render(lastState)
    return load()
  })
})()
