import * as cocoSsd from '@tensorflow-models/coco-ssd';
import '@tensorflow/tfjs';

let model = null;

export const loadModel = async () => {
  if (!model) {
    console.log("Carregando modelo de IA (COCO-SSD)...");
    try {
      model = await cocoSsd.load();
      console.log("Modelo de IA carregado com sucesso!");
    } catch (error) {
      console.error("Erro ao carregar o modelo:", error);
    }
  }
  return model;
};

export const detectRats = async (videoElement) => {
  if (!model) return [];
  // Verifica se o vídeo tem dados suficientes para leitura
  if (videoElement.readyState < 2) return []; 

  try {
    const predictions = await model.detect(videoElement);
    
    // A classe 'mouse' (ID 74 no COCO) é o que usaremos para detectar ratos
    // Podemos também adicionar 'bird' ou 'cat' se houver falsos negativos, 
    // mas vamos focar em 'mouse' como a principal.
    const rats = predictions.filter(p => p.class === 'mouse');
    
    return rats;
  } catch (error) {
    console.error("Erro na detecção:", error);
    return [];
  }
};
