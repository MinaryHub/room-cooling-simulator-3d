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

function encodePNG(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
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

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * 외부 네이티브 의존성 없이 표준 8-bit RGB/RGBA PNG 마스터 아이콘 디코딩
 */
function decodePNG(buf) {
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 6;
  const idatParts = [];

  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const bitDepth = data[8];
      colorType = data[9];
      if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
        throw new Error(`Unsupported PNG format: depth=${bitDepth}, colorType=${colorType}`);
      }
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + len;
  }

  const inflated = zlib.inflateSync(Buffer.concat(idatParts));
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const recon = Buffer.alloc(height * stride);

  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;

    for (let i = 0; i < stride; i++) {
      const xByte = inflated[srcOff + i];
      const left = i >= bpp ? recon[dstOff + i - bpp] : 0;
      const up = y > 0 ? recon[dstOff - stride + i] : 0;
      const upLeft = y > 0 && i >= bpp ? recon[dstOff - stride + i - bpp] : 0;

      let val = xByte;
      if (filter === 1) val = (xByte + left) & 0xff;
      else if (filter === 2) val = (xByte + up) & 0xff;
      else if (filter === 3) val = (xByte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (xByte + paethPredictor(left, up, upLeft)) & 0xff;
      recon[dstOff + i] = val;
    }
  }

  if (bpp === 4) {
    return { width, height, rgba: recon };
  }

  const rgba = Buffer.alloc(width * height * 4);
  for (let p = 0; p < width * height; p++) {
    rgba[p * 4] = recon[p * 3];
    rgba[p * 4 + 1] = recon[p * 3 + 1];
    rgba[p * 4 + 2] = recon[p * 3 + 2];
    rgba[p * 4 + 3] = 255;
  }
  return { width, height, rgba };
}

/**
 * 영역 평균(Area-averaging) 리샘플링 및 스쿼클/원형/적응형 마스크 적용
 */
function resizeMasterIcon(src, dstSize, mode = 'squircle', zoom = 1.0) {
  const out = Buffer.alloc(dstSize * dstSize * 4);
  const half = dstSize * 0.5;
  const rCorner = dstSize * 0.225;
  const pad = mode === 'squircle' ? dstSize * 0.03 : 0;
  const bgR = 15;
  const bgG = 24;
  const bgB = 33;

  for (let dy = 0; dy < dstSize; dy++) {
    for (let dx = 0; dx < dstSize; dx++) {
      const idx = (dy * dstSize + dx) * 4;

      let alpha = 255;
      if (mode === 'squircle') {
        const qx = Math.abs(dx + 0.5 - half) - (half - pad - rCorner);
        const qy = Math.abs(dy + 0.5 - half) - (half - pad - rCorner);
        const sdf =
          Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
          Math.min(Math.max(qx, qy), 0) -
          rCorner;
        if (sdf > 0.85) {
          out[idx + 3] = 0;
          continue;
        }
        alpha = sdf > -0.85 ? Math.round((0.5 - sdf / 1.7) * 255) : 255;
      } else if (mode === 'circle') {
        const dist = Math.hypot(dx + 0.5 - half, dy + 0.5 - half) - (half - dstSize * 0.02);
        if (dist > 0.85) {
          out[idx + 3] = 0;
          continue;
        }
        alpha = dist > -0.85 ? Math.round((0.5 - dist / 1.7) * 255) : 255;
      }

      // 줌/패딩을 반영한 원본 좌표 매핑
      const u0 = ((dx / dstSize - 0.5) / zoom + 0.5) * src.width;
      const u1 = (((dx + 1) / dstSize - 0.5) / zoom + 0.5) * src.width;
      const v0 = ((dy / dstSize - 0.5) / zoom + 0.5) * src.height;
      const v1 = (((dy + 1) / dstSize - 0.5) / zoom + 0.5) * src.height;

      const sxStart = Math.floor(u0);
      const sxEnd = Math.max(sxStart + 1, Math.ceil(u1));
      const syStart = Math.floor(v0);
      const syEnd = Math.max(syStart + 1, Math.ceil(v1));

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumW = 0;

      for (let sy = syStart; sy < syEnd; sy++) {
        const wy = Math.min(sy + 1, v1) - Math.max(sy, v0);
        if (wy <= 0) continue;
        for (let sx = sxStart; sx < sxEnd; sx++) {
          const wx = Math.min(sx + 1, u1) - Math.max(sx, u0);
          if (wx <= 0) continue;
          const w = wx * wy;
          if (sx < 0 || sx >= src.width || sy < 0 || sy >= src.height) {
            sumR += bgR * w;
            sumG += bgG * w;
            sumB += bgB * w;
          } else {
            const sIdx = (sy * src.width + sx) * 4;
            sumR += src.rgba[sIdx] * w;
            sumG += src.rgba[sIdx + 1] * w;
            sumB += src.rgba[sIdx + 2] * w;
          }
          sumW += w;
        }
      }

      out[idx] = sumW > 0 ? Math.round(sumR / sumW) : bgR;
      out[idx + 1] = sumW > 0 ? Math.round(sumG / sumW) : bgG;
      out[idx + 2] = sumW > 0 ? Math.round(sumB / sumW) : bgB;
      out[idx + 3] = alpha;
    }
  }
  return out;
}

function buildICO(pngEntries) {
  const count = pngEntries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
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

const masterPath = path.join(rootDir, 'public', 'icon-512.png');
const master = decodePNG(fs.readFileSync(masterPath));

const buildDir = path.join(rootDir, 'build');
const iconsDir = path.join(buildDir, 'icons');
fs.mkdirSync(iconsDir, { recursive: true });

// 1. 데스크톱(Windows / Linux) 아이콘 세트 생성 (아이소메트릭 룸이 꽉 차 보이도록 1.12x 살짝 확대)
const desktopSizes = [16, 24, 32, 48, 64, 128, 256, 512];
const generatedDesktop = new Map();

for (const sz of desktopSizes) {
  const rgba = resizeMasterIcon(master, sz, 'squircle', 1.02);
  const png = encodePNG(sz, sz, rgba);
  generatedDesktop.set(sz, png);
  fs.writeFileSync(path.join(iconsDir, `${sz}x${sz}.png`), png);
}

fs.writeFileSync(path.join(buildDir, 'icon.png'), generatedDesktop.get(512));

const winIco = buildICO(
  [16, 24, 32, 48, 64, 128, 256].map((sz) => ({ size: sz, png: generatedDesktop.get(sz) }))
);
fs.writeFileSync(path.join(buildDir, 'icon.ico'), winIco);

// 2. 웹 브라우저 파비콘 (.ico) 생성
const webFaviconIco = buildICO(
  [16, 32, 48].map((sz) => ({ size: sz, png: generatedDesktop.get(sz) }))
);
fs.writeFileSync(path.join(rootDir, 'public', 'favicon.ico'), webFaviconIco);

// 3. 안드로이드 런처 아이콘 (레거시 스쿼클 + 원형 + 108dp 적응형 안전영역 아이콘)
const androidRes = path.join(rootDir, 'android', 'app', 'src', 'main', 'res');
if (fs.existsSync(androidRes)) {
  const mipmaps = [
    ['mipmap-mdpi', 48, 108],
    ['mipmap-hdpi', 72, 162],
    ['mipmap-xhdpi', 96, 216],
    ['mipmap-xxhdpi', 144, 324],
    ['mipmap-xxxhdpi', 192, 432],
  ];
  for (const [folder, legacySz, fgSz] of mipmaps) {
    const dir = path.join(androidRes, folder);
    if (fs.existsSync(dir)) {
      const legacyPng = encodePNG(
        legacySz,
        legacySz,
        resizeMasterIcon(master, legacySz, 'squircle', 1.03)
      );
      const roundPng = encodePNG(
        legacySz,
        legacySz,
        resizeMasterIcon(master, legacySz, 'circle', 1.01)
      );
      // Android 108dp Adaptive Icon: 중앙 66dp(61%) 안전 영역 안에 3D 룸이 잘리지 않도록 배치
      const fgPng = encodePNG(
        fgSz,
        fgSz,
        resizeMasterIcon(master, fgSz, 'full', 0.75)
      );
      fs.writeFileSync(path.join(dir, 'ic_launcher.png'), legacyPng);
      fs.writeFileSync(path.join(dir, 'ic_launcher_round.png'), roundPng);
      fs.writeFileSync(path.join(dir, 'ic_launcher_foreground.png'), fgPng);
    }
  }
}

console.log('Packaged 3D app icons for Web, Windows (.ico), Linux (.png), and Android (adaptive/round/legacy)');
