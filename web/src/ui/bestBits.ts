// One best bit under each name in The group (step 5): picked on the page from
// the shown day's runs and totals. Only "Fastest in the group" compares, so
// it is only for riders who said yes to comparing, among those who did.
import type { DayStats, Segment } from '../api';
import { state } from '../store';
import { fmt } from './format';

const COLOR_WORD: Record<string, string> = { intermediate: 'blue', advanced: 'black', expert: 'double black' };

function runsOf(id: string): Segment[] {
  return (state.segments.get(id) ?? []).filter((s) => s.type === 'run');
}

/** Personal bits, best first; empty when the day has nothing to say. */
function ownBits(st: DayStats): string[] {
  const out: string[] = [];
  const runs = runsOf(st.rider_id);
  if ((st.biggest_air_ms ?? 0) >= 1000) out.push(`Biggest air: ${((st.biggest_air_ms ?? 0) / 1000).toFixed(1)} s`);
  // The hardest color they rode, and the first run of it that day.
  const black = runs.find((r) => r.difficulty === 'advanced' || r.difficulty === 'expert');
  const blue = runs.find((r) => r.difficulty === 'intermediate');
  const hard = black ?? blue;
  if (hard?.name) out.push(`First ${COLOR_WORD[hard.difficulty!]} run: ${hard.name}`);
  if ((st.biggest_air_ms ?? 0) >= 500 && !out.length) out.push(`Biggest air: ${((st.biggest_air_ms ?? 0) / 1000).toFixed(1)} s`);
  const longest = runs.reduce<Segment | null>((a, r) => (!a || r.distance_m > a.distance_m ? r : a), null);
  if (longest && longest.distance_m > 0) out.push(`Longest run: ${longest.name ? `${longest.name}, ` : ''}${fmt.distance(longest.distance_m)}`);
  if (st.top_speed_mps > 0) out.push(`Top speed: ${fmt.speed(st.top_speed_mps)}`);
  return out;
}

/** A best bit for each rider listed; `ranked` are the riders compared side by side. */
export function bestBits(ids: string[], ranked: string[]): Map<string, string> {
  const out = new Map<string, string>();
  // Fastest of the compared riders, when there are at least two of them.
  let fastest: string | null = null;
  if (ranked.length >= 2) {
    let top = 0;
    for (const id of ranked) {
      const v = state.stats.get(id)?.top_speed_mps ?? 0;
      if (v > top) { top = v; fastest = id; }
    }
  }
  // Riders who rode together would often get the same line: the next one
  // down keeps each name's bit its own.
  const used = new Set<string>();
  for (const id of ids) {
    const st = state.stats.get(id);
    if (!st) continue;
    if (id === fastest) { out.set(id, `Fastest in the group: ${fmt.speed(st.top_speed_mps)}`); continue; }
    const list = ownBits(st);
    const bit = list.find((b) => !used.has(b)) ?? list[0];
    if (bit) { out.set(id, bit); used.add(bit); }
  }
  return out;
}
