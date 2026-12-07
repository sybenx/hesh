// Photo and video pins: a small thumbnail where and when each was taken.
// In replay a pin appears once the slider passes the moment it was taken.
import maplibregl from 'maplibre-gl';
import { state, update, viewT } from '../store';
import { map } from './map';
import { PlainMarker } from './pin';

interface Pin { marker: maplibregl.Marker; el: HTMLButtonElement; key: string }
const pins = new Map<string, Pin>();

export function drawMedia() {
  if (!map) return;
  const T = viewT();
  const keep = new Set<string>();
  for (const m of state.media.values()) {
    if (m.lat == null || m.lon == null || !m.preview_url || m.taken_at > T) continue;
    keep.add(m.id);
    const rider = state.riders.get(m.rider_id);
    let pin = pins.get(m.id);
    if (!pin) {
      const el = document.createElement('button');
      el.className = 'mpin';
      el.type = 'button';
      el.addEventListener('click', (e) => { e.stopPropagation(); update({ viewer: m.id }); });
      const marker = new PlainMarker({ element: el, anchor: 'bottom', offset: [0, -2] }).setLngLat([m.lon, m.lat]).addTo(map);
      marker.getElement().style.zIndex = '0';
      pin = { marker, el, key: '' };
      pins.set(m.id, pin);
    }
    const key = `${m.preview_url}|${m.kind}|${rider?.color}|${m.lat},${m.lon}`;
    if (pin.key !== key) {
      pin.key = key;
      pin.marker.setLngLat([m.lon, m.lat]);
      pin.el.style.setProperty('--c', rider?.color ?? '#687080');
      pin.el.setAttribute('aria-label', `${m.kind === 'video' ? 'Video' : 'Photo'} from ${rider?.name ?? 'someone'}`);
      pin.el.innerHTML = `<img src="${m.preview_url.replace(/"/g, '&quot;')}" alt="" loading="lazy" draggable="false">${m.kind === 'video' ? '<i class="mpin-play"></i>' : ''}`;
    }
  }
  for (const [id, pin] of pins) if (!keep.has(id)) { pin.marker.remove(); pins.delete(id); }
}
