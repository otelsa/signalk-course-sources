'use strict'

// Read-only monitor for the boat's three known course/route sources
// (Orca / Axiom / AvNav). It never writes navigation.course.*,
// navigation.courseGreatCircle.*, navigation.courseRhumbline.* or anything
// NMEA-out -- signalk-st4000-control already owns that (with a
// priorityOverrides entry in priorities.json to prove it), and having two
// plugins independently arbitrate + publish the "current route" is exactly
// the multi-writer mess this plugin exists to make visible and avoid
// repeating. This plugin only *reads* the same three sources st4000-control
// reads (mirroring its ROUTE_SOURCES match patterns so the two never
// disagree about what "Orca" or "Axiom" means), publishes them side by side
// under navigation.courseSources.*, and -- for the actual switch -- the
// webapp calls st4000-control's own already-persisted, already-safe
// /plugins/signalk-st4000-control/state endpoint directly from the browser
// (same origin, same login session). That keeps exactly one writer and one
// persisted selection in the whole system.
//
// Selection safety (both guaranteed by st4000-control's own getRouteData(),
// not by anything in this plugin): if the selected source has no fresh
// course data, or the selected source's data goes stale/disappears,
// st4000-control does NOT fall back to a different source on its own --
// route mode just goes quiet (no_source) until a human picks something
// else. This plugin must not add any logic that could second-guess that.

module.exports = function (app) {
  const plugin = {
    id: 'signalk-course-sources',
    name: 'Course Sources',
    description: "Read-only dashboard for Orca/Axiom/AvNav route data side by side, with a mobile picker that hands the actual switch to signalk-st4000-control's own persisted state."
  }

  const EARTH_RADIUS_M = 6371008.8

  // Kept in sync by hand with signalk-st4000-control's DEFAULT_ROUTE_SOURCE_MATCH.
  // If that plugin's routeSource*Match settings are ever customized away from
  // their defaults, set the matching fields below the same way so both
  // plugins keep agreeing on what "Orca"/"Axiom"/"AvNav" means.
  const DEFAULT_MATCH = {
    orca: '^N2kBus\\.15$',
    axiom: '^(N2kBus\\.3|signalk-axiom-nav-bridge)$',
    avnav: '^avnav-'
  }

  const SOURCE_ORDER = ['orca', 'axiom', 'avnav']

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
      }
    }
  }

  let timer = null
  let compiledMatch = null

  plugin.start = function (options) {
    plugin.stop()
    const opts = normalizeOptions(options)
    compiledMatch = opts.match
    timer = setInterval(() => publish(opts), opts.updateIntervalMs)
    publish(opts)
    app.setPluginStatus('Watching Orca / Axiom / AvNav route sources')
  }

  plugin.stop = function () {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    app.setPluginStatus('Stopped')
  }

  function normalizeOptions (options) {
    const opts = Object.assign({
      updateIntervalMs: 1000,
      maxAgeSeconds: 10,
      routeSourceOrcaMatch: DEFAULT_MATCH.orca,
      routeSourceAxiomMatch: DEFAULT_MATCH.axiom,
      routeSourceAvnavMatch: DEFAULT_MATCH.avnav
    }, options || {})

    return {
      updateIntervalMs: clamp(Number(opts.updateIntervalMs), 250, 10000, 1000),
      maxAgeSeconds: clamp(Number(opts.maxAgeSeconds), 1, 120, 10),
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
    const activeSourceNode = app.getSelfPath('navigation.autopilot.st4000Control.route.source')
    const activeModeNode = app.getSelfPath('navigation.autopilot.st4000Control.xte.mode')

    const values = [
      {
        path: 'navigation.courseSources.active',
        value: (activeSourceNode && typeof activeSourceNode.value === 'string') ? activeSourceNode.value : null
      },
      {
        path: 'navigation.courseSources.mode',
        value: (activeModeNode && typeof activeModeNode.value === 'string') ? activeModeNode.value : null
      }
    ]
    const meta = [
      {
        path: 'navigation.courseSources.active',
        value: { description: 'Which of the known route sources signalk-st4000-control is currently steering from (mirrors navigation.autopilot.st4000Control.route.source). Never switches itself -- only a human pick (via this plugin\'s webapp or st4000-control\'s own) changes it.' }
      },
      {
        path: 'navigation.courseSources.mode',
        value: { description: 'signalk-st4000-control\'s current control mode (route/magnetic/gps). Route-source selection only drives the autopilot while this is "route".' }
      }
    ]

    let availableCount = 0
    for (const id of SOURCE_ORDER) {
      const data = getSourceData(id, opts, position, variation)
      if (data && data.available) availableCount += 1
      pushSourceValues(id, data, values, meta)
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

    const activeLabel = activeSourceNode && activeSourceNode.value ? activeSourceNode.value : 'none'
    app.setPluginStatus(`${availableCount}/${SOURCE_ORDER.length} sources live; active: ${activeLabel}`)
  }

  function pushSourceValues (id, data, values, meta) {
    const base = `navigation.courseSources.${id}`
    const label = SOURCE_DEFS[id].label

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
        const freshNextPos = nextPosNode && isFresh(nextPosNode, opts.maxAgeSeconds) ? nextPosNode : null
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
    const nextPosition = valueOf(chosen.nextPosNode) &&
      isFiniteNumber(chosen.nextPosNode.value.latitude) && isFiniteNumber(chosen.nextPosNode.value.longitude)
      ? { latitude: chosen.nextPosNode.value.latitude, longitude: chosen.nextPosNode.value.longitude }
      : undefined
    const crossTrackError = chosen.xteNode && isFiniteNumber(chosen.xteNode.value) ? chosen.xteNode.value : undefined

    const previousPosNode = selectedNode(app.getSelfPath(`${coursePath}.previousPoint.position`), match)
    const previousPosition = valueOf(previousPosNode) &&
      isFiniteNumber(previousPosNode.value.latitude) && isFiniteNumber(previousPosNode.value.longitude)
      ? { latitude: previousPosNode.value.latitude, longitude: previousPosNode.value.longitude }
      : undefined

    const distanceNode = selectedNode(app.getSelfPath(`${coursePath}.nextPoint.distance`), match)
    const distance = firstFinite(
      numberOf(distanceNode),
      position && nextPosition ? angularDistance(position, nextPosition) * EARTH_RADIUS_M : undefined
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
      nextPointName: (valueOf(nextNameNode) && nextNameNode.value) || (nextPosition ? 'WP1' : undefined),
      previousPointName: (valueOf(previousNameNode) && previousNameNode.value) || (previousPosition ? 'WP0' : undefined),
      previousPosition,
      nextPosition,
      distance,
      bearingTrue,
      bearingMagnetic,
      crossTrackError: isFiniteNumber(crossTrackError) ? crossTrackError : calculatedXte
    }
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
    if (!node.value || !isFiniteNumber(node.value.latitude) || !isFiniteNumber(node.value.longitude)) return undefined
    return { latitude: node.value.latitude, longitude: node.value.longitude }
  }

  function samePosition (a, b) {
    return a && b && a.latitude === b.latitude && a.longitude === b.longitude
  }

  function angularDistance (from, to) {
    const phi1 = toRadians(from.latitude)
    const phi2 = toRadians(to.latitude)
    const deltaPhi = toRadians(to.latitude - from.latitude)
    const deltaLambda = toRadians(to.longitude - from.longitude)
    const haversine = Math.sin(deltaPhi / 2) ** 2 + Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) ** 2
    return 2 * Math.atan2(Math.sqrt(haversine), Math.sqrt(1 - haversine))
  }

  function initialBearing (from, to) {
    const phi1 = toRadians(from.latitude)
    const phi2 = toRadians(to.latitude)
    const deltaLambda = toRadians(to.longitude - from.longitude)
    const y = Math.sin(deltaLambda) * Math.cos(phi2)
    const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(deltaLambda)
    return Math.atan2(y, x)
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
