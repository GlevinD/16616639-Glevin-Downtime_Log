'use strict';

// Generates the PWA PNG icons (192 and 512) without external dependencies: npm run make-icons
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

function crc32(buf) {
  let c;
  const table = [];
  for (let n = 0; n < 256; n++) {
    c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePng(size) {
  const bg = [15, 23, 42, 255];      // #0f172a
  const bar = [249, 115, 22, 255];   // #f97316
  const top = [56, 189, 248, 255];   // #38bdf8
  const raw = Buffer.alloc((size * 4 + 1) * size);
  // Three bars on a baseline, like a downtime bar chart.
  const bars = [
    { x0: 0.20, x1: 0.36, top: 0.62 },
    { x0: 0.42, x1: 0.58, top: 0.40 },
    { x0: 0.64, x1: 0.80, top: 0.22 }
  ];
  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      let px = bg;
      const fx = x / size;
      const fy = y / size;
      for (let b = 0; b < bars.length; b++) {
        const barDef = bars[b];
        if (fx >= barDef.x0 && fx <= barDef.x1 && fy >= barDef.top && fy <= 0.82) {
          px = (fy <= barDef.top + (0.82 - barDef.top) * 0.14) ? top : bar;
        }
      }
      const off = rowStart + 1 + x * 4;
      raw[off] = px[0];
      raw[off + 1] = px[1];
      raw[off + 2] = px[2];
      raw[off + 3] = px[3];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // colour type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

const dir = path.resolve(__dirname, '..', 'public', 'icons');
fs.mkdirSync(dir, { recursive: true });
[192, 512].forEach(function (size) {
  const file = path.join(dir, 'icon-' + size + '.png');
  fs.writeFileSync(file, makePng(size));
  console.log('Wrote ' + file + ' (' + fs.statSync(file).size + ' bytes)');
});
