import maplibregl from 'maplibre-gl';

/**
 * A marker that is always drawn, behind a hill in 3D too. MapLibre's own
 * check for a hill in the way reads the picture back from the graphics chip
 * for every marker, many times a second while the map moves, and each read
 * makes the page wait for the chip: with a few dozen photos and people on the
 * map, 3D dropped to a handful of frames a second.
 */
export class PlainMarker extends maplibregl.Marker {
  override _updateOpacity() {
    if (this._element.style.opacity !== '') this._element.style.opacity = '';
  }
}
