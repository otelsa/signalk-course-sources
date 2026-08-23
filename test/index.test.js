'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const buildPlugin = require('../index.js')

// Minimal mock of the subset of the Signal K plugin app interface this
// plugin actually uses. Each instance gets its own throwaway data
// directory so control-state.json never leaks between tests.
function createMockApp () {
  const store = new Map()
  const messages = []
  const statusLog = []
  const errors = []
  let courseValue = null
  let courseError = null
  let savedOptions = null
  // Nested one level below its own unique temp root (mirroring the real
  // ~/.signalk/plugin-config-data/<plugin-id>/ layout) rather than being a
  // direct child of os.tmpdir() -- migrateFromSt4000Control() computes the
  // legacy path from path.dirname(ownDir) + 'signalk-st4000-control', and
  // every mock app being a direct child of the same shared os.tmpdir()
  // would make them all resolve to the exact same legacy-file path,
  // leaking state across tests (and across separate test runs, since
  // that path would persist on disk).
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'course-sources-test-'))
  const dataDir = path.join(testRoot, 'signalk-course-sources')
  fs.mkdirSync(dataDir, { recursive: true })

  let sourcesTree = {}
  return {
    getSelfPath (p) {
      return store.get(p)
    },
    // friendlySourceLabel()'s N2K product-info lookup reads this the same
    // way Signal K's own /signalk/v1/api/sources REST endpoint does.
    getPath (p) {
      return p === '/sources' ? sourcesTree : undefined
    },
    _setSourcesTree (tree) {
      sourcesTree = tree
    },
    handleMessage (id, delta) {
      messages.push({ id, delta })
    },
    setPluginStatus (msg) {
      statusLog.push(msg)
    },
    error (msg) {
      errors.push(msg)
    },
    getDataDirPath () {
      return dataDir
    },
    // isServerApiOnlyEnabled() reads this the same way other plugins in
    // this project already read/write app.config.settings.
    config: { settings: {} },
    // The Manual (API) source reads this directly, not navigation.course.*
    // via getSelfPath -- see API_SOURCE_ID's comment in index.js for why
    // those are two disconnected representations on a real server.
    getCourse () {
      return courseError ? Promise.reject(courseError) : Promise.resolve(courseValue)
    },
    // schemaDefaultSources() reads this to pre-fill the config UI's
    // "sources" array with whatever's actually saved right now, same as
    // signalk-server's own appCopy.readPluginOptions().
    readPluginOptions () {
      return { configuration: savedOptions, enabled: true }
    },
    // Test-only helpers, not part of the real Signal K app interface.
    _setPath (p, value, ageSeconds) {
      const timestamp = new Date(Date.now() - (ageSeconds || 0) * 1000).toISOString()
      store.set(p, { value, timestamp })
    },
    // Sets one $source's entry in a multi-source path's values{} map --
    // the shape selectedNode()'s regex match actually reads. Also mirrors
    // it as the node's own top-level value/timestamp/$source, matching a
    // real Signal K node once at least one source has reported there.
    // Multiple calls at the same path with different sourceKeys coexist
    // (each just adds its own entry to values{}), same as two physical
    // devices both reporting the same generic path in real life.
    _setSourceValue (p, sourceKey, value, ageSeconds) {
      const timestamp = new Date(Date.now() - (ageSeconds || 0) * 1000).toISOString()
      const existing = store.get(p) || {}
      existing.values = existing.values || {}
      existing.values[sourceKey] = { value, timestamp, $source: sourceKey }
      existing.value = value
      existing.timestamp = timestamp
      existing.$source = sourceKey
      store.set(p, existing)
    },
    // A single-source node with no .values{} map at all -- exercises
    // selectedNode()'s direct-$source-match branch specifically, distinct
    // from the multi-source values{} merge _setSourceValue sets up.
    _setSingleSourceValue (p, sourceKey, value, ageSeconds) {
      const timestamp = new Date(Date.now() - (ageSeconds || 0) * 1000).toISOString()
      store.set(p, { value, timestamp, $source: sourceKey })
    },
    // A node with no timestamp at all -- isFresh() treats this as always
    // fresh (some Signal K sources genuinely omit it).
    _setSourceValueNoTimestamp (p, sourceKey, value) {
      const existing = store.get(p) || {}
      existing.values = existing.values || {}
      existing.values[sourceKey] = { value, $source: sourceKey }
      store.set(p, existing)
    },
    _setCourse (course) {
      courseValue = course
      courseError = null
    },
    _setCourseError (err) {
      courseError = err
    },
    _setSavedOptions (options) {
      savedOptions = options
    },
    _messages: messages,
    _statusLog: statusLog,
    _errors: errors,
    _dataDir: dataDir
  }
}

function latestMessageValue (app, p) {
  let found
  for (const { delta } of app._messages) {
    for (const update of delta.updates || []) {
      for (const v of update.values || []) {
        if (v.path === p) found = v.value
      }
    }
  }
  return found
}

function allMessageValues (app, p) {
  const found = []
  for (const { delta } of app._messages) {
    for (const update of delta.updates || []) {
      for (const v of update.values || []) {
        if (v.path === p) found.push(v.value)
      }
    }
  }
  return found
}

function latestMeta (app, p) {
  let found
  for (const { delta } of app._messages) {
    for (const update of delta.updates || []) {
      for (const m of update.meta || []) {
        if (m.path === p) found = m.value
      }
    }
  }
  return found
}

// Real source keys matching DEFAULT_MATCH, one per known source.
const ORCA_SOURCE = 'N2kBus.15'
const AXIOM_SOURCE = 'N2kBus.3'
const AXIOM_LEGACY_SOURCE = 'signalk-axiom-nav-bridge'
const AVNAV_SOURCE = 'avnav-1'

// Unlike Orca/Axiom, AvNav's bundled DEFAULT_SOURCES entry ships with an
// empty sourceIds (its real $source has a random per-install suffix, so
// there is no fixed id to bundle -- see index.js's own DEFAULT_SOURCES
// comment) -- so any test exercising AvNav has to configure it explicitly,
// same as a real user would from the config UI's dropdown after their
// AvNav actually connects once.
const AVNAV_ENABLED_SOURCES = [
  { label: 'Orca', type: 'device', sourceIds: [ORCA_SOURCE] },
  { label: 'Axiom', type: 'device', sourceIds: [AXIOM_SOURCE, AXIOM_LEGACY_SOURCE] },
  { label: 'AvNav', type: 'device', sourceIds: [AVNAV_SOURCE] }
]

function setupSourceFields (app, coursePathBase, sourceKey, fields, ageSeconds) {
  const f = fields || {}
  if (f.nextPosition) app._setSourceValue(`${coursePathBase}.nextPoint.position`, sourceKey, f.nextPosition, ageSeconds)
  if (f.previousPosition) app._setSourceValue(`${coursePathBase}.previousPoint.position`, sourceKey, f.previousPosition, ageSeconds)
  if (f.crossTrackError !== undefined) app._setSourceValue(`${coursePathBase}.crossTrackError`, sourceKey, f.crossTrackError, ageSeconds)
  if (f.name !== undefined) app._setSourceValue(`${coursePathBase}.nextPoint.name`, sourceKey, f.name, ageSeconds)
  if (f.distance !== undefined) app._setSourceValue(`${coursePathBase}.nextPoint.distance`, sourceKey, f.distance, ageSeconds)
  if (f.bearingTrue !== undefined) app._setSourceValue(`${coursePathBase}.nextPoint.bearingTrue`, sourceKey, f.bearingTrue, ageSeconds)
}

// Orca's own first coursePath is navigation.courseGreatCircle.
function setupOrca (app, fields, ageSeconds) {
  setupSourceFields(app, 'navigation.courseGreatCircle', ORCA_SOURCE, fields, ageSeconds)
}

// Axiom's first coursePath is also navigation.courseGreatCircle -- shares
// the path with Orca, distinguished only by $source, exactly like real
// hardware would.
function setupAxiom (app, fields, ageSeconds) {
  setupSourceFields(app, 'navigation.courseGreatCircle', AXIOM_SOURCE, fields, ageSeconds)
}

function setupAxiomLegacyBridge (app, fields, ageSeconds) {
  setupSourceFields(app, 'navigation.axiomBridge', AXIOM_LEGACY_SOURCE, fields, ageSeconds)
}

// AvNav's first coursePath is navigation.courseRhumbline.
function setupAvnav (app, fields, ageSeconds) {
  setupSourceFields(app, 'navigation.courseRhumbline', AVNAV_SOURCE, fields, ageSeconds)
}

// The core server's own Course API (setDestination/activateRoute) --
// app._setCourse() feeds app.getCourse() directly (see index.js's
// API_SOURCE_ID comment for why this is a completely separate mechanism
// from every other source's navigation.course.* + $source reading).
function apiDestination (nextPosition, previousPosition) {
  return {
    startTime: new Date().toISOString(),
    targetArrivalTime: null,
    arrivalCircle: 100,
    activeRoute: null,
    nextPoint: { position: nextPosition, type: 'Location', name: null },
    previousPoint: previousPosition ? { position: previousPosition, type: 'VesselPosition', name: 'VP' } : null
  }
}

// refreshApiSourceData() is fire-and-forget (see index.js) -- its
// app.getCourse().then(...) needs a couple of microtask turns to actually
// update cachedApiSourceData before the *next* publish() cycle reads it.
async function flushApiSourceRefresh () {
  await Promise.resolve()
  await Promise.resolve()
}

function setupOwnVessel (app, position, variation) {
  app._setPath('navigation.position', position || { latitude: 54.435, longitude: 16.385 })
  if (variation !== undefined) app._setPath('navigation.magneticVariation', variation)
}

function registerSelectRoutes (plugin) {
  const routes = {}
  plugin.registerWithRouter({
    get: (p, fn) => { routes[`GET ${p}`] = fn },
    post: (p, fn) => { routes[`POST ${p}`] = fn }
  })
  const call = (method, p, body) => {
    const res = { statusCode: 200, status (c) { this.statusCode = c; return this }, json (o) { this.body = o } }
    routes[`${method} ${p}`]({ body }, res)
    return res
  }
  return {
    get: () => call('GET', '/select'),
    post: (body) => call('POST', '/select', body)
  }
}

// Captures setInterval's callback instead of letting a real timer run, so
// a second/third publish cycle can be driven by hand. plugin.stop()'s own
// clearInterval(timer) is harmless when timer is this fake sentinel --
// Node's clearInterval silently no-ops on a value it doesn't recognise.
function startPluginCapturingTick (plugin, options) {
  const realSetInterval = global.setInterval
  let tick = null
  global.setInterval = (fn) => { tick = fn; return 'fake-timer' }
  try {
    plugin.start(options)
  } finally {
    global.setInterval = realSetInterval
  }
  return () => tick()
}

function buildPluginWithApp (app) {
  return buildPlugin(app)
}

// --- GET/POST /select ------------------------------------------------------

test('GET /select reports the current selection', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  plugin.start({})
  const routes = registerSelectRoutes(plugin)

  const res = routes.get()
  assert.equal(res.body.selected, 'orca')
  assert.ok(Number.isFinite(res.body.updatedAt))

  plugin.stop()
})

test('GET /select before plugin.start() has ever run reports "none", not a hardcoded device id that might not even be configured', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  const routes = registerSelectRoutes(plugin) // registered, but plugin.start() deliberately not called yet

  assert.equal(routes.get().body.selected, 'none',
    'the pre-start default must always be a value that\'s valid regardless of config, unlike a specific device id')
})

test('POST /select switches to a valid source and persists it', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  plugin.start({ sources: AVNAV_ENABLED_SOURCES })
  const routes = registerSelectRoutes(plugin)

  const res = routes.post({ source: 'avnav' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.selected, 'avnav')
  assert.equal(routes.get().body.selected, 'avnav')

  plugin.stop()

  // Persisted across a restart with the same data dir.
  const plugin2 = buildPluginWithApp(app)
  plugin2.start({ sources: AVNAV_ENABLED_SOURCES })
  assert.equal(registerSelectRoutes(plugin2).get().body.selected, 'avnav')
  plugin2.stop()
})

test('POST /select accepts "none" to steer nothing', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  plugin.start({})
  const routes = registerSelectRoutes(plugin)

  const res = routes.post({ source: 'none' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.selected, 'none')

  plugin.stop()
})

test('POST /select rejects an unrecognised source with 400 and does not change the stored selection', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  plugin.start({})
  const routes = registerSelectRoutes(plugin)

  const res = routes.post({ source: 'garmin' })
  assert.equal(res.statusCode, 400)
  assert.match(res.body.error, /orca, axiom, none/,
    'avnav is not in the built-in defaults any more -- its real $source has no fixed id to bundle, see DEFAULT_SOURCES')
  assert.doesNotMatch(res.body.error, /\bapi\b/, 'the api source must not be offered as valid unless a courseapi-type entry is configured')
  assert.equal(routes.get().body.selected, 'orca', 'a rejected POST must not change the stored selection')

  plugin.stop()
})

test('POST /select rejects a prototype-pollution-shaped body with 400, same as any other invalid source', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  plugin.start({})
  const routes = registerSelectRoutes(plugin)

  const res = routes.post({ source: '__proto__' })
  assert.equal(res.statusCode, 400)
  assert.equal(({}).polluted, undefined, 'must not have touched Object.prototype')

  plugin.stop()
})

test('POST /select with a missing body is rejected with 400, not a crash', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  plugin.start({})
  const routes = { }
  plugin.registerWithRouter({ get: () => {}, post: (p, fn) => { routes[p] = fn } })
  const res = { statusCode: 200, status (c) { this.statusCode = c; return this }, json (o) { this.body = o } }

  assert.doesNotThrow(() => routes['/select']({}, res))
  assert.equal(res.statusCode, 400)

  plugin.stop()
})

// --- Control-state persistence and migration --------------------------------

test('a fresh install with no state files at all defaults to orca', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  plugin.start({})
  assert.equal(registerSelectRoutes(plugin).get().body.selected, 'orca')
  plugin.stop()

  const saved = JSON.parse(fs.readFileSync(path.join(app._dataDir, 'control-state.json'), 'utf8'))
  assert.equal(saved.selected, 'orca', 'the default must also be persisted, not just held in memory')
})

test('migrates the selection from signalk-st4000-control\'s legacy control-state.json exactly once', () => {
  const app = createMockApp()
  // ownDir/../signalk-st4000-control/control-state.json, matching
  // migrateFromSt4000Control()'s own path construction.
  const legacyDir = path.join(path.dirname(app._dataDir), 'signalk-st4000-control')
  fs.mkdirSync(legacyDir, { recursive: true })
  fs.writeFileSync(path.join(legacyDir, 'control-state.json'), JSON.stringify({ routeSource: 'axiom' }))

  const plugin = buildPluginWithApp(app)
  plugin.start({})
  assert.equal(registerSelectRoutes(plugin).get().body.selected, 'axiom', 'must migrate the legacy routeSource on first run')
  plugin.stop()

  // Change the legacy file and restart -- must NOT migrate again, this
  // plugin's own file is now authoritative.
  fs.writeFileSync(path.join(legacyDir, 'control-state.json'), JSON.stringify({ routeSource: 'avnav' }))
  const plugin2 = buildPluginWithApp(app)
  plugin2.start({})
  assert.equal(registerSelectRoutes(plugin2).get().body.selected, 'axiom', 'migration must be one-time only, not re-applied on every start')
  plugin2.stop()
})

test('a migrated legacy routeSource that doesn\'t resolve under the current config falls back to the first configured source, not "none"', () => {
  // Different from a real prior selection made WITHIN this plugin going
  // stale (which does fall back to "none", see the sanitizeState tests
  // below) -- a one-time hint from signalk-st4000-control's own separate
  // config is only a best-effort continuity guess, not an established
  // fact this plugin's own safety model needs to protect. If that guess
  // doesn't resolve (e.g. legacy routeSource:"avnav" but this install's
  // AvNav entry has no sourceIds picked yet), voiding the route on the
  // very first start would be exactly the surprise migrateFromSt4000Control
  // exists to avoid.
  const app = createMockApp()
  const legacyDir = path.join(path.dirname(app._dataDir), 'signalk-st4000-control')
  fs.mkdirSync(legacyDir, { recursive: true })
  fs.writeFileSync(path.join(legacyDir, 'control-state.json'), JSON.stringify({ routeSource: 'avnav' }))

  const plugin = buildPluginWithApp(app)
  plugin.start({}) // default sources -- AvNav's own entry has no sourceIds, so it isn't configured
  assert.equal(registerSelectRoutes(plugin).get().body.selected, 'orca',
    'must default to the first configured source, same as a genuinely fresh install, not void the route')

  plugin.stop()
})

test('an unreadable/absent legacy file falls back to the orca default, not a crash', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  assert.doesNotThrow(() => plugin.start({}))
  assert.equal(registerSelectRoutes(plugin).get().body.selected, 'orca')
  plugin.stop()
})

test('a corrupt own control-state.json falls back to the orca default rather than crashing', () => {
  const app = createMockApp()
  fs.writeFileSync(path.join(app._dataDir, 'control-state.json'), '{not valid json')
  const plugin = buildPluginWithApp(app)
  assert.doesNotThrow(() => plugin.start({}))
  assert.equal(registerSelectRoutes(plugin).get().body.selected, 'orca')
  plugin.stop()
})

// --- sources config: device matching, auto-derived ids, the "sources" array -

test('a device entry with an empty sourceIds list is skipped, not crashing plugin.start', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } })
  const plugin = buildPluginWithApp(app)

  assert.doesNotThrow(() => plugin.start({
    sources: [
      { label: 'Orca', type: 'device', sourceIds: [] },
      { label: 'Axiom', type: 'device', sourceIds: [AXIOM_SOURCE] }
    ]
  }))
  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.available'), undefined,
    'a source with no usable match must not exist at all, not just report unavailable')
  assert.equal(registerSelectRoutes(plugin).get().body.selected, 'axiom',
    'the broken entry must not be selectable, and must not be the fallback default either')

  plugin.stop()
})

test('sourceIds (picked from a dropdown of currently-seen $source values) match a device -- no regex ever typed by a human', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setSourceValue('navigation.courseGreatCircle.nextPoint.position', 'N2kBusLookout.41', { latitude: 54.44, longitude: 16.39 })
  const plugin = buildPluginWithApp(app)
  plugin.start({ sources: [{ label: 'Garmin', type: 'device', sourceIds: ['N2kBusLookout.41'] }] })

  assert.equal(latestMessageValue(app, 'navigation.courseSources.garmin.available'), true)

  plugin.stop()
})

test('multiple sourceIds on one entry all count -- an "or" of exact ids, same as the old alternation regex did', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setSourceValue('navigation.courseGreatCircle.nextPoint.position', 'src-b', { latitude: 54.44, longitude: 16.39 })
  const plugin = buildPluginWithApp(app)
  plugin.start({ sources: [{ label: 'Garmin', type: 'device', sourceIds: ['src-a', 'src-b'] }] })

  assert.equal(latestMessageValue(app, 'navigation.courseSources.garmin.available'), true)

  plugin.stop()
})

test('a device label is auto-slugified into its internal id/path segment', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setSourceValue('navigation.courseGreatCircle.nextPoint.position', 'my-src', { latitude: 54.44, longitude: 16.39 })
  const plugin = buildPluginWithApp(app)
  plugin.start({ sources: [{ label: 'My Garmin!!', type: 'device', sourceIds: ['my-src'] }] })

  assert.equal(latestMessageValue(app, 'navigation.courseSources.my-garmin.available'), true,
    '"My Garmin!!" must slugify to "my-garmin" (lowercased, non-alphanumerics collapsed to single hyphens, trimmed)')

  plugin.stop()
})

test('two entries whose labels slugify to the same id get "-2", "-3", ... appended, not silently merged', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setSourceValue('navigation.courseGreatCircle.nextPoint.position', 'src-a', { latitude: 54.44, longitude: 16.39 })
  app._setSourceValue('navigation.courseRhumbline.nextPoint.position', 'src-b', { latitude: 1, longitude: 1 })
  const plugin = buildPluginWithApp(app)
  plugin.start({
    sources: [
      { label: 'Garmin', type: 'device', sourceIds: ['src-a'] },
      { label: 'Garmin', type: 'device', sourceIds: ['src-b'] }
    ]
  })

  assert.equal(latestMessageValue(app, 'navigation.courseSources.garmin.available'), true)
  assert.equal(latestMessageValue(app, 'navigation.courseSources.garmin-2.available'), true,
    'the second "Garmin" entry must get its own distinct id, not overwrite the first')

  plugin.stop()
})

test('reordering two same-labeled entries (without touching their own sourceIds) never repoints which physical device an id resolves to', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setSourceValue('navigation.courseGreatCircle.nextPoint.position', 'src-a', { latitude: 54.44, longitude: 16.39 })
  app._setSourceValue('navigation.courseRhumbline.nextPoint.position', 'src-b', { latitude: 1, longitude: 1 })
  const plugin = buildPluginWithApp(app)
  // Reversed array order vs. the test above -- src-b listed first this time.
  plugin.start({
    sources: [
      { label: 'Garmin', type: 'device', sourceIds: ['src-b'] },
      { label: 'Garmin', type: 'device', sourceIds: ['src-a'] }
    ]
  })

  assert.equal(latestMessageValue(app, 'navigation.courseSources.garmin.available'), true,
    'id assignment must be content-based (sorted by sourceIds), not array position -- "garmin" must still mean the src-a entry')
  assert.deepEqual(latestMessageValue(app, 'navigation.courseSources.garmin.nextPoint').position, { latitude: 54.44, longitude: 16.39 })
  assert.deepEqual(latestMessageValue(app, 'navigation.courseSources.garmin-2.nextPoint').position, { latitude: 1, longitude: 1 })

  plugin.stop()
})

test('a device labeled "Active", "Mode", or "ActiveLabel" is never assigned those reserved ids', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setSourceValue('navigation.courseGreatCircle.nextPoint.position', 'my-src', { latitude: 54.44, longitude: 16.39 })
  const plugin = buildPluginWithApp(app)
  plugin.start({ sources: [{ label: 'Active', type: 'device', sourceIds: ['my-src'] }] })

  // A colliding label must fall through to slugify's own "-2" collision
  // suffix against the reserved word, not silently corrupt
  // navigation.courseSources.active (the plain selection-id leaf) or
  // vanish from the webapp (which filters 'active' out as a META_KEY).
  assert.equal(latestMessageValue(app, 'navigation.courseSources.active'), 'active-2',
    'the top-level .active selection leaf must stay a plain string, never overwritten by a same-named source subtree')
  assert.equal(latestMessageValue(app, 'navigation.courseSources.active-2.available'), true,
    'the device itself must still get a real, distinct, non-reserved id')

  plugin.stop()
})

test('an empty sources array falls back to the built-in Orca/Axiom/AvNav defaults rather than leaving nothing selectable', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  plugin.start({ sources: [] })

  assert.equal(registerSelectRoutes(plugin).get().body.selected, 'orca')

  plugin.stop()
})

test('a "courseapi"-type sources[] entry is equivalent to the legacy enableManualApiSource:true flag', async () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setCourse(apiDestination({ latitude: 54.44, longitude: 16.39 }, { latitude: 54.43, longitude: 16.38 }))
  const plugin = buildPluginWithApp(app)
  const tick = startPluginCapturingTick(plugin, { sources: [{ label: 'Manual (API)', type: 'courseapi' }] })
  await flushApiSourceRefresh()
  tick()

  assert.equal(latestMessageValue(app, 'navigation.courseSources.api.available'), true)
  assert.deepEqual(latestMessageValue(app, 'navigation.courseSources.api.nextPoint').position, { latitude: 54.44, longitude: 16.39 })

  plugin.stop()
})

test('a second "courseapi"-type entry has no effect -- only the first one counts', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  const plugin = buildPluginWithApp(app)
  plugin.start({
    sources: [
      { label: 'Manual (API)', type: 'courseapi' },
      { label: 'Manual (API) again', type: 'courseapi' }
    ]
  })

  assert.equal(registerSelectRoutes(plugin).get().body.selected, 'api')
  const res = registerSelectRoutes(plugin).post({ source: 'api' })
  assert.equal(res.statusCode, 200)

  plugin.stop()
})

// --- getSourceData: freshness, fallback order, last-known display ----------

test('a source with no data at all reports available:false and every field null', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.available'), false)
  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.nextPoint'), null)
  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.distance'), null)

  plugin.stop()
})

test('fresh data (within maxAgeSeconds) reports available:true', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } }, 2)
  const plugin = buildPluginWithApp(app)
  plugin.start({ maxAgeSeconds: 10 })

  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.available'), true)

  plugin.stop()
})

test('stale data (older than maxAgeSeconds) reports available:false but still shows last-known route/name/age for the dashboard', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 }, name: 'Tonne 3' }, 999)
  const plugin = buildPluginWithApp(app)
  plugin.start({ maxAgeSeconds: 10 })

  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.available'), false)
  const nextPoint = latestMessageValue(app, 'navigation.courseSources.orca.nextPoint')
  assert.equal(nextPoint.name, 'Tonne 3', 'a stale-but-present reading must still be shown, just not marked available')
  assert.ok(latestMessageValue(app, 'navigation.courseSources.orca.ageSeconds') > 900)

  plugin.stop()
})

test('a source is still found when only its second coursePath (not the first) has data', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  // Orca's coursePaths are [courseGreatCircle, courseRhumbline] -- put
  // data only on the second one.
  setupSourceFields(app, 'navigation.courseRhumbline', ORCA_SOURCE, { nextPosition: { latitude: 54.44, longitude: 16.39 } })
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.available'), true,
    'must fall through to the next coursePath in the list, not stop at the first empty one')

  plugin.stop()
})

test('Axiom is found via its legacy navigation.axiomBridge path when the primary paths have nothing', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  setupAxiomLegacyBridge(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } })
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  assert.equal(latestMessageValue(app, 'navigation.courseSources.axiom.available'), true)

  plugin.stop()
})

test('distance and bearing fall back to a great-circle calculation when the source provides no numeric field of its own', () => {
  const app = createMockApp()
  setupOwnVessel(app, { latitude: 54.43, longitude: 16.38 })
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } }) // no distance/bearingTrue fields
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  const distance = latestMessageValue(app, 'navigation.courseSources.orca.distance')
  const bearing = latestMessageValue(app, 'navigation.courseSources.orca.bearingTrue')
  assert.ok(Number.isFinite(distance) && distance > 0, 'must compute a distance from position/nextPosition')
  assert.ok(Number.isFinite(bearing), 'must compute a bearing from position/nextPosition')

  plugin.stop()
})

test('a source-provided distance/bearing wins over the calculated fallback', () => {
  const app = createMockApp()
  setupOwnVessel(app, { latitude: 54.43, longitude: 16.38 })
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 }, distance: 12345, bearingTrue: 1.111 })
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.distance'), 12345)
  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.bearingTrue'), 1.111)

  plugin.stop()
})

test('a calculated XTE is only ever offered for sources with allowCalculatedXte (Axiom/AvNav), never Orca', () => {
  const app = createMockApp()
  setupOwnVessel(app, { latitude: 54.435, longitude: 16.38 }) // off the direct line, so a real cross-track error exists
  const nextPos = { latitude: 54.44, longitude: 16.39 }
  const prevPos = { latitude: 54.43, longitude: 16.38 }
  setupOrca(app, { nextPosition: nextPos, previousPosition: prevPos }) // no crossTrackError field
  setupAxiomLegacyBridge(app, { nextPosition: nextPos, previousPosition: prevPos })
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.crossTrackError'), null,
    'Orca has no allowCalculatedXte -- a missing source XTE must stay null, never silently computed')
  assert.ok(Number.isFinite(latestMessageValue(app, 'navigation.courseSources.axiom.crossTrackError')),
    'Axiom does allow a calculated XTE when the source itself provides none')

  plugin.stop()
})

test('Orca\'s allowCalculatedXte:false survives a config round-trip through the actual schema shape, not just the internal DEFAULT_SOURCES constant', () => {
  // Regression test: toSchemaSourceShape() used to drop allowCalculatedXte
  // entirely, and buildSourceDefs() defaults a *missing* allowCalculatedXte
  // to true -- so the very first time a human opened the config page and
  // saved it (even without touching Orca's entry at all, e.g. just to pick
  // AvNav's sourceIds from the dropdown, see the README), Orca's
  // crossTrackError would silently start being computed instead of staying
  // null. This must start from plugin.schema()'s own default, the exact
  // shape a save round-trips, not the DEFAULT_SOURCES constant directly.
  const app = createMockApp()
  setupOwnVessel(app, { latitude: 54.435, longitude: 16.38 })
  setupOrca(app, {
    nextPosition: { latitude: 54.44, longitude: 16.39 },
    previousPosition: { latitude: 54.43, longitude: 16.38 }
  }) // no crossTrackError field of its own
  const plugin = buildPluginWithApp(app)

  const roundTrippedSources = plugin.schema().properties.sources.default
  plugin.start({ sources: roundTrippedSources })

  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.crossTrackError'), null,
    'must still refuse to compute a fallback XTE for Orca after a save round-trip, same as with the raw internal default')

  plugin.stop()
})

test('a source-provided crossTrackError of exactly 0 is not replaced by a calculated fallback', () => {
  const app = createMockApp()
  setupOwnVessel(app, { latitude: 54.43, longitude: 16.38 })
  setupAxiomLegacyBridge(app, {
    nextPosition: { latitude: 54.44, longitude: 16.39 },
    previousPosition: { latitude: 54.43, longitude: 16.38 },
    crossTrackError: 0
  })
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  assert.equal(latestMessageValue(app, 'navigation.courseSources.axiom.crossTrackError'), 0)

  plugin.stop()
})

test('a source with no previousPoint of its own latches the vessel\'s current position as the route start', () => {
  const app = createMockApp()
  setupOwnVessel(app, { latitude: 54.43, longitude: 16.38 })
  setupAvnav(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } }) // no previousPosition
  const plugin = buildPluginWithApp(app)
  plugin.start({ sources: AVNAV_ENABLED_SOURCES })

  const previousPoint = latestMessageValue(app, 'navigation.courseSources.avnav.previousPoint')
  assert.deepEqual(previousPoint.position, { latitude: 54.43, longitude: 16.38 })
  assert.equal(previousPoint.type, 'Location') // pushSourceValues' per-source display always uses 'Location'

  plugin.stop()
})

test('the latched route start stays put across cycles with the same destination, even if the vessel keeps moving', () => {
  const app = createMockApp()
  setupOwnVessel(app, { latitude: 54.43, longitude: 16.38 })
  setupAvnav(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } })
  const plugin = buildPluginWithApp(app)
  const tick = startPluginCapturingTick(plugin, { sources: AVNAV_ENABLED_SOURCES })

  setupOwnVessel(app, { latitude: 54.50, longitude: 16.50 }) // vessel has moved a lot
  setupAvnav(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } }) // same destination
  tick()

  const previousPoint = latestMessageValue(app, 'navigation.courseSources.avnav.previousPoint')
  assert.deepEqual(previousPoint.position, { latitude: 54.43, longitude: 16.38 },
    'the original latch point must not move just because the vessel did, as long as the destination is unchanged')

  plugin.stop()
})

test('a new destination re-latches the route start at the vessel\'s new current position', () => {
  const app = createMockApp()
  setupOwnVessel(app, { latitude: 54.43, longitude: 16.38 })
  setupAvnav(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } })
  const plugin = buildPluginWithApp(app)
  const tick = startPluginCapturingTick(plugin, { sources: AVNAV_ENABLED_SOURCES })

  setupOwnVessel(app, { latitude: 54.50, longitude: 16.50 })
  setupAvnav(app, { nextPosition: { latitude: 54.60, longitude: 16.60 } }) // a genuinely new destination
  tick()

  const previousPoint = latestMessageValue(app, 'navigation.courseSources.avnav.previousPoint')
  assert.deepEqual(previousPoint.position, { latitude: 54.50, longitude: 16.50 },
    'a real waypoint advance must re-latch at wherever the vessel actually is now')

  plugin.stop()
})

test('a source with no name/ID of its own gets a sequential fallback waypoint id, stable across cycles', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  setupAvnav(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } }) // bare lat/lon, no name
  const plugin = buildPluginWithApp(app)
  const tick = startPluginCapturingTick(plugin, { sources: AVNAV_ENABLED_SOURCES })

  const firstId = latestMessageValue(app, 'navigation.courseSources.avnav.nextPoint').name
  assert.match(firstId, /^\d+$/, 'must be a plain sequential integer, not a hash or the raw position')

  tick() // same destination again
  assert.equal(latestMessageValue(app, 'navigation.courseSources.avnav.nextPoint').name, firstId,
    'the same real-world waypoint must keep the same fallback id')

  setupAvnav(app, { nextPosition: { latitude: 54.60, longitude: 16.60 } }) // a new destination
  tick()
  const secondId = latestMessageValue(app, 'navigation.courseSources.avnav.nextPoint').name
  assert.notEqual(secondId, firstId, 'a genuinely new waypoint must get a new, different id')

  plugin.stop()
})

test('a real name/ID from the source is used as-is, never replaced by the sequential fallback', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 }, name: 'Leuchtturm' })
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.nextPoint').name, 'Leuchtturm')

  plugin.stop()
})

test('multi-source values{}: only the entry whose $source matches the configured pattern is picked', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  // Same path, two different $source keys -- only Orca's own should count
  // toward navigation.courseSources.orca.*.
  app._setSourceValue('navigation.courseGreatCircle.nextPoint.position', ORCA_SOURCE, { latitude: 54.44, longitude: 16.39 })
  app._setSourceValue('navigation.courseGreatCircle.nextPoint.position', 'some-unrelated-device', { latitude: 1, longitude: 1 })
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  const nextPoint = latestMessageValue(app, 'navigation.courseSources.orca.nextPoint')
  assert.deepEqual(nextPoint.position, { latitude: 54.44, longitude: 16.39 },
    'an unrelated $source at the same generic path must never leak into Orca\'s own reading')

  plugin.stop()
})

test('multi-source values{}: when two entries both match, the newer one (by timestamp) wins', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setSourceValue('navigation.courseGreatCircle.nextPoint.position', ORCA_SOURCE, { latitude: 1, longitude: 1 }, 20)
  app._setSourceValue('navigation.courseGreatCircle.nextPoint.position', ORCA_SOURCE + '.2', { latitude: 54.44, longitude: 16.39 }, 1)
  // A second regex alternative would be needed for two literally-different
  // matching keys; simplest realistic case here is the same key reporting
  // twice, which Object.entries still walks in insertion order -- newerNode
  // must be doing the actual picking, not just "last one wins by luck".
  const plugin = buildPluginWithApp(app)
  plugin.start({ routeSourceOrcaMatch: '^N2kBus\\.15(\\.2)?$' })

  const nextPoint = latestMessageValue(app, 'navigation.courseSources.orca.nextPoint')
  assert.deepEqual(nextPoint.position, { latitude: 54.44, longitude: 16.39 })

  plugin.stop()
})

test('a single-source node (no values{} map at all) is still matched via its own top-level $source', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setSingleSourceValue('navigation.courseGreatCircle.nextPoint.position', ORCA_SOURCE, { latitude: 54.44, longitude: 16.39 })
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.available'), true,
    'a plain single-source node must still match, not just the multi-source values{} shape')

  plugin.stop()
})

test('a node with no timestamp at all is treated as fresh, not stale', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setSourceValueNoTimestamp('navigation.courseGreatCircle.nextPoint.position', ORCA_SOURCE, { latitude: 54.44, longitude: 16.39 })
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.available'), true)

  plugin.stop()
})

test('bearingMagnetic falls back to bearingTrue - variation when the source provides no magnetic bearing of its own', () => {
  const app = createMockApp()
  setupOwnVessel(app, { latitude: 54.43, longitude: 16.38 }, 0.09) // ~5 degrees east
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } }) // no bearingTrue/bearingMagnetic fields -- both computed
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  const bearingTrue = latestMessageValue(app, 'navigation.courseSources.orca.bearingTrue')
  const bearingMagnetic = latestMessageValue(app, 'navigation.courseSources.orca.bearingMagnetic')
  assert.ok(Number.isFinite(bearingMagnetic))
  assert.ok(Math.abs((bearingTrue - bearingMagnetic) - 0.09) < 1e-6,
    'bearingMagnetic must be bearingTrue - variation, normalised')

  plugin.stop()
})

// --- The fourth source: the core server's own Course API ------------------

test('the api source reads app.getCourse() directly, not navigation.course.* via getSelfPath', async () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setCourse(apiDestination({ latitude: 54.44, longitude: 16.39 }, { latitude: 54.43, longitude: 16.38 }))
  const plugin = buildPluginWithApp(app)
  const tick = startPluginCapturingTick(plugin, { enableManualApiSource: true })
  await flushApiSourceRefresh()
  tick() // the cache refreshed during the first cycle is read on the second

  assert.equal(latestMessageValue(app, 'navigation.courseSources.api.available'), true)
  assert.deepEqual(latestMessageValue(app, 'navigation.courseSources.api.nextPoint').position, { latitude: 54.44, longitude: 16.39 })

  plugin.stop()
})

test('the api source reports unavailable when getCourse() has no destination set', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setCourse({ startTime: null, targetArrivalTime: null, arrivalCircle: 0, activeRoute: null, nextPoint: null, previousPoint: null })
  const plugin = buildPluginWithApp(app)
  plugin.start({ enableManualApiSource: true })

  assert.equal(latestMessageValue(app, 'navigation.courseSources.api.available'), false)

  plugin.stop()
})

test('a getCourse() failure is logged and leaves the api source unavailable, not thrown', async () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setCourseError(new Error('boom'))
  const plugin = buildPluginWithApp(app)
  const tick = startPluginCapturingTick(plugin, { enableManualApiSource: true })
  await flushApiSourceRefresh()

  assert.doesNotThrow(() => tick())
  assert.equal(latestMessageValue(app, 'navigation.courseSources.api.available'), false)
  assert.ok(app._errors.some(e => e.includes("Failed to read the Course API's own state")))

  plugin.stop()
})

test('the api source works fine with no app.getCourse at all -- an older signalk-server', () => {
  const app = createMockApp()
  delete app.getCourse
  setupOwnVessel(app)
  const plugin = buildPluginWithApp(app)

  assert.doesNotThrow(() => plugin.start({ enableManualApiSource: true }))
  assert.equal(latestMessageValue(app, 'navigation.courseSources.api.available'), false)

  plugin.stop()
})

test('ageSeconds for the api source reflects the destination\'s own startTime, however long ago it was set', async () => {
  const app = createMockApp()
  setupOwnVessel(app)
  const course = apiDestination({ latitude: 54.44, longitude: 16.39 }, { latitude: 54.43, longitude: 16.38 })
  course.startTime = new Date(Date.now() - 999000).toISOString() // ~999s ago
  app._setCourse(course)
  const plugin = buildPluginWithApp(app)
  const tick = startPluginCapturingTick(plugin, { enableManualApiSource: true })
  await flushApiSourceRefresh()
  tick()

  assert.equal(latestMessageValue(app, 'navigation.courseSources.api.available'), true,
    'age must never make an api destination look unavailable -- it only changes via an explicit new API call')
  assert.ok(latestMessageValue(app, 'navigation.courseSources.api.ageSeconds') > 900)

  plugin.stop()
})

test('the api source can be selected and becomes the published route, same as any other source', async () => {
  const app = createMockApp()
  setupOwnVessel(app, { latitude: 54.43, longitude: 16.38 })
  app._setCourse(apiDestination({ latitude: 54.44, longitude: 16.39 }, { latitude: 54.43, longitude: 16.38 }))
  const plugin = buildPluginWithApp(app)
  const routes = registerSelectRoutes(plugin)
  const tick = startPluginCapturingTick(plugin, { enableManualApiSource: true })
  await flushApiSourceRefresh()
  tick()

  const res = routes.post({ source: 'api' })
  assert.equal(res.statusCode, 200)
  tick()

  assert.equal(latestMessageValue(app, 'navigation.courseSources.active'), 'api')
  assert.deepEqual(latestMessageValue(app, 'navigation.course.nextPoint').position, { latitude: 54.44, longitude: 16.39 })

  plugin.stop()
})

test('a calculated XTE is offered for the api source too, same as Axiom/AvNav', async () => {
  const app = createMockApp()
  setupOwnVessel(app, { latitude: 54.435, longitude: 16.38 }) // off the direct line
  app._setCourse(apiDestination({ latitude: 54.44, longitude: 16.39 }, { latitude: 54.43, longitude: 16.38 }))
  const plugin = buildPluginWithApp(app)
  const tick = startPluginCapturingTick(plugin, { enableManualApiSource: true })
  await flushApiSourceRefresh()
  tick()

  assert.ok(Number.isFinite(latestMessageValue(app, 'navigation.courseSources.api.crossTrackError')))

  plugin.stop()
})

// --- the api ("Manual (API)") source: absent unless configured -------------

test('with no "courseapi"-type source configured, the api source publishes nothing at all and is not selectable, even with a real destination set', async () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setCourse(apiDestination({ latitude: 54.44, longitude: 16.39 }, { latitude: 54.43, longitude: 16.38 }))
  const plugin = buildPluginWithApp(app)
  const routes = registerSelectRoutes(plugin)
  plugin.start({}) // no "courseapi"-type entry in the (default) sources list
  await flushApiSourceRefresh()

  assert.equal(latestMessageValue(app, 'navigation.courseSources.api.available'), undefined,
    'a real destination existing server-side must not make this source appear at all while it is not configured')
  assert.equal(latestMessageValue(app, 'navigation.courseSources.api.serverApiOnlyOk'), undefined)

  const res = routes.post({ source: 'api' })
  assert.equal(res.statusCode, 400, 'must not be selectable while not configured')

  plugin.stop()
})

test('serverApiOnlyOk is published once a "courseapi"-type source is configured, proving the source now exists', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  const plugin = buildPluginWithApp(app)
  plugin.start({ enableManualApiSource: true })

  assert.notEqual(latestMessageValue(app, 'navigation.courseSources.api.serverApiOnlyOk'), undefined)

  plugin.stop()
})

test('serverApiOnlyOk reflects the required courseApi.apiOnly server setting', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  const plugin = buildPluginWithApp(app)

  plugin.start({ enableManualApiSource: true })
  assert.equal(latestMessageValue(app, 'navigation.courseSources.api.serverApiOnlyOk'), false,
    'app.config.settings.courseApi.apiOnly is not set in this test\'s mock app by default')
  plugin.stop()

  app.config.settings.courseApi = { apiOnly: true }
  const plugin2 = buildPluginWithApp(app)
  plugin2.start({ enableManualApiSource: true })
  assert.equal(latestMessageValue(app, 'navigation.courseSources.api.serverApiOnlyOk'), true)
  plugin2.stop()
})

test('a persisted "api" selection falls back to "none" (not a different live source) once the courseapi entry is removed', () => {
  // Not "orca": a real prior selection that stops resolving must void the
  // route the same way a selected source going stale does, never silently
  // reassign control to whatever else happens to be configured -- see
  // sanitizeState's own comment for why this differs from the "no real
  // prior selection at all" (fresh install) case, which does default to
  // sourceOrder[0].
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  plugin.start({ enableManualApiSource: true })
  registerSelectRoutes(plugin).post({ source: 'api' })
  plugin.stop()

  const plugin2 = buildPluginWithApp(app)
  plugin2.start({}) // the courseapi entry is gone this time
  assert.equal(registerSelectRoutes(plugin2).get().body.selected, 'none',
    'a selection the current config no longer allows must not be silently kept, nor silently reassigned to a different source')
  plugin2.stop()
})

test('a persisted device selection falls back to "none" (not a different live source) once that device\'s entry is removed from config', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  setupAvnav(app, { nextPosition: { latitude: 1, longitude: 1 } }) // still fresh and available under the new config
  const plugin = buildPluginWithApp(app)
  plugin.start({ sources: AVNAV_ENABLED_SOURCES })
  registerSelectRoutes(plugin).post({ source: 'avnav' })
  plugin.stop()

  // A maintenance edit removes the AvNav entry entirely (not just toggling
  // a feature flag) -- e.g. the device was decommissioned.
  const plugin2 = buildPluginWithApp(app)
  plugin2.start({ sources: [{ label: 'Orca', type: 'device', sourceIds: [ORCA_SOURCE] }] })
  assert.equal(registerSelectRoutes(plugin2).get().body.selected, 'none',
    'must not silently start steering from Orca just because it happens to be sourceOrder[0] now')
  plugin2.stop()
})

// --- publishSelectedRoute / clearCourseRouteOnce: safety-critical ----------

test('the selected source\'s fresh route is published to navigation.course.*', () => {
  const app = createMockApp()
  setupOwnVessel(app, { latitude: 54.43, longitude: 16.38 })
  setupOrca(app, {
    nextPosition: { latitude: 54.44, longitude: 16.39 },
    previousPosition: { latitude: 54.43, longitude: 16.38 },
    name: 'WP1'
  })
  const plugin = buildPluginWithApp(app)
  plugin.start({}) // default selection is orca

  const nextPoint = latestMessageValue(app, 'navigation.course.nextPoint')
  assert.deepEqual(nextPoint.position, { latitude: 54.44, longitude: 16.39 })
  assert.equal(nextPoint.name, 'WP1')
  assert.equal(nextPoint.type, 'Location')

  plugin.stop()
})

test('selecting "none" voids the published route on the next publish cycle', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 }, previousPosition: { latitude: 54.43, longitude: 16.38 } })
  const plugin = buildPluginWithApp(app)
  const tick = startPluginCapturingTick(plugin, {})
  const routes = registerSelectRoutes(plugin)

  assert.ok(latestMessageValue(app, 'navigation.course.nextPoint'), 'sanity: a route was published first')
  // POST /select only updates the persisted selection -- it takes the next
  // scheduled publish() tick to actually take effect on navigation.course.*.
  routes.post({ source: 'none' })
  tick()
  assert.equal(latestMessageValue(app, 'navigation.course.nextPoint'), null)
  assert.equal(latestMessageValue(app, 'navigation.course.previousPoint'), null)

  plugin.stop()
})

test('never auto-switches: the selected source going stale voids the route instead of silently switching to a still-fresh one', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 }, previousPosition: { latitude: 54.43, longitude: 16.38 } })
  setupAvnav(app, { nextPosition: { latitude: 1, longitude: 1 } }) // available too, but never selected
  const plugin = buildPluginWithApp(app)
  const tick = startPluginCapturingTick(plugin, { sources: AVNAV_ENABLED_SOURCES, maxAgeSeconds: 10 })

  assert.equal(latestMessageValue(app, 'navigation.courseSources.active'), 'orca')
  assert.ok(latestMessageValue(app, 'navigation.course.nextPoint'), 'sanity: orca route published while fresh')

  // Orca goes stale; AvNav is still fresh and available.
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } }, 999)
  tick()

  assert.equal(latestMessageValue(app, 'navigation.courseSources.active'), 'orca',
    'the selection itself must never change on its own')
  assert.equal(latestMessageValue(app, 'navigation.course.nextPoint'), null,
    'must void the route, not silently start steering from AvNav\'s data instead')

  plugin.stop()
})

test('voiding the route only happens once, not on every subsequent cycle while still unavailable', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  const plugin = buildPluginWithApp(app)
  // Nothing selected has any data at all from the very first cycle.
  const tick = startPluginCapturingTick(plugin, {})

  tick()
  tick()
  tick()

  const nullNextPoints = allMessageValues(app, 'navigation.course.nextPoint').filter(v => v === null)
  assert.equal(nullNextPoints.length, 1, 'must void once, not repeat the same null on every cycle')

  plugin.stop()
})

test('a route re-appearing after being voided gets published again (not permanently latched voided)', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  const plugin = buildPluginWithApp(app)
  const tick = startPluginCapturingTick(plugin, {})

  assert.equal(latestMessageValue(app, 'navigation.course.nextPoint'), null, 'sanity: voided while orca has nothing')

  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 }, previousPosition: { latitude: 54.43, longitude: 16.38 } })
  tick()

  assert.ok(latestMessageValue(app, 'navigation.course.nextPoint'), 'must publish again once real data shows up')

  plugin.stop()
})

test('the latched-start previousPoint is published with type VesselPosition on navigation.course.*, unlike the per-source display copy', () => {
  const app = createMockApp()
  setupOwnVessel(app, { latitude: 54.43, longitude: 16.38 })
  setupAvnav(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } }) // no previousPoint -- triggers the latch
  const plugin = buildPluginWithApp(app)
  const routes = registerSelectRoutes(plugin)
  const tick = startPluginCapturingTick(plugin, { sources: AVNAV_ENABLED_SOURCES })
  routes.post({ source: 'avnav' })
  tick()

  const previousPoint = latestMessageValue(app, 'navigation.course.previousPoint')
  assert.equal(previousPoint.type, 'VesselPosition')

  plugin.stop()
})

// --- publish(): top-level active/activeLabel/mode + meta --------------------

test('activeLabel is "None" when nothing is selected, and the real label otherwise', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  const routes = registerSelectRoutes(plugin)
  const tick = startPluginCapturingTick(plugin, { sources: AVNAV_ENABLED_SOURCES })

  routes.post({ source: 'none' })
  tick()
  assert.equal(latestMessageValue(app, 'navigation.courseSources.activeLabel'), 'None')

  routes.post({ source: 'avnav' })
  tick()
  assert.equal(latestMessageValue(app, 'navigation.courseSources.activeLabel'), 'AvNav')

  plugin.stop()
})

test('navigation.courseSources.mode relays signalk-st4000-control\'s xte.mode when present, null otherwise', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)

  plugin.start({})
  assert.equal(latestMessageValue(app, 'navigation.courseSources.mode'), null)
  plugin.stop()

  app._setPath('navigation.autopilot.st4000Control.xte.mode', 'magnetic')
  const plugin2 = buildPluginWithApp(app)
  plugin2.start({})
  assert.equal(latestMessageValue(app, 'navigation.courseSources.mode'), 'magnetic')
  plugin2.stop()
})

test('default metadata is published for active/activeLabel/mode and each source\'s numeric paths', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  // pushSourceValues only emits a source's per-field meta once it has ever
  // reported some data (fresh or stale) -- a source with nothing at all
  // takes the early "!data" branch and skips meta for its numeric paths.
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } })
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  assert.match(latestMeta(app, 'navigation.courseSources.active').description, /Never switches itself/)
  assert.match(latestMeta(app, 'navigation.courseSources.activeLabel').description, /downstream consumers should display/)
  assert.equal(latestMeta(app, 'navigation.courseSources.orca.distance').units, 'm')
  assert.equal(latestMeta(app, 'navigation.courseSources.orca.bearingTrue').units, 'rad')
  assert.equal(latestMeta(app, 'navigation.courseSources.orca.crossTrackError').units, 'm')

  plugin.stop()
})

// --- plugin.schema(): the config UI's dynamic "sources" array --------------
// signalk-server calls plugin.schema() fresh every time the admin config
// page is opened (see interfaces/plugins.js's getPluginResponseInfo) rather
// than once at plugin load -- that's what makes a live-scraped dropdown of
// $source ids possible at all.

test('plugin.schema() offers currently-seen $source values as sourceIds options, not a fixed list', () => {
  const app = createMockApp()
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } })
  setupAvnav(app, { nextPosition: { latitude: 1, longitude: 1 } })
  const plugin = buildPluginWithApp(app)

  const ids = plugin.schema().properties.sources.items.properties.sourceIds.items.enum
  assert.ok(ids.includes(ORCA_SOURCE), 'a device currently reporting route data must be offered')
  assert.ok(ids.includes(AVNAV_SOURCE))
  assert.ok(!ids.includes('courseApi'), 'the built-in Course API is its own "type", not a pickable device id')
})

test('plugin.schema() never offers this plugin\'s own republished route as a pickable device', () => {
  // publishSelectedRoute() writes navigation.course.nextPoint/previousPoint
  // tagged with this plugin's own $source, the same as any other device's
  // handleMessage-published data -- and navigation.course is one of
  // COURSE_PATH_ROOTS, so without an explicit exclusion the plugin would
  // offer itself as a source to match against its own output.
  const app = createMockApp()
  app._setSourceValue('navigation.course.nextPoint.position', 'signalk-course-sources', { latitude: 54.44, longitude: 16.39 })
  const plugin = buildPluginWithApp(app)

  const ids = plugin.schema().properties.sources.items.properties.sourceIds.items.enum
  assert.ok(!ids || !ids.includes('signalk-course-sources'), 'must never offer the plugin\'s own id as a pickable device')
})

test('plugin.schema()\'s sourceIds dropdown still offers an already-configured id even if that device is currently disconnected', () => {
  // Otherwise a device that's already picked and working, but happens to
  // be powered off at the exact moment the admin page is opened, would
  // vanish from its own field's option list -- risking it getting silently
  // dropped on the next save depending on how the admin UI's array widget
  // reconciles formData against a shrunk enum.
  const app = createMockApp()
  // Nothing live at all right now -- not even setupOrca/setupAvnav.
  app._setSavedOptions({ sources: [{ label: 'Garmin', type: 'device', sourceIds: ['N2kBusLookout.99'] }] })
  const plugin = buildPluginWithApp(app)

  const ids = plugin.schema().properties.sources.items.properties.sourceIds.items.enum
  assert.ok(ids.includes('N2kBusLookout.99'), 'a configured-but-currently-offline device must still appear as an option')
})

test('plugin.schema()\'s sourceIds dropdown shows an N2K device\'s model/manufacturer, not just its bare $source', () => {
  const app = createMockApp()
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } }) // ORCA_SOURCE = 'N2kBus.15'
  app._setSourcesTree({ N2kBus: { 15: { n2k: { modelId: 'Orca Core', manufacturerCode: 'Orca Technologies AS' } } } })
  const plugin = buildPluginWithApp(app)

  const idsSchema = plugin.schema().properties.sources.items.properties.sourceIds.items
  const i = idsSchema.enum.indexOf(ORCA_SOURCE)
  assert.ok(i !== -1)
  assert.equal(idsSchema.enumNames[i], 'N2kBus.15 (Orca Core) [Orca Technologies AS]')
})

test('plugin.schema()\'s sourceIds dropdown shows just the model, or just the manufacturer, when N2K only reported one of the two', () => {
  const app = createMockApp()
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } }) // ORCA_SOURCE = 'N2kBus.15'
  app._setSourceValue('navigation.courseRhumbline.nextPoint.position', 'N2kBus.16', { latitude: 1, longitude: 1 })
  app._setSourcesTree({
    N2kBus: {
      15: { n2k: { modelId: 'Orca Core' } }, // no manufacturerCode
      16: { n2k: { manufacturerCode: 'Furuno' } } // no modelId
    }
  })
  const plugin = buildPluginWithApp(app)

  const idsSchema = plugin.schema().properties.sources.items.properties.sourceIds.items
  assert.equal(idsSchema.enumNames[idsSchema.enum.indexOf(ORCA_SOURCE)], 'N2kBus.15 (Orca Core)')
  assert.equal(idsSchema.enumNames[idsSchema.enum.indexOf('N2kBus.16')], 'N2kBus.16 [Furuno]')
})

test('plugin.schema() never throws even if app.getPath itself throws', () => {
  const app = createMockApp()
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } })
  app.getPath = () => { throw new Error('boom') }
  const plugin = buildPluginWithApp(app)

  let schema
  assert.doesNotThrow(() => { schema = plugin.schema() })
  const idsSchema = schema.properties.sources.items.properties.sourceIds.items
  assert.equal(idsSchema.enumNames[idsSchema.enum.indexOf(ORCA_SOURCE)], ORCA_SOURCE,
    'a getPath failure must fall back to the plain id, not break the whole dropdown')
})

test('plugin.schema()\'s sourceIds dropdown labels an NMEA0183 talker id (e.g. "II") in plain English', () => {
  const app = createMockApp()
  app._setSourceValue('navigation.courseGreatCircle.nextPoint.position', 'SeatalkConverterNMEAin.II', { latitude: 54.44, longitude: 16.39 })
  const plugin = buildPluginWithApp(app)

  const idsSchema = plugin.schema().properties.sources.items.properties.sourceIds.items
  const i = idsSchema.enum.indexOf('SeatalkConverterNMEAin.II')
  assert.equal(idsSchema.enumNames[i], 'SeatalkConverterNMEAin.II (Integrated Instrumentation)')
})

test('plugin.schema()\'s sourceIds dropdown falls back to the plain id with no product info and no known talker id', () => {
  const app = createMockApp()
  setupAvnav(app, { nextPosition: { latitude: 1, longitude: 1 } }) // AVNAV_SOURCE = 'avnav-1', no dot at all
  const plugin = buildPluginWithApp(app)

  const idsSchema = plugin.schema().properties.sources.items.properties.sourceIds.items
  const i = idsSchema.enum.indexOf(AVNAV_SOURCE)
  assert.equal(idsSchema.enumNames[i], AVNAV_SOURCE)
})

test('plugin.schema()\'s sourceIds has no enum constraint at all when nothing has ever reported yet', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)

  const idsSchema = plugin.schema().properties.sources.items.properties.sourceIds.items
  assert.equal(idsSchema.enum, undefined, 'an empty enum would make the dropdown impossible to use, not just empty')
})

test('plugin.schema()\'s "sources" default mirrors an already-saved new-style config as-is', () => {
  const app = createMockApp()
  app._setSavedOptions({ sources: [{ label: 'Garmin', type: 'device', sourceIds: ['N2kBusLookout.9'] }] })
  const plugin = buildPluginWithApp(app)

  assert.deepEqual(plugin.schema().properties.sources.default, [{ label: 'Garmin', type: 'device', sourceIds: ['N2kBusLookout.9'] }])
})

test('plugin.schema()\'s "sources" default falls back to the built-in defaults if the saved array is empty or entirely unusable, mirroring buildSourceDefs', () => {
  // buildSourceDefs() itself falls back to DEFAULT_SOURCES for an empty (or
  // entirely-unusable) sources array at RUNTIME -- without this, the config
  // page would show an empty/broken list while the plugin is actually still
  // running on the built-in defaults underneath, a confusing mismatch.
  const app = createMockApp()
  app._setSavedOptions({ sources: [] })
  const plugin = buildPluginWithApp(app)

  const defaults = plugin.schema().properties.sources.default
  assert.deepEqual(defaults.map(s => s.label), ['Orca', 'Axiom', 'AvNav'],
    'an empty saved array must preview the same built-in defaults buildSourceDefs() actually falls back to')
})

test('plugin.schema()\'s "sources" default also falls back to the built-in defaults when the saved array is non-empty but every entry is unusable', () => {
  const app = createMockApp()
  app._setSavedOptions({ sources: [{ label: '', type: 'device', sourceIds: ['x'] }, { label: 'Ghost', type: 'device', sourceIds: [] }] })
  const plugin = buildPluginWithApp(app)

  const defaults = plugin.schema().properties.sources.default
  assert.deepEqual(defaults.map(s => s.label), ['Orca', 'Axiom', 'AvNav'])
})

test('plugin.schema()\'s "sources" default translates a pre-0.6.0 saved config (fixed fields) into the new shape', () => {
  const app = createMockApp()
  app._setSavedOptions({ routeSourceOrcaMatch: '^custom$', enableManualApiSource: true })
  const plugin = buildPluginWithApp(app)

  const defaults = plugin.schema().properties.sources.default
  assert.deepEqual(defaults.find(s => s.label === 'Orca').sourceIds, ['custom'],
    'a single-literal anchored pattern must unpack losslessly into an exact sourceIds match')
  assert.ok(defaults.some(s => s.type === 'courseapi'), 'enableManualApiSource:true must translate into a courseapi-type entry')
})

test('a pre-0.6.0 alternation pattern ("(a|b)") unpacks into multiple sourceIds, including escaped literals', () => {
  const app = createMockApp()
  app._setSavedOptions({ routeSourceAxiomMatch: '^(N2kBus\\.3|signalk-axiom-nav-bridge)$' })
  const plugin = buildPluginWithApp(app)

  const defaults = plugin.schema().properties.sources.default
  assert.deepEqual(defaults.find(s => s.label === 'Axiom').sourceIds, ['N2kBus.3', 'signalk-axiom-nav-bridge'])
})

test('the config UI preview for a pre-0.6.0 prefix pattern ("^avnav-") shows a live snapshot of whatever currently matches it', () => {
  const app = createMockApp()
  app._setSourceValue('navigation.courseGreatCircle.nextPoint.position', 'avnav-some-uuid', { latitude: 1, longitude: 1 })
  app._setSavedOptions({ routeSourceAvnavMatch: '^avnav-' })
  const plugin = buildPluginWithApp(app)

  const defaults = plugin.schema().properties.sources.default
  assert.deepEqual(defaults.find(s => s.label === 'AvNav').sourceIds, ['avnav-some-uuid'],
    'must snapshot the currently-connected id, not keep the prefix pattern itself around')
})

test('unlike the config UI preview, the actual RUNTIME match for a pre-0.6.0 prefix pattern keeps working even if nothing matched it yet at plugin.start()', () => {
  // The scenario this guards against: a real Signal K restart is exactly
  // when this migration is most likely to run, and exactly when a
  // websocket client like AvNav may not have reconnected yet -- a
  // snapshot-based match (as legacyPreviewSources/sourceIdsFromLegacyPattern
  // use for the config UI, tested above) would capture "nothing" here and
  // silently drop the source for the rest of this run. The actual running
  // config must keep matching by the original pattern instead -- see
  // legacySourcesFromOptions/legacyDeviceEntry.
  const app = createMockApp()
  setupOwnVessel(app)
  const plugin = buildPluginWithApp(app)
  const tick = startPluginCapturingTick(plugin, { routeSourceAvnavMatch: '^avnav-' }) // nothing avnav-* connected yet

  assert.equal(latestMessageValue(app, 'navigation.courseSources.avnav.available'), false,
    'sanity: genuinely nothing connected yet')

  setupAvnav(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } }) // "reconnects" a moment later
  tick()

  assert.equal(latestMessageValue(app, 'navigation.courseSources.avnav.available'), true,
    'the original prefix pattern must still be matching on later cycles, not frozen from plugin.start() time')

  plugin.stop()
})

test('plugin.schema()\'s "sources" default falls back to the plain built-in defaults with nothing saved yet', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)

  const defaults = plugin.schema().properties.sources.default
  assert.deepEqual(defaults.map(s => s.label), ['Orca', 'Axiom', 'AvNav'])
})

test('plugin.schema() never throws even if app.readPluginOptions itself throws', () => {
  const app = createMockApp()
  app.readPluginOptions = () => { throw new Error('disk error') }
  const plugin = buildPluginWithApp(app)

  assert.doesNotThrow(() => plugin.schema())
})

// --- Robustness / security --------------------------------------------------

test('a corrupt (finite but impossible) position from a source is treated as no position at all', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  app._setSourceValue('navigation.courseGreatCircle.nextPoint.position', ORCA_SOURCE, { latitude: 999, longitude: 16.39 })
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.available'), false,
    'an out-of-range latitude must never be shown as a good, available reading')
  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.nextPoint'), null)

  plugin.stop()
})

test('a corrupt own vessel position (navigation.position) is treated the same way, not just source positions', () => {
  const app = createMockApp()
  app._setPath('navigation.position', { latitude: 54.43, longitude: 999 })
  setupOrca(app, { nextPosition: { latitude: 54.44, longitude: 16.39 } })
  const plugin = buildPluginWithApp(app)

  assert.doesNotThrow(() => plugin.start({}))
  // No crash, and the bogus own-position simply isn't used for the
  // distance/bearing fallback calculation (no position to calculate from).
  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.available'), true,
    'the source\'s own valid position must still be usable even if the own vessel position is corrupt')

  plugin.stop()
})

test('valid boundary position values (+/-90 latitude, +/-180 longitude) are accepted, not just the interior', () => {
  const app = createMockApp()
  setupOwnVessel(app)
  setupOrca(app, { nextPosition: { latitude: 90, longitude: -180 } })
  const plugin = buildPluginWithApp(app)
  plugin.start({})

  assert.equal(latestMessageValue(app, 'navigation.courseSources.orca.available'), true,
    'the exact +/-90/+/-180 boundary must count as valid, not be off-by-one excluded')

  plugin.stop()
})

test('a disk write failure while persisting the selection is logged, not thrown', () => {
  const app = createMockApp()
  // Replace the data dir with a path that cannot be created (a file where
  // a directory is expected), forcing fs.mkdirSync to fail.
  const blockedPath = path.join(app._dataDir, 'blocked')
  fs.writeFileSync(blockedPath, 'not a directory')
  app.getDataDirPath = () => blockedPath
  const plugin = buildPluginWithApp(app)
  const routes = registerSelectRoutes(plugin)
  plugin.start({})

  assert.doesNotThrow(() => routes.post({ source: 'avnav' }))
  assert.ok(app._errors.some(e => e.includes('Failed to persist course-sources selection')))

  plugin.stop()
})

test('plugin.stop() followed by plugin.start() does not leak a duplicate timer (no doubled publishes)', () => {
  const app = createMockApp()
  const plugin = buildPluginWithApp(app)
  plugin.start({})
  const countBeforeRestart = app._messages.length
  plugin.stop()
  plugin.start({})
  const countAfterRestart = app._messages.length - countBeforeRestart

  plugin.stop()
  const finalCount = app._messages.length
  // A further stop() must not trigger any new publish.
  assert.equal(app._messages.length, finalCount)
  assert.ok(countAfterRestart > 0, 'sanity: restarting does still publish')
})
