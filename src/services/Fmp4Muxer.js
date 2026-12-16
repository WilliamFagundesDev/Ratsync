const encoder = new TextEncoder();

function concatUint8Arrays(arrays) {
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function u32(val) {
  return new Uint8Array([
    (val >>> 24) & 0xff,
    (val >>> 16) & 0xff,
    (val >>> 8) & 0xff,
    val & 0xff,
  ]);
}

function u16(val) {
  return new Uint8Array([(val >>> 8) & 0xff, val & 0xff]);
}

function box(type, ...children) {
  const typeBytes = encoder.encode(type);
  let bodyLen = 0;
  for (const c of children) bodyLen += c.length;
  const totalLen = 8 + bodyLen;
  const out = new Uint8Array(totalLen);
  out[0] = (totalLen >>> 24) & 0xff;
  out[1] = (totalLen >>> 16) & 0xff;
  out[2] = (totalLen >>> 8) & 0xff;
  out[3] = totalLen & 0xff;
  out.set(typeBytes, 4);
  let off = 8;
  for (const c of children) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function fullBox(type, version, flags, ...children) {
  const header = new Uint8Array([
    version & 0xff,
    (flags >>> 16) & 0xff,
    (flags >>> 8) & 0xff,
    flags & 0xff,
  ]);
  return box(type, header, ...children);
}

const IDENTITY_MATRIX = new Uint8Array([
  0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0x40, 0x00, 0x00, 0x00,
]);

/**
 * Creates a fragmented MP4 initialization segment (ftyp + moov) for H.264 video.
 * @param {{ width: number, height: number, sps: Uint8Array, pps: Uint8Array, timescale?: number }} params
 * @returns {Uint8Array}
 */
export function createInitSegment({ width, height, sps, pps, timescale = 90000 }) {
  const ftyp = box(
    'ftyp',
    encoder.encode('isom'),
    u32(512),
    encoder.encode('isom'),
    encoder.encode('iso5'),
    encoder.encode('mp41'),
    encoder.encode('avc1')
  );

  const mvhd = fullBox(
    'mvhd',
    0,
    0,
    u32(0), // creation_time
    u32(0), // modification_time
    u32(timescale),
    u32(0), // duration (fragmented)
    u32(0x00010000), // rate 1.0
    u16(0x0100), // volume 1.0
    new Uint8Array(10), // reserved
    IDENTITY_MATRIX,
    new Uint8Array(24), // pre_defined
    u32(2) // next_track_ID
  );

  const tkhd = fullBox(
    'tkhd',
    0,
    3, // track_enabled | track_in_movie
    u32(0), // creation_time
    u32(0), // modification_time
    u32(1), // track_ID
    u32(0), // reserved
    u32(0), // duration
    new Uint8Array(8), // reserved
    u16(0), // layer
    u16(0), // alternate_group
    u16(0), // volume
    u16(0), // reserved
    IDENTITY_MATRIX,
    u32((width & 0xffff) << 16),
    u32((height & 0xffff) << 16)
  );

  const mdhd = fullBox(
    'mdhd',
    0,
    0,
    u32(0), // creation_time
    u32(0), // modification_time
    u32(timescale),
    u32(0), // duration
    u16(0x55c4), // 'und'
    u16(0)
  );

  const hdlr = fullBox(
    'hdlr',
    0,
    0,
    u32(0), // pre_defined
    encoder.encode('vide'),
    new Uint8Array(12), // reserved
    encoder.encode('VideoHandler\0')
  );

  const vmhd = fullBox('vmhd', 0, 1, new Uint8Array(8));
  const urlBox = fullBox('url ', 0, 1);
  const dref = fullBox('dref', 0, 0, u32(1), urlBox);
  const dinf = box('dinf', dref);

  const avcCBody = concatUint8Arrays([
    new Uint8Array([
      1, // configurationVersion
      sps[1] ?? 0x64,
      sps[2] ?? 0x00,
      sps[3] ?? 0x2a,
      0xff, // lengthSizeMinusOne = 3 (4 bytes)
      0xe1, // numOfSequenceParameterSets = 1
    ]),
    u16(sps.length),
    sps,
    new Uint8Array([1]), // numOfPictureParameterSets = 1
    u16(pps.length),
    pps,
  ]);
  const avcC = box('avcC', avcCBody);

  const compressorName = new Uint8Array(32);
  const avc1 = box(
    'avc1',
    new Uint8Array(6), // reserved
    u16(1), // data_reference_index
    new Uint8Array(16), // pre_defined + reserved
    u16(width),
    u16(height),
    u32(0x00480000), // horizresolution 72 dpi
    u32(0x00480000), // vertresolution 72 dpi
    u32(0), // reserved
    u16(1), // frame_count
    compressorName,
    u16(0x0018), // depth
    u16(0xffff), // pre_defined (-1)
    avcC
  );

  const stsd = fullBox('stsd', 0, 0, u32(1), avc1);
  const stts = fullBox('stts', 0, 0, u32(0));
  const stsc = fullBox('stsc', 0, 0, u32(0));
  const stsz = fullBox('stsz', 0, 0, u32(0), u32(0));
  const stco = fullBox('stco', 0, 0, u32(0));
  const stbl = box('stbl', stsd, stts, stsc, stsz, stco);
  const minf = box('minf', vmhd, dinf, stbl);
  const mdia = box('mdia', mdhd, hdlr, minf);
  const trak = box('trak', tkhd, mdia);

  const trex = fullBox(
    'trex',
    0,
    0,
    u32(1), // track_ID
    u32(1), // default_sample_description_index
    u32(0), // default_sample_duration
    u32(0), // default_sample_size
    u32(0) // default_sample_flags
  );
  const mvex = box('mvex', trex);

  const moov = box('moov', mvhd, trak, mvex);
  return concatUint8Arrays([ftyp, moov]);
}

/**
 * Creates a fragmented MP4 media segment (moof + mdat) for one or more samples.
 * Uses 64-bit tfdt (version 1) to support arbitrary multi-hour durations without overflow.
 * @param {{ sequenceNumber: number, baseDecodeTime: number, samples: Array<{ data: Uint8Array, duration: number, isKeyframe: boolean }> }} params
 * @returns {Uint8Array}
 */
export function createMediaSegment({ sequenceNumber, baseDecodeTime, samples }) {
  const mfhd = fullBox('mfhd', 0, 0, u32(sequenceNumber));
  const tfhd = fullBox('tfhd', 0, 0x020000, u32(1)); // default-base-is-moof

  const hi = Math.floor(baseDecodeTime / 0x100000000);
  const lo = baseDecodeTime >>> 0;
  const tfdt = fullBox('tfdt', 1, 0, u32(hi), u32(lo));

  // trun flags: data_offset (0x01) + sample_duration (0x100) + sample_size (0x200) + sample_flags (0x400) = 0x000701
  const trunEntries = new Uint8Array(samples.length * 12);
  const trunView = new DataView(trunEntries.buffer);
  let totalSampleBytes = 0;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const base = i * 12;
    const flags = s.isKeyframe ? 0x02000000 : 0x01010000;
    trunView.setUint32(base, s.duration >>> 0, false);
    trunView.setUint32(base + 4, s.data.length >>> 0, false);
    trunView.setUint32(base + 8, flags >>> 0, false);
    totalSampleBytes += s.data.length;
  }

  // Reserve placeholder for data_offset (written after moof size is known)
  const trun = fullBox('trun', 0, 0x000701, u32(samples.length), u32(0), trunEntries);
  const traf = box('traf', tfhd, tfdt, trun);
  const moof = box('moof', mfhd, traf);

  // Locate trun box inside moof to patch data_offset = moof.length + 8 (start of mdat payload)
  const dataOffset = moof.length + 8;
  // trun is the last child of traf, which is the last child of moof:
  // data_offset sits at moof.length - trunEntries.length - 4
  const dataOffsetPos = moof.length - trunEntries.length - 4;
  const moofView = new DataView(moof.buffer, moof.byteOffset, moof.byteLength);
  moofView.setInt32(dataOffsetPos, dataOffset, false);

  const mdat = new Uint8Array(8 + totalSampleBytes);
  const mdatSize = mdat.length;
  mdat[0] = (mdatSize >>> 24) & 0xff;
  mdat[1] = (mdatSize >>> 16) & 0xff;
  mdat[2] = (mdatSize >>> 8) & 0xff;
  mdat[3] = mdatSize & 0xff;
  mdat.set(encoder.encode('mdat'), 4);

  let mdatOff = 8;
  for (const s of samples) {
    mdat.set(s.data, mdatOff);
    mdatOff += s.data.length;
  }

  return concatUint8Arrays([moof, mdat]);
}
