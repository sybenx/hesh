import { useEffect, useReducer } from 'preact/hooks';
import type { Rider } from '../api';
import type { Look } from '../replay';
import { avatarOf, state, subscribe } from '../store';
import { initials, onColor } from './format';

/** While a replay plays, the time moves every frame; words and buttons only
 *  need to catch up this often (redrawing them every frame made playing stutter). */
const PLAYING_REDRAW_MS = 100;

/** The store, redrawing the component when it changes. `everyFrame`: keep up
 *  with a playing replay frame by frame (a slider knob that moves visibly). */
export function useStore(everyFrame = false) {
  const [, force] = useReducer((n: number, _: number) => n + 1, 0);
  useEffect(() => {
    let at = 0;
    return subscribe((clockOnly) => {
      const now = performance.now();
      if (clockOnly && !everyFrame && state.playing && now - at < PLAYING_REDRAW_MS) return;
      at = now;
      force(0);
    });
  }, []);
  return state;
}

export function Avatar({ r, size = 36, look }: { r: Rider; size?: number; look?: Look }) {
  return (
    <span class={`av${look ? ' is-' + look : ''}`} style={{ '--c': r.color, width: size, height: size, fontSize: size * 0.42 } as never}>
      {avatarOf(r) ? <img src={avatarOf(r)!} alt="" /> : <span style={{ color: onColor(r.color) }}>{initials(r)}</span>}
    </span>
  );
}

/** Esc closes, for panels and dialogs. */
export function useEscape(onClose: () => void, active = true) {
  useEffect(() => {
    if (!active) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [active, onClose]);
}

export const wide = () => window.innerWidth >= 900;
