/**
 * 超轻量纯 TypeScript 流式 GIF89a 编码器（零外部依赖 / 零 FFmpeg）
 * 用于浏览器与 AI Studio 沙箱预览模式：边录边编码压缩帧字节，绝不堆积原始 RGBA 像素帧。
 * 桌面生产环境由 Rust 侧 `gif` crate 直接流式写盘。
 */

/**
 * 构建 256 色高精度 UI 调色板：
 * - 0..215: 6×6×6 均匀色彩立方体（四舍五入最近邻，无截断偏色）
 * - 216..255: 40 阶高密度中性灰与暗色石板灰阶，确保深色/浅色桌面 UI 录制零偏绿、零色带
 */
function buildUi256Palette(): Uint8Array {
  const palette = new Uint8Array(256 * 3);
  let idx = 0;
  for (let r = 0; r < 6; r += 1) {
    for (let g = 0; g < 6; g += 1) {
      for (let b = 0; b < 6; b += 1) {
        palette[idx * 3] = Math.round((r * 255) / 5);
        palette[idx * 3 + 1] = Math.round((g * 255) / 5);
        palette[idx * 3 + 2] = Math.round((b * 255) / 5);
        idx += 1;
      }
    }
  }
  // 216..239: 24 阶纯净中性灰
  for (let i = 0; i < 24; i += 1) {
    const v = Math.round(((i + 1) * 255) / 25);
    palette[idx * 3] = v;
    palette[idx * 3 + 1] = v;
    palette[idx * 3 + 2] = v;
    idx += 1;
  }
  // 240..255: 16 阶冷调暗色 UI 石板灰 (Slate/Navy UI backgrounds)
  for (let i = 0; i < 16; i += 1) {
    const base = 8 + i * 6;
    palette[idx * 3] = Math.min(255, Math.round(base * 0.78));
    palette[idx * 3 + 1] = Math.min(255, base);
    palette[idx * 3 + 2] = Math.min(255, Math.round(base * 1.48));
    idx += 1;
  }
  return palette;
}

const GLOBAL_RGB332_PALETTE = buildUi256Palette();

export function quantizeRgbaToRgb332(rgba: Uint8ClampedArray | Uint8Array): Uint8Array {
  const pixelCount = Math.floor(rgba.length / 4);
  const indexed = new Uint8Array(pixelCount);
  for (let i = 0; i < pixelCount; i += 1) {
    const offset = i * 4;
    const r = rgba[offset];
    const g = rgba[offset + 1];
    const b = rgba[offset + 2];

    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const chroma = maxC - minC;

    if (chroma <= 8) {
      // 近纯灰像素直接映射至 24 阶精细灰阶
      const grayStep = Math.max(0, Math.min(23, Math.round((g * 25) / 255) - 1));
      indexed[i] = 216 + grayStep;
    } else if (maxC < 104 && b >= g && g >= r && b - r <= 36) {
      // 冷调暗色 UI 底色映射至 16 阶 Slate 专色槽
      const slateStep = Math.max(0, Math.min(15, Math.round((g - 8) / 6)));
      indexed[i] = 240 + slateStep;
    } else {
      const r6 = Math.round((r * 5) / 255);
      const g6 = Math.round((g * 5) / 255);
      const b6 = Math.round((b * 5) / 255);
      indexed[i] = r6 * 36 + g6 * 6 + b6;
    }
  }
  return indexed;
}

function lzwEncode8Bit(indices: Uint8Array): Uint8Array {
  const minCodeSize = 8;
  const clearCode = 256;
  const eoiCode = 257;
  const maxCode = 4095;

  const bytes: number[] = [];
  let bitBuffer = 0;
  let bitCount = 0;

  const emitCode = (code: number, size: number) => {
    bitBuffer |= code << bitCount;
    bitCount += size;
    while (bitCount >= 8) {
      bytes.push(bitBuffer & 0xff);
      bitBuffer >>= 8;
      bitCount -= 8;
    }
  };

  let codeSize = minCodeSize + 1;
  let nextCode = 258;
  // 使用数值键 (prefix << 8) | k 实现极速无字符串分配的 LZW 字典
  const dict = new Map<number, number>();

  emitCode(clearCode, codeSize);

  if (indices.length === 0) {
    emitCode(eoiCode, codeSize);
  } else {
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i += 1) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      const hit = dict.get(key);
      if (hit !== undefined) {
        prefix = hit;
      } else {
        emitCode(prefix, codeSize);
        if (nextCode <= maxCode) {
          dict.set(key, nextCode);
          if (nextCode === 1 << codeSize && codeSize < 12) {
            codeSize += 1;
          }
          nextCode += 1;
        } else {
          emitCode(clearCode, codeSize);
          dict.clear();
          codeSize = minCodeSize + 1;
          nextCode = 258;
        }
        prefix = k;
      }
    }
    emitCode(prefix, codeSize);
    emitCode(eoiCode, codeSize);
  }

  if (bitCount > 0) {
    bytes.push(bitBuffer & 0xff);
  }

  // 拆分为 GIF 标准 <= 255 字节子块
  const subBlocks: number[] = [minCodeSize];
  let pos = 0;
  while (pos < bytes.length) {
    const chunkLen = Math.min(255, bytes.length - pos);
    subBlocks.push(chunkLen);
    for (let j = 0; j < chunkLen; j += 1) {
      subBlocks.push(bytes[pos + j]);
    }
    pos += chunkLen;
  }
  subBlocks.push(0x00); // Block Terminator
  return new Uint8Array(subBlocks);
}

export class StreamingGifEncoder {
  private readonly width: number;
  private readonly height: number;
  private chunks: Uint8Array[] = [];
  private totalBytes = 0;
  private frameCount = 0;
  private finished = false;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.min(4096, Math.round(width)));
    this.height = Math.max(1, Math.min(4096, Math.round(height)));
    this.writeHeader();
  }

  private pushBytes(arr: Uint8Array): void {
    this.chunks.push(arr);
    this.totalBytes += arr.byteLength;
  }

  private writeHeader(): void {
    const header = new Uint8Array(13);
    // "GIF89a"
    header.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0);
    header[6] = this.width & 0xff;
    header[7] = (this.width >> 8) & 0xff;
    header[8] = this.height & 0xff;
    header[9] = (this.height >> 8) & 0xff;
    // GCT flag = 1, Color Res = 7 (8 bits), Sort = 0, GCT size = 7 (2^(7+1) = 256)
    header[10] = 0xf7;
    header[11] = 0x00;
    header[12] = 0x00;
    this.pushBytes(header);
    this.pushBytes(GLOBAL_RGB332_PALETTE);

    // NETSCAPE2.0 无限循环扩展块
    const netscapeExt = new Uint8Array([
      0x21, 0xff, 0x0b,
      0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
      0x03, 0x01, 0x00, 0x00, 0x00,
    ]);
    this.pushBytes(netscapeExt);
  }

  public addRgbaFrame(rgba: Uint8ClampedArray | Uint8Array, delayMs: number): void {
    if (this.finished) return;
    const delayCs = Math.max(2, Math.round(delayMs / 10));
    const gce = new Uint8Array([
      0x21,
      0xf9,
      0x04,
      0x04, // Do not dispose
      delayCs & 0xff,
      (delayCs >> 8) & 0xff,
      0x00,
      0x00,
    ]);
    this.pushBytes(gce);

    const imgDesc = new Uint8Array([
      0x2c,
      0x00,
      0x00,
      0x00,
      0x00,
      this.width & 0xff,
      (this.width >> 8) & 0xff,
      this.height & 0xff,
      (this.height >> 8) & 0xff,
      0x00,
    ]);
    this.pushBytes(imgDesc);

    const indexed = quantizeRgbaToRgb332(rgba);
    const compressed = lzwEncode8Bit(indexed);
    this.pushBytes(compressed);
    this.frameCount += 1;
  }

  public getEstimatedBytes(): number {
    return this.totalBytes + 1;
  }

  public getFrameCount(): number {
    return this.frameCount;
  }

  public finish(): Uint8Array {
    if (!this.finished) {
      this.pushBytes(new Uint8Array([0x3b])); // GIF Trailer ';'
      this.finished = true;
    }
    const out = new Uint8Array(this.totalBytes);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
}
