import { describe, expect, it } from 'vitest';
import { computeWebmDurationPatch, encodeVint, lastBlockTimestampMs, readVint, withWebmDuration } from '../../src/storage/webm-duration';

// --- tiny EBML writer for building synthetic MediaRecorder-like files -------
const id = (...b: number[]) => Uint8Array.from(b);
function vint(n: number, len?: number): Uint8Array {
  if (len) return encodeVint(n, len)!;
  for (let l = 1; l <= 8; l++) {
    const e = encodeVint(n, l);
    if (e) return e;
  }
  throw new Error('too big');
}
function el(idBytes: Uint8Array, data: Uint8Array, sizeLen?: number): Uint8Array {
  return concat(idBytes, vint(data.length, sizeLen), data);
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
const uint = (v: number, len: number) => {
  const b = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--, v = Math.floor(v / 256)) b[i] = v % 256;
  return b;
};
const UNKNOWN8 = Uint8Array.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
const text = (s: string) => new TextEncoder().encode(s);

const EBML = id(0x1a, 0x45, 0xdf, 0xa3);
const SEGMENT = id(0x18, 0x53, 0x80, 0x67);
const INFO = id(0x15, 0x49, 0xa9, 0x66);
const TIMECODE_SCALE = id(0x2a, 0xd7, 0xb1);
const MUXING_APP = id(0x4d, 0x80);
const WRITING_APP = id(0x57, 0x41);
const TRACKS = id(0x16, 0x54, 0xae, 0x6b);
const CLUSTER = id(0x1f, 0x43, 0xb6, 0x75);
const SEEKHEAD = id(0x11, 0x4d, 0x9b, 0x74);
const DURATION = id(0x44, 0x89);

function buildFile(opts: { infoChildren?: Uint8Array[]; seekHead?: boolean; knownSegmentSize?: boolean; infoSizeLen?: number } = {}) {
  const header = el(EBML, concat(el(id(0x42, 0x82), text('webm'))));
  const info = el(
    INFO,
    concat(...(opts.infoChildren ?? [el(TIMECODE_SCALE, uint(1_000_000, 3)), el(MUXING_APP, text('Chrome')), el(WRITING_APP, text('Chrome'))])),
    opts.infoSizeLen,
  );
  const tracks = el(TRACKS, Uint8Array.from([0xae, 0x80]));
  const cluster = el(CLUSTER, concat(el(id(0xe7), uint(0, 1)), new Uint8Array(500).fill(7)));
  const body = concat(...(opts.seekHead ? [el(SEEKHEAD, new Uint8Array(4))] : []), info, tracks, cluster);
  const segSize = opts.knownSegmentSize ? vint(body.length, 8) : UNKNOWN8;
  return { file: concat(header, SEGMENT, segSize, body), body, header };
}

function findDuration(bytes: Uint8Array, scale = 1_000_000): number | null {
  for (let i = 0; i < bytes.length - 11; i++) {
    if (bytes[i] === 0x44 && bytes[i + 1] === 0x89 && bytes[i + 2] === 0x88) {
      return (new DataView(bytes.buffer, bytes.byteOffset + i + 3, 8).getFloat64(0) * scale) / 1_000_000;
    }
  }
  return null;
}

describe('EBML vint helpers', () => {
  it('round-trips sizes and detects unknown size', () => {
    for (const n of [0, 1, 126, 127, 16_000, 2 ** 40]) {
      const enc = vint(n);
      expect(readVint(enc, 0)!.value).toBe(n);
    }
    expect(readVint(UNKNOWN8, 0)!.unknown).toBe(true);
    expect(encodeVint(127, 1)).toBeNull(); // 0x7F (all ones) is reserved
  });
});

describe('computeWebmDurationPatch', () => {
  it('inserts a Duration into Info of a live (unknown-size) WebM', () => {
    const { file } = buildFile();
    const patch = computeWebmDurationPatch(file, 754_321)!;
    expect(patch).not.toBeNull();
    const out = concat(patch.bytes, file.subarray(patch.consumed));
    expect(out.length).toBe(file.length + 11);
    expect(findDuration(out)).toBeCloseTo(754_321, 3);
    // Tracks and Cluster bytes are untouched and follow right after Info.
    expect(Array.from(out.subarray(out.length - 516))).toEqual(Array.from(file.subarray(file.length - 516)));
  });

  it('keeps the original size-field width of Info when possible', () => {
    const { file } = buildFile({ infoSizeLen: 8 });
    const patch = computeWebmDurationPatch(file, 1000)!;
    expect(concat(patch.bytes, file.subarray(patch.consumed)).length).toBe(file.length + 11);
  });

  it('updates a known Segment size', () => {
    const { file, body, header } = buildFile({ knownSegmentSize: true });
    const patch = computeWebmDurationPatch(file, 5000)!;
    const out = concat(patch.bytes, file.subarray(patch.consumed));
    const seg = readVint(out, header.length + 4)!;
    expect(seg.value).toBe(body.length + 11);
  });

  it('overwrites an existing Duration in place', () => {
    const existing = el(DURATION, new Uint8Array(8));
    const { file } = buildFile({ infoChildren: [el(TIMECODE_SCALE, uint(1_000_000, 3)), existing] });
    const patch = computeWebmDurationPatch(file, 42_000)!;
    const out = concat(patch.bytes, file.subarray(patch.consumed));
    expect(out.length).toBe(file.length);
    expect(findDuration(out)).toBeCloseTo(42_000, 3);
  });

  it('honours a non-default TimecodeScale', () => {
    const { file } = buildFile({ infoChildren: [el(TIMECODE_SCALE, uint(500_000, 3))] });
    const patch = computeWebmDurationPatch(file, 1000)!;
    const out = concat(patch.bytes, file.subarray(patch.consumed));
    expect(findDuration(out, 500_000)).toBeCloseTo(1000, 3);
  });

  it('refuses to patch when a SeekHead precedes Info', () => {
    expect(computeWebmDurationPatch(buildFile({ seekHead: true }).file, 1000)).toBeNull();
  });

  it('refuses non-WebM data, truncated heads and invalid durations', () => {
    expect(computeWebmDurationPatch(text('not a webm file at all'), 1000)).toBeNull();
    const { file } = buildFile();
    expect(computeWebmDurationPatch(file.subarray(0, 30), 1000)).toBeNull();
    expect(computeWebmDurationPatch(file, 0)).toBeNull();
    expect(computeWebmDurationPatch(file, Number.NaN)).toBeNull();
  });
});

describe('lastBlockTimestampMs (recovery of truncated files)', () => {
  const simpleBlock = (rel: number, payload = 20) => {
    const b = new Uint8Array(1 + 2 + 1 + payload);
    b[0] = 0x81; // track 1
    new DataView(b.buffer).setInt16(1, rel, false);
    b[3] = 0x80;
    return el(id(0xa3), b);
  };
  const cluster = (tc: number, rels: number[], unknownSize = false) => {
    const body = concat(el(id(0xe7), uint(tc, 3)), ...rels.map((r) => simpleBlock(r)));
    return unknownSize ? concat(CLUSTER, UNKNOWN8, body) : el(CLUSTER, body);
  };

  it('finds the last block of the last cluster', () => {
    const file = concat(buildFile().file, cluster(4000, [0, 33, 66]), cluster(5000, [0, 40, 80]));
    expect(lastBlockTimestampMs(file)).toBe(5080);
  });

  it('ignores a truncated trailing block and handles unknown-size clusters', () => {
    const last = cluster(9000, [0, 30, 60], true);
    const truncated = concat(buildFile().file, cluster(8000, [0, 50]), last.subarray(0, last.length - 10));
    expect(lastBlockTimestampMs(truncated)).toBe(9030);
  });

  it('returns null when there is no cluster', () => {
    expect(lastBlockTimestampMs(text('nothing here'))).toBeNull();
  });
});

describe('withWebmDuration', () => {
  it('returns a patched Blob without loading more than the head', async () => {
    const { file } = buildFile();
    const { blob, patched } = await withWebmDuration(new Blob([file as BlobPart], { type: 'video/webm' }), 9000);
    expect(patched).toBe(true);
    const out = new Uint8Array(await blob.arrayBuffer());
    expect(findDuration(out)).toBeCloseTo(9000, 3);
    expect(blob.type).toBe('video/webm');
  });
  it('passes non-WebM blobs through unchanged', async () => {
    const b = new Blob([text('hello')]);
    const res = await withWebmDuration(b, 1000);
    expect(res.patched).toBe(false);
    expect(res.blob).toBe(b);
  });
});
