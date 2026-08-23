# Course Sources

Owns "which of the boat's known course/route sources is currently
steering", shows them all side by side on a mobile dashboard, and
republishes the chosen one into `navigation.course.previousPoint`/
`nextPoint` (the standard Course API paths). `signalk-st4000-control` was
reduced to just consuming those paths (plus `course-provider`'s
`calcValues` computed from them) for its XTE/NMEA output -- it no longer
knows any of the sources configured here exist.

Which sources exist is entirely config-driven, a "sources" array in this
plugin's own settings -- there is no fixed list baked into the code. Each
entry is either:

- a **device** source: any N2K/NMEA0183 (or other) unit whose route data
  lands on the standard Signal K course paths, identified by its `$source`
  -- pick one or more from a dropdown built from devices currently seen
  reporting route data (N2K entries show their model/manufacturer, e.g.
  "N2kBus.15 (Orca Core) [Orca Technologies AS]"; NMEA0183 entries show
  their talker id in plain English, e.g. "...II (Integrated
  Instrumentation)"). There is deliberately no free-text/regex field --
  see "AvNav" below for the one real consequence of that, or
- the **Signal K v2 Course API** itself (`type: "courseapi"`) -- any client
  that calls `setDestination()`/`activateRoute()`, e.g. Freeboard-SK's
  "click chart to navigate". At most one such entry has any effect.

A fresh install defaults to two working device entries matching this
project's own boat (Orca on N2K src 15, Axiom on N2K src 3) plus an AvNav
entry with no device picked yet (see "AvNav" below for why) -- edit or
remove them freely; the one thing that IS special-cased is Orca's own
`allowCalculatedXte: false` (see "`previousPoint`/XTE fallbacks" below),
carried along automatically even after you save the config form.

Each device entry also has an "allowCalculatedXte" switch (on by default):
whether this plugin should compute its own cross-track error from
position when the device itself doesn't report one. Leave it on unless a
device's own XTE (when present) is always trustworthy enough that a
calculated fallback would just be redundant or less accurate -- Orca's
default entry is the one case where that's true out of the box.

> **Setup requirement, not shipped by this plugin:** a `"courseapi"`-type
> entry needs `"courseApi": { "apiOnly": true }` in the Signal K server's
> own `settings.json`. This lives outside this repo (server-level config,
> not plugin config) and is easy to forget on a reinstall or a fresh
> instance -- without it, that source silently misbehaves (see "Why this
> plugin is the only writer" below for what goes wrong). Device sources
> work fine either way. This plugin cannot set that server setting for you
> (no documented API for it) -- but its dashboard card for that source
> shows whether the precondition is currently met, so a missing setting
> shows up as a visible warning instead of a silently broken source.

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
itself. That includes a persisted selection whose entry disappears from
config (renamed, or removed outright, e.g. a decommissioned device) --
`sanitizeState()` falls back to `"none"`, voiding the route the same way a
selected source going stale does, never to a *different* configured
source just because it happens to be first in the list. A genuinely fresh
install (no prior selection at all yet) is the one case that does default
to the first configured source, since nothing was ever actually steering
from anything yet.

## `previousPoint` when a source only supplies a destination

AvNav in particular sometimes only supplies `nextPoint`, no distinct
track-start. Rather than treat the whole route as unavailable,
`getLatchedPreviousPosition()` latches "own position the first time this
exact `nextPoint` was seen" as the start (re-latching whenever the
destination itself changes), published with `type: "VesselPosition"` rather
than `"Location"` to mark it as invented. Latched per source id so the
configured sources' latches don't clobber each other on the dashboard.

## AvNav: no free-text pattern means no fixed default

Every device source's `sourceIds` are exact `$source` matches, picked from
a dropdown -- deliberately no regex/free-text field, so nobody configuring
this plugin ever needs to know what a `$source` even is, let alone write a
pattern for one. The one real cost: AvNav's own `$source` is
`avnav-<a random per-install uuid>`, so there is no fixed id to bundle as
a working default the way Orca/Axiom's are. The built-in "AvNav" entry
ships with an empty `sourceIds`: present as a row in the config form (so
it's not forgotten), but with nothing to match, `buildSourceDefs` skips it
entirely -- no `navigation.courseSources.avnav.*` tree, no dashboard card
at all, not merely a disabled/greyed-out one. Open the dropdown once AvNav
has connected, pick its current id, and save to make the card appear. If AvNav is ever reinstalled or reconnects with a new id,
the fix is the same manual step again -- picking the new one from the
(by-then-updated) dropdown -- there is no way for this plugin to do that
for you automatically without the old prefix-matching mechanism back.

## Manual (API): the `"courseapi"` source type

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
`getSelfPath()`/`selectedNode()` -- and therefore every device source's own
`$source` matching -- reads from. An earlier version of this source tried
to match `$source: "courseApi"` via the same `coursePaths`/regex mechanism
as a device source; that could never have worked, regardless of the regex,
because the v1 view it reads from never receives this data at all.

So a `"courseapi"`-type source is the one kind that calls `app.getCourse()`
directly (the official method for exactly this) instead of going through
`getSourceData()` -- it has no `sourceIds` of its own, and
there is only ever one Course API to read from regardless of how many
`"courseapi"`-type entries end up in the config (only the first counts,
see `buildSourceDefs`). Requires `courseApi.apiOnly: true` (see above) for
a different reason than the v1/v2 split: without it, the core module also
auto-claims destinations from any device's raw NMEA broadcasts, which
would show up here despite no human having used an API client at all.

**Never goes stale.** A chart click is a one-shot PUT, not a continuously
broadcasting NMEA sentence -- `getCourse()`'s state only changes when the
destination actually *changes*, there is no heartbeat to compare against
`maxAgeSeconds` the way a device source's freshness check needs.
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

### Turning it on: add a `"courseapi"`-type entry, watch for the precondition warning

There's no separate on/off toggle any more -- adding a `"courseapi"`-type
entry to the `sources` array *is* turning it on, same as adding any device
entry turns that device on; removing it removes the card from the
dashboard entirely, same as any other source. It's not in the built-in
defaults, so a fresh install doesn't show it until you add one.

The one thing this plugin still can't do for you is the *server-level*
`courseApi.apiOnly` setting (see the callout at the top of this file) --
rather than guess at or silently rewrite a setting in a file it doesn't
own, the id this entry gets (fixed as `"api"` regardless of its display
label, since there's only ever one Course API) also publishes
`navigation.courseSources.api.serverApiOnlyOk`, and the webapp turns
`serverApiOnlyOk: false` into a visible warning on that source's card
instead of it just quietly never becoming available with no explanation
why. The plugin's own status line carries the same warning for anyone only
watching the admin plugin list.

## Signal K paths published

- `navigation.course.previousPoint` / `navigation.course.nextPoint` --
  the selected source's route, or `null` while unavailable/`"none"`
- `navigation.courseSources.active` -- the persisted selection (one of the
  configured sources' auto-derived ids, e.g. `"avnav"`, or `"none"`), a raw
  key meant for this plugin's own matching, not for display. An id is
  slugified from its entry's display name (`"Axiom Nav"` -> `"axiom-nav"`),
  with a `-2`/`-3`/... suffix only when two entries' labels collide -- a
  reorder of the `sources` array can only ever change which entry gets
  which suffix if such a collision already exists, not otherwise
- `navigation.courseSources.activeLabel` -- the selected source's
  configured display name (e.g. `"AvNav"`), or `"None"`. The one downstream
  consumers (currently `signalk-st4000-control`'s webapp) should actually
  display -- keeps them from needing their own copy of the source list
- `navigation.courseSources.mode` -- mirrors `signalk-st4000-control`'s
  control mode (`route`/`magnetic`/`gps`), informational only; the selected
  course source only drives the autopilot while this is `route`
- `navigation.courseSources.<id>.label` -- that source's configured display
  name, published unconditionally (even with no data at all) -- the
  webapp uses this instead of a hardcoded id-to-name table, so it never
  needs updating when a source is added, renamed or removed
- `navigation.courseSources.<id>.available` / `.ageSeconds` (published even
  when stale, so a quiet source shows "last seen 3 days ago" instead of
  going blank) / `.routeName` / `.previousPoint` / `.nextPoint` /
  `.distance` (m) / `.bearingTrue` (rad) / `.bearingMagnetic` (rad) /
  `.crossTrackError` (m)
- `navigation.courseSources.api.serverApiOnlyOk` -- only published for a
  configured `"courseapi"`-type source (fixed id `"api"`), see above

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
one-time migration from `signalk-st4000-control`'s legacy file, the
`sources` config array (auto-derived/deduplicated ids, `sourceIds`
matching including multiple ids on one entry, an entry with an empty
`sourceIds` being skipped rather than crashing `plugin.start`, an empty
array falling back to the built-in defaults, the `"courseapi"`-type
entry's fixed id and "only the first one counts" rule, and the two-tier
translation of a pre-0.6.0 config's fixed regex fields, split by where it's
used: an exact-literal alternation unpacks losslessly either way; a genuine
pattern like AvNav's own prefix keeps matching by that original pattern
continuously for the actual *running* config (no live-snapshot race at
`plugin.start()` time, verified with a test that connects the device only
on a *later* publish cycle), but does take a one-time live snapshot for the
config UI's own *preview* default, where that's safe since a human only
ever opens that page well after boot), `plugin.schema()`'s own dynamic
`sourceIds` dropdown (including its N2K model/manufacturer and NMEA0183
talker-id labels, staying populated with an already-configured-but-
currently-offline device's id, and graceful fallback when `app.getPath` is
unavailable or throws) and config-aware `sources` default, and -- the
largest part --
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
itself only ever changes via `POST /select`. The same guarantee is tested
for a persisted selection whose entry disappears from config entirely
(falls back to `"none"`, not to a different configured source), and for
Orca's `allowCalculatedXte: false` surviving a save round-trip through the
actual `plugin.schema()` shape, not just the internal defaults constant.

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
