/**
 * HEIC / HEIF decoding (iPhone photos) via libheif compiled to WebAssembly.
 * The ~2 MB decoder is loaded lazily, only when a HEIC file is opened.
 */
import { blobToArrayBuffer } from 'features/worker-utils';

type LibHeif = any;
let libheifP: Promise<LibHeif> | undefined;

async function loadLibheif(): Promise<LibHeif> {
  const { default: factory } = await import(
    // @ts-ignore - no types for the prebuilt bundle
    'libheif-js/libheif-wasm/libheif-bundle.mjs'
  );
  const lib = await factory();
  if (lib && lib.ready) await lib.ready;
  return lib;
}

export default async function decode(blob: Blob): Promise<ImageData> {
  if (!libheifP) libheifP = loadLibheif();
  const [libheif, buffer] = await Promise.all([
    libheifP,
    blobToArrayBuffer(blob),
  ]);

  const decoder = new libheif.HeifDecoder();
  const images = decoder.decode(new Uint8Array(buffer));
  if (!images || images.length === 0) {
    throw new Error('No image found in HEIC file');
  }

  // The first image is the primary one; others are thumbnails / bursts.
  const image = images[0];
  try {
    const width: number = image.get_width();
    const height: number = image.get_height();
    const imageData = new ImageData(width, height);

    await new Promise<void>((resolve, reject) => {
      image.display(imageData, (result: ImageData | null) => {
        if (!result) reject(new Error('HEIC decoding error'));
        else resolve();
      });
    });
    return imageData;
  } finally {
    for (const img of images) img.free?.();
  }
}
