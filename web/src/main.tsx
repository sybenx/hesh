import { render } from 'preact';
import './tokens.css';
import './styles.css';
import { getToken, initToken } from './auth';
import { installKeepAwake } from './awake';
import { inApp, installNativeBridge } from './nativeApp';
import { update } from './store';
import { registerServiceWorker } from './offline';
import { Welcome } from './ui/Welcome';

// The page's real height in px, for panel heights. Viewport units can be 0
// inside the Android app's WebView (they collapsed every sheet), so they are
// not used; this is measured instead and kept current.
function setAppHeight() {
  const h = window.innerHeight || document.documentElement.clientHeight || document.getElementById('ui')?.clientHeight || 0;
  if (h > 100) document.documentElement.style.setProperty('--app-h', `${h}px`);
}
setAppHeight();
window.addEventListener('resize', setAppHeight);
window.visualViewport?.addEventListener('resize', setAppHeight);
window.addEventListener('orientationchange', () => setTimeout(setAppHeight, 300));
if ('ResizeObserver' in window) new ResizeObserver(setAppHeight).observe(document.documentElement);

initToken();
installNativeBridge();
installKeepAwake();
registerServiceWorker();

// A screen's script that won't load means this page is an old saved copy from
// before an update. Drop the saved copy and load fresh once, instead of
// leaving the screen white.
const STALE_KEY = 'corduroy.stale-reload';
async function reloadFresh(): Promise<void> {
  let again = true;
  try { again = !sessionStorage.getItem(STALE_KEY); sessionStorage.setItem(STALE_KEY, '1'); } catch { /* private mode */ }
  if (!again) return;
  try { for (const n of await caches.keys()) if (n.startsWith('corduroy-shell-')) await caches.delete(n); } catch { /* no caches */ }
  location.reload();
}
window.addEventListener('vite:preloadError', (e) => { e.preventDefault(); void reloadFresh(); });
function loaded<T>(p: Promise<T>): Promise<T> {
  return p.then((m) => {
    try { sessionStorage.removeItem(STALE_KEY); } catch { /* private mode */ }
    return m;
  }, (err) => {
    void reloadFresh();
    throw err;
  });
}

const path = location.pathname.replace(/\/+$/, '');
if (path === '/welcome') {
  document.documentElement.classList.add('page');
  document.title = 'Hesh Ski Tracker';
  render(<Welcome />, document.getElementById('ui')!);
} else if (/^\/link\/[A-Za-z0-9_-]+$/.test(path) && inApp() && getToken()) {
  // Inside the app: ask over the map instead (see LinkSheet); a page of its
  // own could stay blank there.
  location.replace('/?link=' + encodeURIComponent(path.slice('/link/'.length)));
} else if (/^\/link\/[A-Za-z0-9_-]+$/.test(path)) {
  // Scan to sign in (0.9.4): the phone that scanned a big screen's code.
  document.documentElement.classList.add('page');
  document.title = 'Sign in · Hesh';
  const code = path.slice('/link/'.length);
  void loaded(import('./ui/ScanSignIn')).then((m) => render(<m.LinkPage code={code} />, document.getElementById('ui')!));
} else if (path === '/join') {
  // Joining as a page of its own: the Android app's first screen, or a link.
  document.documentElement.classList.add('page');
  document.title = 'Join · Hesh';
  void loaded(import('./ui/JoinFlow')).then((m) => render(<m.JoinPage />, document.getElementById('ui')!));
} else {
  const params = new URLSearchParams(location.search);
  const link = params.get('link');
  if (link && /^[A-Za-z0-9_-]{16,64}$/.test(link)) {
    update({ approveLink: link });
    params.delete('link');
    const rest = params.toString();
    history.replaceState(null, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
  }
  void loaded(import('./mapApp')).then((m) => m.startMap());
}
