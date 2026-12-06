// PNG files written strip by strip, so an image larger than one canvas can hold still comes out whole, with its DPI.
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(parts: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = CRC[(c ^ p[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  const name = new TextEncoder().encode(type);
  out.set(name, 4);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32([name, data]));
  return out;
}

const SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const INCH_M = 0.0254;

/** Pixels per metre in a PNG's pHYs chunk for `dpi`. */
export const pixelsPerMetre = (dpi: number) => Math.round(dpi / INCH_M);

/**
 * An opaque RGB PNG of `width` × `height` from `strips`: RGBA rows top to bottom, in any number of strips.
 * `dpi` goes into the pHYs chunk.
 */
export async function encodePng(width: number, height: number, dpi: number, strips: AsyncIterable<Uint8ClampedArray>): Promise<Uint8Array> {
  const ihdr = new Uint8Array(13);
  const hv = new DataView(ihdr.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const phys = new Uint8Array(9);
  const pv = new DataView(phys.buffer);
  pv.setUint32(0, pixelsPerMetre(dpi));
  pv.setUint32(4, pixelsPerMetre(dpi));
  phys[8] = 1;

  const deflate = new CompressionStream("deflate");
  const writer = deflate.writable.getWriter();
  const compressed: Uint8Array[] = [];
  const reading = (async () => {
    const reader = deflate.readable.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      compressed.push(value);
    }
  })();

  const stride = width * 3;
  let prev = new Uint8Array(stride);
  let rows = 0;
  for await (const rgba of strips) {
    const count = rgba.length / (width * 4);
    const out = new Uint8Array(count * (stride + 1));
    for (let r = 0; r < count; r++) {
      const row = new Uint8Array(stride);
      const src = r * width * 4;
      for (let x = 0, i = src, j = 0; x < width; x++, i += 4, j += 3) {
        row[j] = rgba[i];
        row[j + 1] = rgba[i + 1];
        row[j + 2] = rgba[i + 2];
      }
      const o = r * (stride + 1);
      out[o] = 2;
      for (let j = 0; j < stride; j++) out[o + 1 + j] = (row[j] - prev[j]) & 0xff;
      prev = row;
    }
    rows += count;
    await writer.write(out);
  }
  await writer.close();
  await reading;
  if (rows !== height) throw new Error(`La imagen tiene ${rows} filas y debía tener ${height}.`);

  const parts = [SIGNATURE, chunk("IHDR", ihdr), chunk("pHYs", phys), ...compressed.map((c) => chunk("IDAT", c)), chunk("IEND", new Uint8Array())];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const file = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    file.set(p, at);
    at += p.length;
  }
  return file;
}
