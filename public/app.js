'use strict'

// Reads are always live and never require login (plain vessel-data REST
// API, same as signalk-st4000-control's heading readouts). Only the actual
// switch needs login, because it is a POST to this plugin's own /select
// endpoint, which persists the choice (control-state.json, survives
// restarts) and never auto-switches on missing/stale data -- see index.js.
// This app only ever proposes one explicit, human-confirmed change at a
// time.

const SOURCES_ENDPOINT = '/signalk/v1/api/vessels/self/navigation/courseSources'
const CONTROL_ENDPOINT = '/plugins/signalk-course-sources/select'
const POLL_MS = 1500
const THEME_KEY = 'course-sources-theme'

const SOURCE_LABELS = {
  orca: 'Orca',
  axiom: 'Axiom',
  avnav: 'AvNav',
  api: 'Manual (API)'
}
const SOURCE_ORDER = ['orca', 'axiom', 'avnav', 'api']
const API_SOURCE_ID = 'api'

const state = {
  sources: {},
  active: null,
  mode: null,
  authRequired: false,
  lastFetchOk: false,
  pending: null // { id } while confirm sheet is open
}

const els = {
  skStatus: document.getElementById('skStatus'),
  modeStatus: document.getElementById('modeStatus'),
  authBanner: document.getElementById('authBanner'),
  activeSourceValue: document.getElementById('activeSourceValue'),
  activeSourceSub: document.getElementById('activeSourceSub'),
  cards: document.getElementById('cards'),
  themeToggle: document.getElementById('themeToggle'),
  confirmSheet: document.getElementById('confirmSheet'),
  confirmName: document.getElementById('confirmName'),
  confirmDetail: document.getElementById('confirmDetail'),
  confirmCancel: document.getElementById('confirmCancel'),
  confirmOk: document.getElementById('confirmOk')
}

els.themeToggle.addEventListener('click', toggleTheme)
els.confirmCancel.addEventListener('click', closeConfirm)
els.confirmOk.addEventListener('click', confirmSelect)
els.confirmSheet.addEventListener('click', (event) => {
  if (event.target === els.confirmSheet) closeConfirm()
})

applyTheme()
buildCards()
poll()
probeAuth()
setInterval(poll, POLL_MS)
setInterval(probeAuth, POLL_MS * 4)

function applyTheme () {
  const day = localStorage.getItem(THEME_KEY) === 'day'
  document.documentElement.dataset.theme = day ? 'day' : 'night'
  els.themeToggle.textContent = day ? 'Nacht' : 'Tag'
}

function toggleTheme () {
  const day = document.documentElement.dataset.theme === 'day'
  localStorage.setItem(THEME_KEY, day ? 'night' : 'day')
  applyTheme()
}

function buildCards () {
  els.cards.innerHTML = ''
  for (const id of SOURCE_ORDER) {
    const card = document.createElement('article')
    card.className = 'card'
    card.id = `card-${id}`
    card.innerHTML = `
      <div class="card-head">
        <div class="card-title">
          <span>${SOURCE_LABELS[id]}</span>
          <span class="active-tag hidden" id="tag-${id}">AKTIV</span>
        </div>
        <span class="avail-pill" id="avail-${id}">…</span>
      </div>
      ${id === API_SOURCE_ID ? `<div class="row-value warn-row hidden" id="warn-${id}"></div>` : ''}
      <div class="card-rows">
        <div class="full">
          <div class="row-label">Route / nächster WP</div>
          <div class="row-value" id="wp-${id}">–</div>
        </div>
        <div>
          <div class="row-label">Distanz</div>
          <div class="row-value" id="dist-${id}">–</div>
        </div>
        <div>
          <div class="row-label">Peilung</div>
          <div class="row-value" id="brg-${id}">–</div>
        </div>
        <div>
          <div class="row-label">XTE</div>
          <div class="row-value" id="xte-${id}">–</div>
        </div>
        <div>
          <div class="row-label">Alter</div>
          <div class="row-value" id="age-${id}">–</div>
        </div>
      </div>
      <button class="select-button" id="select-${id}" type="button">Auswählen</button>
    `
    els.cards.appendChild(card)
    document.getElementById(`select-${id}`).addEventListener('click', () => openConfirm(id))
  }
}

async function poll () {
  try {
    const response = await fetch(SOURCES_ENDPOINT, { cache: 'no-store' })
    if (!response.ok) {
      state.lastFetchOk = false
      render()
      return
    }
    const data = await response.json()
    state.lastFetchOk = true
    state.active = nodeValue(data.active)
    state.mode = nodeValue(data.mode)
    for (const id of SOURCE_ORDER) {
      state.sources[id] = parseSource(data[id])
    }
    render()
  } catch (err) {
    state.lastFetchOk = false
    render()
  }
}

// Cheap, infrequent auth probe: a plain GET against the login-gated
// endpoint, discarding the body. Only used to enable/disable the confirm
// button ahead of time -- the actual POST re-checks regardless.
async function probeAuth () {
  try {
    const response = await fetch(CONTROL_ENDPOINT, { cache: 'no-store' })
    state.authRequired = response.status === 401 || response.status === 403
  } catch (err) {
    // Leave authRequired as-is; a network hiccup isn't a login problem.
  }
  render()
}

function parseSource (raw) {
  if (!raw) return { available: false }
  const nextPoint = nodeValue(raw.nextPoint)
  const previousPoint = nodeValue(raw.previousPoint)
  return {
    available: nodeValue(raw.available) === true,
    ageSeconds: nodeValue(raw.ageSeconds),
    routeName: nodeValue(raw.routeName),
    nextPointName: nextPoint && nextPoint.name,
    nextPosition: nextPoint && nextPoint.position,
    previousPointName: previousPoint && previousPoint.name,
    distance: nodeValue(raw.distance),
    bearingTrue: nodeValue(raw.bearingTrue),
    bearingMagnetic: nodeValue(raw.bearingMagnetic),
    crossTrackError: nodeValue(raw.crossTrackError),
    // Only ever present for the api source -- undefined for the other
    // three, which have no config toggle or server-level precondition.
    enabled: nodeValue(raw.enabled),
    serverApiOnlyOk: nodeValue(raw.serverApiOnlyOk)
  }
}

function nodeValue (node) {
  if (node === undefined || node === null) return null
  if (typeof node === 'object' && Object.prototype.hasOwnProperty.call(node, 'value')) {
    return node.value
  }
  return node
}

function render () {
  renderStatus()
  if (els.authBanner) {
    els.authBanner.classList.toggle('hidden', !state.authRequired)
  }
  renderActiveBanner()
  for (const id of SOURCE_ORDER) {
    renderCard(id)
  }
}

function renderStatus () {
  els.skStatus.textContent = state.lastFetchOk ? 'SignalK live' : 'SignalK offline'
  els.skStatus.className = `status-pill ${state.lastFetchOk ? 'ok' : 'bad'}`

  const modeLabel = { route: 'Route', magnetic: 'Magnetic', gps: 'GPS' }[state.mode] || '–'
  els.modeStatus.textContent = `Modus: ${modeLabel}`
  els.modeStatus.className = `status-pill ${state.mode === 'route' ? 'ok' : 'warn'}`
}

function renderActiveBanner () {
  const active = state.active
  els.activeSourceValue.textContent = active ? (SOURCE_LABELS[active] || active) : '– keine –'
  const src = active && state.sources[active]
  if (!active) {
    els.activeSourceSub.textContent = 'Keine Quelle ausgewählt'
  } else if (!src || !src.available) {
    els.activeSourceSub.textContent = 'liefert aktuell keine Daten – keine automatische Umschaltung'
  } else {
    els.activeSourceSub.textContent = `${src.nextPointName || '–'} · ${formatDistance(src.distance)} · ${formatBearing(src.bearingTrue)}`
  }
}

function renderCard (id) {
  const card = document.getElementById(`card-${id}`)
  const src = state.sources[id] || { available: false }
  const isActive = state.active === id

  card.classList.toggle('is-active', isActive)
  document.getElementById(`tag-${id}`).classList.toggle('hidden', !isActive)

  if (id === API_SOURCE_ID) {
    const warnEl = document.getElementById(`warn-${id}`)
    if (src.enabled === false) {
      warnEl.textContent = 'Deaktiviert -- enableManualApiSource ist in der Plugin-Konfiguration aus.'
      warnEl.classList.remove('hidden')
    } else if (src.enabled === true && src.serverApiOnlyOk === false) {
      warnEl.textContent = '⚠ Voraussetzung fehlt: "courseApi": { "apiOnly": true } ist nicht in der Signal-K-settings.json gesetzt.'
      warnEl.classList.remove('hidden')
    } else {
      warnEl.classList.add('hidden')
    }
  }

  const availEl = document.getElementById(`avail-${id}`)
  if (src.available) {
    availEl.textContent = 'LIVE'
    availEl.className = 'avail-pill live'
  } else if (isFiniteNumber(src.ageSeconds)) {
    availEl.textContent = 'ALT'
    availEl.className = 'avail-pill stale'
  } else {
    availEl.textContent = 'KEINE DATEN'
    availEl.className = 'avail-pill'
  }

  const wpEl = document.getElementById(`wp-${id}`)
  if (src.nextPointName || src.routeName) {
    wpEl.textContent = `${src.routeName || SOURCE_LABELS[id]} → ${src.nextPointName || '?'}`
    wpEl.classList.remove('muted')
  } else {
    wpEl.textContent = 'keine Routendaten'
    wpEl.classList.add('muted')
  }

  document.getElementById(`dist-${id}`).textContent = formatDistance(src.distance)
  document.getElementById(`brg-${id}`).textContent = formatBearingPair(src.bearingTrue, src.bearingMagnetic)
  document.getElementById(`xte-${id}`).textContent = formatXte(src.crossTrackError)
  document.getElementById(`age-${id}`).textContent = formatAge(src.ageSeconds)

  const btn = document.getElementById(`select-${id}`)
  btn.disabled = state.authRequired || src.enabled === false
  btn.textContent = isActive ? 'Aktiv' : 'Auswählen'
  btn.classList.toggle('is-active', isActive)
}

function openConfirm (id) {
  if (state.authRequired) return
  state.pending = { id }
  const src = state.sources[id] || {}
  els.confirmName.textContent = SOURCE_LABELS[id]
  els.confirmDetail.textContent = src.available
    ? `${src.nextPointName || '?'} · ${formatDistance(src.distance)} · ${formatBearing(src.bearingTrue)} · XTE ${formatXte(src.crossTrackError)}`
    : 'Keine aktuellen Daten von dieser Quelle – wird trotzdem als Kursquelle hinterlegt.'
  els.confirmSheet.classList.remove('hidden')
}

function closeConfirm () {
  state.pending = null
  els.confirmSheet.classList.add('hidden')
}

async function confirmSelect () {
  if (!state.pending) return
  const id = state.pending.id
  els.confirmOk.disabled = true
  try {
    const response = await fetch(CONTROL_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: id })
    })
    state.authRequired = response.status === 401 || response.status === 403
    if (response.ok) {
      state.active = id
    }
  } catch (err) {
    // Leave state as-is; next poll() reconciles with reality.
  }
  els.confirmOk.disabled = false
  closeConfirm()
  render()
  poll()
}

function isFiniteNumber (value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function toDegrees (radians) {
  return radians * 180 / Math.PI
}

function normalize360 (degrees) {
  return ((degrees % 360) + 360) % 360
}

function formatDistance (meters) {
  if (!isFiniteNumber(meters)) return '–'
  if (meters < 1852) return `${Math.round(meters)} m`
  return `${(meters / 1852).toFixed(2)} sm`
}

function formatBearing (radians) {
  if (!isFiniteNumber(radians)) return '–'
  return `${Math.round(normalize360(toDegrees(radians)))}°`
}

function formatBearingPair (trueRad, magRad) {
  if (!isFiniteNumber(trueRad) && !isFiniteNumber(magRad)) return '–'
  const t = isFiniteNumber(trueRad) ? `${Math.round(normalize360(toDegrees(trueRad)))}°T` : '–'
  const m = isFiniteNumber(magRad) ? `${Math.round(normalize360(toDegrees(magRad)))}°M` : ''
  return m ? `${t} / ${m}` : t
}

function formatXte (meters) {
  if (!isFiniteNumber(meters)) return '–'
  const side = meters > 0 ? 'L' : meters < 0 ? 'R' : ''
  return `${Math.abs(meters).toFixed(1)} m ${side}`
}

function formatAge (seconds) {
  if (!isFiniteNumber(seconds)) return '–'
  if (seconds < 3) return 'gerade eben'
  if (seconds < 60) return `vor ${Math.round(seconds)}s`
  if (seconds < 3600) return `vor ${Math.round(seconds / 60)}min`
  if (seconds < 86400) return `vor ${Math.round(seconds / 3600)}h`
  return `vor ${Math.round(seconds / 86400)}d`
}
