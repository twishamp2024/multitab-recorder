// Renders the extension icons (rounded gradient tile, stacked tabs, red record
// dot) into PNGs with 4x supersampling. Pure Node – no dependencies.
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const inRoundRect = (x, y, x0, y0, w, h, r) => {
  const cx = Math.min(Math.max(x, x0 + r), x0 + w - r), cy = Math.min(Math.max(y, y0 + r), y0 + h - r);
  return x >= x0 && x <= x0 + w && y >= y0 && y <= y0 + h && (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};
// Shape sampler in a 32x32 design space; returns [r,g,b,a] 0..1
function sample(x, y) {
  let col = [0, 0, 0, 0];
  const over = (c, a = 1) => { const A = a + col[3] * (1 - a); if (!A) return; col = [0, 1, 2].map((i) => (c[i] * a + col[i] * col[3] * (1 - a)) / A).concat(A); };
  if (inRoundRect(x, y, 1, 1, 30, 30, 8)) {
    const t = (x + y) / 64;
    over([0.486 * (1 - t) + 0.231 * t, 0.361 * (1 - t) + 0.51 * t, 1 * (1 - t) + 0.965 * t]);
  }
  // back tab outline
  if (inRoundRect(x, y, 6, 8, 15, 11, 2.5) && !inRoundRect(x, y, 7.6, 9.6, 11.8, 7.8, 1.2)) over([1, 1, 1], 0.55);
  // front tab
  if (inRoundRect(x, y, 10, 12, 15, 11, 2.5)) over([1, 1, 1], 0.96);
  // record dot
  if ((x - 17.5) ** 2 + (y - 17.5) ** 2 <= 2.9 ** 2) over([0.937, 0.267, 0.267]);
  return col;
}
mkdirSync('public/icons', { recursive: true });
for (const size of [16, 32, 48, 128]) {
  const buf = Buffer.alloc(size * size * 4);
  const ss = 4;
  for (let py = 0; py < size; py++) for (let px = 0; px < size; px++) {
    let acc = [0, 0, 0, 0];
    for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
      const c = sample(((px + (sx + 0.5) / ss) / size) * 32, ((py + (sy + 0.5) / ss) / size) * 32);
      acc = [acc[0] + c[0] * c[3], acc[1] + c[1] * c[3], acc[2] + c[2] * c[3], acc[3] + c[3]];
    }
    const a = acc[3] / (ss * ss);
    const o = (py * size + px) * 4;
    buf[o] = a ? Math.round((acc[0] / acc[3]) * 255) : 0;
    buf[o + 1] = a ? Math.round((acc[1] / acc[3]) * 255) : 0;
    buf[o + 2] = a ? Math.round((acc[2] / acc[3]) * 255) : 0;
    buf[o + 3] = Math.round(a * 255);
  }
  writeFileSync(`public/icons/icon${size}.png`, png(size, buf));
}
console.log('icons written');
