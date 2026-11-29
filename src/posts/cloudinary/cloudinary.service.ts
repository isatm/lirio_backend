import { Injectable } from '@nestjs/common';
import { v2 as cloudinary, type UploadApiOptions } from 'cloudinary';

export interface UploadedImage {
  url: string;
  publicId: string;
  /** Hasta 3 colores dominantes de la imagen, en orden de prominencia. */
  palette: string[];
}

export interface UploadImageOptions {
  folder?: string;
  transformation?: UploadApiOptions['transformation'];
}

/** Paleta neutra de la marca cuando Cloudinary no devuelve colores. */
export const FALLBACK_PALETTE = ['#A09B95', '#DCC7A8', '#FCFAF8'];

function normalizeHex(value: string): string {
  return value.startsWith('#') ? value : `#${value}`;
}

function buildPalette(colors?: [string, number][]): string[] {
  const extracted = (colors ?? [])
    .map(([hex]) => normalizeHex(hex))
    .slice(0, 3);

  return [...extracted, ...FALLBACK_PALETTE].slice(0, 3);
}

@Injectable()
export class CloudinaryService {
  constructor() {
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
    });
  }

  async uploadImage(
    file: { buffer: Buffer },
    options: UploadImageOptions = {},
  ): Promise<UploadedImage> {
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: options.folder ?? 'liriohibisco/posts',
          resource_type: 'image',
          colors: true,
          ...(options.transformation
            ? { transformation: options.transformation }
            : {}),
        },
        (error, result) => {
          if (error || !result) {
            reject(error ?? new Error('No se pudo subir la imagen'));
            return;
          }

          resolve({
            url: result.secure_url,
            publicId: result.public_id,
            palette: buildPalette(result.colors),
          });
        },
      );

      uploadStream.end(file.buffer);
    });
  }

  /** Borra una imagen de Cloudinary sin interrumpir el flujo si ya no existe. */
  async destroyImage(publicId: string): Promise<void> {
    try {
      await cloudinary.uploader.destroy(publicId);
    } catch {
      // La imagen pudo haberse eliminado antes: no debe bloquear al usuario.
    }
  }
}
