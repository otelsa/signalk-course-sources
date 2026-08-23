# Course Sources

Owns "which of the boat's four known course/route sources -- **Orca**
(N2K src 15), **Axiom** (N2K src 3 / `signalk-axiom-nav-bridge`), **AvNav**
(WS client, `avnav-*`), **Manual (API)** (any Signal K v2 Course API client,
e.g. Freeboard-SK's "click chart to navigate") -- is currently steering",
shows all four side by side on a mobile dashboard, and republishes the
chosen one into `navigation.course.previousPoint`/`nextPoint` (the standard
Course API paths). `signalk-st4000-control` was reduced to just consuming
those paths (plus `course-provider`'s `calcValues` computed from them) for
its XTE/NMEA output -- it no longer knows any of the four sources exist.

> **Setup requirement, not shipped by this plugin:** the "Manual (API)"
> source needs `"courseApi": { "apiOnly": true }` in the Signal K server's
> own `settings.json`. This lives outside this repo (server-level config,
> not plugin config) and is easy to forget on a reinstall or a fresh
> instance -- without it, the fourth source silently misbehaves (see "Why
> this plugin is the only writer" below for what goes wrong). The other
> three sources work fine either way. This plugin cannot set that server
> setting for you (no documented API for it) -- but it also **won't offer
> the source at all** unless you explicitly turn on its own
> `enableManualApiSource` config option (off by default), and once you do,
> its dashboard card shows whether the server-side precondition is
> currently met, so a missing setting shows up as a visible warning instead
> of a silently broken source.

## Why this plugin is the only writer of `navigation.course.*`

Two independently-arbitrating plugins both writing the same
`navigation.course.*` paths -- Orca vs. Axiom vs. AvNav, no arbitration --
was the actual mechanism behind the boat's "autopilot amok" course-indicator
swing this plugin's investigation started from. So there is exactly one
writer, one persisted selection (`control-state.json` under this plugin's
data dir, survives Signal K restarts), and `priorities.json`'s
`priorityOverrides` for `navigation.course.previousPoint`/`nextPoint` points
here.

**A previously undocumented fourth potential decision-maker, though not
actually a v1 priority race**: `signalk-server` itself ships a built-in
Course API module (`api/course`) that, unless `courseApi.apiOnly` is set to
`true` in `settings.json`, independently watches
`navigation.courseRhumbline`/`courseGreatCircle` from NMEA0183/NMEA2000-
tagged sources and decides its own "current destination" from them --
completely unaware of this plugin's own selection. This does *not* compete
with this plugin's writes via `priorities.json` the way Orca vs. Axiom vs.
AvNav did, though: the core module always publishes
`navigation.course.nextPoint`/`previousPoint` with `SKVersion: v2`, a
representation `app.getSelfPath()` (and therefore this plugin's own reads,
and the priority pin) never sees at all -- see "Manual (API)" below for how
that was actually confirmed, the hard way. So `courseApi.apiOnly: true`
isn't protecting a priority race that was never there; it's making sure the
core module's *own* separate "what's the current destination" state (which
`app.getCourse()`/the "Manual (API)" source and any other v2-native
consumer like `course-provider` reads) only ever reflects a genuine,
explicit `setDestination()`/`activateRoute()` call, not an auto-detected
guess from the same raw NMEA sources this plugin already arbitrates more
carefully.

## Selection safety

Guaranteed by `getSourceData()`/`publishSelectedRoute()`:

- if the selected source has no fresh course data right now, the published
  route is voided (once, not repeated) -- it does **not** fall back to a
  different source
- if the selected source's data goes stale or disappears while selected,
  same thing -- it stays selected, nothing switches automatically
- the void-once logic defaults to "assume there might be a stale route from
  before a restart" on the very first publish after `plugin.start()`, so a
  Signal K restart landing exactly while the selected source is down still
  clears any leftover coordinates instead of silently doing nothing because
  this process instance doesn't remember publishing them

Selecting a different source, or "no route", is always a deliberate action
via this plugin's webapp (`POST /plugins/signalk-course-sources/select`,
requires Signal K login) -- nothing here ever changes the selection by
itself.

## `previousPoint` when a source only supplies a destination

AvNav in particular sometimes only supplies `nextPoint`, no distinct
track-start. Rather than treat the whole route as unavailable,
`getLatchedPreviousPosition()` latches "own position the first time this
exact `nextPoint` was seen" as the start (re-latching whenever the
destination itself changes), published with `type: "VesselPosition"` rather
than `"Location"` to mark it as invented. Latched per source id so the
four sources' latches don't clobber each other on the dashboard.

## Manual (API): the fourth source

Any Signal K v2 Course API client -- in practice, Freeboard-SK's "click the
chart to navigate" or "activate route" -- calls the core server's
`setDestination()`/`activateRoute()`. **This does not land in
`navigation.course.nextPoint`/`previousPoint` on the v1 side at all** --
confirmed against the actual running server, not assumed: a real
`setDestination()` call showed up immediately at
`GET /signalk/v2/api/vessels/self/navigation/course`, but
`app.getSelfPath('navigation.course.nextPoint')` kept returning this
plugin's own last-published (`null`) value, unchanged, indefinitely.
`handleMessage(..., SKVersion.v2)` deliberately keeps v2 Course API state in
a separate representation from the v1 delta/full-data-model that
`getSelfPath()`/`selectedNode()` -- and therefore the other three sources'
own `$source` matching -- reads from. An earlier version of this source
tried to match `$source: "courseApi"` via the same `coursePaths`/regex
mechanism as the other three; that could never have worked, regardless of
the regex, because the v1 view it reads from never receives this data at
all.

So this is the one source that calls `app.getCourse()` directly (the
official method for exactly this) instead of going through
`getSourceData()`. Requires `courseApi.apiOnly: true` (see above) for a
different reason than the v1/v2 split: without it, the core module also
auto-claims destinations from Orca/Axiom's raw NMEA broadcasts, which would
show up here as "Manual (API)" despite no human having used an API client
at all.

**Never goes stale.** A chart click is a one-shot PUT, not a continuously
broadcasting NMEA sentence -- `getCourse()`'s state only changes when the
destination actually *changes*, there is no heartbeat to compare against
`maxAgeSeconds` the way the other three sources' freshness check needs.
This source is available for as long as `getCourse()` holds a destination,
however long ago it was set; `ageSeconds` (derived from the destination's
own `startTime`) is still shown on the dashboard for information.

**Refreshed once per publish cycle, not read live.** `app.getCourse()` is
async; the rest of this plugin is synchronous end-to-end, and making
`publish()` itself async would mean `plugin.start()`'s first publish no
longer finishes before `start()` returns -- a real behavioral change to the
plugin lifecycle, not just an implementation detail. Instead, a background
refresh kicked off at the start of every `publish()` call updates a cached
value that the *next* cycle reads -- at most one `updateIntervalMs` (a
second, by default) behind, which does not matter for a source that only
changes on an explicit human action anyway. One consequence worth knowing:
right after a Signal K restart, this source can briefly show unavailable
for a few seconds while the core module's own async restore-from-disk
finishes -- it self-corrects on its own within a cycle or two, the same
"void once, republish once real data reappears" behavior as any other
source recovering from a stale reading.

### Turning it on: `enableManualApiSource`, and its own precondition display

Off by default. With it off, the source is not just hidden -- `available`
stays `false` regardless of whether a real destination exists server-side,
and `POST /select`/a persisted selection pointing at `"api"` is rejected
(falls back to `"orca"`, the same as any other invalid value). Two config
switches genuinely have to agree for this source to work at all
(`enableManualApiSource` here, `courseApi.apiOnly` on the server) -- rather
than make this plugin guess at or silently rewrite a setting in a file it
doesn't own, its dashboard shows both pieces of state directly:

- `navigation.courseSources.api.enabled` -- this plugin's own config toggle
- `navigation.courseSources.api.serverApiOnlyOk` -- whether the server-side
  precondition is currently met

The webapp turns a mismatch (`enabled: true`, `serverApiOnlyOk: false`)
into a visible warning on the "Manual (API)" card instead of a source that
just quietly never becomes available with no explanation why. The plugin's
own status line carries the same warning for anyone only watching the
admin plugin list.

## Signal K paths published

- `navigation.course.previousPoint` / `navigation.course.nextPoint` --
  the selected source's route, or `null` while unavailable/`"none"`
- `navigation.courseSources.active` -- the persisted selection
  (`orca`/`axiom`/`avnav`/`none`), a raw key meant for this plugin's own
  matching, not for display
- `navigation.courseSources.activeLabel` -- `SOURCE_DEFS[id].label` (e.g.
  `"AvNav"`), or `"None"`. The one downstream consumers (currently
  `signalk-st4000-control`'s webapp) should actually display -- keeps them
  from needing their own copy of the source list, so adding a fourth
  source here (a B&G plotter, say) never requires a matching change
  downstream, only a new `SOURCE_DEFS` entry and match pattern in this
  plugin
- `navigation.courseSources.mode` -- mirrors `signalk-st4000-control`'s
  control mode (`route`/`magnetic`/`gps`), informational only; the selected
  course source only drives the autopilot while this is `route`
- `navigation.courseSources.<orca|axiom|avnav|api>.available` /
  `.ageSeconds` (published even when stale, so a quiet source shows
  "last seen 3 days ago" instead of going blank) / `.routeName` /
  `.previousPoint` / `.nextPoint` / `.distance` (m) / `.bearingTrue` (rad) /
  `.bearingMagnetic` (rad) / `.crossTrackError` (m)
- `navigation.courseSources.api.enabled` / `.serverApiOnlyOk` -- the two
  preconditions for the "Manual (API)" source, see above

All of the above except the actual `POST /select` are plain vessel-data
paths -- readable via
`/signalk/v1/api/vessels/self/navigation/courseSources` (and
`.../navigation/course`) without login, same as heading/position.

## Geo math

Distance and great-circle bearing use
[`geolib`](https://www.npmjs.com/package/geolib) rather than hand-rolled
haversine/bearing formulas -- the same functions used to be duplicated
near-verbatim across this plugin, `signalk-st4000-control`, and
`signalk-dock-simulator`. `EARTH_RADIUS_M` matches geolib's own
WGS84-equatorial-radius constant (was the mean radius before; the
~7km/0.11% difference doesn't matter at these distances) so every geolib
call and this plugin's own remaining `calculateCrossTrackErrorFrom`
(geolib has no *signed* cross-track function, only an unsigned
`getDistanceFromLine`) agree on the same sphere.

## Webapp

Mobile-first, tuned for a phone at the helm (tested against a Samsung S24's
~390-412 CSS px portrait viewport): one column, ≥48px touch targets,
`env(safe-area-inset-*)` padding, dark theme by default with a day toggle,
tabular numerals for the live readouts. Selecting a source requires a
second, explicit confirm tap (bottom sheet) -- no single accidental tap can
change what the autopilot is steering from.

## Testing

`test/index.test.js` uses Node's built-in test runner (`node --test`, no
added dependency) -- run with `npm test`. Covers the REST API
(GET/POST `/select`, including rejection of an unrecognised or
prototype-pollution-shaped `source`), control-state persistence and the
one-time migration from `signalk-st4000-control`'s legacy file, regex
match compilation (including an invalid pattern falling back to the
default rather than crashing `plugin.start`), and -- the largest part --
`getSourceData`'s freshness/fallback logic: the fresh-vs-stale
last-known-display distinction, `coursePaths` fallback order (including
Axiom's legacy `navigation.axiomBridge`), the calculated-XTE/distance/
bearing fallbacks (and that a source's own `0` isn't replaced by them),
the previousPoint latch (stays put across cycles with the same
destination, re-latches on a real advance), the sequential fallback
waypoint id, and the multi-source `values{}` merge (including a
single-source node with no `values{}` at all, and two matching entries
where the newer one must win).

The safety-critical behavior gets its own explicit tests: a fresh route
is only ever published for the *selected* source, `"none"` and a stale
selected source both void the route, voiding happens once and not on
every subsequent cycle, and -- the specific bug this whole project
started from -- **the selected source going stale never causes a
silent switch to a different, still-available one**; the selection
itself only ever changes via `POST /select`.

### Input validation

Position fields (a source's own next/previousPoint, and this vessel's own
`navigation.position`) are range-checked with `isValidLatitude`/
`isValidLongitude` (`-90..90`/`-180..180`), not just `isFiniteNumber` --
matching `signalk-st4000-control`'s own `getFreshPosition`/`toLatLon`.
A corrupt-but-finite coordinate (e.g. `latitude: 999`, a stray upstream
bug rather than malformed wire data -- this plugin never touches raw
NMEA/N2K itself) is treated as no position at all: `available` goes
`false` for that source and its `nextPoint`/`previousPoint` publish as
`null`, the same as if the source had reported nothing. Before this was
added, `getSourceData()` only checked finiteness, so a corrupt-but-finite
position was shown as a valid, "available" waypoint on the dashboard --
it could never actually reach the AP either way, since
`signalk-st4000-control`'s own read of `navigation.course.nextPoint`
already range-checks, but the dashboard itself would have been wrong.

`.github/workflows/signalk-ci.yml` runs this via Signal K's official
reusable plugin CI workflow on every push -- Linux (x64 + arm64), macOS,
Windows, and armv7 (Cerbo GX).
