// The landing page at /welcome, where shared links land: open the live map
// (of the shared group: the query goes along), get the Android app.
import { useState } from 'preact/hooks';
import './entry.css';
import { AppIcon, MountainArt } from './entryParts';

export function Welcome() {
  const [steps, setSteps] = useState(false);
  return (
    <main class="en-page en-welcome">
      <MountainArt />
      <div class="en-body center">
        <AppIcon />
        <h1 class="en-display">Hesh</h1>
        <p class="en-lede">See where everyone is on the mountain, right now. Replay the day with photos, videos and chat right where they happened.</p>
        <a class="en-big primary" href={`/${location.search}`}>Open the live map</a>
        <a class="en-big" href="/corduroy.apk" download="Hesh.apk" onClick={() => setSteps(true)}>Get the Android app</a>
        {steps && (
          <ol class="en-steps" aria-label="Installing on Android">
            <li>Open <b>Hesh.apk</b> when it finishes downloading.</li>
            <li>If your phone asks, allow installs from this browser.</li>
            <li>Tap <b>Install</b>. Hesh shows up with your other apps.</li>
            <li>If Play Protect asks, tap <b>Install anyway</b>.</li>
          </ol>
        )}
        <p class="en-foot">On iPhone? Talk to Aaron.</p>
      </div>
    </main>
  );
}
