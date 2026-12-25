/* 织梭 Shuttle — minimal read-only status panel. */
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
    $('#repo').textContent = cfg.repo ? (cfg.author ? cfg.repo + ' (@' + cfg.author + ')' : cfg.repo) : t('unset')
    $('#phase').textContent = state.phase || 'ready'
    $('#model').textContent = state.routeLabel || t('modelNone')
    $('#lastScan').textContent = UI.fmtTime(state.lastScanAt)

    var fp = state.lastFingerprint || '—'
    if (state.lastDebounce) {
      fp += ' · ' + (state.lastDebounce.debounced ? t('debouncedTag') : t('changedTag'))
    }
    $('#fingerprint').textContent = fp

    var buckets = $('#buckets')
    buckets.textContent = ''
    var counts = state.counts || {}
    ;['actionable', 'waiting_ci', 'waiting_human', 'blocked', 'ready', 'excluded'].forEach(function (key) {
      var cls = 'badge' + (key === 'actionable' && counts[key] > 0 ? ' actionable' : '')
      buckets.appendChild(el('span', { class: cls, text: t('b_' + key) + ' ' + (counts[key] || 0) }))
    })

    var slots = $('#slots')
    slots.textContent = ''
    ;(state.slots || []).forEach(function (slot) {
      var parts = [slot.id, slot.status || 'idle']
      if (slot.pr) parts.push('PR #' + slot.pr)
      if (slot.branch) parts.push(slot.branch)
      if (slot.lastOutcome && slot.status === 'idle') parts.push('last: ' + slot.lastOutcome)
      slots.appendChild(el('div', { text: parts.join(' · ') }))
    })

    var queue = $('#queue')
    queue.textContent = ''
    var highlighted = (state.items || []).filter(function (it) {
      return it.bucket === 'actionable' || it.bucket === 'waiting_ci' || it.bucket === 'ready'
    }).slice(0, 12)

    if (highlighted.length === 0) {
      queue.appendChild(el('div', { class: 'hint', text: t('emptyQueue') }))
    } else {
      highlighted.forEach(function (it) {
        var metaParts = [t('b_' + it.bucket), it.reason || '']
        if (it.failedChecks && it.failedChecks.length) metaParts.push('CI: ' + it.failedChecks.slice(0, 3).join(', '))
        if (it.unresolvedThreads > 0) metaParts.push('threads: ' + it.unresolvedThreads)
        if (it.siblingPrs && it.siblingPrs.length) {
          metaParts.push(t('siblingsPrefix') + it.siblingPrs.slice(0, 4).map(function (n) { return '#' + n }).join(', '))
        }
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

    if (state.lastError) setStatus(state.lastError, true)
  }

  function load() {
    return UI.request('get-state').then(render).catch(function (err) {
      setStatus(t('loadFailed') + (err.code || err.message), true)
    })
  }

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
