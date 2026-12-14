Test fixtures for run and lift status matching.

- `vail-status-feed.json`: run and lift names with their open, groomed and
  difficulty values, trimmed from Vail's public terrain status page
  (`FR.TerrainStatusFeed`, one snapshot, December 2026).
- `vail-osm-names.json`: OSM ids and names of Vail's runs and lifts, from the
  map package the pipeline builds. Data © OpenStreetMap contributors,
  available under the Open Database License (ODbL):
  https://www.openstreetmap.org/copyright
- `eagle-bahn-rides-down.json`: two phone tracks riding the Eagle Bahn
  Gondola down (7 December 2026), trimmed to the rides, rider names left
  out, with the lift and run shapes near them from the map package. Same OSM
  licence as above. Used by `processing/rides-down.test.ts`.
- `vail-run-parts.json`: Vail's status entries for runs it lists in parts
  ("Cub's Way - Lower", "Cub's Way - Upper") from one snapshot (5 December
  2026), with those runs' shapes from the map package. Same OSM licence as
  above.
- `vail-status-2026-12-07.json`: Vail's status page as shared at 11:42 AM on
  7 December 2026 (names, open or status, area), the map package's runs and
  lifts (coordinates rounded to about 1 m, each lift with its OSM `ref` as
  packages carry it from contract 0.9.18), and the OSM ids of the runs and
  lifts the family rode on 6 and 7 December (ids only, no riders). Same OSM
  licence as above.
- `beginner-slow-runs.json`: three phone tracks from one group near Eagle's
  Nest (7 December 2026), trimmed, riders and ids left out: a beginner's two
  slow runs (12:55 to 14:00 local, with only the phone's own pause and resume
  events), a friend's slow run after lunch with the phone pausing itself
  mid-run (12:55 to 13:25), and a helper's slow run down Coyote Crossing
  that a watch timed at 13:42:08 to 13:52:08 and 305 m (13:15 to 14:00).
  With the lift, run and building shapes near them from the map package.
  Same OSM licence as above. Used by `processing/beginner.test.ts`.
- `trail-slow-descent.json`: two phone tracks skiing together down mapped
  beginner trails at walking pace with long stops (6 December 2026, 15:36 to
  16:03 local), trimmed, riders and ids left out, with the lift, run and
  building shapes near them from the map package. Same OSM licence as above.
  Used by `processing/beginner.test.ts`.
- `park-city-status-2026-12-14.json`: Park City's public status page (names,
  open or status, area; one snapshot, 14 December 2026) and the names of its
  runs and lifts in the map package. Same OSM licence as above.
