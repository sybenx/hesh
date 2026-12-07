// Offline: register the service worker, keep the resort package's files, and
// say "Map saved" only once a reload with no signal would really work.
import type { ResortPackage } from './api';
import { keepTrying } from './retry';
import { changed, state, toast, update } from './store';

let registration: Promise<ServiceWorkerRegistration | null> = Promise.resolve(null);
let primer: (() => Promise<unknown>) | null = null;

export function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !import.meta.env.PROD) return;
  registration = navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((e) => {
    console.warn('service worker', e);
    return null;
  });
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'open-chat') update({ panel: 'chat' });
    if (e.data?.type === 'open-moment' && typeof e.data.id === 'string') void import('./live').then((l) => l.openMoment(e.data.id));
  });
  // Hand over what this first visit already loaded, so the next open works offline.
  void navigator.serviceWorker.ready.then(() => setTimeout(() => void saveShell(), 4000));
}

/**
 * Ask the worker to keep the scripts, styles and font this page loaded
 * before it was in charge (the map code is loaded on demand, so the worker's
 * install can't see it). Resolves once they are saved.
 */
async function saveShell(): Promise<boolean> {
  const reg = await swRegistration();
  const sw = reg?.active;
  if (!sw) return false;
  const urls = performance.getEntriesByType('resource').map((e) => e.name).filter((u) => /\/(assets|glyphs|icons)\//.test(u));
  const prune = !document.documentElement.classList.contains('page');
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve(false), 20_000);
    ch.port1.onmessage = () => { clearTimeout(t); resolve(true); };
    sw.postMessage({ type: 'cache-urls', urls, prune }, [ch.port2]);
  });
}

export async function swRegistration(): Promise<ServiceWorkerRegistration | null> {
  const reg = await registration;
  if (!reg) return null;
  return navigator.serviceWorker.ready;
}

/** The map's data loads (trips, chat, the day...), run again through the worker so it keeps copies. */
export function setPrimer(fn: () => Promise<unknown>) {
  primer = fn;
}

/** Resolves true once the service worker controls this page (it claims it on first install). */
function whenControlled(timeoutMs = 20_000): Promise<boolean> {
  if (!('serviceWorker' in navigator)) return Promise.resolve(false);
  if (navigator.serviceWorker.controller) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(!!navigator.serviceWorker.controller), timeoutMs);
    navigator.serviceWorker.addEventListener('controllerchange', () => { clearTimeout(t); resolve(true); }, { once: true });
  });
}

const inFlight = new Map<string, Promise<boolean>>();

type Conn = { type?: string; addEventListener?: (t: string, f: () => void) => void };
const connection = (): Conn | undefined => (navigator as Navigator & { connection?: Conn }).connection;

/** True when the phone says it's on mobile data (Android Chrome and WebView tell; others don't). */
export function onCellular(): boolean {
  return connection()?.type === 'cellular';
}

/** The whole package's size, from the manifest. */
export function packageBytes(pkg: ResortPackage): number {
  return Object.values(pkg.files).reduce((n, f) => n + (f?.bytes ?? 0), 0);
}

export function sizeLabel(bytes: number): string {
  if (bytes < 1_000_000) return 'under 1 MB';
  return `${Math.round(bytes / 1_000_000)} MB`;
}

/**
 * Save the shown trip's resort for no signal, unless the phone is on mobile
 * data and it isn't saved yet: then offer it (with its size) and save on its
 * own once the phone is on wifi. The map still loads tiles as needed.
 */
export async function autoSavePackage(pkg: ResortPackage) {
  if (!canSaveOffline()) return;
  if (onCellular() && !(await checkSaved(pkg))) {
    const key = pkgKey(pkg);
    update({ offerSave: key });
    connection()?.addEventListener?.('change', () => {
      if (!onCellular() && state.offerSave === key) { update({ offerSave: null }); void cachePackage(pkg); }
    });
    return;
  }
  void cachePackage(pkg);
}
export const pkgKey = (pkg: ResortPackage) => `${pkg.resort.id}:${pkg.version}`;

export function canSaveOffline(): boolean {
  return 'caches' in window && window.isSecureContext && import.meta.env.PROD;
}

/** Whether this package version is already kept for offline use. */
export async function checkSaved(pkg: ResortPackage): Promise<boolean> {
  if (!canSaveOffline()) return false;
  const name = `corduroy-pkg-${pkg.resort.id}-${pkg.version}`;
  if (!(await caches.keys()).includes(name)) return false;
  const yes = !!(await (await caches.open(name)).match(new URL(pkg.files.boundary.url, location.href).href));
  if (yes) { state.savedPackages.add(pkgKey(pkg)); changed(); }
  return yes;
}

/**
 * Keep every file of this package (whole) in `corduroy-pkg-<resort>-<version>`,
 * fetched from the page (a long download inside a worker message can be cut
 * short). Older versions of the same resort are dropped. Says "Map saved"
 * once a reload with no signal would really work. Used automatically for
 * the shown trip's resort, and by "Save map for offline" before any trip.
 */
export function cachePackage(pkg: ResortPackage, opts: { announce?: boolean } = {}): Promise<boolean> {
  if (!canSaveOffline()) return Promise.resolve(false);
  const name = `corduroy-pkg-${pkg.resort.id}-${pkg.version}`;
  const running = inFlight.get(name);
  if (running) return running;
  const job = (async () => {
    update({ saving: pkgKey(pkg) });
    const urls = Object.values(pkg.files).filter(Boolean).map((f) => new URL(f!.url, location.href).href);
    urls.push(new URL(`/api/resorts/${pkg.resort.id}/package`, location.href).href);
    let fetched = 0;
    const done = await keepTrying(async () => {
      const cache = await caches.open(name);
      for (const u of urls) {
        if (await cache.match(u)) continue;
        const res = await fetch(u, { cache: 'no-store' });
        if (res.status !== 200) throw new Error(`package file ${res.status}`);
        await cache.put(u, res);
        fetched++;
      }
      return true;
    }, { label: 'save package' });
    if (!done) return false;
    for (const k of await caches.keys()) {
      if (k.startsWith(`corduroy-pkg-${pkg.resort.id}-`) && k !== name) await caches.delete(k);
    }
    try { await navigator.storage?.persist?.(); } catch { /* fine */ }
    // The trips, chat and day were fetched before the worker was in charge;
    // fetch them again through it so a reload with no signal has them too.
    if (!(await whenControlled())) return false;
    try { await primer?.(); } catch { return false; }
    if (!(await saveShell())) return false;
    state.savedPackages.add(pkgKey(pkg));
    // Said when asked for, or the first time a map is kept on this device;
    // later trips at other resorts are saved quietly.
    let first = true;
    try { first = !localStorage.getItem('corduroy.savedOnce'); localStorage.setItem('corduroy.savedOnce', '1'); } catch { /* fine */ }
    if (opts.announce || (fetched > 0 && first)) toast('Map saved. It works without signal now.');
    return true;
  })().finally(() => {
    inFlight.delete(name);
    if (state.saving === pkgKey(pkg)) update({ saving: null });
    else changed();
  });
  inFlight.set(name, job);
  return job;
}
