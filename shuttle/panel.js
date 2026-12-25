/* 织梭 Shuttle — minimal read-only status panel. */
(function () {
  'use strict'
  var UI = window.ShuttleUI
  var t = UI.t, el = UI.el
  var $ = function (s) { return document.querySelector(s) }

  Array.prototype.forEach.call(document.querySelectorAll('[data-t]'), function (n) { n.textContent = t(n.getAttribute('data-t')) })

  function setStatus(text, warn) {
    var s = $('#status')
    s.textContent = text || ''
    s.className = 'status' + (warn ? ' warn' : '')
  }

  function render(state) {
    if (!state) return
    var cfg = state.config || {}
    $('#repo').textContent = cfg.repo || t('unset')
    $('#phase').textContent = state.phase || 'scaffold'
    $('#model').textContent = state.routeLabel || t('modelNone')
    $('#lastScan').textContent = UI.fmtTime(state.lastScanAt)

    var buckets = $('#buckets')
    buckets.textContent = ''
    var counts = state.counts || {}
    ;['actionable', 'waiting_ci', 'waiting_human', 'blocked', 'ready', 'excluded'].forEach(function (key) {
      buckets.appendChild(el('span', { class: 'badge', text: t('b_' + key) + ' ' + (counts[key] || 0) }))
    })

    var slots = $('#slots')
    slots.textContent = ''
    ;(state.slots || []).forEach(function (slot) {
      var line = slot.id + ' · ' + (slot.status || 'idle') + (slot.pr ? ' · PR #' + slot.pr : '')
      slots.appendChild(el('div', { text: line }))
    })
  }

  function load() {
    return UI.request('get-state').then(render).catch(function (err) {
      setStatus(t('loadFailed') + (err.code || err.message), true)
    })
  }

  $('#scan').addEventListener('click', function () {
    $('#scan').disabled = true
    $('#scan').textContent = t('scanning')
    UI.request('scan-now', {}, 30000)
      .then(function (res) { setStatus(res && res.note ? res.note : '') })
      .catch(function (err) { setStatus(err.code || err.message, true) })
      .finally(function () {
        $('#scan').disabled = false
        $('#scan').textContent = t('scanNow')
        load()
      })
  })

  UI.onState(render)
  load()
})()
