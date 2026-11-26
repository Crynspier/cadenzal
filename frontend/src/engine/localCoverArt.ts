/**
 * Zero-dependency client-side embedded album artwork extractor for MP3 (ID3v2 APIC),
 * M4A/MP4 (covr atom), and FLAC (PICTURE block). Enables album-art adaptive theming
 * and spinning spindle covers in 100% offline Browser mode.
 */

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const sub = bytes.subarray(i, Math.min(bytes.length, i + chunk));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

function sniffMime(bytes: Uint8Array, fallback = "image/jpeg"): string {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45
  ) {
    return "image/webp";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  return fallback;
}

function readU32BE(b: Uint8Array, off: number): number {
  return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
}

function readSynchsafe32(b: Uint8Array, off: number): number {
  return ((b[off] & 0x7f) << 21) | ((b[off + 1] & 0x7f) << 14) | ((b[off + 2] & 0x7f) << 7) | (b[off + 3] & 0x7f);
}

function asciiAt(b: Uint8Array, off: number, len: number): string {
  let out = "";
  for (let i = 0; i < len && off + i < b.length; i++) out += String.fromCharCode(b[off + i]);
  return out;
}

function extractId3Apic(b: Uint8Array): string | null {
  if (b.length < 16 || asciiAt(b, 0, 3) !== "ID3") return null;
  const ver = b[3];
  const flags = b[5];
  const tagSize = readSynchsafe32(b, 6);
  const tagEnd = Math.min(b.length, 10 + tagSize);
  let pos = 10;

  // Skip optional extended header
  if (flags & 0x40) {
    const extSize = ver === 4 ? readSynchsafe32(b, pos) : readU32BE(b, pos);
    pos += ver === 4 ? extSize : 4 + extSize;
  }

  while (pos + 10 < tagEnd) {
    const frameId = asciiAt(b, pos, 4);
    if (frameId === "\0\0\0\0" || !/^[A-Z0-9]{4}$/.test(frameId)) break;
    const frameSize = ver === 4 ? readSynchsafe32(b, pos + 4) : readU32BE(b, pos + 4);
    if (frameSize <= 0 || pos + 10 + frameSize > tagEnd) break;

    if (frameId === "APIC") {
      const start = pos + 10;
      const end = start + frameSize;
      const encoding = b[start];
      let p = start + 1;

      // Null-terminated MIME string
      let mime = "";
      while (p < end && b[p] !== 0) {
        mime += String.fromCharCode(b[p]);
        p++;
      }
      p += 2; // skip null + picture type byte

      // Null-terminated description (double-null for UTF-16 encodings 1 & 2)
      if (encoding === 1 || encoding === 2) {
        while (p + 1 < end && !(b[p] === 0 && b[p + 1] === 0)) p += 2;
        p += 2;
      } else {
        while (p < end && b[p] !== 0) p++;
        p += 1;
      }

      if (p < end - 32) {
        const imgBytes = b.subarray(p, end);
        const resolvedMime = sniffMime(imgBytes, mime.startsWith("image/") ? mime : "image/jpeg");
        return `data:${resolvedMime};base64,${bytesToBase64(imgBytes)}`;
      }
    }
    pos += 10 + frameSize;
  }
  return null;
}

function findMp4Atom(b: Uint8Array, start: number, end: number, target: string): { dataStart: number; end: number } | null {
  let pos = start;
  while (pos + 8 <= end) {
    let size = readU32BE(b, pos);
    const type = asciiAt(b, pos + 4, 4);
    let header = 8;
    if (size === 1 && pos + 16 <= end) {
      size = readU32BE(b, pos + 12);
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) break;
    if (type === target) {
      return { dataStart: pos + header, end: pos + size };
    }
    pos += size;
  }
  return null;
}

function extractMp4Covr(b: Uint8Array): string | null {
  if (b.length < 24 || asciiAt(b, 4, 4) !== "ftyp") return null;
  const moov = findMp4Atom(b, 0, b.length, "moov");
  if (!moov) return null;
  const udta = findMp4Atom(b, moov.dataStart, moov.end, "udta");
  if (!udta) return null;
  const meta = findMp4Atom(b, udta.dataStart, udta.end, "meta");
  if (!meta || meta.dataStart + 4 >= meta.end) return null;
  // `meta` is a FullBox (4-byte version + flags before child atoms)
  const ilst = findMp4Atom(b, meta.dataStart + 4, meta.end, "ilst");
  if (!ilst) return null;
  const covr = findMp4Atom(b, ilst.dataStart, ilst.end, "covr");
  if (!covr) return null;
  const data = findMp4Atom(b, covr.dataStart, covr.end, "data");
  if (!data || data.dataStart + 8 >= data.end) return null;
  const imgBytes = b.subarray(data.dataStart + 8, data.end);
  if (imgBytes.length < 32) return null;
  const mime = sniffMime(imgBytes);
  return `data:${mime};base64,${bytesToBase64(imgBytes)}`;
}

function extractFlacPicture(b: Uint8Array): string | null {
  if (b.length < 42 || asciiAt(b, 0, 4) !== "fLaC") return null;
  let pos = 4;
  while (pos + 4 < b.length) {
    const header = b[pos];
    const isLast = (header & 0x80) !== 0;
    const blockType = header & 0x7f;
    const blockLen = (b[pos + 1] << 16) | (b[pos + 2] << 8) | b[pos + 3];
    pos += 4;
    if (pos + blockLen > b.length) break;

    if (blockType === 6 && blockLen > 32) {
      let p = pos + 4; // skip picture type
      const mimeLen = readU32BE(b, p);
      p += 4;
      const mime = asciiAt(b, p, mimeLen);
      p += mimeLen;
      const descLen = readU32BE(b, p);
      p += 4 + descLen + 16; // skip description + width/height/depth/colors
      const imgLen = readU32BE(b, p);
      p += 4;
      if (imgLen > 32 && p + imgLen <= pos + blockLen) {
        const imgBytes = b.subarray(p, p + imgLen);
        const resolvedMime = sniffMime(imgBytes, mime.startsWith("image/") ? mime : "image/jpeg");
        return `data:${resolvedMime};base64,${bytesToBase64(imgBytes)}`;
      }
    }
    pos += blockLen;
    if (isLast) break;
  }
  return null;
}

export function extractEmbeddedCoverArtDataUrl(buffer: ArrayBuffer): string | null {
  try {
    const bytes = new Uint8Array(buffer);
    return extractId3Apic(bytes) ?? extractMp4Covr(bytes) ?? extractFlacPicture(bytes);
  } catch {
    return null;
  }
}
