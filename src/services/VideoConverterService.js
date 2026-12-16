const CORE_URL = 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.js';
const WASM_URL = 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.wasm';

const WORKER_SCRIPT = `
let coreInstance = null;

async function ensureCore(coreUrl, wasmUrl) {
  if (coreInstance) return coreInstance;
  importScripts(coreUrl);
  coreInstance = await self.createFFmpegCore({ wasmURL: wasmUrl });
  return coreInstance;
}

self.onmessage = async (event) => {
  const { file, coreUrl, wasmUrl } = event.data;
  const uniqueId = Math.random().toString(36).slice(2, 9);
  const mountDir = '/input_' + uniqueId;
  const outputName = '/output_' + uniqueId + '.mp4';
  let mounted = false;
  let wroteFallbackInput = false;
  let fallbackInputPath = '/fallback_' + uniqueId + '.vid';

  try {
    self.postMessage({ type: 'progress', value: 0.15 });
    const core = await ensureCore(coreUrl, wasmUrl);
    self.postMessage({ type: 'progress', value: 0.35 });

    let inputPath;
    if (core.FS.filesystems && core.FS.filesystems.WORKERFS) {
      core.FS.mkdir(mountDir);
      core.FS.mount(core.FS.filesystems.WORKERFS, { files: [file] }, mountDir);
      mounted = true;
      inputPath = mountDir + '/' + file.name;
    } else {
      const buf = await file.arrayBuffer();
      core.FS.writeFile(fallbackInputPath, new Uint8Array(buf));
      wroteFallbackInput = true;
      inputPath = fallbackInputPath;
    }

    self.postMessage({ type: 'progress', value: 0.55 });

    core.exec(
      '-y',
      '-fflags', '+genpts',
      '-i', inputPath,
      '-map', '0:v:0',
      '-c:v', 'copy',
      '-an', '-sn', '-dn',
      '-movflags', '+frag_keyframe+empty_moov',
      '-f', 'mp4',
      outputName
    );

    if (core.ret !== 0) {
      throw new Error('FFmpeg error exit code: ' + core.ret);
    }

    self.postMessage({ type: 'progress', value: 0.9 });
    const outData = core.FS.readFile(outputName);
    const outCopy = new Uint8Array(outData).buffer;
    self.postMessage({ type: 'progress', value: 1 });
    self.postMessage({ type: 'done', buffer: outCopy }, [outCopy]);
  } catch (err) {
    self.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
  } finally {
    if (coreInstance) {
      try {
        if (mounted) {
          coreInstance.FS.unmount(mountDir);
          coreInstance.FS.rmdir(mountDir);
        }
      } catch (_) {}
      try {
        if (wroteFallbackInput) {
          coreInstance.FS.unlink(fallbackInputPath);
        }
      } catch (_) {}
      try {
        coreInstance.FS.unlink(outputName);
      } catch (_) {}
    }
  }
};
`;

let conversionQueue = Promise.resolve();

function runWorkerConversion(file, onProgress) {
  return new Promise((resolve, reject) => {
    const blob = new Blob([WORKER_SCRIPT], { type: 'application/javascript' });
    const workerUrl = URL.createObjectURL(blob);
    const worker = new Worker(workerUrl);

    const cleanup = () => {
      worker.terminate();
      URL.revokeObjectURL(workerUrl);
    };

    worker.onmessage = (event) => {
      const msg = event.data;
      if (msg.type === 'progress') {
        if (onProgress) onProgress(msg.value);
      } else if (msg.type === 'done') {
        cleanup();
        const convertedBlob = new Blob([msg.buffer], { type: 'video/mp4' });
        resolve(URL.createObjectURL(convertedBlob));
      } else if (msg.type === 'error') {
        cleanup();
        reject(new Error(msg.message));
      }
    };

    worker.onerror = (err) => {
      cleanup();
      reject(err instanceof Error ? err : new Error(err?.message || 'Worker error'));
    };

    worker.postMessage({
      file,
      coreUrl: CORE_URL,
      wasmUrl: WASM_URL,
    });
  });
}

/**
 * Fallback asynchronous FFmpeg conversion running in a dedicated Web Worker
 * behind a global serialized queue (never blocks the UI thread or OOMs concurrent WASM runs).
 * @param {File} file
 * @param {(progress: number) => void} onProgress
 * @returns {Promise<string>}
 */
export const convertToMp4 = (file, onProgress) => {
  const task = conversionQueue.then(
    () => runWorkerConversion(file, onProgress),
    () => runWorkerConversion(file, onProgress)
  );
  conversionQueue = task.catch(() => {});
  return task;
};
