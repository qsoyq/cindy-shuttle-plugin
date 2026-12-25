/* 织梭 Shuttle — settings page. */
(function () {
  'use strict'
  var UI = window.ShuttleUI
  var t = UI.t
  var $ = function (s) { return document.querySelector(s) }

  Array.prototype.forEach.call(document.querySelectorAll('[data-t]'), function (n) { n.textContent = t(n.getAttribute('data-t')) })
  Array.prototype.forEach.call(document.querySelectorAll('[data-ph]'), function (n) { n.placeholder = t(n.getAttribute('data-ph')) })

  function setStatus(text, warn) {
    var s = $('#status')
    s.textContent = text || ''
    s.className = 'status' + (warn ? ' warn' : '')
  }

  function render(state) {
    if (!state) return
    var cfg = state.config || {}
    $('#repo').value = cfg.repo || ''
    $('#author').value = cfg.author || ''
    $('#worktreeRoot').value = cfg.worktreeRoot || ''
    $('#slotCount').value = cfg.slotCount || 1
    $('#intervalMinutes').value = cfg.intervalMinutes || 15
    $('#holdLabels').value = (cfg.holdLabels || []).join(', ')
    $('#excludedPrs').value = (cfg.excludedPrs || []).join(', ')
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
      worktreeRoot: $('#worktreeRoot').value,
      slotCount: Number($('#slotCount').value),
      intervalMinutes: Number($('#intervalMinutes').value),
      holdLabels: parseCsv($('#holdLabels').value),
      excludedPrs: parseCsv($('#excludedPrs').value).map(Number),
      notifyInstruction: $('#notify').value
    }, extra || {})
    return UI.request('save-config', payload)
      .then(function (state) { render(state); setStatus(t('saved')) })
      .catch(function (err) { setStatus(t('saveFailed') + (err.code || err.message), true) })
  }

  $('#save').addEventListener('click', function () { save() })
  $('#pick').addEventListener('click', function () {
    UI.request('pick-model', {}, 120000)
      .then(function (state) { render(state); setStatus(t('saved')) })
      .catch(function (err) { setStatus(t('saveFailed') + (err.code || err.message), true) })
  })
  $('#clear').addEventListener('click', function () { save({ route: null }) })

  UI.request('get-state').then(render).catch(function (err) { setStatus(t('loadFailed') + (err.code || err.message), true) })
})()
