// Sharing a photo from the chat's camera button: register it, send a small
// preview, then the photo itself in chunks. It shows on the map (where the
// rider was when it was taken) and in the chat once the preview is in.
import { HttpError, sendJson, uuid, type Media } from './api';
import { getToken } from './auth';
import { serverNow, state, toast } from './store';

const PREVIEW_PX = 960;

export function canSharePhotos(): boolean {
  return !!state.me && typeof crypto !== 'undefined' && !!crypto.subtle && typeof createImageBitmap === 'function';
}

async function sha256(b: Blob): Promise<string> {
  const h = await crypto.subtle.digest('SHA-256', await b.arrayBuffer());
  return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function previewOf(file: Blob): Promise<{ blob: Blob; width: number; height: number }> {
  const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' } as ImageBitmapOptions);
  const k = Math.min(1, PREVIEW_PX / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  const blob = await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('preview'))), 'image/jpeg', 0.82));
  return { blob, width: bmp.width, height: bmp.height };
}

async function sendVariant(id: string, variant: 'preview' | 'original', blob: Blob, from: number) {
  const chunk = state.tunables?.max_chunk_bytes ?? 8 * 1024 * 1024;
  let offset = from;
  let tries = 0;
  while (offset < blob.size) {
    const part = blob.slice(offset, offset + chunk);
    const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream', 'Upload-Offset': String(offset) };
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`/api/media/${encodeURIComponent(id)}/${variant}`, { method: 'PATCH', headers, body: part });
    const next = Number(res.headers.get('Upload-Offset'));
    if (res.ok) { offset = isFinite(next) && next > offset ? next : offset + part.size; tries = 0; continue; }
    // The server has a different count: seek there and go on.
    if (res.status === 409 && isFinite(next)) { offset = next; if (++tries > 3) throw new HttpError(409); continue; }
    throw new HttpError(res.status);
  }
}

/** Share a photo picked from the camera or the phone's photos. */
export async function sharePhoto(file: File) {
  if (!canSharePhotos()) return;
  const id = uuid();
  try {
    toast('Adding your photo', 60_000);
    const pre = await previewOf(file);
    const now = serverNow();
    // A photo just taken is from now; one picked from the phone keeps its own time.
    const taken = file.lastModified && file.lastModified < now ? file.lastModified : now;
    const up = await sendJson<{ media: Media; preview: { offset: number }; original?: { offset: number } }>('POST', '/api/media', {
      id, kind: 'photo', taken_at: taken, width: pre.width, height: pre.height, file_name: file.name || undefined,
      preview: { bytes: pre.blob.size, mime: 'image/jpeg', sha256: await sha256(pre.blob) },
      original: { bytes: file.size, mime: file.type || 'image/jpeg', sha256: await sha256(file) },
    });
    await sendVariant(id, 'preview', pre.blob, up.preview?.offset ?? 0);
    toast('Photo added.');
    await sendVariant(id, 'original', file, up.original?.offset ?? 0);
  } catch (e) {
    console.warn('photo', e);
    if (e instanceof HttpError && e.status === 422) toast("That photo is from a day nobody was riding.");
    else toast("Couldn't add the photo. Try again in a moment.");
  }
}

