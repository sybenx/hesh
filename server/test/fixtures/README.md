Test fixtures for run and lift status matching.

- `vail-status-feed.json`: run and lift names with their open, groomed and
  difficulty values, trimmed from Vail's public terrain status page
  (`FR.TerrainStatusFeed`, one snapshot, December 2026).
- `vail-osm-names.json`: OSM ids and names of Vail's runs and lifts, from the
  map package the pipeline builds. Data © OpenStreetMap contributors,
  available under the Open Database License (ODbL):
  https://www.openstreetmap.org/copyright
- `vail-run-parts.json`: Vail's status entries for runs it lists in parts
  ("Cub's Way - Lower", "Cub's Way - Upper") from one snapshot (5 December
  2026), with those runs' shapes from the map package. Same OSM licence as
  above.
