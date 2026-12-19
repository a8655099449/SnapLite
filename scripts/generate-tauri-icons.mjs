import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * 纯 Node.js 零依赖生成符合 Tauri v2 / Windows rc.exe (3.00 DIB) / WiX / NSIS / Apple ICNS 规范的二进制图标资源：
 * - src-tauri/icons/32x32.png
 * - src-tauri/icons/128x128.png
 * - src-tauri/icons/128x128@2x.png (256x256)
 * - src-tauri/icons/icon.png (256x256)
 * - src-tauri/icons/icon.ico (16/24/32/48/64 标准 Win32 3.00 DIB 帧 + 256 PNG 帧，由小到大排列)
 * - src-tauri/icons/icon.icns (内嵌 ic07 128x128 与 ic08 256x256 PNG 块)
 */

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(typeStr, dataBuf) {
  const typeBuf = Buffer.from(typeStr, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcInput = Buffer.concat([typeBuf, dataBuf]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

function renderSnapLiteIconRgba(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const pad = size * 0.08;
  const radius = size * 0.22;

  const insideRoundedRect = (x, y, left, top, right, bottom, r) => {
    if (x < left || x > right || y < top || y > bottom) return false;
    const cx = Math.max(left + r, Math.min(right - r, x));
    const cy = Math.max(top + r, Math.min(bottom - r, y));
    return Math.hypot(x - cx, y - cy) <= r;
  };

  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      const idx = (py * size + px) * 4;
      const cx = px + 0.5;
      const cy = py + 0.5;

      if (!insideRoundedRect(cx, cy, pad, pad, size - pad, size - pad, radius)) {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
        continue;
      }

      // 深石板蓝底板渐变 (#0f172a -> #172554)
      const t = (cx + cy) / (size * 2);
      let r = Math.round(15 + t * 10);
      let g = Math.round(23 + t * 16);
      let b = Math.round(42 + t * 34);

      // 截图选区四角取景框 (#38bdf8)
      const frameMargin = size * 0.25;
      const stroke = Math.max(1.6, size * 0.065);
      const cornerLen = size * 0.16;
      const inLeft = cx >= frameMargin && cx <= frameMargin + stroke;
      const inRight = cx <= size - frameMargin && cx >= size - frameMargin - stroke;
      const inTop = cy >= frameMargin && cy <= frameMargin + stroke;
      const inBottom = cy <= size - frameMargin && cy >= size - frameMargin - stroke;

      const nearTopCorner = cy >= frameMargin && cy <= frameMargin + cornerLen;
      const nearBottomCorner = cy <= size - frameMargin && cy >= size - frameMargin - cornerLen;
      const nearLeftCorner = cx >= frameMargin && cx <= frameMargin + cornerLen;
      const nearRightCorner = cx <= size - frameMargin && cx >= size - frameMargin - cornerLen;

      const isCornerBracket =
        (inLeft && (nearTopCorner || nearBottomCorner)) ||
        (inRight && (nearTopCorner || nearBottomCorner)) ||
        (inTop && (nearLeftCorner || nearRightCorner)) ||
        (inBottom && (nearLeftCorner || nearRightCorner));

      if (isCornerBracket) {
        r = 56;
        g = 189;
        b = 248;
      }

      // 中心精准准星圆点 (#10b981)
      const distCenter = Math.hypot(cx - size / 2, cy - size / 2);
      if (distCenter <= Math.max(1.4, size * 0.075)) {
        r = 16;
        g = 185;
        b = 129;
      }

      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

function encodeRgbaToPng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const rawScanlines = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    rawScanlines[rowStart] = 0; // Filter type None
    rgba.copy(rawScanlines, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(rawScanlines, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * 将小于 256px 的帧编码为标准 Win32 3.00 DIB (BITMAPINFOHEADER + Bottom-Up BGRA + DWORD 对齐 1bpp AND 掩码)，
 * 100% 兼容 Windows SDK rc.exe (杜绝 RC2175)、WiX 与 NSIS makensis.exe。
 */
function encodeRgbaToWin32IcoDib(size, rgba) {
  const headerSize = 40;
  const xorRowBytes = size * 4;
  const xorBytes = xorRowBytes * size;
  const andRowBytes = Math.ceil(size / 32) * 4; // 每行按 32-bit DWORD 对齐
  const andBytes = andRowBytes * size;

  const buf = Buffer.alloc(headerSize + xorBytes + andBytes);
  // BITMAPINFOHEADER
  buf.writeUInt32LE(headerSize, 0); // biSize
  buf.writeInt32LE(size, 4); // biWidth
  buf.writeInt32LE(size * 2, 8); // biHeight = XOR 高度 + AND 掩码高度
  buf.writeUInt16LE(1, 12); // biPlanes
  buf.writeUInt16LE(32, 14); // biBitCount = 32-bit BGRA
  buf.writeUInt32LE(0, 16); // biCompression = BI_RGB
  buf.writeUInt32LE(xorBytes + andBytes, 20); // biSizeImage

  // Bottom-Up BGRA XOR 位图 + 1bpp AND 透明掩码
  const andOffsetBase = headerSize + xorBytes;
  for (let y = 0; y < size; y += 1) {
    const bottomRow = size - 1 - y;
    const dstRowOffset = headerSize + bottomRow * xorRowBytes;
    const dstAndRowOffset = andOffsetBase + bottomRow * andRowBytes;

    for (let x = 0; x < size; x += 1) {
      const srcIdx = (y * size + x) * 4;
      const dstIdx = dstRowOffset + x * 4;
      const r = rgba[srcIdx];
      const g = rgba[srcIdx + 1];
      const b = rgba[srcIdx + 2];
      const a = rgba[srcIdx + 3];

      buf[dstIdx] = b;
      buf[dstIdx + 1] = g;
      buf[dstIdx + 2] = r;
      buf[dstIdx + 3] = a;

      if (a === 0) {
        const byteIndex = dstAndRowOffset + (x >> 3);
        const bitMask = 0x80 >> (x & 7);
        buf[byteIndex] |= bitMask;
      }
    }
  }
  return buf;
}

function buildStandardWindowsIco(sizes) {
  const frames = sizes.map((size) => {
    const rgba = renderSnapLiteIconRgba(size);
    const payload =
      size >= 256 ? encodeRgbaToPng(size, size, rgba) : encodeRgbaToWin32IcoDib(size, rgba);
    return { size, payload };
  });

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // Type 1 = ICO
  header.writeUInt16LE(frames.length, 4);

  const dirEntries = [];
  let dataOffset = 6 + frames.length * 16;
  for (const item of frames) {
    const dir = Buffer.alloc(16);
    dir[0] = item.size >= 256 ? 0 : item.size;
    dir[1] = item.size >= 256 ? 0 : item.size;
    dir[2] = 0;
    dir[3] = 0;
    dir.writeUInt16LE(1, 4); // color planes
    dir.writeUInt16LE(32, 6); // 32 bpp
    dir.writeUInt32LE(item.payload.length, 8);
    dir.writeUInt32LE(dataOffset, 12);
    dirEntries.push(dir);
    dataOffset += item.payload.length;
  }

  return Buffer.concat([header, ...dirEntries, ...frames.map((f) => f.payload)]);
}

function buildIcns(png128, png256) {
  const makeChunk = (ostype, data) => {
    const head = Buffer.alloc(8);
    head.write(ostype, 0, 4, 'ascii');
    head.writeUInt32BE(8 + data.length, 4);
    return Buffer.concat([head, data]);
  };
  const c128 = makeChunk('ic07', png128);
  const c256 = makeChunk('ic08', png256);
  const totalLen = 8 + c128.length + c256.length;
  const fileHead = Buffer.alloc(8);
  fileHead.write('icns', 0, 4, 'ascii');
  fileHead.writeUInt32BE(totalLen, 4);
  return Buffer.concat([fileHead, c128, c256]);
}

const outDir = path.resolve('src-tauri/icons');
fs.mkdirSync(outDir, { recursive: true });

const png32 = encodeRgbaToPng(32, 32, renderSnapLiteIconRgba(32));
const png128 = encodeRgbaToPng(128, 128, renderSnapLiteIconRgba(128));
const png256 = encodeRgbaToPng(256, 256, renderSnapLiteIconRgba(256));

fs.writeFileSync(path.join(outDir, '32x32.png'), png32);
fs.writeFileSync(path.join(outDir, '128x128.png'), png128);
fs.writeFileSync(path.join(outDir, '128x128@2x.png'), png256);
fs.writeFileSync(path.join(outDir, 'icon.png'), png256);
fs.writeFileSync(
  path.join(outDir, 'icon.ico'),
  buildStandardWindowsIco([16, 24, 32, 48, 64, 256])
);
fs.writeFileSync(path.join(outDir, 'icon.icns'), buildIcns(png128, png256));

console.log('Generated Tauri icons successfully in src-tauri/icons');
