// SHA-256 of a file read piece by piece. The browser's own digest wants the
// whole file in memory at once, which a long video would not fit.
const K = new Uint32Array(64);
const H0 = new Uint32Array(8);
{
  // The first 32 bits of the fractional parts of the cube and square roots of the first primes.
  const frac = (x: number) => ((x - Math.floor(x)) * 0x100000000) >>> 0;
  let n = 0;
  for (let p = 2; n < 64; p++) {
    let prime = true;
    for (let d = 2; d * d <= p; d++) if (p % d === 0) { prime = false; break; }
    if (!prime) continue;
    if (n < 8) H0[n] = frac(Math.sqrt(p));
    K[n++] = frac(Math.cbrt(p));
  }
}

export class Sha256 {
  private h = H0.slice();
  private w = new Uint32Array(64);
  private tail = new Uint8Array(64);
  private tailLen = 0;
  private total = 0;

  private block(b: Uint8Array, o: number) {
    const { w, h } = this;
    for (let i = 0; i < 16; i++, o += 4) w[i] = (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15], y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h[0], c1 = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (hh + s1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (s0 + ((a & c1) ^ (a & c) ^ (c1 & c))) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = c1; c1 = a; a = (t1 + t2) | 0;
    }
    h[0] += a; h[1] += c1; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }

  update(b: Uint8Array) {
    this.total += b.length;
    let o = 0;
    if (this.tailLen) {
      const n = Math.min(64 - this.tailLen, b.length);
      this.tail.set(b.subarray(0, n), this.tailLen);
      this.tailLen += n;
      o = n;
      if (this.tailLen < 64) return;
      this.block(this.tail, 0);
      this.tailLen = 0;
    }
    for (; o + 64 <= b.length; o += 64) this.block(b, o);
    if (o < b.length) { this.tail.set(b.subarray(o)); this.tailLen = b.length - o; }
  }

  hex(): string {
    const end = new Uint8Array(this.tailLen < 56 ? 64 : 128);
    end.set(this.tail.subarray(0, this.tailLen));
    end[this.tailLen] = 0x80;
    const v = new DataView(end.buffer);
    v.setUint32(end.length - 8, Math.floor(this.total / 0x20000000));
    v.setUint32(end.length - 4, (this.total << 3) >>> 0);
    for (let o = 0; o < end.length; o += 64) this.block(end, o);
    return [...this.h].map((x) => x.toString(16).padStart(8, '0')).join('');
  }
}

/** The file's SHA-256, a piece at a time so the page keeps drawing in between. */
export async function sha256File(f: Blob, onProgress?: (done: number) => void): Promise<string> {
  const PIECE = 2 * 1024 * 1024;
  const s = new Sha256();
  for (let o = 0; o < f.size; o += PIECE) {
    s.update(new Uint8Array(await f.slice(o, o + PIECE).arrayBuffer()));
    onProgress?.(Math.min(f.size, o + PIECE));
  }
  return s.hex();
}
