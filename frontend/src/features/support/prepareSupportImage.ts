import type { SupportUpload } from "../../lib/api";

export const SUPPORT_PHOTO_TYPES = "image/jpeg,image/png,image/webp";
const SOURCE_LIMIT = 8 * 1024 * 1024;
const BAD_IMAGE = "Choose a JPEG, PNG or WebP image under 8 MB.";

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error(BAD_IMAGE));
    reader.onerror = () => reject(new Error(BAD_IMAGE));
    reader.readAsDataURL(blob);
  });
}

/** Re-encode from decoded pixels so the original name and image metadata are never sent. */
export async function prepareSupportImage(file: File, maxBytes: number): Promise<SupportUpload> {
  if (!SUPPORT_PHOTO_TYPES.split(",").includes(file.type) || file.size <= 0 || file.size > SOURCE_LIMIT) throw new Error(BAD_IMAGE);
  const source = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = source;
    await image.decode();
    if (image.naturalWidth <= 0 || image.naturalHeight <= 0 || image.naturalWidth * image.naturalHeight > 48_000_000) throw new Error(BAD_IMAGE);
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error(BAD_IMAGE);
    for (const maxSide of [1800, 1500, 1200, 960, 720]) {
      const factor = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * factor));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * factor));
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", 0.88));
      if (blob?.type === "image/jpeg" && blob.size > 0 && blob.size <= maxBytes) {
        return { mime_type: "image/jpeg", data_base64: (await dataUrl(blob)).split(",", 2)[1] };
      }
    }
    throw new Error(BAD_IMAGE);
  } catch {
    throw new Error(BAD_IMAGE);
  } finally {
    URL.revokeObjectURL(source);
  }
}
