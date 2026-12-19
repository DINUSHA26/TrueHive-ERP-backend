import { Injectable, Logger } from "@nestjs/common";
import { v2 as cloudinary } from "cloudinary";

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);

  constructor() {
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME || "dylen3nql",
      api_key: process.env.CLOUDINARY_API_KEY || "995685688433653",
      api_secret: process.env.CLOUDINARY_API_SECRET || "nCczfh0HZPrS93k4kzJFJ7ATe8U",
      secure: true,
    });
  }

  /**
   * Upload Multer File, Buffer, or Base64 string to Cloudinary with WebP optimization
   */
  async uploadFile(
    file: Express.Multer.File | string | Buffer,
    folder = "products"
  ): Promise<{ url: string; publicId: string; width?: number; height?: number; format?: string; bytes?: number }> {
    try {
      let filePayload: string;
      if (typeof file === "string") {
        filePayload = file.startsWith("data:") ? file : `data:image/png;base64,${file}`;
      } else if (Buffer.isBuffer(file)) {
        filePayload = `data:image/png;base64,${file.toString("base64")}`;
      } else if (file && (file as any).buffer) {
        const mime = (file as any).mimetype || "image/png";
        filePayload = `data:${mime};base64,${(file as any).buffer.toString("base64")}`;
      } else {
        throw new Error("Invalid file format provided for upload");
      }

      const result = await cloudinary.uploader.upload(filePayload, {
        folder: `truehive-crm/${folder}`,
        resource_type: "auto",
        format: "webp",
        transformation: [{ quality: "auto" }, { fetch_format: "auto" }],
      });

      return {
        url: result.secure_url || result.url,
        publicId: result.public_id,
        width: result.width,
        height: result.height,
        format: result.format,
        bytes: result.bytes,
      };
    } catch (err: any) {
      this.logger.error(`Cloudinary upload failed: ${err.message}`, err.stack);
      throw err;
    }
  }

  /**
   * Upload WhatsApp outbound image (as WhatsApp-safe JPEG) or document (PDF/Word/Excel as raw file)
   * Note: Meta WhatsApp Cloud API rejects WebP for type="image" — JPEG/PNG is strictly required!
   */
  async uploadWhatsAppMedia(
    dataUrlOrBase64: string,
    folder = "whatsapp-outbound",
    isImage = true,
    originalFilename?: string
  ): Promise<{ url: string; publicId: string; format?: string; bytes?: number }> {
    try {
      const payload = dataUrlOrBase64.startsWith("data:")
        ? dataUrlOrBase64
        : isImage
        ? `data:image/jpeg;base64,${dataUrlOrBase64}`
        : `data:application/octet-stream;base64,${dataUrlOrBase64}`;

      if (isImage) {
        const result = await cloudinary.uploader.upload(payload, {
          folder: `truehive-crm/${folder}`,
          resource_type: "image",
          format: "jpg",
          transformation: [{ width: 1600, crop: "limit", quality: "auto:good" }],
        });
        return {
          url: result.secure_url || result.url,
          publicId: result.public_id,
          format: result.format || "jpg",
          bytes: result.bytes,
        };
      }

      const safeBase = (originalFilename || `document-${Date.now()}`)
        .replace(/[^a-zA-Z0-9._-]/g, "_")
        .slice(0, 80);
      const result = await cloudinary.uploader.upload(payload, {
        folder: `truehive-crm/${folder}`,
        resource_type: "raw",
        public_id: `${Date.now()}_${safeBase}`,
      });
      return {
        url: result.secure_url || result.url,
        publicId: result.public_id,
        format: result.format,
        bytes: result.bytes,
      };
    } catch (err: any) {
      this.logger.error(`WhatsApp media upload failed: ${err.message}`, err.stack);
      throw err;
    }
  }

  /**
   * Upload WhatsApp voice note (OGG/Opus/WebM/M4A/MP3) to Cloudinary as universal MP3
   * so both Meta WhatsApp Cloud API and all browsers (Chrome, Safari, iOS, Edge) can play it cleanly.
   */
  async uploadAudio(
    base64OrDataUrl: string,
    mimeType = "audio/ogg",
    folder = "voice-notes"
  ): Promise<{ url: string; publicId: string; format?: string; bytes?: number } | null> {
    if (!base64OrDataUrl) return null;
    try {
      const cleanMime = (mimeType || "audio/ogg").split(";")[0].trim();
      const payload = base64OrDataUrl.startsWith("data:")
        ? base64OrDataUrl
        : `data:${cleanMime};base64,${base64OrDataUrl}`;

      const result = await cloudinary.uploader.upload(payload, {
        folder: `truehive-crm/${folder}`,
        resource_type: "video",
        format: "mp3",
      });

      return {
        url: result.secure_url || result.url,
        publicId: result.public_id,
        format: result.format || "mp3",
        bytes: result.bytes,
      };
    } catch (err: any) {
      this.logger.warn(`Cloudinary audio upload failed (will fallback to inline): ${err.message}`);
      return null;
    }
  }

  /**
   * Upload WhatsApp outbound video (MP4/MOV/WebM/3GP) to Cloudinary as WhatsApp-safe MP4 (H.264 + AAC)
   * Note: Meta WhatsApp Cloud API requires MP4 (H.264 video codec + AAC audio codec, max 16 MB).
   */
  async uploadVideo(
    base64OrDataUrl: string,
    mimeType = "video/mp4",
    folder = "whatsapp-outbound"
  ): Promise<{ url: string; publicId: string; format?: string; bytes?: number }> {
    try {
      const cleanMime = (mimeType || "video/mp4").split(";")[0].trim();
      const payload = base64OrDataUrl.startsWith("data:")
        ? base64OrDataUrl
        : `data:${cleanMime};base64,${base64OrDataUrl}`;

      const result = await cloudinary.uploader.upload(payload, {
        folder: `truehive-crm/${folder}`,
        resource_type: "video",
        format: "mp4",
        transformation: [
          { video_codec: "h264", audio_codec: "aac", quality: "auto:good" },
        ],
      });

      return {
        url: result.secure_url || result.url,
        publicId: result.public_id,
        format: result.format || "mp4",
        bytes: result.bytes,
      };
    } catch (err: any) {
      this.logger.error(`WhatsApp video upload failed: ${err.message}`, err.stack);
      throw err;
    }
  }
}
