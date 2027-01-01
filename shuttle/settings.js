/* 织梭 Shuttle — minimal settings page. */
(function () {
  'use strict'
  var UI = window.ShuttleUI
  var t = UI.t
  var $ = function (s) { return document.querySelector(s) }
  var currentRoute = null
  var loadedForm = null

  function setStatus(text, warn) {
    var s = $('#status')
    s.textContent = text || ''
    s.className = 'status' + (warn ? ' warn' : '')
  }

  function render(state) {
    if (!state || !state.config) throw new Error('Missing configuration')
    var cfg = state.config
    currentRoute = cfg.route ? Object.assign({}, cfg.route) : null
    $('#repo').value = cfg.repo || ''
    $('#author').value = cfg.author || ''
    $('#repoPath').value = cfg.repoPath || ''
    $('#worktreeRoot').value = cfg.worktreeRoot || ''
    $('#installCommand').value = cfg.installCommand || ''
    $('#slotCount').value = String(cfg.slotCount || 2)
    $('#intervalMinutes').value = cfg.intervalMinutes || 15
    $('#debounceHours').value = cfg.debounceHours !== undefined ? cfg.debounceHours : 12
    $('#holdLabels').value = (cfg.holdLabels || []).join(', ')
    $('#holdPatterns').value = (cfg.holdPatterns || []).join(', ')
    $('#managedPrs').value = (cfg.managedPrs || []).join(', ')
    $('#excludedPrs').value = (cfg.excludedPrs || []).join(', ')
    $('#autoAvoidExternalPrTriggers').checked = cfg.autoAvoidExternalPrTriggers !== false
    $('#autoDispatch').checked = Boolean(cfg.autoDispatch)
    $('#baseSync').checked = Boolean(cfg.baseSync)
    $('#allowPush').checked = Boolean(cfg.allowPush)
    $('#policyPrompt').value = cfg.policyPrompt || ''
    $('#model').textContent = state.routeLabel || t('modelNone')
    UI.fillPermissionSelect($('#permissionMode'), cfg.permissionMode || '')
    UI.fillSessionModeSelect($('#sessionMode'), cfg.sessionMode || state.sessionMode || 'unattended')
    UI.fillEffortSelect($('#effort'), currentRoute, null)
    if (currentRoute) {
      var snapRoute = Object.assign({}, currentRoute)
      UI.resolveRouteDisplay(snapRoute, state.routeLabel).then(function (label) {
        if (currentRoute && currentRoute.model === snapRoute.model && currentRoute.modelGroup === snapRoute.modelGroup && currentRoute.routeTaskEffort === snapRoute.routeTaskEffort) {
          $('#model').textContent = label
        }
      })
      if (!snapRoute.modelGroup) {
        UI.fetchModelEfforts(snapRoute).then(function (info) {
          if (currentRoute && !currentRoute.modelGroup && currentRoute.model === snapRoute.model) {
            UI.fillEffortSelect($('#effort'), currentRoute, info)
          }
        })
      }
    }
    var missing = Array.isArray(state.missingDispatchRequirements) ? state.missingDispatchRequirements : []
    var warnEl = $('#missingWarn')
    if (missing.length > 0) {
      warnEl.hidden = false
      warnEl.textContent = t('missingModelPermWarn') + missing.map(function (k) { return t('missing_' + k) }).join(' / ')
    } else {
      warnEl.hidden = true
      warnEl.textContent = ''
    }
    $('#notify').value = cfg.notifyInstruction || ''
    loadedForm = readForm()
    $('.wrap').inert = false
  }

  function parseCsv(val) {
    return String(val || '').split(',').map(function (s) { return s.trim() }).filter(Boolean)
  }

  function readForm() {
    var routeToSave = !currentRoute
      ? null
      : currentRoute.modelGroup
        ? Object.assign({}, currentRoute)
        : Object.assign({}, currentRoute, { effort: $('#effort').value || '' })
    return {
      repo: $('#repo').value,
      author: $('#author').value,
      repoPath: $('#repoPath').value,
      worktreeRoot: $('#worktreeRoot').value,
      installCommand: $('#installCommand').value,
      slotCount: Number($('#slotCount').value),
      intervalMinutes: Number($('#intervalMinutes').value),
      debounceHours: Number($('#debounceHours').value),
      holdLabels: parseCsv($('#holdLabels').value),
      holdPatterns: parseCsv($('#holdPatterns').value),
      managedPrs: parseCsv($('#managedPrs').value).map(Number),
      excludedPrs: parseCsv($('#excludedPrs').value).map(Number),
      autoAvoidExternalPrTriggers: Boolean($('#autoAvoidExternalPrTriggers').checked),
      route: routeToSave,
      permissionMode: $('#permissionMode').value || '',
      sessionMode: $('#sessionMode').value || 'unattended',
      autoDispatch: Boolean($('#autoDispatch').checked),
      baseSync: Boolean($('#baseSync').checked),
      allowPush: Boolean($('#allowPush').checked),
      policyPrompt: $('#policyPrompt').value,
      notifyInstruction: $('#notify').value
    }
  }

  function save(extra) {
    if (!loadedForm) return
    // Avoid overwriting changes made in chat or the panel with stale fields.
    var payload = readForm()
    Object.keys(payload).forEach(function (key) {
      if (JSON.stringify(payload[key]) === JSON.stringify(loadedForm[key])) delete payload[key]
    })
    Object.assign(payload, extra || {})
    setStatus(t('saving'))
    $('.wrap').inert = true
    return UI.request('save-config', payload)
      .then(function (state) { render(state); setStatus(t('saved')) })
      .catch(function (err) { setStatus(t('saveFailed') + (err.code || err.message), true) })
      .finally(function () { $('.wrap').inert = false })
  }

  $('#save').addEventListener('click', function () { save() })
  $('#effort').addEventListener('change', function () {
    if (!currentRoute || currentRoute.modelGroup) return
    currentRoute = Object.assign({}, currentRoute, { effort: $('#effort').value || '' })
    save({ route: currentRoute })
  })
  $('#permissionMode').addEventListener('change', function () { save({ permissionMode: $('#permissionMode').value || '' }) })
  $('#sessionMode').addEventListener('change', function () { save({ sessionMode: $('#sessionMode').value || 'unattended' }) })
  $('#slotCount').addEventListener('change', function () { save({ slotCount: Number($('#slotCount').value) }) })
  $('#autoDispatch').addEventListener('change', function () { save({ autoDispatch: Boolean($('#autoDispatch').checked) }) })
  $('#baseSync').addEventListener('change', function () { save({ baseSync: Boolean($('#baseSync').checked) }) })
  $('#allowPush').addEventListener('change', function () { save({ allowPush: Boolean($('#allowPush').checked) }) })

  $('#detect').addEventListener('click', function () {
    var btn = $('#detect')
    btn.disabled = true
    setStatus(t('detecting'))
    UI.request('detect-repo', { repoPath: $('#repoPath').value }, 10000)
      .then(function (info) {
        if (!info) return
        if (info.repo && !$('#repo').value.trim()) $('#repo').value = info.repo
        else if (info.repo) $('#repo').value = info.repo
        if (info.author) $('#author').value = info.author
        setStatus(info.repo || info.author ? t('detected') : t('detectEmpty'), !info.repo && !info.author)
      })
      .catch(function (err) { setStatus(t('detectFailed') + (err.code || err.message), true) })
      .finally(function () { btn.disabled = false })
  })

  $('#pick').addEventListener('click', function () {
    UI.openModelPicker($('#pick'), currentRoute)
      .then(function (result) {
        if (!result || !result.ok) return
        if (result.fromChannel && result.state) { render(result.state); setStatus(t('saved')); return }
        if (result.cleared) return save({ route: null })
        if (result.route) return save({ route: result.route })
      })
      .catch(function (err) { setStatus(t('saveFailed') + (err.code || err.message), true) })
  })

  $('#clear').addEventListener('click', function () { save({ route: null }) })

  function getPolicyPresets() {
    var list = t('policyPresets')
    return Array.isArray(list) ? list : []
  }

  function appendPolicyLine(line) {
    var box = $('#policyPrompt')
    var cur = box.value.trim()
    if (cur.indexOf(line) !== -1) {
      setStatus(t('policyAlreadyHint'))
      box.focus()
      return
    }
    box.value = cur ? (cur + '\n' + line) : line
    setStatus(t('policyFilledHint'))
    box.focus()
  }

  function fillDefaultPolicyTemplate() {
    var presets = getPolicyPresets()
    if (!presets.length) return
    var box = $('#policyPrompt')
    box.value = presets.slice(0, 3).map(function (p) { return p.text }).join('\n')
    setStatus(t('policyFilledHint'))
    box.focus()
  }

  function renderPolicyPresets() {
    var wrap = $('#policyPresets')
    if (!wrap) return
    wrap.textContent = ''
    getPolicyPresets().forEach(function (preset) {
      var btn = UI.el('button', { type: 'button', class: 'chip-btn', text: preset.label })
      btn.addEventListener('click', function () { appendPolicyLine(preset.text) })
      wrap.appendChild(btn)
    })
  }

  $('#policyFillDefault').addEventListener('click', function () { fillDefaultPolicyTemplate() })
  $('#policyClear').addEventListener('click', function () {
    $('#policyPrompt').value = ''
    $('#policyPrompt').focus()
  })
  $('#policyPrompt').addEventListener('keydown', function (ev) {
    if (ev.key === 'Tab' && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey && !$('#policyPrompt').value.trim()) {
      ev.preventDefault()
      fillDefaultPolicyTemplate()
    }
  })

  UI.initLocale().then(function () {
    renderPolicyPresets()
    return UI.request('get-state').then(render).catch(function (err) {
      setStatus(t('loadFailed') + (err.code || err.message), true)
    })
  })
})()
