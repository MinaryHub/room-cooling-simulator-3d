import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.join(__dirname, '..');

// CRC32 테이블 생성
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePNG(size, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 0; // filter None
    rgba.copy(raw, rowOff + 1, y * stride, (y + 1) * stride);
  }

  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function distToSegment(px, py, ax, ay, bx, by) {
  const vx = bx - ax;
  const vy = by - ay;
  const wx = px - ax;
  const wy = py - ay;
  const len2 = vx * vx + vy * vy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, (wx * vx + wy * vy) / len2)) : 0;
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function renderAppIconRGBA(size) {
  const buf = Buffer.alloc(size * size * 4);
  const half = size * 0.5;
  const rCorner = size * 0.22;
  const pad = size * 0.04;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      // 둥근 사각형 SDF 마스크
      const qx = Math.abs(x + 0.5 - half) - (half - pad - rCorner);
      const qy = Math.abs(y + 0.5 - half) - (half - pad - rCorner);
      const sdf =
        Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
        Math.min(Math.max(qx, qy), 0) -
        rCorner;

      if (sdf > 1.0) {
        buf[idx + 3] = 0;
        continue;
      }

      const alpha = sdf > -1.0 ? Math.round((0.5 - sdf * 0.5) * 255) : 255;
      const nx = (x + 0.5 - half) / half;
      const ny = (y + 0.5 - half) / half;
      const radial = Math.hypot(nx, ny);

      // 다크 슬레이트 스튜디오 배경 + 아이스 시안 글로우
      let r = 16 + Math.round((1 - radial) * 14);
      let g = 25 + Math.round((1 - radial) * 32);
      let b = 38 + Math.round((1 - radial) * 52);

      // 테두리 하이라이트
      if (Math.abs(sdf + size * 0.015) < size * 0.014) {
        r = Math.min(255, r + 35);
        g = Math.min(255, g + 115);
        b = Math.min(255, b + 165);
      }

      // 3D 아이소메트릭 룸 외곽 육각형 프레임
      const hexR = 0.64;
      const hexPts = [];
      for (let k = 0; k < 6; k++) {
        const ang = -Math.PI / 2 + (k * Math.PI) / 3;
        hexPts.push([Math.cos(ang) * hexR, Math.sin(ang) * hexR]);
      }
      let minHexDist = 99;
      for (let k = 0; k < 6; k++) {
        const [ax, ay] = hexPts[k];
        const [bx, by] = hexPts[(k + 1) % 6];
        minHexDist = Math.min(minHexDist, distToSegment(nx, ny, ax, ay, bx, by));
      }

      const strokeHex = Math.max(0.028, 1.8 / size);
      if (minHexDist < strokeHex) {
        const f = 1 - minHexDist / strokeHex;
        r = Math.round(r * (1 - f * 0.7) + 56 * f * 0.7);
        g = Math.round(g * (1 - f * 0.7) + 189 * f * 0.7);
        b = Math.round(b * (1 - f * 0.7) + 248 * f * 0.7);
      }

      // 중앙 6축 냉방 눈결정 심볼
      let minSnow = 99;
      const armR = 0.42;
      for (let k = 0; k < 3; k++) {
        const ang = (k * Math.PI) / 3;
        const dx = Math.cos(ang) * armR;
        const dy = Math.sin(ang) * armR;
        minSnow = Math.min(minSnow, distToSegment(nx, ny, -dx, -dy, dx, dy));
      }
      for (let k = 0; k < 6; k++) {
        const ang = (k * Math.PI) / 3;
        const bx = Math.cos(ang) * 0.25;
        const by = Math.sin(ang) * 0.25;
        for (const s of [-1, 1]) {
          const bAng = ang + s * (Math.PI / 3);
          const tx = bx + Math.cos(bAng) * 0.13;
          const ty = by + Math.sin(bAng) * 0.13;
          minSnow = Math.min(minSnow, distToSegment(nx, ny, bx, by, tx, ty));
        }
      }

      const snowThick = Math.max(0.042, 2.2 / size);
      if (minSnow < snowThick) {
        const f = Math.min(1, (snowThick - minSnow) / (snowThick * 0.45));
        r = Math.round(r * (1 - f) + 224 * f);
        g = Math.round(g * (1 - f) + 246 * f);
        b = Math.round(b * (1 - f) + 255 * f);
      } else if (minSnow < snowThick * 2.1) {
        const glow = 1 - (minSnow - snowThick) / (snowThick * 1.1);
        r = Math.min(255, Math.round(r + 14 * glow));
        g = Math.min(255, Math.round(g + 150 * glow));
        b = Math.min(255, Math.round(b + 235 * glow));
      }

      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = alpha;
    }
  }
  return buf;
}

function buildICO(pngEntries) {
  const count = pngEntries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(count, 4);

  const dirEntries = Buffer.alloc(16 * count);
  let dataOffset = 6 + 16 * count;

  pngEntries.forEach(({ size, png }, i) => {
    const off = i * 16;
    dirEntries[off] = size >= 256 ? 0 : size;
    dirEntries[off + 1] = size >= 256 ? 0 : size;
    dirEntries[off + 2] = 0;
    dirEntries[off + 3] = 0;
    dirEntries.writeUInt16LE(1, off + 4);
    dirEntries.writeUInt16LE(32, off + 6);
    dirEntries.writeUInt32LE(png.length, off + 8);
    dirEntries.writeUInt32LE(dataOffset, off + 12);
    dataOffset += png.length;
  });

  return Buffer.concat([header, dirEntries, ...pngEntries.map((e) => e.png)]);
}

const buildDir = path.join(rootDir, 'build');
const iconsDir = path.join(buildDir, 'icons');
fs.mkdirSync(iconsDir, { recursive: true });

const sizes = [16, 32, 48, 64, 128, 256, 512];
const generated = new Map();

for (const sz of sizes) {
  const png = encodePNG(sz, renderAppIconRGBA(sz));
  generated.set(sz, png);
  fs.writeFileSync(path.join(iconsDir, `${sz}x${sz}.png`), png);
}

fs.writeFileSync(path.join(buildDir, 'icon.png'), generated.get(512));

const icoBuf = buildICO(
  [16, 32, 48, 64, 128, 256].map((sz) => ({ size: sz, png: generated.get(sz) }))
);
fs.writeFileSync(path.join(buildDir, 'icon.ico'), icoBuf);

// 안드로이드 프로젝트가 존재하면 런처 아이콘도 함께 갱신
const androidRes = path.join(rootDir, 'android', 'app', 'src', 'main', 'res');
if (fs.existsSync(androidRes)) {
  const mipmaps = [
    ['mipmap-mdpi', 48],
    ['mipmap-hdpi', 64],
    ['mipmap-xhdpi', 128],
    ['mipmap-xxhdpi', 256],
    ['mipmap-xxxhdpi', 512],
  ];
  for (const [folder, sz] of mipmaps) {
    const dir = path.join(androidRes, folder);
    if (fs.existsSync(dir)) {
      const png = generated.get(sz);
      fs.writeFileSync(path.join(dir, 'ic_launcher.png'), png);
      fs.writeFileSync(path.join(dir, 'ic_launcher_round.png'), png);
      fs.writeFileSync(path.join(dir, 'ic_launcher_foreground.png'), png);
    }
  }
}

console.log('Generated desktop & Android app icons in ./build/');
