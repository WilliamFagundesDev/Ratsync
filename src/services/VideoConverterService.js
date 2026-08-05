let ffmpegCore = null;

const loadFFmpegCore = async () => {
  if (ffmpegCore) return ffmpegCore;

  const coreURL = 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.js';
  const wasmURL = 'https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.wasm';

  // Carrega o script globalmente
  if (!window.createFFmpegCore) {
    await new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = coreURL;
      script.onload = resolve;
      script.onerror = reject;
      document.head.appendChild(script);
    });
  }

  // Inicializa o core apontando para o WASM remoto (Bypassa totalmente os bloqueios de WebWorker do Chrome em pendrives)
  ffmpegCore = await window.createFFmpegCore({
    wasmURL: wasmURL
  });

  return ffmpegCore;
};

export const convertToMp4 = async (file, onProgress) => {
  try {
    const core = await loadFFmpegCore();
    
    // Anima a barra de progresso para o usuário não achar que travou
    if (onProgress) onProgress(0.2);

    // Usa nomes únicos para não ter conflito se 4 vídeos converterem ao mesmo tempo
    const uniqueId = Math.random().toString(36).substring(7);
    const inputName = `input_${uniqueId}.vid`;
    const outputName = `output_${uniqueId}.mp4`;

    // Ler o File object como Uint8Array
    const arrayBuffer = await file.arrayBuffer();
    const uint8Array = new Uint8Array(arrayBuffer);
    
    if (onProgress) onProgress(0.4);

    // Escrever no FS em memória do WASM
    core.FS.writeFile(inputName, uint8Array);

    if (onProgress) onProgress(0.6);

    // Rodar o conversor sincronamente na main thread para evitar o bloqueio de origin "null" nos webworkers
    // Usamos -movflags faststart para garantir que o Chrome consiga ler o MP4 gerado como Blob URL
    core.exec('-y', '-i', inputName, '-c:v', 'copy', '-movflags', 'faststart', '-an', '-f', 'mp4', outputName);
    
    const ret = core.ret;
    if (ret !== 0) {
       console.error(`Erro do FFmpeg! Codigo: ${ret}`);
       throw new Error(`FFmpeg error exit code: ${ret}`);
    }

    if (onProgress) onProgress(0.9);

    // Ler arquivo de saída
    const outData = core.FS.readFile(outputName);

    // Limpeza
    core.FS.unlink(inputName);
    core.FS.unlink(outputName);

    if (onProgress) onProgress(1);

    const convertedBlob = new Blob([outData.buffer], { type: 'video/mp4' });
    return URL.createObjectURL(convertedBlob);
  } catch (error) {
    console.error("Erro durante a conversão do vídeo:", error);
    throw error;
  }
};
