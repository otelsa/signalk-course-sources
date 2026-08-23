'use strict'

const fs = require('fs')
const path = require('path')
const geolib = require('geolib')

// Owns "which of the known course/route sources (Orca / Axiom / AvNav) is
// currently steering the boat". This is the ONLY plugin that writes
// navigation.course.previousPoint/nextPoint (see priorities.json's
// priorityOverrides for those two paths -- they point here). It used to
// delegate the actual switch to signalk-st4000-control's own endpoint while
// that plugin did the source arbitration internally; that's been moved
// here so there is exactly one writer and one persisted selection state in
// the whole system, and signalk-st4000-control was reduced to just
// consuming navigation.course.* (+ the official course-provider's
// calcValues computed from it) instead of also picking a source itself.
//
// Selection safety, guaranteed by this plugin's own logic (see
// publishSelectedRoute/getSourceData): if the selected source has no fresh
// course data, or the selected source's data goes stale/disappears, this
// plugin does NOT fall back to a different source on its own -- the
// published route just goes null (voided once, not repeated) until a human
// picks something else via the webapp or PUT /select. The selection itself
// is persisted to control-state.json under this plugin's data dir, so it
// survives a Signal K restart.

module.exports = function (app) {
  const plugin = {
    id: 'signalk-course-sources',
    name: 'Course Sources',
    description: 'Owns and republishes the boat\'s active route into navigation.course.* from a user-configured list of route sources, with a mobile dashboard to view them side by side and pick which one is active. Never auto-switches on missing/stale data.'
  }

  // geolib's own WGS84-equatorial-radius constant (its getDistance() hardcodes
  // this internally with no override) -- kept as a local alias so
  // calculateCrossTrackErrorFrom()'s own asin-based formula (geolib has no
  // signed equivalent, only the unsigned getDistanceFromLine()) stays
  // consistent with what every geolib call elsewhere in this file assumes.
  // Was 6371008.8 (mean radius) before adopting geolib; the ~7km/0.11%
  // difference is well below GPS accuracy and irrelevant at these distances.
  const EARTH_RADIUS_M = 6378137

  // "Device" sources (any N2K/NMEA0183/websocket client whose route data
  // lands on one of these already-normalized Signal K paths, distinguished
  // only by $source) all get scanned across the same superset of
  // course-related paths -- COURSE_PATH_ROOTS below, also reused to build
  // the config UI's "pick a device from a dropdown" list, see
  // collectKnownSourceIds(). Which literal path a given device actually
  // populates doesn't need to be modeled per source: the $source match
  // (not the path) is what tells two devices apart, so one shared scan
  // order is enough. navigation.axiomBridge (signalk-axiom-nav-bridge) is
  // included for the one specific device this project started with (its
  // firmware doesn't convert PGN 129283/129285 natively), not something a
  // new source needs to think about.
  const COURSE_PATH_ROOTS = ['navigation.courseGreatCircle', 'navigation.courseRhumbline', 'navigation.axiomBridge', 'navigation.course']

  // The Signal K core server's own Course API (setDestination/activateRoute,
  // e.g. Freeboard-SK's "click chart to navigate" or "activate route")
  // itself only ever writes navigation.course.previousPoint/nextPoint (the
  // exact paths this plugin republishes to) with SKVersion.v2 -- confirmed
  // against the actual server: a real setDestination() call landed in
  // GET .../v2/api/.../navigation/course but never touched
  // navigation.course.nextPoint on the v1 side at all. So a "courseapi"-
  // type source can't read that specific data via app.getSelfPath() the
  // way a device source does. It DOES also emit a v1-visible mirror
  // tagged $source: "courseApi" onto navigation.courseGreatCircle/
  // courseRhumbline (two of COURSE_PATH_ROOTS below) regardless of
  // apiOnly -- collectKnownSourceIds() explicitly excludes that id so it
  // never shows up as a pickable "device" in the config UI (there's no
  // free-text field left for a human to target it by accident either way,
  // but the exclusion predates that and is kept for clarity).
  // So a "courseapi"-type source reads app.getCourse() directly (see
  // refreshApiSourceData/buildApiSourceData) instead of a coursePaths/match
  // regex. Requires the server's own courseApi.apiOnly setting to be true;
  // otherwise the core module ALSO auto-claims from other devices' raw NMEA
  // broadcasts, which is a different, unrelated concern from this v1/v2
  // split but still worth keeping on -- see isServerApiOnlyEnabled().
  //
  // Unlike device sources (arbitrary in number, ids auto-derived from
  // whatever label the human picks), there is only ever one Course API to
  // read from, so a "courseapi"-type entry always gets this same fixed id
  // no matter what display label it's given -- see buildSourceDefs().
  const API_SOURCE_ID = 'api'

  // Every id a device's auto-slugified label must never be allowed to
  // collide with: "none" (the sentinel for "no source selected") and
  // API_SOURCE_ID are this plugin's own reserved selection values; "active"/
  // "activeLabel"/"mode" are the sibling top-level keys publish() writes
  // directly under navigation.courseSources.* (see publish()'s own values
  // array) and that the webapp's own META_KEYS (public/app.js) filters out
  // when discovering which keys are sources. A device labeled e.g. "Active"
  // would otherwise slugify straight into one of these, corrupting that
  // path (a leaf value and a source subtree fighting over the same key in
  // one delta) and silently vanishing from the webapp's own card list.
  const RESERVED_SOURCE_IDS = ['none', API_SOURCE_ID, 'active', 'activeLabel', 'mode']

  // Fresh-install defaults, and also what a pre-0.6.0 config (still using
  // the old fixed routeSource*Match/enableManualApiSource fields, no
  // "sources" array yet) is translated into -- see legacySourcesFromOptions.
  // sourceIds rather than a regex: exact $source strings only, matching how
  // the config UI's dropdown now works -- no free-text pattern field any
  // more (see compileDeviceMatch). AvNav ships with an empty list because
  // its actual $source has a random per-install suffix (there is no fixed
  // id to bundle as a default); pick it from the dropdown once it's
  // connected. Orca/Axiom's ids are kept in sync by hand with
  // signalk-st4000-control's DEFAULT_ROUTE_SOURCE_MATCH.
  //
  // Keyed by name, not array position: legacySourcesFromOptions/
  // legacyPreviewSources read these back out by name (DEFAULT_SOURCES_BY_NAME.orca,
  // not DEFAULT_SOURCES[0]) specifically so reordering/inserting a future
  // built-in default can never silently repoint a migration's fallback at
  // the wrong device. DEFAULT_SOURCES itself (the plain array, in display
  // order) is derived from this once, below.
  const DEFAULT_SOURCES_BY_NAME = {
    orca: { label: 'Orca', type: 'device', sourceIds: ['N2kBus.15'], allowCalculatedXte: false },
    axiom: { label: 'Axiom', type: 'device', sourceIds: ['N2kBus.3', 'signalk-axiom-nav-bridge'] },
    avnav: { label: 'AvNav', type: 'device', sourceIds: [] }
  }
  const DEFAULT_SOURCES = [DEFAULT_SOURCES_BY_NAME.orca, DEFAULT_SOURCES_BY_NAME.axiom, DEFAULT_SOURCES_BY_NAME.avnav]

  plugin.schema = function () {
    const knownSourceIds = collectKnownSourceIds(true)
    const knownSourceLabels = knownSourceIds.map(id => friendlySourceLabel(id))
    return {
      type: 'object',
      properties: {
        updateIntervalMs: {
          type: 'number',
          title: 'Update interval in milliseconds',
          default: 1000,
          minimum: 250,
          maximum: 10000
        },
        maxAgeSeconds: {
          type: 'number',
          title: 'Maximum age for a source to count as "available" (seconds)',
          default: 10,
          minimum: 1,
          maximum: 120
        },
        sources: {
          type: 'array',
          title: 'Course/route sources',
          description: 'One entry per device (or the Signal K v2 Course API) that can supply a route -- each becomes its own card on the dashboard and its own selectable option. Add one with "+". Pick one or more "Device ID(s)" from the dropdown (built from devices currently seen reporting route data, N2K or NMEA0183) -- no need to know or type a $source string. At most one "Manual (Signal K v2 Course API)" entry has any effect; also requires "courseApi": { "apiOnly": true } in the server\'s own settings.json (not this plugin\'s config, and not something this plugin can set for you) -- the dashboard shows whether that precondition is currently met.',
          items: {
            type: 'object',
            required: ['label', 'type'],
            properties: {
              label: { type: 'string', title: 'Display name' },
              type: {
                type: 'string',
                title: 'Type',
                enum: ['device', 'courseapi'],
                enumNames: ['Device ($source match)', 'Manual (Signal K v2 Course API)'],
                default: 'device'
              },
              sourceIds: {
                type: 'array',
                title: 'Device ID(s) -- only used when Type = Device',
                items: knownSourceIds.length
                  ? { type: 'string', enum: knownSourceIds, enumNames: knownSourceLabels }
                  : { type: 'string' },
                uniqueItems: true
              },
              allowCalculatedXte: {
                type: 'boolean',
                title: 'Compute our own cross track error when this device doesn\'t report one -- only used when Type = Device',
                description: 'Turn off only if this device\'s own reported XTE (when present) is always trustworthy enough that a calculated fallback would just be redundant/less accurate.',
                default: true
              }
            }
          },
          default: schemaDefaultSources()
        }
      }
    }
  }

  let timer = null
  let activeOptions = null
  // 'none' rather than a device id: this is only ever read (GET /select)
  // before plugin.start() has run for the first time and replaced it with
  // a real, config-validated selection -- 'none' is always a safe, valid
  // value regardless of what's configured, unlike a hardcoded device id
  // that might not even exist in a given install's "sources" list.
  let controlState = { selected: 'none', updatedAt: 0 }
  let courseRoutePublished = false

  plugin.registerWithRouter = function (router) {
    router.get('/select', (req, res) => {
      res.json(currentSelectionReport())
    })

    router.post('/select', (req, res) => {
      const body = req.body || {}
      const opts = activeOptions || normalizeOptions({})
      const valid = [...validSourceIds(opts), 'none']
      if (!valid.includes(body.source)) {
        res.status(400).json({ error: `source must be one of ${valid.join(', ')}` })
        return
      }
      saveControlState({ selected: body.source, updatedAt: Date.now() })
      res.json(currentSelectionReport())
    })
  }

  function currentSelectionReport () {
    return { selected: controlState.selected, updatedAt: controlState.updatedAt }
  }

  plugin.start = function (options) {
    plugin.stop()
    const opts = normalizeOptions(options)
    activeOptions = opts
    controlState = loadControlState(opts)
    // Fails safe across restarts: we don't actually know whether
    // navigation.course.previousPoint/nextPoint in the running server still
    // holds a route this same plugin published before a restart (config
    // save, server restart, ...). Defaulting this to true means the very
    // first publish() this run always re-evaluates and, if the selected
    // source has no fresh data right now, actually emits the void instead
    // of silently doing nothing because "as far as this process instance
    // remembers, there was nothing to clear".
    courseRoutePublished = true
    timer = setInterval(() => publish(opts), opts.updateIntervalMs)
    publish(opts)
    const labels = opts.sourceOrder.map(id => opts.sourceDefs[id].label)
    app.setPluginStatus(`Watching ${labels.join(' / ')} route source${labels.length === 1 ? '' : 's'}`)
  }

  plugin.stop = function () {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    cachedApiSourceData = null
    activeOptions = null
    app.setPluginStatus('Stopped')
  }

  function controlStateFilePath () {
    if (typeof app.getDataDirPath !== 'function') {
      return null
    }
    return path.join(app.getDataDirPath(), 'control-state.json')
  }

  // One-time cutover: if signalk-course-sources has never run before (no
  // control-state.json of its own yet), seed the initial selection from
  // signalk-st4000-control's existing routeSource so the AP feed doesn't
  // silently change what it's steering from the moment this plugin starts
  // owning navigation.course.*. Only used once; after that this plugin's
  // own file is authoritative and st4000-control's routeSource (if still
  // present from before its own reduction) is ignored.
  function migrateFromSt4000Control (opts) {
    const ownDir = typeof app.getDataDirPath === 'function' ? app.getDataDirPath() : null
    if (!ownDir) {
      return sanitizeState({}, opts)
    }
    try {
      const legacyPath = path.join(path.dirname(ownDir), 'signalk-st4000-control', 'control-state.json')
      const raw = JSON.parse(fs.readFileSync(legacyPath, 'utf8'))
      if (raw && typeof raw.routeSource === 'string') {
        // Deliberately NOT sanitizeState(): that function's "a real prior
        // selection that no longer resolves falls back to 'none'" rule
        // exists to stop THIS plugin's own persisted history from ever
        // being silently reassigned to a different device (see its own
        // comment). A one-time hint from a DIFFERENT plugin's config is a
        // different situation -- there is no "this plugin was steering
        // from X" fact to protect, only a best-effort continuity guess --
        // so if that guess doesn't resolve under this plugin's own current
        // config, treat it the same as a genuinely fresh install (default
        // to the first configured source) rather than voiding the route
        // on the very first start.
        const validIds = [...validSourceIds(opts), 'none']
        const selected = validIds.includes(raw.routeSource) ? raw.routeSource : (opts.sourceOrder[0] || 'none')
        return { selected, updatedAt: Date.now() }
      }
    } catch (err) {
      // No legacy file (fresh install), or unreadable -- fall through to default.
    }
    return sanitizeState({}, opts)
  }

  function loadControlState (opts) {
    const filePath = controlStateFilePath()
    if (filePath) {
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
        return sanitizeState(raw, opts)
      } catch (err) {
        // No own state file yet -- fall through to one-time migration below.
      }
    }
    const initial = migrateFromSt4000Control(opts)
    saveControlStateToDisk(initial)
    return initial
  }

  // Which source ids POST /select (and a persisted/migrated selection) may
  // currently resolve to -- whatever the current config's "sources" array
  // actually produced (see buildSourceDefs), so removing/adding an entry
  // there also makes a now-invalid persisted selection fall back to the
  // first configured source (sanitizeState below), rather than silently
  // keeping a since-removed source selected.
  function validSourceIds (opts) {
    return opts.sourceOrder
  }

  // Two different situations both end up here, and they must NOT fall back
  // the same way: (1) no real prior selection exists at all (a genuinely
  // fresh install, an unreadable/corrupt state file, no legacy file to
  // migrate) -- picking sourceOrder[0] as an arbitrary starting point is
  // fine, nothing was ever actually steering from anything. (2) a real
  // prior selection exists but no longer resolves under the current config
  // (its device/entry was renamed or removed) -- falling back to a
  // DIFFERENT live source here would be exactly the silent-switch-to-a-
  // different-source behavior this plugin's whole safety model promises
  // never happens (see publishSelectedRoute's own comment). That case must
  // fall back to 'none' instead, voiding the route the same way a selected
  // source going stale does, not quietly reassigning control to whichever
  // source happens to be first in the list.
  function sanitizeState (input, opts) {
    const safeOpts = opts || { sourceOrder: ['orca'] }
    const validIds = [...validSourceIds(safeOpts), 'none']
    const hadRealSelection = !!(input && typeof input.selected === 'string' && input.selected)
    const selected = input && validIds.includes(input.selected)
      ? input.selected
      : (hadRealSelection ? 'none' : (safeOpts.sourceOrder[0] || 'none'))
    const updatedAt = Number(input && input.updatedAt)
    return { selected, updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now() }
  }

  function saveControlStateToDisk (state) {
    const filePath = controlStateFilePath()
    if (!filePath) {
      return
    }
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, JSON.stringify(state))
    } catch (err) {
      app.error(`Failed to persist course-sources selection: ${err.message}`)
    }
  }

  function saveControlState (next) {
    controlState = next
    saveControlStateToDisk(next)
  }

  function normalizeOptions (options) {
    const raw = options || {}
    const sourcesInput = Array.isArray(raw.sources) ? raw.sources : (legacySourcesFromOptions(raw) || DEFAULT_SOURCES)
    const { defs, order } = buildSourceDefs(sourcesInput)

    return {
      updateIntervalMs: clamp(Number(raw.updateIntervalMs), 250, 10000, 1000),
      maxAgeSeconds: clamp(Number(raw.maxAgeSeconds), 1, 120, 10),
      sourceDefs: defs,
      sourceOrder: order
    }
  }

  // A pre-0.6.0 saved config has no "sources" array at all -- just the old
  // fixed routeSource*Match fields plus the enableManualApiSource toggle.
  // Self-terminating, unlike migrateFromSt4000Control: once the config is
  // ever saved through the new schema (even with an empty list), formData
  // always has its own "sources" key from then on and this branch never
  // fires again for that install -- no separate "already migrated" flag to
  // track on disk.
  function hasLegacyFields (opts) {
    return !!(opts && (
      typeof opts.routeSourceOrcaMatch === 'string' ||
      typeof opts.routeSourceAxiomMatch === 'string' ||
      typeof opts.routeSourceAvnavMatch === 'string' ||
      typeof opts.enableManualApiSource === 'boolean'
    ))
  }

  // Used for the actual RUNTIME config (normalizeOptions -> buildSourceDefs,
  // every plugin.start()) -- must never depend on which devices happen to
  // already be connected at the exact instant it runs. A real Signal K
  // restart is exactly when this migration is most likely to fire, and
  // exactly when a websocket client like AvNav may not have reconnected
  // yet -- a one-time snapshot taken right then could easily capture
  // "nothing" and silently drop the source. So a genuine (non-literal)
  // pattern keeps matching via that same original pattern indefinitely,
  // via the internal-only legacyMatchPattern field below -- not a snapshot
  // at all, just carrying the old mechanism forward unchanged until a
  // human saves a real sourceIds pick through the config UI, at which
  // point opts.sources exists and this whole function stops being called.
  function legacySourcesFromOptions (opts) {
    if (!hasLegacyFields(opts)) {
      return null
    }
    const list = [
      legacyDeviceEntry(DEFAULT_SOURCES_BY_NAME.orca.label, opts.routeSourceOrcaMatch, DEFAULT_SOURCES_BY_NAME.orca.sourceIds, { allowCalculatedXte: DEFAULT_SOURCES_BY_NAME.orca.allowCalculatedXte }),
      legacyDeviceEntry(DEFAULT_SOURCES_BY_NAME.axiom.label, opts.routeSourceAxiomMatch, DEFAULT_SOURCES_BY_NAME.axiom.sourceIds),
      legacyDeviceEntry(DEFAULT_SOURCES_BY_NAME.avnav.label, opts.routeSourceAvnavMatch, DEFAULT_SOURCES_BY_NAME.avnav.sourceIds)
    ]
    if (opts.enableManualApiSource === true) {
      list.push({ label: 'Manual (API)', type: 'courseapi' })
    }
    return list
  }

  function legacyDeviceEntry (label, pattern, fallbackIds, extra) {
    const base = Object.assign({ label, type: 'device' }, extra)
    const text = typeof pattern === 'string' ? pattern.trim() : ''
    if (!text) {
      return Object.assign(base, { sourceIds: fallbackIds })
    }
    const literals = literalsFromAnchoredAlternation(text)
    if (literals) {
      return Object.assign(base, { sourceIds: literals })
    }
    try {
      return Object.assign(base, { sourceIds: [], legacyMatchPattern: new RegExp(text) })
    } catch (err) {
      return Object.assign(base, { sourceIds: fallbackIds })
    }
  }

  // Preview-only equivalent of legacyDeviceEntry, used solely to pre-fill
  // the config UI's "sources" array (schemaDefaultSources) -- safe to
  // snapshot live here because plugin.schema() is only ever called when a
  // human actually opens the admin config page, well after boot, not at
  // the exact instant of a server restart. Never used for the actual
  // running config -- see legacySourcesFromOptions/legacyDeviceEntry for
  // why that path can't take this shortcut.
  function legacyPreviewSources (opts) {
    const list = [
      { label: DEFAULT_SOURCES_BY_NAME.orca.label, type: 'device', sourceIds: sourceIdsFromLegacyPattern(opts.routeSourceOrcaMatch, DEFAULT_SOURCES_BY_NAME.orca.sourceIds), allowCalculatedXte: DEFAULT_SOURCES_BY_NAME.orca.allowCalculatedXte },
      { label: DEFAULT_SOURCES_BY_NAME.axiom.label, type: 'device', sourceIds: sourceIdsFromLegacyPattern(opts.routeSourceAxiomMatch, DEFAULT_SOURCES_BY_NAME.axiom.sourceIds) },
      { label: DEFAULT_SOURCES_BY_NAME.avnav.label, type: 'device', sourceIds: sourceIdsFromLegacyPattern(opts.routeSourceAvnavMatch, DEFAULT_SOURCES_BY_NAME.avnav.sourceIds) }
    ]
    if (opts.enableManualApiSource === true) {
      list.push({ label: 'Manual (API)', type: 'courseapi' })
    }
    return list
  }

  // A pre-0.6.0 regex has to become a plain sourceIds list for the preview
  // above, since there is no free-text pattern field any more (see
  // compileDeviceMatch). Two tiers, in order: (1) if the pattern is
  // literally just one exact id or an anchored "(a|b|c)" alternation of
  // exact ids -- true for Orca/Axiom's own defaults -- unpack it
  // losslessly, permanent and correct even offline; (2) otherwise (true
  // for AvNav's own default, "^avnav-", a genuine prefix match with no
  // fixed id at all -- its actual $source has a random per-install
  // suffix) fall back to a live snapshot of whatever currently-connected
  // device ids happen to match it right now, purely as a suggested
  // default the human still has to actually confirm/save.
  function sourceIdsFromLegacyPattern (pattern, fallbackIds) {
    if (typeof pattern !== 'string' || !pattern.trim()) {
      return fallbackIds
    }
    const literals = literalsFromAnchoredAlternation(pattern.trim())
    if (literals) {
      return literals
    }
    try {
      const regex = new RegExp(pattern.trim())
      return collectKnownSourceIds().filter(id => regex.test(id))
    } catch (err) {
      return fallbackIds
    }
  }

  // Recognises exactly `^literal$` or `^(literal1|literal2|...)$` (each
  // literal possibly backslash-escaped, e.g. "N2kBus\\.15") -- the only
  // shapes this plugin's own defaults and this project's actual custom
  // overrides ever used. Anything else (a real prefix/suffix/character-
  // class pattern) returns null, handled by the live-snapshot fallback
  // above instead.
  function literalsFromAnchoredAlternation (pattern) {
    const grouped = /^\^\(([^)^$]+)\)\$$/.exec(pattern)
    const single = grouped ? null : /^\^([^$|()^]+)\$$/.exec(pattern)
    const body = grouped ? grouped[1] : (single ? single[1] : null)
    if (body === null) {
      return null
    }
    return body.split('|').map(literal => literal.replace(/\\(.)/g, '$1'))
  }

  // Turns the schema's raw "sources" array (or DEFAULT_SOURCES, or a
  // legacy-migrated equivalent) into { defs, order } -- defs keyed by a
  // stable internal id, order the display/iteration order. A device
  // entry's id is auto-derived from its label (slugify) so the config UI
  // never needs a separate "internal id" field of its own; a
  // "courseapi"-type entry always gets the fixed API_SOURCE_ID instead,
  // since there is only ever one Course API to read from regardless of what
  // label a human gives it (see API_SOURCE_ID's own comment). An entry that
  // ends up unusable (empty label, or a device with no sourceIds at all)
  // is skipped rather than crashing or silently reviving some other
  // entry's ids; if every entry turns out unusable, falls back to
  // DEFAULT_SOURCES entirely rather than leaving nothing selectable at
  // all.
  function buildSourceDefs (rawList) {
    const list = Array.isArray(rawList) && rawList.length ? rawList : DEFAULT_SOURCES
    const usedIds = new Set(RESERVED_SOURCE_IDS)
    const defs = {}
    const order = []
    let sawCourseApi = false
    const deviceEntries = [] // built in display/array order

    for (const raw of list) {
      if (!raw || typeof raw.label !== 'string' || !raw.label.trim()) {
        continue
      }
      const label = raw.label.trim()

      if (raw.type === 'courseapi') {
        if (sawCourseApi) {
          continue // only the first Manual (API)-type entry has any effect
        }
        sawCourseApi = true
        defs[API_SOURCE_ID] = { label, type: 'courseapi' }
        order.push(API_SOURCE_ID)
        continue
      }

      const match = compileDeviceMatch(raw)
      if (!match) {
        continue
      }
      deviceEntries.push({
        label,
        match,
        allowCalculatedXte: raw.allowCalculatedXte,
        sourceIds: Array.isArray(raw.sourceIds) ? raw.sourceIds : []
      })
    }

    // Ids are assigned by each entry's own content (label + its sourceIds),
    // never by array position -- a separate pass, sorted by that content,
    // decides who gets the bare slug vs. a "-2"/"-3" suffix when two
    // entries share a label. Otherwise, reordering the config array alone
    // (e.g. dragging two same-labeled entries around in the admin UI,
    // without touching either one's own sourceIds) could silently repoint
    // an already-persisted selection at a different physical device.
    const byContent = deviceEntries.slice().sort((a, b) => {
      const keyOf = (entry) => `${entry.label} ${entry.sourceIds.slice().sort().join(',')}`
      const ka = keyOf(a)
      const kb = keyOf(b)
      return ka < kb ? -1 : ka > kb ? 1 : 0
    })
    for (const entry of byContent) {
      entry.id = slugify(entry.label, usedIds)
    }

    for (const entry of deviceEntries) {
      defs[entry.id] = {
        label: entry.label,
        type: 'device',
        coursePaths: COURSE_PATH_ROOTS,
        allowCalculatedXte: entry.allowCalculatedXte !== false,
        match: entry.match
      }
      order.push(entry.id)
    }

    if (order.length === 0) {
      return buildSourceDefs(DEFAULT_SOURCES)
    }
    return { defs, order }
  }

  // No free-text pattern field in the config UI any more -- deliberately:
  // a human should never need to know or type a $source string, only pick
  // from a dropdown of devices the server already recognises (see
  // collectKnownSourceIds/friendlySourceLabel). Internally this still
  // becomes a regex (an exact-match alternation) purely because that's
  // what selectedNode()'s matching already runs against every source --
  // an implementation detail, not something the config UI ever shows. The
  // real cost of dropping the old free-text escape hatch: a device like
  // AvNav, whose $source has a random per-install suffix, can only ever be
  // matched by its current exact id -- if it ever reconnects with a new
  // one, the fix is picking the new id from the (by then updated) dropdown
  // again, not something this plugin can do for you automatically any more.
  function compileDeviceMatch (raw) {
    // legacySourcesFromOptions/legacyDeviceEntry's own internal-only
    // escape hatch for a pre-0.6.0 pattern that wasn't a fixed literal
    // (AvNav's own prefix match) -- never present on anything the config
    // UI itself can produce, see legacyDeviceEntry's own comment for why.
    if (raw.legacyMatchPattern instanceof RegExp) {
      return raw.legacyMatchPattern
    }
    const ids = Array.isArray(raw.sourceIds) ? raw.sourceIds.filter(id => typeof id === 'string' && id.trim()) : []
    if (!ids.length) {
      return null
    }
    return new RegExp(`^(${ids.map(escapeRegExp).join('|')})$`)
  }

  function escapeRegExp (text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  // Auto-derives a stable path/selection-value id from a human-chosen
  // display label (e.g. "Axiom Nav" -> "axiom-nav") so the config UI never
  // needs a separate "internal id" field -- collisions (including with the
  // reserved "none"/"api" ids, seeded into usedIds by the caller) get a
  // "-2", "-3", ... suffix.
  function slugify (label, usedIds) {
    let base = String(label).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    if (!base) {
      base = 'source'
    }
    let id = base
    let n = 2
    while (usedIds.has(id)) {
      id = `${base}-${n}`
      n += 1
    }
    usedIds.add(id)
    return id
  }

  // The same specific leaf fields getSourceData() itself already reads per
  // coursePath (see its own xteNode/nextPosNode/previousPosNode) -- reusing
  // exactly those, rather than a generic walk of everything under a
  // coursePath root, keeps this to fields that actually mean "this device
  // is contributing route data", not some unrelated field that happens to
  // share the same $source.
  const COURSE_LEAF_SUFFIXES = ['.crossTrackError', '.nextPoint.position', '.previousPoint.position']

  // Every $source value currently seen on any of those leaf fields -- the
  // config UI's "pick a device" dropdown, so a human never has to type a
  // $source string (let alone a regex) by hand for the common case.
  // Deliberately a live read (plugin.schema() is a function, called fresh
  // whenever the admin config page is opened, not just once at plugin
  // load) rather than a fixed list -- see getPluginResponseInfo in
  // signalk-server's own interfaces/plugins.js.
  // includeConfigured=true (only plugin.schema()'s own dropdown needs this)
  // also unions in every sourceIds value from the currently-saved config --
  // otherwise a device that's already picked and working, but happens to
  // be powered off/disconnected at the exact moment the admin page is
  // opened, would vanish from its own field's option list, which could
  // silently drop it on the next save depending on how the admin UI's
  // array widget reconciles formData against a shrunk enum.
  function collectKnownSourceIds (includeConfigured) {
    const ids = new Set()
    for (const root of COURSE_PATH_ROOTS) {
      for (const suffix of COURSE_LEAF_SUFFIXES) {
        collectSourceIdsFromNode(typeof app.getSelfPath === 'function' ? app.getSelfPath(`${root}${suffix}`) : undefined, ids)
      }
    }
    ids.delete('courseApi') // that's the "courseapi" source type, not a pickable device id
    ids.delete(plugin.id) // this plugin's own republished route, tagged with its own $source -- picking it as a "device" would make it feed on its own output
    if (includeConfigured) {
      for (const id of configuredSourceIds()) {
        ids.add(id)
      }
    }
    return Array.from(ids).sort()
  }

  function configuredSourceIds () {
    try {
      const saved = typeof app.readPluginOptions === 'function' ? app.readPluginOptions() : null
      const sources = saved && saved.configuration && Array.isArray(saved.configuration.sources) ? saved.configuration.sources : []
      const ids = []
      for (const source of sources) {
        if (Array.isArray(source && source.sourceIds)) {
          for (const id of source.sourceIds) {
            if (typeof id === 'string' && id.trim()) {
              ids.push(id)
            }
          }
        }
      }
      return ids
    } catch (err) {
      return []
    }
  }

  function collectSourceIdsFromNode (node, ids) {
    if (!node || typeof node !== 'object') {
      return
    }
    if (typeof node.$source === 'string') {
      ids.add(node.$source)
    }
    if (node.values && typeof node.values === 'object') {
      for (const key of Object.keys(node.values)) {
        ids.add(key)
      }
    }
  }

  // Best-effort pre-fill for the config UI's "sources" array on first open
  // after an upgrade: shows the equivalent of whatever's actually saved
  // right now (new-style "sources" array, old-style fixed fields, or
  // nothing at all yet) instead of always resetting to DEFAULT_SOURCES.
  // Never throws -- plugin.schema() has no safe way to surface an error
  // besides signalk-server replacing the whole config form with a generic
  // "check the server log" placeholder (see getPluginResponseInfo), which
  // would be a worse outcome than just falling back to the plain defaults.
  function schemaDefaultSources () {
    try {
      const saved = typeof app.readPluginOptions === 'function' ? app.readPluginOptions() : null
      const savedConfig = saved && saved.configuration
      if (savedConfig && Array.isArray(savedConfig.sources) && sourcesHaveAnyUsableEntry(savedConfig.sources)) {
        return savedConfig.sources
      }
      if (savedConfig && hasLegacyFields(savedConfig)) {
        return legacyPreviewSources(savedConfig).map(toSchemaSourceShape)
      }
      return DEFAULT_SOURCES.map(toSchemaSourceShape)
    } catch (err) {
      return DEFAULT_SOURCES.map(toSchemaSourceShape)
    }
  }

  // Mirrors buildSourceDefs's own "an empty array, or one full of entries
  // that would all be skipped, falls back to DEFAULT_SOURCES" rule -- so
  // the config UI's preview never shows an empty/broken list while the
  // plugin is actually still running on the built-in defaults underneath.
  function sourcesHaveAnyUsableEntry (list) {
    let sawCourseApi = false
    for (const raw of list) {
      if (!raw || typeof raw.label !== 'string' || !raw.label.trim()) {
        continue
      }
      if (raw.type === 'courseapi') {
        if (sawCourseApi) {
          continue
        }
        sawCourseApi = true
        return true
      }
      if (compileDeviceMatch(raw)) {
        return true
      }
    }
    return false
  }

  function toSchemaSourceShape (source) {
    const shape = {
      label: source.label,
      type: source.type,
      sourceIds: source.type === 'device' && Array.isArray(source.sourceIds) ? source.sourceIds : []
    }
    if (source.type === 'device') {
      // Must round-trip explicitly: buildSourceDefs defaults a *missing*
      // allowCalculatedXte to true, so if this preview silently dropped
      // Orca's own allowCalculatedXte:false, saving the config form even
      // without touching Orca's entry would flip it back on -- exactly
      // the bug this field exists to prevent (see plugin.schema()'s own
      // allowCalculatedXte property and buildSourceDefs).
      shape.allowCalculatedXte = source.allowCalculatedXte !== false
    }
    return shape
  }

  // Standard NMEA0183 talker ids (IEC 61162-1) relevant to nav/route data --
  // a fixed, protocol-level standard (not manufacturer-specific), safe to
  // hard-code. Signal K itself resolves N2K's own manufacturer/model
  // strings (see friendlySourceLabel), but has no equivalent table for
  // NMEA0183's much older two-letter talker scheme, so this plugin carries
  // a small one purely to make dropdown entries like "...II" readable.
  const NMEA0183_TALKER_IDS = {
    AG: 'Autopilot (General)',
    AP: 'Autopilot (Magnetic)',
    CD: 'DSC',
    EC: 'ECDIS',
    EP: 'EPIRB',
    GA: 'Galileo',
    GB: 'BeiDou',
    GL: 'GLONASS',
    GN: 'GNSS (combined)',
    GP: 'GPS',
    HC: 'Compass (Magnetic)',
    HE: 'Gyro (North Seeking)',
    HN: 'Gyro (Non North Seeking)',
    II: 'Integrated Instrumentation',
    IN: 'Integrated Navigation',
    LC: 'Loran C',
    RA: 'Radar/ARPA',
    SD: 'Depth Sounder',
    SN: 'Positioning System',
    TI: 'Turn Rate Indicator',
    VD: 'Speed Log (Doppler)',
    VM: 'Speed Log (Water, Magnetic)',
    VW: 'Speed Log (Water, Mechanical)',
    WI: 'Weather Instruments',
    YX: 'Transducer'
  }

  // A human-friendly label for a $source id, for the config UI's dropdown
  // only -- the stored/matched value is always the plain id itself. For an
  // N2K device (id shaped "<providerId>.<numeric bus address>"), looks up
  // the same manufacturer/model info Signal K's own /sources API already
  // resolves from the PGN 60928/126996 product info; for NMEA0183 (id
  // shaped "<providerId>.<two-letter talker id>"), looks the talker id up
  // in the fixed table above. Anything else (AvNav's own uuid-suffixed
  // ids, or product info Signal K hasn't seen yet) just shows the plain id
  // -- never fabricates a label from nothing.
  function friendlySourceLabel (id) {
    const dot = id.lastIndexOf('.')
    if (dot === -1) {
      return id
    }
    const providerId = id.slice(0, dot)
    const suffix = id.slice(dot + 1)

    if (/^\d+$/.test(suffix)) {
      const n2k = readN2kProductInfo(providerId, suffix)
      if (n2k) {
        const model = typeof n2k.modelId === 'string' && n2k.modelId.trim() ? n2k.modelId.trim() : null
        const maker = typeof n2k.manufacturerCode === 'string' && n2k.manufacturerCode.trim() ? n2k.manufacturerCode.trim() : null
        if (model && maker) return `${id} (${model}) [${maker}]`
        if (model) return `${id} (${model})`
        if (maker) return `${id} [${maker}]`
      }
      return id
    }

    const talker = NMEA0183_TALKER_IDS[suffix.toUpperCase()]
    return talker ? `${id} (${talker})` : id
  }

  function readN2kProductInfo (providerId, srcAddress) {
    try {
      if (typeof app.getPath !== 'function') {
        return null
      }
      const sources = app.getPath('/sources')
      const entry = sources && sources[providerId] && sources[providerId][srcAddress]
      return (entry && entry.n2k) || null
    } catch (err) {
      return null
    }
  }

  function publish (opts) {
    const position = getFreshPosition(app.getSelfPath('navigation.position'), opts.maxAgeSeconds)
    const variation = getFreshNumber(app.getSelfPath('navigation.magneticVariation'), opts.maxAgeSeconds)
    const modeNode = app.getSelfPath('navigation.autopilot.st4000Control.xte.mode')

    // app.getCourse() is async; the rest of this plugin (including every
    // other source) is synchronous end-to-end, and turning publish() itself
    // async would mean plugin.start()'s first publish() no longer finishes
    // before start() returns -- a real behavioral change, not just a test
    // inconvenience. Instead, kick off a background refresh every cycle and
    // read whatever the previous cycle's refresh already resolved --
    // getCourse() only ever changes via an explicit human/API action, so
    // being one publish cycle (a second, by default) behind has no
    // meaningful cost here, unlike a genuinely time-sensitive live feed.
    const apiSource = opts.sourceDefs[API_SOURCE_ID]
    if (apiSource) {
      refreshApiSourceData(position, variation, apiSource.label)
    } else {
      cachedApiSourceData = null
    }

    const sourceData = {}
    for (const id of opts.sourceOrder) {
      sourceData[id] = opts.sourceDefs[id].type === 'courseapi'
        ? cachedApiSourceData
        : getSourceData(id, opts, position, variation)
    }

    const values = [
      { path: 'navigation.courseSources.active', value: controlState.selected },
      {
        path: 'navigation.courseSources.activeLabel',
        value: controlState.selected === 'none' ? 'None' : (opts.sourceDefs[controlState.selected] || {}).label || controlState.selected
      },
      {
        path: 'navigation.courseSources.mode',
        value: (modeNode && typeof modeNode.value === 'string') ? modeNode.value : null
      }
    ]
    const meta = [
      {
        path: 'navigation.courseSources.active',
        value: { description: 'Which of the known route sources is currently selected as the one republished to navigation.course.*. Persisted across restarts. Never switches itself -- only a human pick (via this plugin\'s webapp, or PUT .../select) changes it. A raw key (e.g. "avnav") -- consumers wanting a display string should use .activeLabel instead of maintaining their own translation table, so adding a source here never requires a matching change downstream.' }
      },
      {
        path: 'navigation.courseSources.activeLabel',
        value: { description: 'Human-readable form of .active (this source\'s configured display name, e.g. "AvNav"), or "None" when nothing is selected. This is the one downstream consumers should display -- keeps them from needing their own copy of the source list.' }
      },
      {
        path: 'navigation.courseSources.mode',
        value: { description: 'signalk-st4000-control\'s current control mode (route/magnetic/gps). The selected course source only drives the autopilot while this is "route".' }
      }
    ]

    let availableCount = 0
    for (const id of opts.sourceOrder) {
      const data = sourceData[id]
      if (data && data.available) availableCount += 1
      pushSourceValues(id, data, values, meta, opts)
    }

    app.handleMessage(plugin.id, {
      updates: [
        {
          timestamp: new Date().toISOString(),
          values,
          meta
        }
      ]
    })

    publishSelectedRoute(sourceData[controlState.selected])

    const apiOnlyWarning = apiSource && !isServerApiOnlyEnabled()
      ? ' -- WARNING: courseApi.apiOnly is not set in settings.json, Manual (API) will misbehave'
      : ''
    app.setPluginStatus(`${availableCount}/${opts.sourceOrder.length} sources live; selected: ${controlState.selected}${apiOnlyWarning}`)
  }

  // The single writer of navigation.course.previousPoint/nextPoint (see
  // priorities.json). Only ever uses a source's FRESH (available===true)
  // reading -- getSourceData()'s stale/last-known fallback exists purely
  // for the dashboard's display, never for what actually steers the boat.
  // On "none", or when the selected source has no fresh data, the route is
  // voided once (not selection -- just the published route) so downstream
  // consumers (st4000-control, Freeboard-SK, ...) don't keep steering
  // toward a stale point; it is not republished on every tick, so it
  // doesn't block anything else from taking over these paths later.
  function publishSelectedRoute (data) {
    if (controlState.selected === 'none' || !data || !data.available || !data.previousPosition || !data.nextPosition) {
      clearCourseRouteOnce()
      return
    }

    courseRoutePublished = true
    app.handleMessage(plugin.id, {
      updates: [
        {
          timestamp: new Date().toISOString(),
          values: [
            {
              path: 'navigation.course.previousPoint',
              value: {
                position: data.previousPosition,
                type: data.previousPositionIsVesselStart ? 'VesselPosition' : 'Location',
                name: data.previousPointName
              }
            },
            {
              path: 'navigation.course.nextPoint',
              value: { position: data.nextPosition, type: 'Location', name: data.nextPointName }
            }
          ]
        }
      ]
    })
  }

  function clearCourseRouteOnce () {
    if (!courseRoutePublished) {
      return
    }
    courseRoutePublished = false
    app.handleMessage(plugin.id, {
      updates: [
        {
          timestamp: new Date().toISOString(),
          values: [
            { path: 'navigation.course.previousPoint', value: null },
            { path: 'navigation.course.nextPoint', value: null }
          ]
        }
      ]
    })
  }

  function pushSourceValues (id, data, values, meta, opts) {
    const base = `navigation.courseSources.${id}`
    const label = opts.sourceDefs[id].label

    // The webapp has no fixed id-to-label table of its own any more (the
    // "sources" list is entirely config-driven, arbitrary in number) -- it
    // discovers which sources exist and what to call them purely from this
    // tree's own keys/.label values, so this has to be published
    // unconditionally, same as serverApiOnlyOk below.
    values.push({ path: `${base}.label`, value: label })
    meta.push({ path: `${base}.label`, value: { description: 'This source\'s configured display name (the "sources" config array\'s own label field). The dashboard uses this, not a hardcoded id-to-name table, so a newly added/renamed source always shows correctly without a webapp update.' } })

    // Shown regardless of whether there's currently a destination, so the
    // dashboard can always explain *why* Manual (API) might be unavailable
    // -- missing the required server-level setting, or genuinely just no
    // destination set right now -- rather than a single undifferentiated
    // "unavailable" shared with the device sources. Whether this source
    // exists at all is now just "is there a sources[] entry for it" -- see
    // buildSourceDefs -- so there is no separate "enabled" flag to publish
    // any more.
    if (opts.sourceDefs[id].type === 'courseapi') {
      values.push({ path: `${base}.serverApiOnlyOk`, value: isServerApiOnlyEnabled() })
      meta.push({ path: `${base}.serverApiOnlyOk`, value: { description: 'Whether the Signal K server itself has "courseApi": { "apiOnly": true } set in settings.json -- a precondition for this source that this plugin cannot set for you.' } })
    }

    if (!data) {
      values.push(
        { path: `${base}.available`, value: false },
        { path: `${base}.ageSeconds`, value: null },
        { path: `${base}.routeName`, value: null },
        { path: `${base}.previousPoint`, value: null },
        { path: `${base}.nextPoint`, value: null },
        { path: `${base}.distance`, value: null },
        { path: `${base}.bearingTrue`, value: null },
        { path: `${base}.bearingMagnetic`, value: null },
        { path: `${base}.crossTrackError`, value: null }
      )
      return
    }

    values.push(
      { path: `${base}.available`, value: data.available },
      { path: `${base}.ageSeconds`, value: isFiniteNumber(data.ageSeconds) ? data.ageSeconds : null },
      { path: `${base}.routeName`, value: data.routeName || null },
      {
        path: `${base}.previousPoint`,
        value: data.previousPosition
          ? { position: data.previousPosition, name: data.previousPointName, type: 'Location' }
          : null
      },
      {
        path: `${base}.nextPoint`,
        value: data.nextPosition
          ? { position: data.nextPosition, name: data.nextPointName, type: 'Location' }
          : null
      },
      { path: `${base}.distance`, value: isFiniteNumber(data.distance) ? data.distance : null },
      { path: `${base}.bearingTrue`, value: isFiniteNumber(data.bearingTrue) ? data.bearingTrue : null },
      { path: `${base}.bearingMagnetic`, value: isFiniteNumber(data.bearingMagnetic) ? data.bearingMagnetic : null },
      { path: `${base}.crossTrackError`, value: isFiniteNumber(data.crossTrackError) ? data.crossTrackError : null }
    )

    meta.push(
      { path: `${base}.distance`, value: { description: `Great-circle distance from own position to ${label}'s next waypoint.`, units: 'm' } },
      { path: `${base}.bearingTrue`, value: { description: `Bearing to ${label}'s next waypoint, true.`, units: 'rad' } },
      { path: `${base}.bearingMagnetic`, value: { description: `Bearing to ${label}'s next waypoint, magnetic.`, units: 'rad' } },
      { path: `${base}.crossTrackError`, value: { description: `Cross track error as reported/derivable from ${label}.`, units: 'm' } },
      { path: `${base}.ageSeconds`, value: { description: `Seconds since ${label}'s most recent route data of any kind (waypoint, bearing or XTE), regardless of "available".`, units: 's' } }
    )
  }

  // Mirrors signalk-st4000-control's getRouteData(), but for one specific
  // source rather than "whichever is currently selected", and it always
  // also reports a last-known reading even when that reading is older than
  // maxAgeSeconds (available=false but routeName/nextPoint/ageSeconds still
  // filled in) -- so the dashboard can show "AvNav -- last seen 3 days ago"
  // instead of just going blank.
  function getSourceData (id, opts, position, variation) {
    const sourceConfig = opts.sourceDefs[id]
    const match = sourceConfig.match
    const coursePaths = sourceConfig.coursePaths

    let fresh = null
    let stale = null

    for (const coursePath of coursePaths) {
      const xteNode = selectedNode(app.getSelfPath(`${coursePath}.crossTrackError`), match)
      const nextPosNode = selectedNode(app.getSelfPath(`${coursePath}.nextPoint.position`), match)

      if (!stale && (xteNode || nextPosNode)) {
        stale = { coursePath, xteNode, nextPosNode }
      }
      if (!fresh) {
        const freshXte = xteNode && isFresh(xteNode, opts.maxAgeSeconds) ? xteNode : null
        // A fresh-but-corrupt position (finite, but out of lat/lon range)
        // must not count as "available" -- toLatLon() would already null
        // it out of the returned nextPosition either way, but without this
        // check the source would still be reported available with no
        // usable position at all.
        const freshNextPos = nextPosNode && isFresh(nextPosNode, opts.maxAgeSeconds) && toLatLon(nextPosNode.value) ? nextPosNode : null
        if (freshXte || freshNextPos) {
          fresh = { coursePath, xteNode: freshXte, nextPosNode: freshNextPos }
        }
      }
      if (fresh) break
    }

    const chosen = fresh || stale
    if (!chosen) {
      return null
    }

    const coursePath = chosen.coursePath
    const nextPosition = valueOf(chosen.nextPosNode) ? toLatLon(chosen.nextPosNode.value) : undefined
    const crossTrackError = chosen.xteNode && isFiniteNumber(chosen.xteNode.value) ? chosen.xteNode.value : undefined

    const previousPosNode = selectedNode(app.getSelfPath(`${coursePath}.previousPoint.position`), match)
    let previousPosition = valueOf(previousPosNode) ? toLatLon(previousPosNode.value) : undefined
    let previousPositionIsVesselStart = false
    // Some sources (AvNav in particular) only ever supply a nextPoint, no
    // distinct previousPoint/track-start. Rather than treat the whole route
    // as unavailable, latch "own position the first time we saw this exact
    // nextPoint" as the start -- same behavior signalk-st4000-control used
    // to have internally. Latched per source id so the three sources'
    // latches (all shown side by side on the dashboard) don't clobber each
    // other, and re-latches whenever the destination itself changes.
    if (!previousPosition && position && nextPosition) {
      previousPosition = getLatchedPreviousPosition(id, coursePath, position, nextPosition)
      previousPositionIsVesselStart = true
    }

    const distanceNode = selectedNode(app.getSelfPath(`${coursePath}.nextPoint.distance`), match)
    const distance = firstFinite(
      numberOf(distanceNode),
      position && nextPosition ? geolib.getDistance(position, nextPosition, 0.0001) : undefined
    )

    const bearingTrueNode = selectedNode(app.getSelfPath(`${coursePath}.nextPoint.bearingTrue`), match)
    const bearingTrackTrueNode = selectedNode(app.getSelfPath(`${coursePath}.bearingToDestinationTrue`), match)
    const bearingTrue = firstFinite(
      numberOf(bearingTrueNode),
      numberOf(bearingTrackTrueNode),
      position && nextPosition ? initialBearing(position, nextPosition) : undefined
    )

    const bearingMagneticNode = selectedNode(app.getSelfPath(`${coursePath}.nextPoint.bearingMagnetic`), match)
    const bearingMagnetic = firstFinite(
      numberOf(bearingMagneticNode),
      isFiniteNumber(bearingTrue) && isFiniteNumber(variation) ? normalizeRadians(bearingTrue - variation) : undefined
    )

    const calculatedXte = !isFiniteNumber(crossTrackError) && sourceConfig.allowCalculatedXte
      ? calculateCrossTrackErrorFrom(previousPosition, nextPosition, position)
      : undefined

    const routeNameNode = selectedNode(app.getSelfPath(`${coursePath}.activeRoute.name`), match)
    const nextNameNode = firstNode(
      selectedNode(app.getSelfPath(`${coursePath}.nextPoint.name`), match),
      selectedNode(app.getSelfPath(`${coursePath}.nextPoint.ID`), match)
    )
    const previousNameNode = firstNode(
      selectedNode(app.getSelfPath(`${coursePath}.previousPoint.name`), match),
      selectedNode(app.getSelfPath(`${coursePath}.previousPoint.ID`), match)
    )

    const newestTimestamp = newestOf(
      chosen.nextPosNode, chosen.xteNode, previousPosNode, distanceNode,
      bearingTrueNode, bearingTrackTrueNode, bearingMagneticNode, routeNameNode, nextNameNode, previousNameNode
    )

    return {
      available: !!fresh,
      ageSeconds: newestTimestamp ? (Date.now() - newestTimestamp) / 1000 : undefined,
      routeName: valueOf(routeNameNode) && typeof routeNameNode.value === 'string' && routeNameNode.value
        ? routeNameNode.value
        : sourceConfig.label,
      // Fallback ids must actually vary with the real waypoint -- the ST4000
      // detects a Waypoint Advance purely by the destination id changing in
      // an otherwise valid sentence stream, so a fixed literal here (the
      // original bug) silently breaks that for any source with no name/ID
      // of its own (AvNav's own output is bare lat/lon). Plain sequential
      // integers ("1", "2", "3", ...) rather than a hash: oldest, most
      // conservative waypoint-id shape there is, matching how early Loran-C
      // /GPS units numbered waypoints, not a hash string with case/length
      // pitfalls of its own.
      nextPointName: (valueOf(nextNameNode) && nextNameNode.value) || sequentialWaypointId(nextPosition),
      previousPointName: (valueOf(previousNameNode) && previousNameNode.value) || sequentialWaypointId(previousPosition),
      previousPosition,
      previousPositionIsVesselStart,
      nextPosition,
      distance,
      bearingTrue,
      bearingMagnetic,
      crossTrackError: isFiniteNumber(crossTrackError) ? crossTrackError : calculatedXte
    }
  }

  // The Manual (API) source: reads app.getCourse() directly rather than
  // going through getSourceData()'s coursePaths/$source-match scan -- see
  // API_SOURCE_ID's own comment for why that path can never see this data.
  // No coursePath/$source concept applies here at all: getCourse() is a
  // single snapshot of the core server's own course state, not a per-source
  // tagged delta. previousPoint always comes fully formed from the core
  // (VesselPosition for a plain setDestination() click, a real named route
  // point for activateRoute()) -- no latching of our own needed here, only
  // AvNav-style sources without their own previousPoint need that.
  let cachedApiSourceData = null

  // Read-only precondition check, not something this plugin can set on the
  // human's behalf -- courseApi.apiOnly lives in the server's own
  // settings.json, a different file this plugin has no documented API to
  // write to. app.config.settings is the same live, in-memory settings
  // object other plugins in this project already read (and, for their own
  // priorityOverrides, write) -- reading one more key off it needs nothing
  // new.
  function isServerApiOnlyEnabled () {
    return !!(app.config && app.config.settings && app.config.settings.courseApi && app.config.settings.courseApi.apiOnly === true)
  }

  // Fire-and-forget: refreshes cachedApiSourceData for the *next* publish()
  // cycle. Never awaited by publish() itself -- see its own comment for why
  // (app.getCourse() is the only async call in this whole plugin, and nothing
  // here is time-sensitive enough to justify making every cycle wait on it).
  function refreshApiSourceData (position, variation, label) {
    if (typeof app.getCourse !== 'function') {
      cachedApiSourceData = null
      return
    }
    app.getCourse()
      .then(course => {
        cachedApiSourceData = buildApiSourceData(course, position, variation, label)
      })
      .catch(err => {
        app.error(`Failed to read the Course API's own state for the Manual (API) source: ${err.message}`)
        cachedApiSourceData = null
      })
  }

  function buildApiSourceData (course, position, variation, label) {
    const nextPosition = course && course.nextPoint ? toLatLon(course.nextPoint.position) : undefined
    if (!nextPosition) {
      return null
    }
    const previousPosition = course.previousPoint ? toLatLon(course.previousPoint.position) : undefined
    const previousPositionIsVesselStart = !!(course.previousPoint && course.previousPoint.type === 'VesselPosition')

    const distance = position ? geolib.getDistance(position, nextPosition, 0.0001) : undefined
    const bearingTrue = position ? initialBearing(position, nextPosition) : undefined
    const bearingMagnetic = isFiniteNumber(bearingTrue) && isFiniteNumber(variation)
      ? normalizeRadians(bearingTrue - variation)
      : undefined
    const crossTrackError = calculateCrossTrackErrorFrom(previousPosition, nextPosition, position)
    const ageSeconds = course.startTime ? (Date.now() - Date.parse(course.startTime)) / 1000 : undefined

    return {
      available: true,
      ageSeconds,
      routeName: (course.activeRoute && course.activeRoute.name) || label,
      nextPointName: course.nextPoint.name || sequentialWaypointId(nextPosition),
      previousPointName: (course.previousPoint && course.previousPoint.name) || sequentialWaypointId(previousPosition),
      previousPosition,
      previousPositionIsVesselStart,
      nextPosition,
      distance,
      bearingTrue,
      bearingMagnetic,
      crossTrackError
    }
  }

  const routeStartLatches = {}
  const waypointIdRegistry = []
  let nextWaypointId = 1

  function getLatchedPreviousPosition (id, coursePath, position, nextPosition) {
    if (!position || !nextPosition) {
      return undefined
    }
    const latch = routeStartLatches[id]
    if (!latch || latch.coursePath !== coursePath || !samePosition(latch.nextPosition, nextPosition)) {
      routeStartLatches[id] = { coursePath, nextPosition, previousPosition: position }
      return position
    }
    return latch.previousPosition
  }

  function calculateCrossTrackErrorFrom (previous, next, position) {
    if (!previous || !next || !position || samePosition(previous, next)) {
      return undefined
    }
    const d13 = angularDistance(previous, position)
    const theta13 = initialBearing(previous, position)
    const theta12 = initialBearing(previous, next)
    const crossTrackRadians = Math.asin(Math.sin(d13) * Math.sin(theta13 - theta12))
    return Number.isFinite(crossTrackRadians) ? crossTrackRadians * EARTH_RADIUS_M : undefined
  }

  // Like st4000-control's selectedNode(), but does not filter by age --
  // callers decide freshness themselves. Prefers a matching entry in
  // node.values{} (multi-source merge) and falls back to the node itself if
  // its own $source matches.
  function selectedNode (node, match) {
    if (!node || typeof node !== 'object') {
      return undefined
    }
    let candidate
    if (node.values) {
      for (const [source, valueNode] of Object.entries(node.values)) {
        if (match.test(source) && valueOf(valueNode)) {
          if (!candidate || newerNode(valueNode, candidate)) {
            candidate = valueNode
          }
        }
      }
    }
    if (match.test(node.$source || '') && valueOf(node)) {
      if (!candidate || newerNode(node, candidate)) {
        candidate = node
      }
    }
    return candidate
  }

  function newerNode (a, b) {
    return timestampMs(a) > timestampMs(b)
  }

  function timestampMs (node) {
    const ms = node && node.timestamp ? Date.parse(node.timestamp) : NaN
    return Number.isFinite(ms) ? ms : 0
  }

  function newestOf (...nodes) {
    let newest = 0
    for (const node of nodes) {
      const ms = timestampMs(node)
      if (ms > newest) newest = ms
    }
    return newest || undefined
  }

  function numberOf (node) {
    return node && isFiniteNumber(node.value) ? node.value : undefined
  }

  function valueOf (node) {
    return node && Object.prototype.hasOwnProperty.call(node, 'value') && node.value !== null && node.value !== undefined
      ? node
      : undefined
  }

  function firstNode (...nodes) {
    return nodes.find(node => node !== undefined)
  }

  function isFresh (node, maxAgeSeconds) {
    if (!valueOf(node)) {
      return false
    }
    if (!node.timestamp) {
      return true
    }
    const ageMs = Date.now() - Date.parse(node.timestamp)
    return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= maxAgeSeconds * 1000
  }

  function getFreshNumber (node, maxAgeSeconds) {
    if (!isFresh(node, maxAgeSeconds)) return undefined
    return isFiniteNumber(node.value) ? node.value : undefined
  }

  function getFreshPosition (node, maxAgeSeconds) {
    if (!isFresh(node, maxAgeSeconds)) return undefined
    return toLatLon(node.value)
  }

  // A corrupt-but-finite coordinate (a stray upstream bug, not malformed
  // wire data -- this plugin never touches raw NMEA/N2K itself, only
  // already-parsed Signal K values) would otherwise be accepted as a real
  // waypoint: isFiniteNumber alone lets e.g. latitude: 999 through, which
  // then shows up as "available" on the dashboard and, if this source is
  // ever selected, gets forwarded to navigation.course.nextPoint --
  // signalk-st4000-control's own read of that path does range-check, so it
  // can't actually reach the AP, but this plugin's own dashboard shouldn't
  // show a bogus reading as good in the meantime. Deliberately not
  // geolib's own isValidLatitude/isValidLongitude: those also accept
  // numeric strings and sexagesimal (DMS) notation, more lenient than this
  // check should be -- the point is catching an already-wrong *number* on
  // a Signal K path, not parsing looser input formats.
  function isValidLatitude (value) {
    return isFiniteNumber(value) && value >= -90 && value <= 90
  }

  function isValidLongitude (value) {
    return isFiniteNumber(value) && value >= -180 && value <= 180
  }

  function toLatLon (position) {
    return position && isValidLatitude(position.latitude) && isValidLongitude(position.longitude)
      ? { latitude: position.latitude, longitude: position.longitude }
      : undefined
  }

  function samePosition (a, b) {
    return a && b && a.latitude === b.latitude && a.longitude === b.longitude
  }

  // Plain incrementing integer per distinct waypoint position seen so far,
  // shared across next/previousPoint so a route's points get consistent
  // consecutive numbers (1, 2, 3, ...) as it's traversed. The same position
  // always gets the same id back; a genuinely new position always gets a
  // new, higher one -- never reused, never ambiguous. Kept as a small
  // linear-scan array rather than any smarter structure since one route's
  // worth of waypoints is a handful of entries at most.
  function sequentialWaypointId (position) {
    if (!position) {
      return undefined
    }
    const existing = waypointIdRegistry.find(entry => samePosition(entry.position, position))
    if (existing) {
      return existing.id
    }
    const id = String(nextWaypointId)
    nextWaypointId += 1
    waypointIdRegistry.push({ position, id })
    return id
  }

  // The one piece geolib has no signed equivalent for: getDistanceFromLine()
  // exists but only returns an unsigned distance, and
  // calculateCrossTrackErrorFrom() needs the sign (which side of the track).
  // Returns the angular (radius-independent) distance in radians -- this
  // formula's own asin step needs that unit, not metres.
  function angularDistance (from, to) {
    const phi1 = toRadians(from.latitude)
    const phi2 = toRadians(to.latitude)
    const deltaPhi = toRadians(to.latitude - from.latitude)
    const deltaLambda = toRadians(to.longitude - from.longitude)
    const haversine = Math.sin(deltaPhi / 2) ** 2 + Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) ** 2
    return 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine))
  }

  // Kept as a named wrapper (radians out, matching every call site's
  // existing convention, including calculateCrossTrackErrorFrom()'s
  // theta13 - theta12 difference -- sin() is 2*pi-periodic, so geolib's
  // 0-360 degree normalization feeding that difference is equivalent to
  // this function's previous raw atan2 range).
  function initialBearing (from, to) {
    return toRadians(geolib.getGreatCircleBearing(from, to))
  }

  function normalizeRadians (radians) {
    return ((radians % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)
  }

  function toRadians (degrees) {
    return degrees * Math.PI / 180
  }

  function firstFinite (...values) {
    return values.find(value => isFiniteNumber(value))
  }

  function isFiniteNumber (value) {
    return typeof value === 'number' && Number.isFinite(value)
  }

  function clamp (value, min, max, fallback) {
    if (!Number.isFinite(value)) return fallback
    return Math.min(max, Math.max(min, value))
  }

  return plugin
}
