import { render } from 'preact';
import './tokens.css';
import './styles.css';
import { initToken } from './auth';
import { installNativeBridge } from './nativeApp';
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
registerServiceWorker();

const path = location.pathname.replace(/\/+$/, '');
if (path === '/welcome') {
  document.documentElement.classList.add('page');
  document.title = 'Hesh Ski Tracker';
  render(<Welcome />, document.getElementById('ui')!);
} else if (/^\/link\/[A-Za-z0-9_-]+$/.test(path)) {
  // Scan to sign in (0.9.4): the phone that scanned a big screen's code.
  document.documentElement.classList.add('page');
  document.title = 'Sign in · Hesh';
  const code = path.slice('/link/'.length);
  void import('./ui/ScanSignIn').then((m) => render(<m.LinkPage code={code} />, document.getElementById('ui')!));
} else if (path === '/join') {
  // Joining as a page of its own: the Android app's first screen, or a link.
  document.documentElement.classList.add('page');
  document.title = 'Join · Hesh';
  void import('./ui/JoinFlow').then((m) => render(<m.JoinPage />, document.getElementById('ui')!));
} else {
  void import('./mapApp').then((m) => m.startMap());
}
