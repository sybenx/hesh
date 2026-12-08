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
- `beginner-slow-runs.json`: one phone track of a beginner's two slow runs
  near Eagle's Nest (7 December 2026, 12:55 to 14:00 local), trimmed, rider
  and ids left out, with the phone's own pause and resume events and the
  lift and run shapes near it from the map package. Same OSM licence as
  above. Used by `processing/beginner.test.ts`.
