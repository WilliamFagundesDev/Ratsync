import { probeMpegPsFile } from './MpegPsDemuxer';

const NATIVE_PROBE_TIMEOUT_MS = 5000;

function generateVideoId() {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
}

function hasHikvisionOrMpegPsHeader(bytes) {
  if (bytes.length >= 4) {
    // 'IMKH' (0x49 0x4D 0x4B 0x48)
    if (bytes[0] === 0x49 && bytes[1] === 0x4d && bytes[2] === 0x4b && bytes[3] === 0x48) {
      return true;
    }
  }
  // MPEG-2 Program Stream pack start code (00 00 01 ba)
  for (let i = 0; i <= bytes.length - 4; i++) {
    if (bytes[i] === 0x00 && bytes[i + 1] === 0x00 && bytes[i + 2] === 0x01 && bytes[i + 3] === 0xba) {
      return true;
    }
  }
  return false;
}

function testNativePlayback(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;

    let settled = false;
    const finish = (ok, duration = 0) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute('src');
      video.load();
      if (ok) {
        resolve({ ok: true, url, duration });
      } else {
        URL.revokeObjectURL(url);
        resolve({ ok: false, url: null, duration: 0 });
      }
    };

    const timer = setTimeout(() => finish(false), NATIVE_PROBE_TIMEOUT_MS);

    video.onloadedmetadata = () => {
      if (Number.isFinite(video.duration) && video.duration > 0) {
        finish(true, video.duration);
      } else {
        finish(false);
      }
    };

    video.onerror = () => finish(false);
    video.src = url;
  });
}

/**
 * Inspects a local video File using only a 64 KB header slice (plus head/tail for MPEG-PS)
 * and classifies it into 'mpeg-ps-mse', 'native', or 'ffmpeg-fallback'.
 * @param {File} file
 */
export async function analyzeVideoFile(file) {
  const id = generateVideoId();
  const headLen = Math.min(65536, file.size);
  const headBytes = new Uint8Array(await file.slice(0, headLen).arrayBuffer());

  if (hasHikvisionOrMpegPsHeader(headBytes)) {
    const probe = await probeMpegPsFile(file);
    if (
      probe &&
      typeof MediaSource !== 'undefined' &&
      MediaSource.isTypeSupported(`video/mp4; codecs="${probe.spsInfo.codecString}"`)
    ) {
      return {
        id,
        file,
        name: file.name,
        mode: 'mpeg-ps-mse',
        probe,
        duration: probe.duration,
        url: null,
        error: false,
      };
    }
  }

  const nativeResult = await testNativePlayback(file);
  if (nativeResult.ok) {
    return {
      id,
      file,
      name: file.name,
      mode: 'native',
      url: nativeResult.url,
      duration: nativeResult.duration,
      error: false,
    };
  }

  return {
    id,
    file,
    name: file.name,
    mode: 'ffmpeg-fallback',
    url: null,
    duration: 0,
    error: true,
  };
}
