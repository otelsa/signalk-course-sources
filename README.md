# Course Sources

Owns "which of the boat's three known course/route sources -- **Orca**
(N2K src 15), **Axiom** (N2K src 3 / `signalk-axiom-nav-bridge`), **AvNav**
(WS client, `avnav-*`) -- is currently steering", shows all three side by
side on a mobile dashboard, and republishes the chosen one into
`navigation.course.previousPoint`/`nextPoint` (the standard Course API
paths). `signalk-st4000-control` was reduced to just consuming those paths
(plus `course-provider`'s `calcValues` computed from them) for its XTE/NMEA
output -- it no longer knows Orca/Axiom/AvNav exist.

## Why this plugin is the only writer of `navigation.course.*`

Two independently-arbitrating plugins both writing the same
`navigation.course.*` paths -- Orca vs. Axiom vs. AvNav, no arbitration --
was the actual mechanism behind the boat's "autopilot amok" course-indicator
swing this plugin's investigation started from. So there is exactly one
writer, one persisted selection (`control-state.json` under this plugin's
data dir, survives Signal K restarts), and `priorities.json`'s
`priorityOverrides` for `navigation.course.previousPoint`/`nextPoint` points
here.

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
three sources' latches don't clobber each other on the dashboard.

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
- `navigation.courseSources.<orca|axiom|avnav>.available` /
  `.ageSeconds` (published even when stale, so a quiet source shows
  "last seen 3 days ago" instead of going blank) / `.routeName` /
  `.previousPoint` / `.nextPoint` / `.distance` (m) / `.bearingTrue` (rad) /
  `.bearingMagnetic` (rad) / `.crossTrackError` (m)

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
