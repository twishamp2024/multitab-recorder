/**
 * Chrome's MediaRecorder produces "live" WebM files: the Segment has an unknown
 * size and the Info element carries no Duration, so many players show no total
 * length and seek poorly. When a recording is finalised we know its duration,
 * so we rewrite only the first few kilobytes of the file (EBML header +
 * Segment header + Info) and stream the rest unchanged — no re-muxing and no
 * need to hold the video in memory.
 *
 * The patch is applied only when it is provably safe: if a SeekHead is found
 * before Info (its absolute offsets would shift) the file is left untouched.
 */

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEKHEAD = 0x114d9b74;
const ID_INFO = 0x1549a966;
const ID_TIMECODE_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_CLUSTER = 0x1f43b675;
const ID_TRACKS = 0x1654ae6b;

interface Vint {
  value: number;
  length: number;
  unknown: boolean;
}

export function readVint(buf: Uint8Array, pos: number): Vint | null {
  if (pos >= buf.length) return null;
  const first = buf[pos]!;
  if (first === 0) return null; // > 8 bytes: invalid for our purposes
  let length = 1;
  let mask = 0x80;
  while (!(first & mask)) {
    mask >>= 1;
    length++;
  }
  if (pos + length > buf.length) return null;
  let value = first & (mask - 1);
  let allOnes = value === mask - 1;
  for (let i = 1; i < length; i++) {
    const b = buf[pos + i]!;
    value = value * 256 + b;
    if (b !== 0xff) allOnes = false;
  }
  return { value, length, unknown: allOnes };
}

export function readId(buf: Uint8Array, pos: number): { id: number; length: number } | null {
  if (pos >= buf.length) return null;
  const first = buf[pos]!;
  if (first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while (!(first & mask) && length < 4) {
    mask >>= 1;
    length++;
  }
  if (!(first & mask)) return null;
  if (pos + length > buf.length) return null;
  let id = 0;
  for (let i = 0; i < length; i++) id = id * 256 + buf[pos + i]!;
  return { id, length };
}

/** Encode `value` as an EBML size vint of exactly `length` bytes (null if it does not fit). */
export function encodeVint(value: number, length: number): Uint8Array | null {
  if (length < 1 || length > 8) return null;
  const max = 2 ** (7 * length) - 2; // all-ones is reserved for "unknown"
  if (value < 0 || value > max) return null;
  const out = new Uint8Array(length);
  let v = value;
  for (let i = length - 1; i >= 0; i--) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  out[0]! |= 0x80 >> (length - 1);
  return out;
}

function minimalVint(value: number): Uint8Array {
  for (let len = 1; len <= 8; len++) {
    const enc = encodeVint(value, len);
    if (enc) return enc;
  }
  throw new RangeError('value too large for EBML vint');
}

function readUint(buf: Uint8Array, pos: number, len: number): number {
  let v = 0;
  for (let i = 0; i < len; i++) v = v * 256 + buf[pos + i]!;
  return v;
}

function float64(v: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, v, false);
  return b;
}

export interface DurationPatch {
  /** Replacement bytes for `head[0, consumed)`. */
  bytes: Uint8Array;
  /** Number of original bytes replaced. Bytes from `consumed` onward are copied unchanged. */
  consumed: number;
}

/**
 * Compute a patch that writes `durationMs` into the WebM Info element.
 * `head` must contain at least the EBML header, the Segment header and the
 * complete Info element (64 KiB is plenty for MediaRecorder output).
 * Returns null when the data does not look like a patchable WebM file.
 */
export function computeWebmDurationPatch(head: Uint8Array, durationMs: number): DurationPatch | null {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
  let pos = 0;

  const ebml = readId(head, pos);
  if (!ebml || ebml.id !== ID_EBML) return null;
  const ebmlSize = readVint(head, pos + ebml.length);
  if (!ebmlSize || ebmlSize.unknown) return null;
  pos += ebml.length + ebmlSize.length + ebmlSize.value;

  const seg = readId(head, pos);
  if (!seg || seg.id !== ID_SEGMENT) return null;
  const segSizePos = pos + seg.length;
  const segSize = readVint(head, segSizePos);
  if (!segSize) return null;
  pos = segSizePos + segSize.length;

  // Walk top-level children of the Segment until we find Info.
  for (let guard = 0; guard < 64; guard++) {
    const child = readId(head, pos);
    if (!child) return null;
    const size = readVint(head, pos + child.length);
    if (!size || size.unknown) return null;
    const dataStart = pos + child.length + size.length;
    const end = dataStart + size.value;
    if (child.id === ID_SEEKHEAD) return null; // absolute offsets would shift – do not touch
    if (child.id === ID_CLUSTER || child.id === ID_TRACKS) return null; // Info missing before media
    if (child.id === ID_INFO) {
      if (end > head.length) return null; // Info not fully in the buffer
      return patchInfo(head, {
        segSizePos,
        segSize,
        infoStart: pos,
        infoIdLen: child.length,
        infoSize: size,
        infoDataStart: dataStart,
        infoEnd: end,
        durationMs,
      });
    }
    pos = end;
    if (pos >= head.length) return null;
  }
  return null;
}

interface InfoLoc {
  segSizePos: number;
  segSize: Vint;
  infoStart: number;
  infoIdLen: number;
  infoSize: Vint;
  infoDataStart: number;
  infoEnd: number;
  durationMs: number;
}

function patchInfo(head: Uint8Array, loc: InfoLoc): DurationPatch | null {
  let timecodeScale = 1_000_000;
  let durationPos = -1;
  let durationLen = 0;
  let p = loc.infoDataStart;
  while (p < loc.infoEnd) {
    const id = readId(head, p);
    if (!id) return null;
    const size = readVint(head, p + id.length);
    if (!size || size.unknown) return null;
    const data = p + id.length + size.length;
    if (id.id === ID_TIMECODE_SCALE && size.value >= 1 && size.value <= 8) {
      timecodeScale = readUint(head, data, size.value) || 1_000_000;
    } else if (id.id === ID_DURATION) {
      durationPos = data;
      durationLen = size.value;
    }
    p = data + size.value;
  }
  if (p !== loc.infoEnd) return null;

  const durationValue = (loc.durationMs * 1_000_000) / timecodeScale;

  // Case 1: Duration exists – overwrite in place.
  if (durationPos >= 0 && (durationLen === 8 || durationLen === 4)) {
    const bytes = head.slice(0, loc.infoEnd);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (durationLen === 8) dv.setFloat64(durationPos, durationValue, false);
    else dv.setFloat32(durationPos, durationValue, false);
    return { bytes, consumed: loc.infoEnd };
  }
  if (durationPos >= 0) return null; // malformed Duration

  // Case 2: insert a new Duration element (ID 0x4489, size 8, float64).
  const durationEl = new Uint8Array([0x44, 0x89, 0x88, ...float64(durationValue)]);
  const newInfoSize = loc.infoSize.value + durationEl.length;
  const infoSizeBytes = encodeVint(newInfoSize, loc.infoSize.length) ?? minimalVint(newInfoSize);
  const delta = durationEl.length + (infoSizeBytes.length - loc.infoSize.length);

  let segSizeBytes: Uint8Array;
  if (loc.segSize.unknown) {
    segSizeBytes = head.slice(loc.segSizePos, loc.segSizePos + loc.segSize.length);
  } else {
    const enc = encodeVint(loc.segSize.value + delta, loc.segSize.length);
    if (!enc) return null;
    segSizeBytes = enc;
  }

  const parts: Uint8Array[] = [
    head.subarray(0, loc.segSizePos),
    segSizeBytes,
    head.subarray(loc.segSizePos + loc.segSize.length, loc.infoStart + loc.infoIdLen),
    infoSizeBytes,
    head.subarray(loc.infoDataStart, loc.infoEnd),
    durationEl,
  ];
  const total = parts.reduce((n, a) => n + a.length, 0);
  const bytes = new Uint8Array(total);
  let o = 0;
  for (const part of parts) {
    bytes.set(part, o);
    o += part.length;
  }
  return { bytes, consumed: loc.infoEnd };
}

const ID_CLUSTER_TIMECODE = 0xe7;
const ID_SIMPLEBLOCK = 0xa3;
const ID_BLOCKGROUP = 0xa0;
const ID_BLOCK = 0xa1;

/**
 * Timestamp (ms, assuming the default 1 ms TimecodeScale) of the last media
 * block found in `tail` – the final bytes of a WebM file. Used for recordings
 * recovered after a crash, where the in-memory duration was lost and the last
 * cluster may be truncated. Returns null if no complete block is found.
 */
export function lastBlockTimestampMs(tail: Uint8Array): number | null {
  let best: number | null = null;
  // Walk cluster candidates from the end; the first one that parses wins.
  for (let i = tail.length - 4; i >= 0; i--) {
    if (tail[i] !== 0x1f || tail[i + 1] !== 0x43 || tail[i + 2] !== 0xb6 || tail[i + 3] !== 0x75) continue;
    const size = readVint(tail, i + 4);
    if (!size) continue;
    let p = i + 4 + size.length;
    const end = size.unknown ? tail.length : Math.min(tail.length, p + size.value);
    let clusterTc: number | null = null;
    let maxRel = -Infinity;
    while (p < end) {
      const id = readId(tail, p);
      if (!id) break;
      if (id.id === ID_CLUSTER) break; // next cluster (unknown-size clusters)
      const sz = readVint(tail, p + id.length);
      if (!sz || sz.unknown) break;
      const data = p + id.length + sz.length;
      if (data + sz.value > tail.length) break; // truncated element
      if (id.id === ID_CLUSTER_TIMECODE && sz.value >= 1 && sz.value <= 8) {
        clusterTc = readUint(tail, data, sz.value);
      } else if (id.id === ID_SIMPLEBLOCK || id.id === ID_BLOCKGROUP) {
        let bp = data;
        if (id.id === ID_BLOCKGROUP) {
          const inner = readId(tail, bp);
          const innerSz = inner && readVint(tail, bp + inner.length);
          if (!inner || inner.id !== ID_BLOCK || !innerSz) {
            p = data + sz.value;
            continue;
          }
          bp += inner.length + innerSz.length;
        }
        const track = readVint(tail, bp);
        if (track && bp + track.length + 2 <= tail.length) {
          const rel = new DataView(tail.buffer, tail.byteOffset + bp + track.length, 2).getInt16(0, false);
          if (rel > maxRel) maxRel = rel;
        }
      }
      p = data + sz.value;
    }
    if (clusterTc !== null) {
      best = clusterTc + (Number.isFinite(maxRel) ? Math.max(0, maxRel) : 0);
      break;
    }
  }
  return best;
}

/** Estimate the real duration of a (possibly truncated) WebM file from its last cluster. */
export async function estimateWebmDurationMs(file: Blob, tailBytes = 4 * 1024 * 1024): Promise<number | null> {
  try {
    const start = Math.max(0, file.size - tailBytes);
    return lastBlockTimestampMs(new Uint8Array(await file.slice(start).arrayBuffer()));
  } catch {
    return null;
  }
}

/** Bytes of the file head to read before computing a patch. */
export const WEBM_HEAD_BYTES = 64 * 1024;

/**
 * Return a Blob equal to `file` but with the duration written into its header.
 * The returned Blob references `file` lazily (slices of disk-backed Files stay
 * on disk), so this does not load the recording into memory.
 */
export async function withWebmDuration(file: Blob, durationMs: number): Promise<{ blob: Blob; patched: boolean }> {
  try {
    const head = new Uint8Array(await file.slice(0, WEBM_HEAD_BYTES).arrayBuffer());
    const patch = computeWebmDurationPatch(head, durationMs);
    if (!patch) return { blob: file, patched: false };
    return { blob: new Blob([patch.bytes as BlobPart, file.slice(patch.consumed)], { type: file.type || 'video/webm' }), patched: true };
  } catch {
    return { blob: file, patched: false };
  }
}
