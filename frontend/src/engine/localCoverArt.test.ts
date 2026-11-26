import { describe, expect, it } from "vitest";
import { extractEmbeddedCoverArtDataUrl } from "./localCoverArt";

function asciiBytes(str: string): Uint8Array {
  return Uint8Array.from(str, (c) => c.charCodeAt(0));
}

function u32be(v: number): Uint8Array {
  return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}

function synchsafe32(v: number): Uint8Array {
  return new Uint8Array([(v >>> 21) & 0x7f, (v >>> 14) & 0x7f, (v >>> 7) & 0x7f, v & 0x7f]);
}

function concatBytes(...parts: Uint8Array[]): ArrayBuffer {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out.buffer;
}

const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array(40).fill(0x2a)]);
const FAKE_JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...Array(44).fill(0x3b)]);

describe("extractEmbeddedCoverArtDataUrl", () => {
  it("extracts PNG artwork from an ID3v2.3 APIC frame", () => {
    const apicPayload = new Uint8Array(
      concatBytes(
        new Uint8Array([0x00]), // ISO-8859-1 encoding
        asciiBytes("image/png"),
        new Uint8Array([0x00, 0x03, 0x00]), // null + front cover + empty desc null
        FAKE_PNG,
      ),
    );
    const frame = new Uint8Array(
      concatBytes(asciiBytes("APIC"), u32be(apicPayload.length), new Uint8Array([0, 0]), apicPayload),
    );
    const mp3 = concatBytes(
      asciiBytes("ID3"),
      new Uint8Array([3, 0, 0]),
      synchsafe32(frame.length),
      frame,
    );

    const url = extractEmbeddedCoverArtDataUrl(mp3);
    expect(url).toMatch(/^data:image\/png;base64,/);
  });

  it("extracts JPEG artwork from an MP4/M4A covr atom", () => {
    const atom = (type: string, body: Uint8Array) =>
      new Uint8Array(concatBytes(u32be(8 + body.length), asciiBytes(type), body));

    const ftyp = atom("ftyp", asciiBytes("M4A \0\0\0\0"));
    const dataAtom = atom("data", new Uint8Array(concatBytes(new Uint8Array(8), FAKE_JPG)));
    const covr = atom("covr", dataAtom);
    const ilst = atom("ilst", covr);
    const meta = atom("meta", new Uint8Array(concatBytes(new Uint8Array(4), ilst)));
    const udta = atom("udta", meta);
    const moov = atom("moov", udta);
    const m4a = concatBytes(ftyp, moov);

    const url = extractEmbeddedCoverArtDataUrl(m4a);
    expect(url).toMatch(/^data:image\/jpeg;base64,/);
  });

  it("extracts PNG artwork from a FLAC PICTURE metadata block", () => {
    const mime = asciiBytes("image/png");
    const picBody = new Uint8Array(
      concatBytes(
        u32be(3), // front cover
        u32be(mime.length),
        mime,
        u32be(0), // empty desc
        new Uint8Array(16), // width/height/depth/colors
        u32be(FAKE_PNG.length),
        FAKE_PNG,
      ),
    );
    const len = picBody.length;
    const blockHeader = new Uint8Array([0x80 | 6, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff]);
    const flac = concatBytes(asciiBytes("fLaC"), blockHeader, picBody);

    const url = extractEmbeddedCoverArtDataUrl(flac);
    expect(url).toMatch(/^data:image\/png;base64,/);
  });

  it("returns null gracefully for audio without embedded cover art", () => {
    const wav = concatBytes(asciiBytes("RIFF"), u32be(36), asciiBytes("WAVE"), new Uint8Array(32));
    expect(extractEmbeddedCoverArtDataUrl(wav)).toBeNull();
  });
});
