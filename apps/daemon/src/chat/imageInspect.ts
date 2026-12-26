import zlib from 'node:zlib';
import { REPLY_IMAGE_LIMITS, type ReplyImageMime, type ReplyImageStatus } from '@agentvan/shared';

export type ImageInspectResult =
  | { ok: true; mime: ReplyImageMime; width: number; height: number; bytes: number }
  | { ok: false; status: Extract<ReplyImageStatus, 'unsupported' | 'oversized' | 'invalid'>; reason: string };

const PNG_SIG = Buffer.from('89504e470d0a1a0a', 'hex');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function checkDimensions(width: number, height: number): ImageInspectResult | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    return { ok: false, status: 'invalid', reason: 'Image has invalid dimensions.' };
  }
  if (
    width > REPLY_IMAGE_LIMITS.maxWidth ||
    height > REPLY_IMAGE_LIMITS.maxHeight ||
    width * height > REPLY_IMAGE_LIMITS.maxPixels
  ) {
    return {
      ok: false,
      status: 'oversized',
      reason: `Image dimensions (${width}×${height}) exceed safety limits.`,
    };
  }
  return null;
}

function pngChannels(colorType: number): number | null {
  switch (colorType) {
    case 0: return 1; // Grayscale
    case 2: return 3; // Truecolour RGB
    case 3: return 1; // Indexed palette
    case 4: return 2; // Grayscale + alpha
    case 6: return 4; // Truecolour RGBA
    default: return null;
  }
}

function validPngBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0: return [1, 2, 4, 8, 16].includes(bitDepth);
    case 2: return bitDepth === 8 || bitDepth === 16;
    case 3: return [1, 2, 4, 8].includes(bitDepth);
    case 4: return bitDepth === 8 || bitDepth === 16;
    case 6: return bitDepth === 8 || bitDepth === 16;
    default: return false;
  }
}

function inspectPng(bytes: Buffer): ImageInspectResult {
  if (bytes.length < 33) return { ok: false, status: 'invalid', reason: 'Truncated PNG file.' };
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idatChunks: Buffer[] = [];

  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (length > 0x7fffffff || offset + 12 + length > bytes.length) {
      return { ok: false, status: 'invalid', reason: 'Corrupted PNG chunk bounds.' };
    }
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const expectedCrc = bytes.readUInt32BE(dataEnd);
    const actualCrc = crc32(bytes.subarray(offset + 4, dataEnd));
    if (expectedCrc !== actualCrc) {
      return { ok: false, status: 'invalid', reason: 'PNG checksum mismatch.' };
    }

    if (!sawIhdr) {
      if (type !== 'IHDR' || length !== 13) {
        return { ok: false, status: 'invalid', reason: 'PNG missing valid IHDR header.' };
      }
      width = bytes.readUInt32BE(dataStart);
      height = bytes.readUInt32BE(dataStart + 4);
      bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filter = bytes[dataStart + 11]!;
      interlace = bytes[dataStart + 12]!;
      if (!validPngBitDepth(colorType, bitDepth) || compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        return { ok: false, status: 'invalid', reason: 'PNG header parameters are invalid.' };
      }
      const dimErr = checkDimensions(width, height);
      if (dimErr) return dimErr;
      sawIhdr = true;
    } else if (type === 'IDAT') {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      if (length !== 0) return { ok: false, status: 'invalid', reason: 'Malformed PNG IEND chunk.' };
      sawIend = true;
      break;
    }

    offset = dataEnd + 4;
  }

  if (!sawIhdr || !sawIend || idatChunks.length === 0) {
    return { ok: false, status: 'invalid', reason: 'Incomplete PNG image stream.' };
  }

  // Verify decodability of the zlib pixel stream with a strict upper bound to prevent decompression bombs.
  const channels = pngChannels(colorType)!;
  const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
  const expectedDecoded = (rowBytes + 1) * height;
  // Adam7 interlaced images can carry a few extra filter bytes across the 7 passes.
  const maxOutputLength = interlace === 1 ? expectedDecoded + Math.max(64, height * 7) : expectedDecoded;
  try {
    const inflated = zlib.inflateSync(Buffer.concat(idatChunks), { maxOutputLength });
    if (interlace === 0 && inflated.length !== expectedDecoded) {
      return { ok: false, status: 'invalid', reason: 'PNG pixel data size does not match header.' };
    }
    if (interlace === 1 && inflated.length === 0) {
      return { ok: false, status: 'invalid', reason: 'PNG interlaced pixel data is empty.' };
    }
  } catch {
    return { ok: false, status: 'invalid', reason: 'PNG pixel stream failed to decode.' };
  }

  return { ok: true, mime: 'image/png', width, height, bytes: bytes.length };
}

const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function inspectJpeg(bytes: Buffer): ImageInspectResult {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return { ok: false, status: 'invalid', reason: 'Invalid JPEG header.' };
  }

  let offset = 2;
  let width = 0;
  let height = 0;
  let sawSof = false;
  let sawSos = false;
  let sawEoi = false;

  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) {
      return { ok: false, status: 'invalid', reason: 'Malformed JPEG marker stream.' };
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++]!;

    if (marker === 0xd9) {
      sawEoi = true;
      break;
    }
    // Standalone markers without payload length.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }

    if (offset + 2 > bytes.length) {
      return { ok: false, status: 'invalid', reason: 'Truncated JPEG segment.' };
    }
    const segLen = bytes.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > bytes.length) {
      return { ok: false, status: 'invalid', reason: 'Corrupted JPEG segment length.' };
    }

    if (SOF_MARKERS.has(marker)) {
      if (segLen < 8) return { ok: false, status: 'invalid', reason: 'Truncated JPEG frame header.' };
      const precision = bytes[offset + 2]!;
      height = bytes.readUInt16BE(offset + 3);
      width = bytes.readUInt16BE(offset + 5);
      const components = bytes[offset + 7]!;
      if (![8, 12, 16].includes(precision) || components < 1 || components > 4) {
        return { ok: false, status: 'invalid', reason: 'Unsupported JPEG frame parameters.' };
      }
      const dimErr = checkDimensions(width, height);
      if (dimErr) return dimErr;
      sawSof = true;
      offset += segLen;
      continue;
    }

    if (marker === 0xda) {
      // Start of Scan: skip scan header, then advance through entropy-coded scan until the next non-stuffed marker.
      sawSos = true;
      offset += segLen;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset++;
          continue;
        }
        let next = offset + 1;
        while (next < bytes.length && bytes[next] === 0xff) next++;
        if (next >= bytes.length) {
          offset = bytes.length;
          break;
        }
        const m = bytes[next]!;
        if (m === 0x00 || (m >= 0xd0 && m <= 0xd7)) {
          // Byte-stuffed 0xFF or restart marker inside entropy stream.
          offset = next + 1;
          continue;
        }
        // Found next real marker (such as EOI 0xD9 or another scan/DHT).
        offset = next - 1;
        break;
      }
      continue;
    }

    offset += segLen;
  }

  if (!sawSof || !sawSos || !sawEoi) {
    return { ok: false, status: 'invalid', reason: 'Incomplete JPEG image stream.' };
  }
  return { ok: true, mime: 'image/jpeg', width, height, bytes: bytes.length };
}

function parseWebpBitstreamDims(
  fourCC: string,
  bytes: Buffer,
  dataStart: number,
  chunkSize: number,
): { ok: true; width: number; height: number } | { ok: false; error: ImageInspectResult } | null {
  if (fourCC === 'VP8 ') {
    if (chunkSize < 10) {
      return { ok: false, error: { ok: false, status: 'invalid', reason: 'Truncated WebP VP8 frame.' } };
    }
    // Check VP8 keyframe start code (0x9D 0x01 0x2A).
    if (bytes[dataStart + 3] !== 0x9d || bytes[dataStart + 4] !== 0x01 || bytes[dataStart + 5] !== 0x2a) {
      return { ok: false, error: { ok: false, status: 'invalid', reason: 'Invalid WebP VP8 keyframe signature.' } };
    }
    const w = bytes.readUInt16LE(dataStart + 6) & 0x3fff;
    const h = bytes.readUInt16LE(dataStart + 8) & 0x3fff;
    const dimErr = checkDimensions(w, h);
    if (dimErr) return { ok: false, error: dimErr };
    return { ok: true, width: w, height: h };
  }
  if (fourCC === 'VP8L') {
    if (chunkSize < 5 || bytes[dataStart] !== 0x2f) {
      return { ok: false, error: { ok: false, status: 'invalid', reason: 'Invalid WebP VP8L lossless header.' } };
    }
    const bits = bytes.readUInt32LE(dataStart + 1);
    const w = (bits & 0x3fff) + 1;
    const h = ((bits >>> 14) & 0x3fff) + 1;
    const dimErr = checkDimensions(w, h);
    if (dimErr) return { ok: false, error: dimErr };
    return { ok: true, width: w, height: h };
  }
  return null;
}

function inspectWebp(bytes: Buffer): ImageInspectResult {
  if (bytes.length < 20) return { ok: false, status: 'invalid', reason: 'Truncated WebP file.' };
  const riffSize = bytes.readUInt32LE(4);
  if (riffSize < 12 || 8 + riffSize > bytes.length + 1) {
    return { ok: false, status: 'invalid', reason: 'Corrupted WebP RIFF size.' };
  }

  let offset = 12;
  let width = 0;
  let height = 0;
  let sawDimensions = false;
  let sawVp8x = false;
  let sawImageData = false;
  const end = Math.min(bytes.length, 8 + riffSize);

  while (offset + 8 <= end) {
    const fourCC = bytes.toString('ascii', offset, offset + 4);
    const chunkSize = bytes.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    if (dataEnd > end) {
      return { ok: false, status: 'invalid', reason: 'Truncated WebP chunk.' };
    }

    const frame = parseWebpBitstreamDims(fourCC, bytes, dataStart, chunkSize);
    if (frame) {
      if (!frame.ok) return frame.error;
      if (!sawDimensions) {
        width = frame.width;
        height = frame.height;
        sawDimensions = true;
      } else if (sawVp8x && (frame.width !== width || frame.height !== height)) {
        return { ok: false, status: 'invalid', reason: 'WebP frame dimensions do not match VP8X canvas.' };
      }
      sawImageData = true;
    } else if (fourCC === 'VP8X') {
      if (chunkSize < 10) return { ok: false, status: 'invalid', reason: 'Invalid WebP VP8X header.' };
      const w = 1 + (bytes[dataStart + 4]! | (bytes[dataStart + 5]! << 8) | (bytes[dataStart + 6]! << 16));
      const h = 1 + (bytes[dataStart + 7]! | (bytes[dataStart + 8]! << 8) | (bytes[dataStart + 9]! << 16));
      const dimErr = checkDimensions(w, h);
      if (dimErr) return dimErr;
      width = w;
      height = h;
      sawDimensions = true;
      sawVp8x = true;
    } else if (fourCC === 'ANMF') {
      if (chunkSize < 16) return { ok: false, status: 'invalid', reason: 'Truncated WebP ANMF frame.' };
      const frameX = (bytes[dataStart]! | (bytes[dataStart + 1]! << 8) | (bytes[dataStart + 2]! << 16)) * 2;
      const frameY = (bytes[dataStart + 3]! | (bytes[dataStart + 4]! << 8) | (bytes[dataStart + 5]! << 16)) * 2;
      const frameW = 1 + (bytes[dataStart + 6]! | (bytes[dataStart + 7]! << 8) | (bytes[dataStart + 8]! << 16));
      const frameH = 1 + (bytes[dataStart + 9]! | (bytes[dataStart + 10]! << 8) | (bytes[dataStart + 11]! << 16));
      const dimErr = checkDimensions(frameW, frameH);
      if (dimErr) return dimErr;
      if (sawVp8x && (frameX + frameW > width || frameY + frameH > height)) {
        return { ok: false, status: 'invalid', reason: 'WebP ANMF frame exceeds VP8X canvas bounds.' };
      }
      let subOffset = dataStart + 16;
      let sawSubBitstream = false;
      while (subOffset + 8 <= dataEnd) {
        const subCC = bytes.toString('ascii', subOffset, subOffset + 4);
        const subSize = bytes.readUInt32LE(subOffset + 4);
        const subDataStart = subOffset + 8;
        const subDataEnd = subDataStart + subSize;
        if (subDataEnd > dataEnd) {
          return { ok: false, status: 'invalid', reason: 'Truncated WebP ANMF sub-chunk.' };
        }
        const subFrame = parseWebpBitstreamDims(subCC, bytes, subDataStart, subSize);
        if (subFrame) {
          if (!subFrame.ok) return subFrame.error;
          if (subFrame.width !== frameW || subFrame.height !== frameH) {
            return { ok: false, status: 'invalid', reason: 'WebP ANMF bitstream dimensions do not match frame header.' };
          }
          sawSubBitstream = true;
        }
        subOffset = subDataEnd + (subSize % 2);
      }
      if (sawSubBitstream) sawImageData = true;
    }

    // RIFF chunks are padded to even byte offsets.
    offset = dataEnd + (chunkSize % 2);
  }

  if (!sawDimensions || !sawImageData) {
    return { ok: false, status: 'invalid', reason: 'Incomplete WebP image stream.' };
  }
  const dimErr = checkDimensions(width, height);
  if (dimErr) return dimErr;
  return { ok: true, mime: 'image/webp', width, height, bytes: bytes.length };
}

export function matchesImageSignature(bytes: Buffer, mime: ReplyImageMime): boolean {
  if (mime === 'image/png') return bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIG);
  if (mime === 'image/jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mime === 'image/webp') {
    return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  }
  return false;
}

/**
 * Validates raw file bytes against PNG, JPEG, and WebP signatures, structural decodability,
 * byte ceilings, and pixel dimension limits. Never relies on filename extensions.
 */
export function inspectImageBytes(bytes: Buffer): ImageInspectResult {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    return { ok: false, status: 'invalid', reason: 'Image file is empty.' };
  }
  if (bytes.length > REPLY_IMAGE_LIMITS.maxBytes) {
    return {
      ok: false,
      status: 'oversized',
      reason: `Image exceeds the ${Math.round(REPLY_IMAGE_LIMITS.maxBytes / (1024 * 1024))} MiB size limit.`,
    };
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIG)) {
    return inspectPng(bytes);
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return inspectJpeg(bytes);
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return inspectWebp(bytes);
  }
  return {
    ok: false,
    status: 'unsupported',
    reason: 'Unsupported image format. Only PNG, JPEG, and WebP files can be previewed.',
  };
}

const EXT_FOR_MIME: Record<ReplyImageMime, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
};

export function extensionForMime(mime: ReplyImageMime): string {
  return EXT_FOR_MIME[mime];
}

export function sanitizeDownloadFilename(raw: string, mime: ReplyImageMime): string {
  const base = raw
    // The quoted filename response header must contain only ASCII.
    .replace(/[^\x00-\x7f]/g, '_')
    .replace(/[\x00-\x1f\x7f"\\/;<>:*?|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  const ext = EXT_FOR_MIME[mime];
  if (!base || base === '.' || base === '..') return `image${ext}`;
  const lower = base.toLowerCase();
  if (
    (mime === 'image/png' && lower.endsWith('.png')) ||
    (mime === 'image/jpeg' && (lower.endsWith('.jpg') || lower.endsWith('.jpeg'))) ||
    (mime === 'image/webp' && lower.endsWith('.webp'))
  ) {
    return base;
  }
  const withoutExt = base.replace(/\.[a-z0-9]{1,8}$/i, '') || 'image';
  return `${withoutExt}${ext}`;
}
