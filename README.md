# Course Sources

Read-only dashboard for the boat's three known course/route sources --
**Orca** (N2K src 15), **Axiom** (N2K src 3 / `signalk-axiom-nav-bridge`),
**AvNav** (WS client, `avnav-*`) -- shown side by side with a mobile picker
to choose which one the autopilot should steer from.

## Why this plugin does not write `navigation.course.*` itself

`signalk-st4000-control` already is the single writer of
`navigation.course.previousPoint`/`nextPoint` (backed by a
`priorityOverrides` entry in `priorities.json`), already persists the chosen
`routeSource` to disk (`control-state.json`, survives restarts), and already
guarantees the two safety properties this was built for:

- if the selected source has no fresh course data, it does **not** fall
  back to a different source -- route mode just goes quiet (`no_source`)
- if the selected source's data goes stale or disappears, same thing:
  it stays selected, it does not auto-switch

Reimplementing that in a second plugin would mean two independently
persisted "current route source" states that can disagree -- precisely the
multi-writer situation (Orca vs. Axiom vs. AvNav all writing
`navigation.course*` paths with no arbitration) that caused the boat's
"autopilot amok" course-indicator swing this plugin's investigation started
from.

So this plugin only *reads* (mirroring st4000-control's own
`ROUTE_SOURCES` match patterns so the two never disagree about what "Orca"
counts as), and for the actual switch, its webapp calls
`signalk-st4000-control`'s own `/plugins/signalk-st4000-control/state`
endpoint directly from the browser -- same origin, same login session, same
already-vetted safe behavior. There is exactly one writer, one persisted
selection, in the whole system.

If `signalk-st4000-control` is ever replaced, point `CONTROL_ENDPOINT` in
`public/app.js` at whatever replaces it (keeping the same
`{mode, routeSource}` POST contract), or extend this plugin to become the
writer itself -- in which case `signalk-st4000-control`'s own
`publishCourseRoute()` needs to be disabled first, and the
`priorityOverrides` entry repointed, to keep it a single writer.

## Signal K paths published

- `navigation.courseSources.active` -- mirrors `signalk-st4000-control`'s
  currently selected route source (`orca`/`axiom`/`avnav`/`none`)
- `navigation.courseSources.mode` -- mirrors its control mode
  (`route`/`magnetic`/`gps`); route-source selection only drives the
  autopilot while this is `route`
- `navigation.courseSources.<orca|axiom|avnav>.available` -- fresh within
  `maxAgeSeconds`
- `navigation.courseSources.<...>.ageSeconds` -- age of the most recent
  data from that source, published even when `available` is false, so a
  source that's gone quiet still shows "last seen 3 days ago" instead of
  going blank
- `navigation.courseSources.<...>.routeName` / `.previousPoint` /
  `.nextPoint` / `.distance` (m) / `.bearingTrue` (rad) /
  `.bearingMagnetic` (rad) / `.crossTrackError` (m)

All of the above are plain vessel-data paths -- readable via
`/signalk/v1/api/vessels/self/navigation/courseSources` without login
(`allow_readonly`), same as heading/position. Only the actual source switch
(`POST /plugins/signalk-st4000-control/state`) requires being logged in to
Signal K, which the webapp detects (401/403) and falls back to a read-only
view with the confirm buttons disabled -- mirroring
`signalk-st4000-control`'s own webapp behavior exactly.

## Webapp

Mobile-first, tuned for a phone at the helm (tested against a Samsung S24's
~390-412 CSS px portrait viewport): one column, ≥48px touch targets,
`env(safe-area-inset-*)` padding, dark theme by default with a day toggle,
tabular numerals for the live readouts. Selecting a source requires a
second, explicit confirm tap (bottom sheet) -- no single accidental tap can
change what the autopilot is steering from.
