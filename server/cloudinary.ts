// Utilidades de firma de Cloudinary (solo servidor).
//
// La clave secreta de Cloudinary nunca sale de aquí: con ella se firman
// las subidas (type=authenticated), las URLs de entrega (componente
// /s--FIRMA--/) y las URLs de descarga que caducan. Algoritmos según la
// documentación de Cloudinary:
// - Firma de API (subida/descarga/destroy/rename/explicit): SHA-1 en
//   hexadecimal de los parámetros ordenados alfabéticamente como
//   «clave=valor&clave=valor» con la clave secreta pegada al final.
//   https://cloudinary.com/documentation/authentication_signatures
// - Firma de URL de entrega: primeros 8 caracteres del SHA-1 en base64
//   url-safe de «transformación/public_id.extensión» + clave secreta.
//   https://cloudinary.com/documentation/delivery_url_signatures
//
// SHA-1 se implementa aquí en TypeScript puro para no depender de APIs
// de Node en el runtime de acciones y para firmar miles de miniaturas
// sin coste apreciable. Verificado contra el ejemplo de la documentación
// (secreto «abcd» -> firma «iDy_JeBq»).

/** Nube del grupo; se puede cambiar con la variable de entorno. */
export const CLOUDINARY_CLOUD_NAME =
  process.env.CLOUDINARY_CLOUD_NAME?.trim() || "zifxu9u3";
export const CLOUDINARY_FOLDER =
  process.env.CLOUDINARY_FOLDER?.trim() || "erasmus-italia-26";
/** Preset sin firmar de la etapa anterior: ya no se usa y se elimina al conectar. */
export const LEGACY_UNSIGNED_PRESET = "erasmus-italia-26";

export type MediaKind = "image" | "video";

/* ------------------------------------------------------------------ */
/* SHA-1                                                               */
/* ------------------------------------------------------------------ */

function sha1Bytes(input: string): Uint8Array {
  const bytes = new TextEncoder().encode(input);
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  // Longitud en bits como entero de 64 bits big-endian (parte alta a 0:
  // las cadenas que firmamos son cortas).
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let block = 0; block < paddedLength; block += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(block + i * 4);
    }
    for (let i = 16; i < 80; i += 1) {
      const v = (w[i - 3] ?? 0) ^ (w[i - 8] ?? 0) ^ (w[i - 14] ?? 0) ^ (w[i - 16] ?? 0);
      w[i] = (v << 1) | (v >>> 31);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i += 1) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + (w[i] ?? 0)) | 0;
      e = d;
      d = c;
      c = (b << 30) | (b >>> 2);
      b = a;
      a = temp;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }

  const digest = new Uint8Array(20);
  const out = new DataView(digest.buffer);
  out.setUint32(0, h0 >>> 0);
  out.setUint32(4, h1 >>> 0);
  out.setUint32(8, h2 >>> 0);
  out.setUint32(12, h3 >>> 0);
  out.setUint32(16, h4 >>> 0);
  return digest;
}

export function sha1Hex(input: string): string {
  return Array.from(sha1Bytes(input), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const BASE64_URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function base64Url(bytes: Uint8Array): string {
  let result = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    result += BASE64_URL[a >> 2];
    result += BASE64_URL[((a & 0x03) << 4) | ((b ?? 0) >> 4)];
    if (b !== undefined) result += BASE64_URL[((b & 0x0f) << 2) | ((c ?? 0) >> 6)];
    if (c !== undefined) result += BASE64_URL[c & 0x3f];
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Firmas                                                              */
/* ------------------------------------------------------------------ */

/**
 * Firma de API de Cloudinary: parámetros ordenados alfabéticamente como
 * «clave=valor» unidos con «&» (un «&» dentro de un valor se codifica
 * como %26), la clave secreta pegada al final y SHA-1 hexadecimal.
 * No se firman file, cloud_name, resource_type, api_key ni signature.
 */
export function signApiParams(params: Record<string, string>, apiSecret: string): string {
  const toSign = Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== "")
    .sort()
    .map((key) => `${key}=${(params[key] ?? "").replace(/&/g, "%26")}`)
    .join("&");
  return sha1Hex(`${toSign}${apiSecret}`);
}

/**
 * URL de entrega firmada para un activo authenticated. Sin la firma
 * Cloudinary responde 401; la firma cubre transformación, public_id y
 * extensión, así que no se puede cambiar el tamaño ni adivinar otra foto.
 */
export function signedDeliveryUrl(args: {
  apiSecret: string;
  kind: MediaKind;
  transformation: string | null;
  publicId: string;
  extension: string;
}): string {
  const path = args.transformation
    ? `${args.transformation}/${args.publicId}.${args.extension}`
    : `${args.publicId}.${args.extension}`;
  const signature = base64Url(sha1Bytes(`${path}${args.apiSecret}`)).slice(0, 8);
  return `https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/${args.kind}/authenticated/s--${signature}--/${path}`;
}

/**
 * URL de descarga privada que caduca (private_download_url): la genera el
 * servidor solo para quien ha entrado con su cuenta y deja de funcionar
 * pasada la hora. No pasa por la CDN, así que se usa para descargar, no
 * para pintar la rejilla.
 */
export function expiringDownloadUrl(args: {
  apiKey: string;
  apiSecret: string;
  kind: MediaKind;
  publicId: string;
  format: string;
  transformation: string | null;
  expiresAtSec: number;
  timestampSec: number;
  deliveryType?: "upload" | "authenticated";
  attachment?: boolean;
}): string {
  const params: Record<string, string> = {
    attachment: args.attachment === false ? "false" : "true",
    expires_at: String(args.expiresAtSec),
    format: args.format,
    public_id: args.publicId,
    timestamp: String(args.timestampSec),
    type: args.deliveryType ?? "authenticated",
    ...(args.transformation ? { transformation: args.transformation } : {}),
  };
  const signature = signApiParams(params, args.apiSecret);
  const query = new URLSearchParams({
    ...params,
    signature,
    api_key: args.apiKey,
  });
  return `https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/${args.kind}/download?${query.toString()}`;
}

/* ------------------------------------------------------------------ */
/* Qué versiones se generan al subir (eager) y cómo se entregan        */
/* ------------------------------------------------------------------ */

// En activos authenticated no se pueden crear transformaciones al vuelo:
// las versiones derivadas tienen que generarse al subir (eager). Por eso
// cada subida pide la miniatura de 480 px (en vídeos, un fotograma) y, si
// el formato no lo abre el navegador (HEIC, MOV…), la conversión a
// JPG/MP4. La foto completa normal se entrega tal cual se subió
// (comprimida nítida en el móvil, máximo 2048 px).
const IMAGE_CONVERSION_FORMATS = ["heic", "heif", "tiff", "tif", "bmp"];

export type DeliverySpec = {
  thumbTransformation: string;
  thumbExtension: string;
  fullTransformation: string | null;
  fullExtension: string;
  /** Transformaciones eager a pedir en la subida, separadas por «|». */
  eager: string;
};

export function deliverySpec(kind: MediaKind, format: string): DeliverySpec {
  const normalized = format.toLowerCase().replace(/^\./, "");
  if (kind === "video") {
    const needsConversion = normalized !== "mp4" && normalized !== "webm";
    const thumbTransformation = "so_0,w_480,c_limit,f_jpg";
    const fullTransformation = needsConversion ? "f_mp4,q_auto" : null;
    return {
      thumbTransformation,
      thumbExtension: "jpg",
      fullTransformation,
      fullExtension: needsConversion ? "mp4" : normalized || "mp4",
      eager: [thumbTransformation, fullTransformation].filter(Boolean).join("|"),
    };
  }
  const needsConversion = IMAGE_CONVERSION_FORMATS.includes(normalized);
  const thumbTransformation = "w_480,c_limit,q_auto,f_jpg";
  const fullTransformation = needsConversion ? "f_jpg,q_auto" : null;
  return {
    thumbTransformation,
    thumbExtension: "jpg",
    fullTransformation,
    fullExtension: needsConversion ? "jpg" : normalized === "jpeg" ? "jpg" : normalized || "jpg",
    eager: [thumbTransformation, fullTransformation].filter(Boolean).join("|"),
  };
}

/** ¿El archivo que va a subir el móvil necesitará conversión al entregar? */
export function needsConversionForUpload(kind: MediaKind, fileName: string): boolean {
  const extension = fileName.split(".").pop()?.toLowerCase() ?? "";
  if (kind === "video") return extension !== "mp4" && extension !== "webm";
  return IMAGE_CONVERSION_FORMATS.includes(extension);
}
