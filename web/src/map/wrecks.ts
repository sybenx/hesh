// Wreck pins (contract 0.9.23): a burst in the rider's color where each
// wreck happened, shown like a photo's pin. In replay a pin appears once the
// slider passes the wreck; a tap plays it from a few seconds before.
import maplibregl from 'maplibre-gl';
import type { Moment } from '../api';
import { state, viewT } from '../store';
import { WRECK_PATH } from '../ui/icons';
import { openWreck, wreckLabel } from '../ui/Timeline';
import { map } from './map';
import { PlainMarker } from './pin';

interface Pin { marker: maplibregl.Marker; el: HTMLButtonElement; key: string; m: Moment }
const pins = new Map<string, Pin>();

export function drawWrecks() {
  if (!map) return;
  const T = viewT();
  const keep = new Set<string>();
  for (const m of state.moments) {
    if (m.kind !== 'wreck' || m.lat == null || m.lon == null || m.t > T) continue;
    keep.add(m.id);
    let pin = pins.get(m.id);
    if (!pin) {
      const el = document.createElement('button');
      el.className = 'wpin';
      el.type = 'button';
      el.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${WRECK_PATH}" fill="currentColor"/></svg>`;
      const marker = new PlainMarker({ element: el, anchor: 'bottom', offset: [0, -2] }).setLngLat([m.lon, m.lat]).addTo(map);
      // Over photo pins, so a photo taken right there never hides the wreck.
      marker.getElement().style.zIndex = '1';
      pin = { marker, el, key: '', m };
      const p = pin;
      el.addEventListener('click', (e) => { e.stopPropagation(); openWreck(p.m); });
      pins.set(m.id, pin);
    }
    pin.m = m;
    const color = state.riders.get(m.rider_ids[0])?.color ?? '#687080';
    const key = `${color}|${m.lat},${m.lon}|${wreckLabel(m)}`;
    if (pin.key !== key) {
      pin.key = key;
      pin.marker.setLngLat([m.lon, m.lat]);
      pin.el.style.setProperty('--c', color);
      pin.el.setAttribute('aria-label', wreckLabel(m));
    }
  }
  for (const [id, pin] of pins) if (!keep.has(id)) { pin.marker.remove(); pins.delete(id); }
}
