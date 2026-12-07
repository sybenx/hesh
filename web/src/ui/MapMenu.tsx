// The mountain button's menu (MapMenu): Hide closed runs,
// Snow, Trail map or Satellite, 3D, Show all of the day's tracks (every line at
// full strength), the map saved for no signal, the whole mountain.
import { fitResort, map, set3d, terrainAvailable } from '../map/map';
import { setLook } from '../map/snow';
import { setHideClosed } from '../map/status';
import { onWholeDay, setWholeDay, wholeDay } from '../map/tracks';
import { useEffect, useState } from 'preact/hooks';
import { cachePackage, canSaveOffline, packageBytes, pkgKey, sizeLabel } from '../offline';
import { state, update } from '../store';
import { useEscape, useStore } from './common';
import { IconCheck, IconDownload } from './icons';
import { DiffMark } from './TrailCard';
import { enterTv } from '../tv';

export function hideClosedRuns(on: boolean) {
  try { localStorage.setItem('corduroy.hideClosed', on ? '1' : '0'); } catch { /* fine */ }
  update({ hideClosed: on });
  setHideClosed(map, on);
}

function Switch({ label, hint, on, set }: { label: string; hint?: string; on: boolean; set: (on: boolean) => void }) {
  return (
    <label class="toggle menu-switch">
      <span><span class="t-main">{label}</span>{hint && <small>{hint}</small>}</span>
      <input type="checkbox" role="switch" checked={on} onChange={(e) => set((e.currentTarget as HTMLInputElement).checked)} />
      <i aria-hidden="true" />
    </label>
  );
}

/** Every line at full strength, not just each person's last couple of runs. */
function EveryRun() {
  const [on, setOn] = useState(wholeDay());
  useEffect(() => onWholeDay(() => setOn(wholeDay())), []);
  return <Switch label="Show all of the day's tracks" on={on} set={setWholeDay} />;
}

export function MapMenu() {
  const s = useStore();
  const open = s.panel === 'menu';
  const close = () => update({ panel: null });
  useEscape(close, open);
  if (!open) return null;
  const pkg = s.pkg;
  const hasImagery = !!pkg?.files.imagery;
  const st = s.resortStatus && s.resortStatus.resort_id === pkg?.resort.id ? s.resortStatus : null;
  const saved = !!pkg && s.savedPackages.has(pkgKey(pkg));
  const saving = !!pkg && s.saving === pkgKey(pkg);
  const pick = (look: 'snow' | 'flat' | 'satellite') => setLook(map, s.pkg, look);
  return (
    <>
      <div class="scrim clear" onClick={close} />
      <div class="map-menu glass" role="dialog" aria-label="Map">
        {st && (
          <div class="menu-sep">
            <Switch label="Hide closed runs" on={s.hideClosed} set={hideClosedRuns} />
          </div>
        )}
        <div class="looks" role="radiogroup" aria-label="Map look">
          <button role="radio" aria-checked={s.lookShown === 'snow'} class={`look look-snow${s.lookShown === 'snow' ? ' on' : ''}`} onClick={() => pick('snow')}>
            <i aria-hidden="true" /><span>Snow</span>
          </button>
          <button role="radio" aria-checked={s.lookShown === 'flat'} class={`look look-flat${s.lookShown === 'flat' ? ' on' : ''}`} onClick={() => pick('flat')}>
            <i aria-hidden="true" /><span>Trail map</span>
          </button>
          <button role="radio" aria-checked={s.lookShown === 'satellite'} disabled={!hasImagery} class={`look look-sat${s.lookShown === 'satellite' ? ' on' : ''}`} onClick={() => pick('satellite')}>
            <i aria-hidden="true" /><span>Satellite</span>
          </button>
        </div>
        {pkg && !hasImagery && <p class="hint pad">This map has no satellite photos.</p>}
        <div class="run-key" aria-label="Run colors">
          {([['easy', 'Easy'], ['intermediate', 'Medium'], ['advanced', 'Hard'], ['expert', 'Expert']] as const).map(([d, w]) => (
            <span key={d}><DiffMark d={d} />{w}</span>
          ))}
        </div>
        {(terrainAvailable || s.tracks.size > 0) && (
          <div class="menu-sep top">
            {terrainAvailable && <Switch label="3D terrain" on={s.want3d} set={set3d} />}
            {s.tracks.size > 0 && !(s.highlights && !s.highlights.done) && <EveryRun />}
          </div>
        )}
        {pkg && saved && (
          <div class="menu-note">
            <IconCheck size={18} />
            <span><b>{pkg.resort.name} is saved</b>The map works with no signal. Dots catch up when you're back online.</span>
          </div>
        )}
        {pkg && !saved && saving && (
          <div class="menu-note">
            <IconDownload size={18} />
            <span><b>Saving {pkg.resort.name}</b>So the map works with no signal.</span>
          </div>
        )}
        {pkg && !saved && !saving && canSaveOffline() && (
          <button class="btn wide" onClick={() => void cachePackage(pkg, { announce: true })}>
            <IconDownload size={18} /> Save for no signal ({sizeLabel(packageBytes(pkg))})
          </button>
        )}
        {s.riders.size > 0 && (
          <button class="menu-row tv-row" onClick={() => { close(); enterTv(); }}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="13" rx="2" /><path d="M8 21h8" /></svg>
            Play on a TV
          </button>
        )}
        <button class="menu-row whole" onClick={() => { close(); update({ following: false, followIds: [] }); fitResort(); }}>Show the whole mountain</button>
      </div>
    </>
  );
}

/** For the rare caller that wants the menu shut from outside. */
export const closeMapMenu = () => state.panel === 'menu' && update({ panel: null });
