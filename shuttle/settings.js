/* 织梭 Shuttle — settings page. */
(function () {
  'use strict'
  var UI = window.ShuttleUI
  var t = UI.t
  var $ = function (s) { return document.querySelector(s) }
  var currentRoute = null

  function setStatus(text, warn) {
    var s = $('#status')
    s.textContent = text || ''
    s.className = 'status' + (warn ? ' warn' : '')
  }

  function render(state) {
    if (!state) return
    var cfg = state.config || {}
    currentRoute = cfg.route || null
    $('#repo').value = cfg.repo || ''
    $('#author').value = cfg.author || ''
    $('#repoPath').value = cfg.repoPath || ''
    $('#worktreeRoot').value = cfg.worktreeRoot || ''
    $('#installCommand').value = cfg.installCommand || ''
    $('#slotCount').value = cfg.slotCount || 1
    $('#intervalMinutes').value = cfg.intervalMinutes || 15
    $('#debounceHours').value = cfg.debounceHours !== undefined ? cfg.debounceHours : 12
    $('#holdLabels').value = (cfg.holdLabels || []).join(', ')
    $('#excludedPrs').value = (cfg.excludedPrs || []).join(', ')
    $('#autoDispatch').checked = Boolean(cfg.autoDispatch)
    $('#allowPush').checked = Boolean(cfg.allowPush)
    $('#model').textContent = state.routeLabel || t('modelNone')
    $('#notify').value = cfg.notifyInstruction || ''
  }

  function parseCsv(val) {
    return String(val || '').split(',').map(function (s) { return s.trim() }).filter(Boolean)
  }

  function save(extra) {
    setStatus(t('saving'))
    var payload = Object.assign({
      repo: $('#repo').value,
      author: $('#author').value,
      repoPath: $('#repoPath').value,
      worktreeRoot: $('#worktreeRoot').value,
      installCommand: $('#installCommand').value,
      slotCount: Number($('#slotCount').value),
      intervalMinutes: Number($('#intervalMinutes').value),
      debounceHours: Number($('#debounceHours').value),
      holdLabels: parseCsv($('#holdLabels').value),
      excludedPrs: parseCsv($('#excludedPrs').value).map(Number),
      autoDispatch: Boolean($('#autoDispatch').checked),
      allowPush: Boolean($('#allowPush').checked),
      notifyInstruction: $('#notify').value
    }, extra || {})
    return UI.request('save-config', payload)
      .then(function (state) { render(state); setStatus(t('saved')) })
      .catch(function (err) { setStatus(t('saveFailed') + (err.code || err.message), true) })
  }

  $('#save').addEventListener('click', function () { save() })

  $('#pick').addEventListener('click', function () {
    var btn = $('#pick')
    if (window.cindyUI && typeof window.cindyUI.pickModel === 'function') {
      var rect = btn.getBoundingClientRect()
      var opts = { anchor: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }
      if (currentRoute) opts.initial = currentRoute
      window.cindyUI.pickModel(opts)
        .then(function (result) {
          if (!result || !result.ok) return
          if (result.cleared) return save({ route: null })
          if (result.route) return save({ route: result.route })
        })
        .catch(function (err) { setStatus(t('saveFailed') + (err.code || err.message), true) })
      return
    }
    UI.request('pick-model', {}, 120000)
      .then(function (state) { render(state); setStatus(t('saved')) })
      .catch(function (err) { setStatus(t('saveFailed') + (err.code || err.message), true) })
  })

  $('#clear').addEventListener('click', function () { save({ route: null }) })

  UI.initLocale().then(function () {
    return UI.request('get-state').then(render).catch(function (err) {
      setStatus(t('loadFailed') + (err.code || err.message), true)
    })
  })
})()
