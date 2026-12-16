export const TIMESCALE = 90000;
export const PTS_ROLLOVER = 8589934592; // 2^33

const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134]);

/**
 * Parses a 33-bit MPEG PES PTS timestamp without 32-bit bitwise overflow.
 * @param {Uint8Array} buf
 * @param {number} off
 * @returns {number|null}
 */
export function parsePts(buf, off) {
  if (off + 4 >= buf.length) return null;
  if ((buf[off] & 0x01) !== 1 || (buf[off + 2] & 0x01) !== 1 || (buf[off + 4] & 0x01) !== 1) {
    return null;
  }
  return (
    ((buf[off] >> 1) & 0x07) * 0x40000000 +
    buf[off + 1] * 0x400000 +
    ((buf[off + 2] >> 1) * 0x8000) +
    buf[off + 3] * 0x80 +
    (buf[off + 4] >> 1)
  );
}

class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.byteOffset = 0;
    this.bitOffset = 0;
  }

  readBits(n) {
    let val = 0;
    for (let i = 0; i < n; i++) {
      if (this.byteOffset >= this.bytes.length) {
        throw new Error('Unexpected end of SPS RBSP');
      }
      const bit = (this.bytes[this.byteOffset] >> (7 - this.bitOffset)) & 1;
      val = val * 2 + bit;
      this.bitOffset++;
      if (this.bitOffset === 8) {
        this.bitOffset = 0;
        this.byteOffset++;
      }
    }
    return val;
  }

  readUE() {
    let leadingZeros = 0;
    while (this.readBits(1) === 0) {
      leadingZeros++;
      if (leadingZeros > 31) throw new Error('Invalid Exp-Golomb code');
    }
    if (leadingZeros === 0) return 0;
    return (1 << leadingZeros) - 1 + this.readBits(leadingZeros);
  }

  readSE() {
    const code = this.readUE();
    const sign = code & 1 ? 1 : -1;
    return sign * ((code + 1) >> 1);
  }
}

function stripEmulationPrevention(nal) {
  const rbsp = [];
  for (let i = 1; i < nal.length; i++) {
    if (i + 1 < nal.length && nal[i] === 0x03 && nal[i - 1] === 0x00 && nal[i - 2] === 0x00) {
      continue;
    }
    rbsp.push(nal[i]);
  }
  return new Uint8Array(rbsp);
}

function skipScalingList(reader, size) {
  let lastScale = 8;
  let nextScale = 8;
  for (let j = 0; j < size; j++) {
    if (nextScale !== 0) {
      const deltaScale = reader.readSE();
      nextScale = (lastScale + deltaScale + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

/**
 * Extracts codec string and frame dimensions from an H.264 SPS NAL unit.
 * @param {Uint8Array} spsNal
 * @returns {{ width: number, height: number, codecString: string, profileIdc: number, profileCompat: number, levelIdc: number }}
 */
export function parseSpsInfo(spsNal) {
  const profileIdc = spsNal[1] ?? 0x64;
  const profileCompat = spsNal[2] ?? 0x00;
  const levelIdc = spsNal[3] ?? 0x2a;
  const hex = (b) => b.toString(16).padStart(2, '0');
  const codecString = `avc1.${hex(profileIdc)}${hex(profileCompat)}${hex(levelIdc)}`;

  try {
    const rbsp = stripEmulationPrevention(spsNal);
    const reader = new BitReader(rbsp);
    // Skip profile_idc, constraint flags, level_idc (already read from spsNal[1..3])
    reader.readBits(24);
    reader.readUE(); // seq_parameter_set_id

    let chromaFormatIdc = 1;
    if (HIGH_PROFILES.has(profileIdc)) {
      chromaFormatIdc = reader.readUE();
      if (chromaFormatIdc === 3) {
        reader.readBits(1); // separate_colour_plane_flag
      }
      reader.readUE(); // bit_depth_luma_minus8
      reader.readUE(); // bit_depth_chroma_minus8
      reader.readBits(1); // qpprime_y_zero_transform_bypass_flag
      const seqScalingMatrixPresentFlag = reader.readBits(1);
      if (seqScalingMatrixPresentFlag) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          const present = reader.readBits(1);
          if (present) {
            skipScalingList(reader, i < 6 ? 16 : 64);
          }
        }
      }
    }

    reader.readUE(); // log2_max_frame_num_minus4
    const picOrderCntType = reader.readUE();
    if (picOrderCntType === 0) {
      reader.readUE(); // log2_max_pic_order_cnt_lsb_minus4
    } else if (picOrderCntType === 1) {
      reader.readBits(1); // delta_pic_order_always_zero_flag
      reader.readSE(); // offset_for_non_ref_pic
      reader.readSE(); // offset_for_top_to_bottom_field
      const numRefFramesInCycle = reader.readUE();
      for (let i = 0; i < numRefFramesInCycle; i++) {
        reader.readSE();
      }
    }

    reader.readUE(); // max_num_ref_frames
    reader.readBits(1); // gaps_in_frame_num_value_allowed_flag
    const picWidthInMbsMinus1 = reader.readUE();
    const picHeightInMapUnitsMinus1 = reader.readUE();
    const frameMbsOnlyFlag = reader.readBits(1);
    if (!frameMbsOnlyFlag) {
      reader.readBits(1); // mb_adaptive_frame_field_flag
    }
    reader.readBits(1); // direct_8x8_inference_flag

    let cropLeft = 0;
    let cropRight = 0;
    let cropTop = 0;
    let cropBottom = 0;
    const frameCroppingFlag = reader.readBits(1);
    if (frameCroppingFlag) {
      cropLeft = reader.readUE();
      cropRight = reader.readUE();
      cropTop = reader.readUE();
      cropBottom = reader.readUE();
    }

    const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
    const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
    const cropUnitX = chromaFormatIdc === 0 ? 1 : subWidthC;
    const cropUnitY = (chromaFormatIdc === 0 ? 1 : subHeightC) * (2 - frameMbsOnlyFlag);

    const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
    const height = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 - (cropTop + cropBottom) * cropUnitY;

    if (width > 0 && height > 0) {
      return { width, height, codecString, profileIdc, profileCompat, levelIdc };
    }
  } catch {
    // Fallback below if SPS RBSP is malformed
  }

  return { width: 1920, height: 1080, codecString, profileIdc, profileCompat, levelIdc };
}

/**
 * Converts an H.264 Annex-B payload into AVCC length-prefixed NAL units.
 * Strips AUD (type 9) and SEI (type 6) NALs for Chrome MediaSource compatibility.
 * @param {Uint8Array} payload
 * @returns {{ avccData: Uint8Array, isKeyframe: boolean, sps: Uint8Array|null, pps: Uint8Array|null }}
 */
export function annexBToAvcc(payload) {
  const nals = [];
  let i = 0;
  let nalStart = -1;

  while (i < payload.length - 2) {
    if (payload[i] === 0 && payload[i + 1] === 0) {
      if (i + 3 < payload.length && payload[i + 2] === 0 && payload[i + 3] === 1) {
        if (nalStart !== -1 && i > nalStart) {
          nals.push(payload.subarray(nalStart, i));
        }
        i += 4;
        nalStart = i;
        continue;
      }
      if (payload[i + 2] === 1) {
        if (nalStart !== -1 && i > nalStart) {
          nals.push(payload.subarray(nalStart, i));
        }
        i += 3;
        nalStart = i;
        continue;
      }
    }
    i++;
  }

  if (nalStart !== -1 && nalStart < payload.length) {
    nals.push(payload.subarray(nalStart));
  }

  let isKeyframe = false;
  let sps = null;
  let pps = null;
  const kept = [];
  let totalBytes = 0;

  for (const nal of nals) {
    if (nal.length === 0) continue;
    const type = nal[0] & 0x1f;
    if (type === 7) {
      sps = new Uint8Array(nal);
      kept.push(nal);
      totalBytes += 4 + nal.length;
    } else if (type === 8) {
      pps = new Uint8Array(nal);
      kept.push(nal);
      totalBytes += 4 + nal.length;
    } else if (type === 5) {
      isKeyframe = true;
      kept.push(nal);
      totalBytes += 4 + nal.length;
    } else if (type === 1) {
      kept.push(nal);
      totalBytes += 4 + nal.length;
    }
    // Strip type 9 (AUD) and type 6 (SEI) and other non-essential NALs
  }

  const avccData = new Uint8Array(totalBytes);
  let offset = 0;
  for (const nal of kept) {
    const len = nal.length;
    avccData[offset] = (len >>> 24) & 0xff;
    avccData[offset + 1] = (len >>> 16) & 0xff;
    avccData[offset + 2] = (len >>> 8) & 0xff;
    avccData[offset + 3] = len & 0xff;
    avccData.set(nal, offset + 4);
    offset += 4 + len;
  }

  return { avccData, isKeyframe, sps, pps };
}

function concatPayloads(payloads) {
  if (payloads.length === 1) return payloads[0];
  let total = 0;
  for (const p of payloads) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of payloads) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/**
 * Streaming demuxer for MPEG-2 Program Stream (including Hikvision IMKH headers).
 */
export class MpegPsDemuxer {
  constructor() {
    this.carry = new Uint8Array(0);
    this.currentFrame = null;
    this.sps = null;
    this.pps = null;
    this.spsInfo = null;
  }

  reset() {
    this.carry = new Uint8Array(0);
    this.currentFrame = null;
  }

  _flushCurrentFrame(frames) {
    if (!this.currentFrame || this.currentFrame.payloads.length === 0) {
      this.currentFrame = null;
      return;
    }
    const merged = concatPayloads(this.currentFrame.payloads);
    const { avccData, isKeyframe, sps, pps } = annexBToAvcc(merged);
    if (sps) {
      this.sps = sps;
      this.spsInfo = parseSpsInfo(sps);
    }
    if (pps) {
      this.pps = pps;
    }
    if (avccData.length > 0) {
      frames.push({
        pts: this.currentFrame.pts,
        data: avccData,
        isKeyframe,
        offset: this.currentFrame.offset,
      });
    }
    this.currentFrame = null;
  }

  /**
   * Feeds a chunk of MPEG-PS bytes and returns completed H.264 access units.
   * @param {Uint8Array} chunk
   * @param {boolean} isFinal
   * @returns {{ frames: Array<{ pts: number, data: Uint8Array, isKeyframe: boolean }>, sps: Uint8Array|null, pps: Uint8Array|null, spsInfo: object|null }}
   */
  push(chunk, isFinal = false) {
    let buf;
    if (this.carry.length > 0) {
      buf = new Uint8Array(this.carry.length + chunk.length);
      buf.set(this.carry, 0);
      buf.set(chunk, this.carry.length);
      this.carry = new Uint8Array(0);
    } else {
      buf = chunk;
    }

    const frames = [];
    let i = 0;

    while (i <= buf.length - 4) {
      if (buf[i] === 0x00 && buf[i + 1] === 0x00 && buf[i + 2] === 0x01) {
        const sc = buf[i + 3];

        // Pack header
        if (sc === 0xba) {
          if (i + 14 > buf.length) {
            if (!isFinal) this.carry = buf.slice(i);
            break;
          }
          const packLen = (buf[i + 4] & 0xc0) === 0x40 ? 14 + (buf[i + 13] & 0x07) : 12;
          if (i + packLen > buf.length) {
            if (!isFinal) this.carry = buf.slice(i);
            break;
          }
          i += packLen;
          continue;
        }

        // System / PES packets
        if (sc >= 0xbb && sc <= 0xef) {
          if (i + 6 > buf.length) {
            if (!isFinal) this.carry = buf.slice(i);
            break;
          }
          const len = (buf[i + 4] << 8) | buf[i + 5];
          if (len === 0) {
            i += 6;
            continue;
          }
          const packetEnd = i + 6 + len;
          if (packetEnd > buf.length) {
            if (!isFinal) {
              this.carry = buf.slice(i);
              break;
            }
          }

          if (sc === 0xe0) {
            if (i + 9 > buf.length) {
              if (!isFinal) this.carry = buf.slice(i);
              break;
            }
            const flags2 = buf[i + 7];
            const hdrLen = buf[i + 8];
            const payloadStart = i + 9 + hdrLen;
            const payloadEnd = Math.min(packetEnd, buf.length);

            if (flags2 & 0x80) {
              const pts = parsePts(buf, i + 9);
              if (pts !== null) {
                this._flushCurrentFrame(frames);
                this.currentFrame = { pts, payloads: [], offset: i };
              }
            }

            if (this.currentFrame && payloadStart < payloadEnd) {
              this.currentFrame.payloads.push(buf.subarray(payloadStart, payloadEnd));
            }
          }

          i = Math.min(packetEnd, buf.length);
          continue;
        }
      }
      i++;
    }

    // Preserve up to 3 trailing bytes in case a 00 00 01 XX start code spans chunks
    if (!isFinal && this.carry.length === 0 && i < buf.length) {
      this.carry = buf.slice(i);
    }

    if (isFinal) {
      this._flushCurrentFrame(frames);
    }

    return {
      frames,
      sps: this.sps,
      pps: this.pps,
      spsInfo: this.spsInfo,
    };
  }
}

/**
 * Probes an MPEG-PS / Hikvision IMKH file in a few milliseconds by reading only head and tail slices.
 * @param {File|Blob} file
 * @returns {Promise<{ firstPts: number, lastPts: number, duration: number, sps: Uint8Array, pps: Uint8Array, spsInfo: object, fileSize: number }|null>}
 */
export async function probeMpegPsFile(file) {
  const headProbeSizes = [512 * 1024, 2 * 1024 * 1024];
  let firstPts = null;
  let sps = null;
  let pps = null;
  let spsInfo = null;

  for (const size of headProbeSizes) {
    const readSize = Math.min(size, file.size);
    const headBuf = new Uint8Array(await file.slice(0, readSize).arrayBuffer());
    const demuxer = new MpegPsDemuxer();
    const res = demuxer.push(headBuf, true);

    if (res.frames.length > 0 && firstPts === null) {
      firstPts = res.frames[0].pts;
    }
    sps = res.sps;
    pps = res.pps;
    spsInfo = res.spsInfo;

    if (firstPts !== null && sps && pps && spsInfo) {
      break;
    }
    if (readSize >= file.size) break;
  }

  if (firstPts === null || !sps || !pps || !spsInfo) {
    return null;
  }

  const tailSize = Math.min(512 * 1024, file.size);
  const tailBuf = new Uint8Array(await file.slice(file.size - tailSize, file.size).arrayBuffer());
  let lastPts = null;

  for (let i = tailBuf.length - 14; i >= 0; i--) {
    if (
      tailBuf[i] === 0x00 &&
      tailBuf[i + 1] === 0x00 &&
      tailBuf[i + 2] === 0x01 &&
      tailBuf[i + 3] === 0xe0 &&
      (tailBuf[i + 7] & 0x80) !== 0
    ) {
      const pts = parsePts(tailBuf, i + 9);
      if (pts !== null) {
        lastPts = pts;
        break;
      }
    }
  }

  if (lastPts === null) {
    return null;
  }

  const deltaPts = (lastPts - firstPts + PTS_ROLLOVER) % PTS_ROLLOVER;
  const duration = deltaPts / TIMESCALE;

  if (!Number.isFinite(duration) || duration <= 0) {
    return null;
  }

  return {
    firstPts,
    lastPts,
    duration,
    sps,
    pps,
    spsInfo,
    fileSize: file.size,
  };
}

function findFirstRelPtsInBuffer(buf, firstPts) {
  for (let i = 0; i < buf.length - 14; i++) {
    if (
      buf[i] === 0x00 &&
      buf[i + 1] === 0x00 &&
      buf[i + 2] === 0x01 &&
      buf[i + 3] === 0xe0 &&
      (buf[i + 7] & 0x80) !== 0
    ) {
      const pts = parsePts(buf, i + 9);
      if (pts !== null) {
        return {
          offsetInBuf: i,
          relPts: (pts - firstPts + PTS_ROLLOVER) % PTS_ROLLOVER,
        };
      }
    }
  }
  return null;
}

/**
 * Performs O(log N) binary search over the MPEG-PS file to locate the byte offset
 * of the IDR keyframe at or immediately before targetRelPts.
 * @param {File|Blob} file
 * @param {number} targetRelPts
 * @param {number} firstPts
 * @param {number} fileSize
 * @returns {Promise<number>}
 */
export async function findByteOffsetForPts(file, targetRelPts, firstPts, fileSize) {
  if (targetRelPts <= 0) return 0;

  const probeSize = 512 * 1024;
  let low = 0;
  let high = Math.max(0, fileSize - probeSize);

  for (let iter = 0; iter < 18 && high - low > 256 * 1024; iter++) {
    const mid = Math.floor((low + high) / 2);
    const probeEnd = Math.min(fileSize, mid + probeSize);
    const buf = new Uint8Array(await file.slice(mid, probeEnd).arrayBuffer());
    const found = findFirstRelPtsInBuffer(buf, firstPts);

    if (!found) {
      high = mid;
      continue;
    }

    if (found.relPts < targetRelPts) {
      low = mid;
    } else {
      high = mid;
    }
  }

  const windowStart = Math.max(0, low - 512 * 1024);
  const windowEnd = Math.min(fileSize, windowStart + 1536 * 1024);
  const win = new Uint8Array(await file.slice(windowStart, windowEnd).arrayBuffer());

  const demuxer = new MpegPsDemuxer();
  const { frames } = demuxer.push(win, true);

  let bestKeyframeOffset = null;
  let bestAnyOffset = null;

  for (const frame of frames) {
    const relPts = (frame.pts - firstPts + PTS_ROLLOVER) % PTS_ROLLOVER;
    if (relPts <= targetRelPts) {
      const absOffset = windowStart + frame.offset;
      bestAnyOffset = absOffset;
      if (frame.isKeyframe) {
        bestKeyframeOffset = absOffset;
      }
    }
  }

  if (bestKeyframeOffset !== null) return bestKeyframeOffset;
  if (bestAnyOffset !== null) return bestAnyOffset;
  return low;
}
