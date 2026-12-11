// What a picked photo or video says about itself: when it was taken, where
// (if it knows), and a still to show for it. Other cameras' clocks and
// exports are unreliable, so every time found is a candidate and
// addMedia.ts picks the one that fits the rider's day.

/** A time found in the file. `wall` times carry no zone: "2026-12-08T13:42:05" on the camera's clock. */
export type TimeGuess = { at: number } | { wall: string };

export interface FileInfo {
  kind: 'photo' | 'video';
  times: TimeGuess[];
  lat?: number;
  lon?: number;
}

const ascii = (b: Uint8Array) => String.fromCharCode(...b);
const bytes = async (f: Blob, from: number, to: number) => new Uint8Array(await f.slice(from, Math.min(to, f.size)).arrayBuffer());
/** Seconds from 1904 (how MP4 counts) to 1970. */
const MP4_EPOCH = 2_082_844_800;

type Box = { type: string; from: number; to: number };

/** The MP4 boxes between two offsets, reading only their headers. */
async function boxes(f: Blob, from: number, to: number): Promise<Box[]> {
  const out: Box[] = [];
  for (let o = from; o + 8 <= to && out.length < 500;) {
    const b = await bytes(f, o, o + 16);
    if (b.length < 8) break;
    const v = new DataView(b.buffer);
    let size = v.getUint32(0), head = 8;
    if (size === 1 && b.length >= 16) { size = v.getUint32(8) * 2 ** 32 + v.getUint32(12); head = 16; }
    else if (size === 0) size = to - o;
    if (size < head) break;
    out.push({ type: ascii(b.subarray(4, 8)), from: o + head, to: Math.min(to, o + size) });
    o += size;
  }
  return out;
}

/** "+39.6061-106.3550+3000/" */
function iso6709(s: string): { lat: number; lon: number } | null {
  const m = s.match(/([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/);
  if (!m) return null;
  const lat = Number(m[1]), lon = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat || lon) ? { lat, lon } : null;
}

async function readVideo(f: Blob, info: FileInfo) {
  const moov = (await boxes(f, 0, f.size)).find((b) => b.type === 'moov');
  if (!moov) return;
  const inside = await boxes(f, moov.from, moov.to);
  const place = (s: string) => { const p = iso6709(s); if (p) Object.assign(info, p); };

  // Apple's own fields: a date with its zone, and a place.
  const meta = inside.find((b) => b.type === 'meta');
  if (meta && meta.to - meta.from < 1_000_000) {
    const b = await bytes(f, meta.from, meta.to);
    const text = new TextDecoder('latin1').decode(b);
    if (text.includes('com.apple.quicktime.creationdate')) {
      const d = text.match(/(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(Z|[+-]\d\d:?\d\d)/);
      if (d) {
        const at = Date.parse(d[1] + d[2].replace(/([+-]\d\d)(\d\d)$/, '$1:$2'));
        if (isFinite(at)) info.times.push({ at });
      }
    }
    const p = text.match(/[+-]\d\d\.\d+[+-]\d{3}\.\d+/);
    if (p) place(p[0]);
  }
  const udta = inside.find((b) => b.type === 'udta');
  if (udta && info.lat === undefined) {
    const xyz = (await boxes(f, udta.from, udta.to)).find((b) => b.type === '\u00a9xyz');
    if (xyz) place(ascii(await bytes(f, xyz.from, xyz.from + 64)));
  }

  const mvhd = inside.find((b) => b.type === 'mvhd');
  if (mvhd) {
    const b = await bytes(f, mvhd.from, mvhd.from + 12);
    const v = new DataView(b.buffer);
    const s = b[0] === 1 ? v.getUint32(4) * 2 ** 32 + v.getUint32(8) : v.getUint32(4);
    if (s > MP4_EPOCH) {
      const at = (s - MP4_EPOCH) * 1000;
      // UTC by the book, but many cameras write their own clock there.
      info.times.push({ at }, { wall: new Date(at).toISOString().slice(0, 19) });
    }
  }
}

/** The EXIF block's times and place. Found by its marker, so JPEG and HEIC both work. */
async function readPhoto(f: Blob, info: FileInfo) {
  const b = await bytes(f, 0, 1024 * 1024);
  let at = -1;
  for (let i = 0; i + 14 < b.length; i++) {
    // "Exif\0\0" and then the byte order, "II" or "MM".
    if (b[i] === 0x45 && b[i + 1] === 0x78 && b[i + 2] === 0x69 && b[i + 3] === 0x66 && b[i + 4] === 0 && b[i + 5] === 0
      && b[i + 6] === b[i + 7] && (b[i + 6] === 0x49 || b[i + 6] === 0x4d)) { at = i + 6; break; }
  }
  if (at < 0) return;
  const v = new DataView(b.buffer, at);
  const le = b[at] === 0x49;
  const u16 = (o: number) => v.getUint16(o, le), u32 = (o: number) => v.getUint32(o, le);
  const dir = (o: number) => {
    const tags = new Map<number, { n: number; o: number }>();
    const count = u16(o);
    for (let i = 0; i < count && i < 200; i++) {
      const e = o + 2 + i * 12;
      tags.set(u16(e), { n: u32(e + 4), o: e + 8 });
    }
    return tags;
  };
  const str = (t?: { n: number; o: number }) => {
    if (!t) return '';
    const o = at + (t.n > 4 ? u32(t.o) : t.o);
    return ascii(b.subarray(o, o + Math.min(t.n, 40))).replace(/\0.*$/s, '');
  };
  const main = dir(u32(4));
  const sub = main.get(0x8769);
  if (sub) {
    const exif = dir(u32(sub.o));
    const d = str(exif.get(0x9003)).match(/^(\d{4}):(\d\d):(\d\d) (\d\d:\d\d:\d\d)/);
    if (d) {
      const wall = `${d[1]}-${d[2]}-${d[3]}T${d[4]}`;
      const zone = str(exif.get(0x9011)).match(/^[+-]\d\d:\d\d$/)?.[0];
      const abs = zone ? Date.parse(wall + zone) : NaN;
      info.times.push(isFinite(abs) ? { at: abs } : { wall });
    }
  }
  const gps = main.get(0x8825);
  if (gps) {
    const g = dir(u32(gps.o));
    const deg = (t?: { n: number; o: number }) => {
      if (!t || t.n !== 3) return NaN;
      const o = u32(t.o);
      const r = (i: number) => u32(o + i * 8) / (u32(o + i * 8 + 4) || 1);
      return r(0) + r(1) / 60 + r(2) / 3600;
    };
    const lat = deg(g.get(2)) * (str(g.get(1)).startsWith('S') ? -1 : 1);
    const lon = deg(g.get(4)) * (str(g.get(3)).startsWith('W') ? -1 : 1);
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat || lon)) { info.lat = lat; info.lon = lon; }
  }
}

/** Everything the file says about when and where, the most trusted time first. */
export async function readInfo(f: File): Promise<FileInfo> {
  const video = f.type.startsWith('video/') || (!f.type && /\.(mp4|mov|m4v|webm|3gp)$/i.test(f.name));
  const info: FileInfo = { kind: video ? 'video' : 'photo', times: [] };
  // Cameras name files by their clock: VID_20261208_134205_00_001.mp4. Pixels (PXL_) use UTC.
  const n = f.name.match(/(20\d\d)(\d\d)(\d\d)[_-]?(\d\d)(\d\d)(\d\d)/);
  if (n) {
    const wall = `${n[1]}-${n[2]}-${n[3]}T${n[4]}:${n[5]}:${n[6]}`;
    if (isFinite(Date.parse(wall + 'Z'))) info.times.push(/^PXL_/i.test(f.name) ? { at: Date.parse(wall + 'Z') } : { wall });
  }
  try { await (video ? readVideo(f, info) : readPhoto(f, info)); } catch { /* a file that doesn't say */ }
  if (f.lastModified) info.times.push({ at: f.lastModified });
  return info;
}

// ---------------------------------------------------------------- stills

const PREVIEW_PX = 960;
export interface Still { blob: Blob; width?: number; height?: number; durationMs?: number; /** False: this device can't show the file, the picture is a blank one. */ shown: boolean }

async function draw(src: CanvasImageSource | null, w: number, h: number): Promise<Blob> {
  const k = Math.min(1, PREVIEW_PX / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  const g = c.getContext('2d')!;
  if (src) g.drawImage(src, 0, 0, c.width, c.height);
  else {
    g.fillStyle = '#10294d';
    g.fillRect(0, 0, c.width, c.height);
  }
  return new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('still'))), 'image/jpeg', 0.82));
}

const once = (el: HTMLElement, ok: string, ms: number) => new Promise<void>((res, rej) => {
  const t = setTimeout(() => rej(new Error('slow')), ms);
  el.addEventListener(ok, () => { clearTimeout(t); res(); }, { once: true });
  el.addEventListener('error', () => { clearTimeout(t); rej(new Error('unreadable')); }, { once: true });
});

async function videoStill(f: File): Promise<Still> {
  const url = URL.createObjectURL(f);
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';
  let durationMs: number | undefined;
  try {
    // Asking only for the details and then one moment: phones on cell data
    // won't load a video's pictures until it is asked to go somewhere in it.
    const ready = once(v, 'loadedmetadata', 8_000);
    v.src = url;
    v.load(); // iPhones load nothing without being asked
    await ready;
    if (isFinite(v.duration)) durationMs = Math.round(v.duration * 1000);
    // A second in: the first frame is often a blur of putting the camera on.
    const seeked = once(v, 'seeked', 8_000);
    v.currentTime = Math.min(1, (v.duration || 0) / 2);
    await seeked;
    if (v.readyState < 2) await once(v, 'loadeddata', 3_000);
    if (!v.videoWidth) throw new Error('no picture');
    return { blob: await draw(v, v.videoWidth, v.videoHeight), width: v.videoWidth, height: v.videoHeight, durationMs, shown: true };
  } catch {
    return { blob: await draw(null, 960, 540), durationMs, shown: false };
  } finally {
    v.removeAttribute('src');
    v.load();
    URL.revokeObjectURL(url);
  }
}

export async function photoStill(f: Blob): Promise<Still> {
  const bmp = await createImageBitmap(f, { imageOrientation: 'from-image' } as ImageBitmapOptions);
  const out = { blob: await draw(bmp, bmp.width, bmp.height), width: bmp.width, height: bmp.height, shown: true };
  bmp.close();
  return out;
}

export async function stillOf(f: File, kind: 'photo' | 'video'): Promise<Still> {
  if (kind === 'video') return videoStill(f);
  try { return await photoStill(f); } catch { return { blob: await draw(null, 960, 720), shown: false }; }
}
