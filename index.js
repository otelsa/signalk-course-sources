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
    description: 'Owns and republishes the boat\'s active route (Orca/Axiom/AvNav) into navigation.course.*, with a mobile dashboard to view all three side by side and pick which one is active. Never auto-switches on missing/stale data.'
  }

  // geolib's own WGS84-equatorial-radius constant (its getDistance() hardcodes
  // this internally with no override) -- kept as a local alias so
  // calculateCrossTrackErrorFrom()'s own asin-based formula (geolib has no
  // signed equivalent, only the unsigned getDistanceFromLine()) stays
  // consistent with what every geolib call elsewhere in this file assumes.
  // Was 6371008.8 (mean radius) before adopting geolib; the ~7km/0.11%
  // difference is well below GPS accuracy and irrelevant at these distances.
  const EARTH_RADIUS_M = 6378137

  // Kept in sync by hand with signalk-st4000-control's DEFAULT_ROUTE_SOURCE_MATCH.
  // If that plugin's routeSource*Match settings are ever customized away from
  // their defaults, set the matching fields below the same way so both
  // plugins keep agreeing on what "Orca"/"Axiom"/"AvNav" means.
  const DEFAULT_MATCH = {
    orca: '^N2kBus\\.15$',
    axiom: '^(N2kBus\\.3|signalk-axiom-nav-bridge)$',
    avnav: '^avnav-'
  }

  // The Signal K core server's own Course API (setDestination/activateRoute,
  // e.g. Freeboard-SK's "click chart to navigate" or "activate route") does
  // NOT live in the same v1 delta/full-data-model the other three sources
  // (and this plugin's own republish) read via app.getSelfPath() --
  // handleMessage(..., SKVersion.v2) deliberately keeps it in a separate v2
  // representation, invisible to getSelfPath()/selectedNode() regardless of
  // $source matching (confirmed against the actual server: a real
  // setDestination() call landed in GET .../v2/api/.../navigation/course
  // but never touched navigation.course.nextPoint on the v1 side at all).
  // So this source alone reads app.getCourse() directly (see
  // getApiSourceData) instead of a coursePaths/match regex like the other
  // three. Requires the server's own courseApi.apiOnly setting to be true;
  // otherwise the core module ALSO auto-claims from Orca/Axiom's raw NMEA
  // broadcasts, which is a different, unrelated concern from this v1/v2
  // split but still worth keeping on.
  const API_SOURCE_ID = 'api'

  const SOURCE_ORDER = ['orca', 'axiom', 'avnav', API_SOURCE_ID]

  const SOURCE_DEFS = {
    orca: {
      label: 'Orca',
      coursePaths: ['navigation.courseGreatCircle', 'navigation.courseRhumbline']
    },
    axiom: {
      label: 'Axiom',
      // navigation.axiomBridge (signalk-axiom-nav-bridge) last: the legacy
      // paths win automatically if a future n2k-signalk/Axiom firmware fix
      // ever makes PGN 129283/129285 convert natively for this unit.
      coursePaths: ['navigation.courseGreatCircle', 'navigation.courseRhumbline', 'navigation.axiomBridge'],
      allowCalculatedXte: true
    },
    avnav: {
      label: 'AvNav',
      coursePaths: ['navigation.courseRhumbline', 'navigation.courseGreatCircle', 'navigation.course'],
      allowCalculatedXte: true
    },
    // No coursePaths/allowCalculatedXte/neverStale -- this source does not
    // go through getSourceData()'s regex-matched coursePaths scan at all,
    // see getApiSourceData() and API_SOURCE_ID's own comment above for why.
    [API_SOURCE_ID]: {
      label: 'Manual (API)'
    }
  }

  plugin.schema = {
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
      routeSourceOrcaMatch: {
        type: 'string',
        title: 'Orca $source match (regex)',
        description: 'Keep identical to signalk-st4000-control\'s own setting of the same name.',
        default: DEFAULT_MATCH.orca
      },
      routeSourceAxiomMatch: {
        type: 'string',
        title: 'Axiom $source match (regex)',
        description: 'Keep identical to signalk-st4000-control\'s own setting of the same name.',
        default: DEFAULT_MATCH.axiom
      },
      routeSourceAvnavMatch: {
        type: 'string',
        title: 'AvNav $source match (regex)',
        description: 'Keep identical to signalk-st4000-control\'s own setting of the same name.',
        default: DEFAULT_MATCH.avnav
      },
      enableManualApiSource: {
        type: 'boolean',
        title: 'Enable "Manual (API)" as a selectable course source',
        description: 'Also requires "courseApi": { "apiOnly": true } in the Signal K server\'s own settings.json (not this plugin\'s config -- a server-level setting this plugin cannot set for you). The dashboard shows whether that precondition is currently met. Off by default: without both switched on together, the source would either not exist here or silently misbehave (see the README\'s "Manual (API)" section).',
        default: false
      }
    }
  }

  let timer = null
  let compiledMatch = null
  let activeOptions = null
  let controlState = { selected: 'orca', updatedAt: 0 }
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
    compiledMatch = opts.match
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
    app.setPluginStatus(opts.enableManualApiSource
      ? 'Watching Orca / Axiom / AvNav / Manual (API) route sources'
      : 'Watching Orca / Axiom / AvNav route sources')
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
        return sanitizeState({ selected: raw.routeSource, updatedAt: Date.now() }, opts)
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
  // currently resolve to -- 'api' only counts while its own config toggle
  // is on, so disabling it also makes a previously-persisted "api"
  // selection fall back to the same 'orca' default as any other invalid
  // value, rather than silently keeping a now-disabled source selected.
  function validSourceIds (opts) {
    return opts.enableManualApiSource ? SOURCE_ORDER : SOURCE_ORDER.filter(id => id !== API_SOURCE_ID)
  }

  function sanitizeState (input, opts) {
    const selected = input && [...validSourceIds(opts || {}), 'none'].includes(input.selected)
      ? input.selected
      : 'orca'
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
    const opts = Object.assign({
      updateIntervalMs: 1000,
      maxAgeSeconds: 10,
      routeSourceOrcaMatch: DEFAULT_MATCH.orca,
      routeSourceAxiomMatch: DEFAULT_MATCH.axiom,
      routeSourceAvnavMatch: DEFAULT_MATCH.avnav,
      enableManualApiSource: false
    }, options || {})

    return {
      updateIntervalMs: clamp(Number(opts.updateIntervalMs), 250, 10000, 1000),
      maxAgeSeconds: clamp(Number(opts.maxAgeSeconds), 1, 120, 10),
      enableManualApiSource: opts.enableManualApiSource === true,
      match: {
        orca: compileMatch(opts.routeSourceOrcaMatch, DEFAULT_MATCH.orca),
        axiom: compileMatch(opts.routeSourceAxiomMatch, DEFAULT_MATCH.axiom),
        avnav: compileMatch(opts.routeSourceAvnavMatch, DEFAULT_MATCH.avnav)
      }
    }
  }

  function compileMatch (pattern, fallback) {
    const text = typeof pattern === 'string' && pattern.trim() ? pattern.trim() : fallback
    try {
      return new RegExp(text)
    } catch (err) {
      return new RegExp(fallback)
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
    if (opts.enableManualApiSource) {
      refreshApiSourceData(position, variation)
    } else {
      cachedApiSourceData = null
    }

    const sourceData = {}
    for (const id of SOURCE_ORDER) {
      sourceData[id] = id === API_SOURCE_ID
        ? (opts.enableManualApiSource ? cachedApiSourceData : null)
        : getSourceData(id, opts, position, variation)
    }

    const values = [
      { path: 'navigation.courseSources.active', value: controlState.selected },
      {
        path: 'navigation.courseSources.activeLabel',
        value: controlState.selected === 'none' ? 'None' : (SOURCE_DEFS[controlState.selected] || {}).label || controlState.selected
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
        value: { description: 'Human-readable form of .active (SOURCE_DEFS[id].label, e.g. "AvNav"), or "None" when nothing is selected. This is the one downstream consumers should display -- keeps them from needing their own copy of the source list.' }
      },
      {
        path: 'navigation.courseSources.mode',
        value: { description: 'signalk-st4000-control\'s current control mode (route/magnetic/gps). The selected course source only drives the autopilot while this is "route".' }
      }
    ]

    let availableCount = 0
    for (const id of SOURCE_ORDER) {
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

    const apiOnlyWarning = opts.enableManualApiSource && !isServerApiOnlyEnabled()
      ? ' -- WARNING: courseApi.apiOnly is not set in settings.json, Manual (API) will misbehave'
      : ''
    app.setPluginStatus(`${availableCount}/${SOURCE_ORDER.length} sources live; selected: ${controlState.selected}${apiOnlyWarning}`)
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
    const label = SOURCE_DEFS[id].label

    // Shown regardless of whether there's currently a destination, so the
    // dashboard can always explain *why* Manual (API) might be unavailable
    // -- disabled by config, missing the required server-level setting, or
    // genuinely just no destination set right now -- rather than a single
    // undifferentiated "unavailable" shared with the other three sources.
    if (id === API_SOURCE_ID) {
      const enabled = !!(opts && opts.enableManualApiSource)
      values.push(
        { path: `${base}.enabled`, value: enabled },
        { path: `${base}.serverApiOnlyOk`, value: isServerApiOnlyEnabled() }
      )
      meta.push(
        { path: `${base}.enabled`, value: { description: 'Whether this plugin\'s own enableManualApiSource config option is on. Off by default -- see the README.' } },
        { path: `${base}.serverApiOnlyOk`, value: { description: 'Whether the Signal K server itself has "courseApi": { "apiOnly": true } set in settings.json -- a precondition for this source that this plugin cannot set for you.' } }
      )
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
    const sourceConfig = SOURCE_DEFS[id]
    const match = opts.match[id]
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
  function refreshApiSourceData (position, variation) {
    if (typeof app.getCourse !== 'function') {
      cachedApiSourceData = null
      return
    }
    app.getCourse()
      .then(course => {
        cachedApiSourceData = buildApiSourceData(course, position, variation)
      })
      .catch(err => {
        app.error(`Failed to read the Course API's own state for the Manual (API) source: ${err.message}`)
        cachedApiSourceData = null
      })
  }

  function buildApiSourceData (course, position, variation) {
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
      routeName: (course.activeRoute && course.activeRoute.name) || SOURCE_DEFS[API_SOURCE_ID].label,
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
