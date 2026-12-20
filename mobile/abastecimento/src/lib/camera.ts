import { Capacitor, registerPlugin } from '@capacitor/core';
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import type { OcrLine } from './ocr';

/** Foto em JPEG (base64 sem prefixo), já reduzida para ~1280 px: cabe na fila e sobe rápido. */
export interface Photo {
  base64: string;
}

const MAX = 1280;
const QUALITY = 0.62;

/** Leitor de texto do próprio Android (ML Kit, modelo dentro do APK): funciona sem internet. */
interface TextReaderPlugin {
  read(o: { image: string }): Promise<{ lines: OcrLine[] }>;
}
const TextReader = registerPlugin<TextReaderPlugin>('TextReader');

export async function takePhoto(): Promise<Photo | null> {
  if (Capacitor.isNativePlatform()) {
    try {
      const shot = await Camera.getPhoto({
        source: CameraSource.Camera,
        resultType: CameraResultType.Base64,
        quality: 62,
        width: MAX,
        correctOrientation: true,
        saveToGallery: false,
      });
      return shot.base64String ? { base64: shot.base64String } : null;
    } catch (err) {
      // Voltar da câmera sem tirar a foto não é erro.
      if (/cancel/i.test(String((err as Error)?.message ?? err))) return null;
      throw err;
    }
  }
  return pickInBrowser();
}

/** Lê o texto da foto. Sem o leitor (navegador) ou com falha, devolve vazio: a pessoa digita. */
export async function readText(photo: Photo): Promise<OcrLine[]> {
  if (!Capacitor.isNativePlatform()) return [];
  try {
    const { lines } = await TextReader.read({ image: photo.base64 });
    return lines ?? [];
  } catch {
    return [];
  }
}

export const photoSrc = (p: Photo) => `data:image/jpeg;base64,${p.base64}`;

/** No navegador (testes): escolhe um arquivo e reduz como a câmera faria. */
function pickInBrowser(): Promise<Photo | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.setAttribute('capture', 'environment');
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      resolve(await shrink(file));
    };
    input.click();
  });
}

async function shrink(file: Blob): Promise<Photo> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const url = canvas.toDataURL('image/jpeg', QUALITY);
  return { base64: url.slice(url.indexOf(',') + 1) };
}
