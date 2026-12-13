// Servidor de Erasmus Italia 26 (versión standalone para Vercel).
//
// La función serverless de api/actions.ts despacha aquí cada acción que
// pide el navegador. Todo lo sensible ocurre en este lado:
//
// - Cuentas: Supabase Auth (proyecto «erasmus-italia-26»), una cuenta por
//   compañera con su correo y su contraseña. El navegador nunca habla con
//   Supabase directamente; cada acción comprueba el token de sesión.
// - Datos (álbumes, fotos, lista de correos autorizados): tablas
//   erasmus_* en el mismo proyecto Supabase (supabase/schema.sql), con
//   Row Level Security activado y sin políticas: ni la clave publicable
//   ni una cuenta pueden leerlas por la API REST. Solo este servidor,
//   con la clave secreta de Supabase, accede a ellas.
// - Fotos y vídeos: Cloudinary como activos authenticated (privados, sin
//   URL pública). El móvil sube directo a Cloudinary con una firma que
//   emite este servidor tras comprobar la sesión; las URLs para ver,
//   reproducir y descargar se firman aquí y caducan a la hora. Borrar en
//   la app destruye también el archivo en Cloudinary.
// - Acceso: crear una cuenta no basta. Solo entra la organizadora
//   (ORGANIZER_EMAIL) y los correos que ella autorice en Ajustes.
// - Mensajes: chat del grupo para todas las autorizadas y privados uno
//   a uno que solo leen quien envía y quien recibe, comprobado aquí en
//   cada acción. Viven en las tablas erasmus_messages y compañía.
//
// Ninguna clave secreta va en el código: todo llega por variables de
// entorno de Vercel (ver README.md y .env.example).

import { z } from "zod";
import {
  CLOUDINARY_CLOUD_NAME,
  CLOUDINARY_FOLDER,
  LEGACY_UNSIGNED_PRESET,
  deliverySpec,
  expiringDownloadUrl,
  needsConversionForUpload,
  signApiParams,
  type MediaKind,
} from "./cloudinary.js";

/* ------------------------------------------------------------------ */
/* Configuración (variables de entorno)                                */
/* ------------------------------------------------------------------ */

const DEFAULT_SUPABASE_URL = "https://xveaokkkrgdrhdkywyye.supabase.co";

type ServerConfig = {
  supabaseUrl: string;
  /** Clave publicable de Supabase (sb_publishable_…), para Auth. */
  publishableKey: string | null;
  /** Clave secreta de Supabase (sb_secret_… o service_role), solo servidor. */
  secretKey: string | null;
  cloudinaryApiKey: string | null;
  cloudinaryApiSecret: string | null;
  organizerEmail: string | null;
  /** Nombres de las variables obligatorias que faltan (sin valores). */
  missing: string[];
};

function envValue(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

function serverConfig(): ServerConfig {
  const publishableKey =
    envValue("SUPABASE_PUBLISHABLE_KEY") ?? envValue("SUPABASE_ANON_KEY");
  const secretKey =
    envValue("SUPABASE_SECRET_KEY") ?? envValue("SUPABASE_SERVICE_ROLE_KEY");
  const cloudinaryApiKey = envValue("CLOUDINARY_API_KEY");
  const cloudinaryApiSecret = envValue("CLOUDINARY_API_SECRET");
  const organizerEmail = envValue("ORGANIZER_EMAIL")?.toLowerCase() ?? null;
  const missing: string[] = [];
  if (!publishableKey) missing.push("SUPABASE_PUBLISHABLE_KEY");
  if (!secretKey) missing.push("SUPABASE_SECRET_KEY");
  if (!cloudinaryApiKey) missing.push("CLOUDINARY_API_KEY");
  if (!cloudinaryApiSecret) missing.push("CLOUDINARY_API_SECRET");
  if (!organizerEmail) missing.push("ORGANIZER_EMAIL");
  return {
    supabaseUrl: (envValue("SUPABASE_URL") ?? DEFAULT_SUPABASE_URL).replace(/\/+$/, ""),
    publishableKey,
    secretKey,
    cloudinaryApiKey,
    cloudinaryApiSecret,
    organizerEmail,
    missing,
  };
}

export function authConfig() {
  const config = serverConfig();
  return {
    configured: config.publishableKey !== null && config.secretKey !== null,
    cloudinaryConfigured:
      config.cloudinaryApiKey !== null && config.cloudinaryApiSecret !== null,
    organizerConfigured: config.organizerEmail !== null,
    missing: config.missing,
  };
}

/* ------------------------------------------------------------------ */
/* Errores con mensaje para la usuaria                                 */
/* ------------------------------------------------------------------ */

export class ActionError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const AUTH_ERROR = "Tu sesión ha caducado. Vuelve a entrar con tu cuenta.";
const SUPABASE_DOWN =
  "Ahora mismo el servicio de cuentas no responde. Inténtalo de nuevo en un momento.";
const CLOUDINARY_DOWN =
  "Ahora mismo Cloudinary no responde. Inténtalo de nuevo en un momento.";
const NOT_MEMBER_ERROR =
  "Tu cuenta aún no tiene acceso a la galería. Pide a la organizadora que añada tu correo en Ajustes, en «Quién puede entrar».";
const NOT_ORGANIZER_ERROR =
  "Eso solo lo puede hacer la organizadora del grupo.";
/** Las URLs firmadas caducan a la hora de generarse. */
const DOWNLOAD_URL_TTL_SEC = 3600;

function missingConfigError(names: string[]): ActionError {
  return new ActionError(
    `Falta configuración en el servidor de Vercel: ${names.join(", ")}. Añade esas variables de entorno y vuelve a desplegar (ver el README del repositorio).`,
    500,
  );
}

/* ------------------------------------------------------------------ */
/* Supabase Auth                                                       */
/* ------------------------------------------------------------------ */

type SbResult = { status: number; json: Record<string, unknown> | null };

async function sbAuth(
  method: "GET" | "POST" | "PUT",
  path: string,
  opts: { body?: unknown; bearer?: string } = {},
): Promise<SbResult> {
  const config = serverConfig();
  if (!config.publishableKey) throw missingConfigError(["SUPABASE_PUBLISHABLE_KEY"]);
  let res: Response;
  try {
    res = await fetch(`${config.supabaseUrl}${path}`, {
      method,
      headers: {
        // Las claves nuevas de Supabase (sb_publishable_…) van solo en la
        // cabecera apikey; Authorization es para el JWT de la usuaria.
        apikey: config.publishableKey,
        ...(opts.bearer ? { Authorization: `Bearer ${opts.bearer}` } : {}),
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      redirect: "manual",
    });
  } catch {
    throw new ActionError(SUPABASE_DOWN, 502);
  }
  const text = (await res.text()).slice(0, 20_000);
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

function sbErrorMessage(json: Record<string, unknown> | null): string {
  if (!json) return "";
  for (const key of ["msg", "message", "error_description", "error"] as const) {
    const value = json[key];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

type SessionOut = {
  needsConfirmation: boolean;
  accessToken: string | null;
  refreshToken: string | null;
  expiresAt: number | null;
  userId: string | null;
  email: string | null;
  name: string | null;
};

function sessionFromSb(json: Record<string, unknown> | null): SessionOut | null {
  if (!json) return null;
  const accessToken = json.access_token;
  const refreshToken = json.refresh_token;
  const expiresIn = json.expires_in;
  const user = json.user;
  if (
    typeof accessToken !== "string" ||
    typeof refreshToken !== "string" ||
    typeof expiresIn !== "number" ||
    !user ||
    typeof user !== "object"
  ) {
    return null;
  }
  const u = user as Record<string, unknown>;
  const metadata = u.user_metadata;
  const metaName =
    metadata && typeof metadata === "object"
      ? (metadata as Record<string, unknown>).name
      : undefined;
  return {
    needsConfirmation: false,
    accessToken,
    refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    userId: typeof u.id === "string" ? u.id : null,
    email: typeof u.email === "string" ? u.email : null,
    name: typeof metaName === "string" ? metaName : "",
  };
}

const emptySession: SessionOut = {
  needsConfirmation: true,
  accessToken: null,
  refreshToken: null,
  expiresAt: null,
  userId: null,
  email: null,
  name: null,
};

type SbUser = { id: string; email: string; name: string };

async function requireAuth(token: string): Promise<SbUser> {
  const { status, json } = await sbAuth("GET", "/auth/v1/user", { bearer: token });
  if (status !== 200 || !json) throw new ActionError(AUTH_ERROR, 401);
  const metadata = json.user_metadata;
  const metaName =
    metadata && typeof metadata === "object"
      ? (metadata as Record<string, unknown>).name
      : undefined;
  return {
    id: typeof json.id === "string" ? json.id : "",
    email: typeof json.email === "string" ? json.email : "",
    name: typeof metaName === "string" ? metaName : "",
  };
}

/* ------------------------------------------------------------------ */
/* Base de datos (tablas erasmus_* vía API REST con clave secreta)     */
/* ------------------------------------------------------------------ */

class DbError extends ActionError {
  code: string;
  constructor(message: string, status: number, code: string) {
    super(message, status);
    this.code = code;
  }
}

async function dbRequest(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  opts: { body?: unknown; prefer?: string } = {},
): Promise<unknown> {
  const config = serverConfig();
  if (!config.secretKey) throw missingConfigError(["SUPABASE_SECRET_KEY"]);
  let res: Response;
  try {
    res = await fetch(`${config.supabaseUrl}/rest/v1/${path}`, {
      method,
      headers: {
        // La clave secreta nueva (sb_secret_…) va solo en apikey y salta
        // el RLS; la antigua service_role es un JWT y va también como
        // Bearer. Nunca sale de este servidor.
        apikey: config.secretKey,
        ...(config.secretKey.startsWith("eyJ")
          ? { Authorization: `Bearer ${config.secretKey}` }
          : {}),
        ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(opts.prefer ? { Prefer: opts.prefer } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      redirect: "manual",
    });
  } catch {
    throw new ActionError(SUPABASE_DOWN, 502);
  }
  const text = (await res.text()).slice(0, 2_000_000);
  let json: unknown = null;
  try {
    json = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    json = null;
  }
  if (!res.ok) {
    const record =
      json && typeof json === "object" ? (json as Record<string, unknown>) : null;
    const code = typeof record?.code === "string" ? record.code : "";
    const detail = typeof record?.message === "string" ? record.message : "";
    console.error(`Supabase REST ${method} ${path} -> ${res.status} ${code} ${detail}`);
    if (code === "PGRST205" || code === "42P01" || /could not find the table/i.test(detail)) {
      throw new DbError(
        "Faltan tablas de la app en Supabase. Ejecuta supabase/schema.sql entero en el editor SQL del proyecto erasmus-italia-26 y vuelve a intentarlo; si ya lo ejecutaste antes de los mensajes, vuelve a ejecutarlo para añadir sus tablas.",
        500,
        code,
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new DbError(
        "La clave secreta de Supabase del servidor no funciona. Revisa SUPABASE_SECRET_KEY en las variables de entorno de Vercel (es la clave «secret» del proyecto, no la publicable).",
        500,
        code,
      );
    }
    throw new DbError(
      "No se pudo acceder a los datos de la galería. Inténtalo de nuevo en un momento.",
      res.status === 409 ? 409 : 502,
      code,
    );
  }
  return json;
}

function asRows<T>(json: unknown): T[] {
  return Array.isArray(json) ? (json as T[]) : [];
}

/** Lee todas las filas paginando: la API REST devuelve 1.000 como máximo. */
async function dbSelectAll<T>(pathWithoutPaging: string): Promise<T[]> {
  const rows: T[] = [];
  const pageSize = 1000;
  for (let offset = 0; offset < 20_000; offset += pageSize) {
    const separator = pathWithoutPaging.includes("?") ? "&" : "?";
    const page = asRows<T>(
      await dbRequest(
        "GET",
        `${pathWithoutPaging}${separator}limit=${pageSize}&offset=${offset}`,
      ),
    );
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  return rows;
}

type AlbumRow = { id: number; name: string; created_at: string };

type PhotoRow = {
  id: number;
  album_id: number | null;
  kind: MediaKind;
  cloudinary_public_id: string | null;
  cloudinary_url: string | null;
  delivery_type: "upload" | "authenticated";
  cloudinary_version: number | null;
  format: string;
  width: number | null;
  height: number | null;
  duration_sec: number | null;
  name: string;
  caption: string;
  author: string;
  favorite: boolean;
  size_bytes: number;
  created_at: string;
};

const PHOTO_COLUMNS =
  "id,album_id,kind,cloudinary_public_id,cloudinary_url,delivery_type,cloudinary_version,format,width,height,duration_sec,name,caption,author,favorite,size_bytes,created_at";

async function photosByIds(ids: number[]): Promise<PhotoRow[]> {
  if (ids.length === 0) return [];
  const rows: PhotoRow[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    rows.push(
      ...asRows<PhotoRow>(
        await dbRequest(
          "GET",
          `erasmus_photos?select=${PHOTO_COLUMNS}&id=in.(${chunk.join(",")})`,
        ),
      ),
    );
  }
  return rows;
}

async function albumExists(albumId: number): Promise<boolean> {
  const rows = asRows<{ id: number }>(
    await dbRequest("GET", `erasmus_albums?select=id&id=eq.${albumId}&limit=1`),
  );
  return rows.length > 0;
}

/* ------------------------------------------------------------------ */
/* Quién puede entrar: organizadora + correos autorizados              */
/* ------------------------------------------------------------------ */

const ALLOWED_EMAILS_SETTING = "allowed_emails";

type AccessControl = {
  organizerEmail: string | null;
  allowedEmails: string[];
};

async function storedAccessControl(): Promise<AccessControl> {
  const rows = asRows<{ value: string }>(
    await dbRequest(
      "GET",
      `erasmus_settings?select=value&key=eq.${ALLOWED_EMAILS_SETTING}&limit=1`,
    ),
  );
  let allowedEmails: string[] = [];
  const raw = rows[0]?.value;
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        allowedEmails = parsed.filter(
          (value): value is string => typeof value === "string",
        );
      }
    } catch {
      allowedEmails = [];
    }
  }
  return { organizerEmail: serverConfig().organizerEmail, allowedEmails };
}

function isOrganizer(user: SbUser, access: AccessControl): boolean {
  return (
    access.organizerEmail !== null &&
    user.email.trim().toLowerCase() === access.organizerEmail
  );
}

function isMember(user: SbUser, access: AccessControl): boolean {
  if (isOrganizer(user, access)) return true;
  const email = user.email.trim().toLowerCase();
  return email !== "" && access.allowedEmails.includes(email);
}

/** Sesión válida y correo autorizado por la organizadora. */
async function requireMember(token: string): Promise<SbUser> {
  const user = await requireAuth(token);
  const access = await storedAccessControl();
  if (!isMember(user, access)) throw new ActionError(NOT_MEMBER_ERROR, 403);
  return user;
}

/** Solo la organizadora: lista de acceso y migración de archivos antiguos. */
async function requireOrganizer(token: string): Promise<SbUser> {
  const user = await requireAuth(token);
  const access = await storedAccessControl();
  if (!isOrganizer(user, access)) throw new ActionError(NOT_ORGANIZER_ERROR, 403);
  return user;
}
/* ------------------------------------------------------------------ */
/* Mensajes: chat del grupo y privados uno a uno                       */
/* ------------------------------------------------------------------ */

// La identidad en mensajes es el correo autorizado (en minúsculas), la
// misma que usa la lista de acceso: la organizadora más los correos que
// ella autorizó. El chat del grupo lo ven todas las autorizadas; un
// mensaje privado solo lo pueden leer quien lo envía y quien lo recibe,
// y eso se comprueba aquí, en el servidor, en cada acción de mensajes:
// nunca se devuelve un privado a una tercera compañera.
const GROUP_CONVERSATION_KEY = "group";
const MESSAGE_COLUMNS =
  "id,scope,sender_user_id,sender_email,sender_name,recipient_email,body,created_at";

type MessageRow = {
  id: number;
  scope: "group" | "private";
  sender_user_id: string;
  sender_email: string;
  sender_name: string;
  recipient_email: string | null;
  body: string;
  created_at: string;
};

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function fallbackName(email: string): string {
  const local = normalizeEmail(email).split("@")[0] ?? "";
  return local || email;
}

function authorizedEmails(access: AccessControl): string[] {
  const emails = new Set<string>();
  if (access.organizerEmail) emails.add(normalizeEmail(access.organizerEmail));
  for (const email of access.allowedEmails) emails.add(normalizeEmail(email));
  return Array.from(emails).filter((email) => email !== "");
}

async function requireMemberWithAccess(
  token: string,
): Promise<{ user: SbUser; access: AccessControl }> {
  const user = await requireAuth(token);
  const access = await storedAccessControl();
  if (!isMember(user, access)) throw new ActionError(NOT_MEMBER_ERROR, 403);
  return { user, access };
}

/**
 * Recuerda el nombre de una compañera autorizada cuando entra, para que
 * las demás la vean por su nombre en la lista de mensajes y no solo por
 * su correo. Solo se guarda si ha cambiado.
 */
async function rememberProfile(user: SbUser): Promise<void> {
  const email = normalizeEmail(user.email);
  if (!email) return;
  const name = user.name.trim();
  const rows = asRows<{ user_id: string; name: string }>(
    await dbRequest(
      "GET",
      `erasmus_member_profiles?select=user_id,name&email=eq.${encodeURIComponent(email)}&limit=1`,
    ),
  );
  const existing = rows[0];
  if (existing && existing.user_id === user.id && existing.name === name) return;
  await dbRequest("POST", "erasmus_member_profiles?on_conflict=email", {
    body: {
      email,
      user_id: user.id,
      name,
      updated_at: new Date().toISOString(),
    },
    prefer: "resolution=merge-duplicates,return=minimal",
  });
}

async function profileNames(): Promise<Map<string, string>> {
  const rows = await dbSelectAll<{ email: string; name: string }>(
    "erasmus_member_profiles?select=email,name",
  );
  return new Map(rows.map((row) => [normalizeEmail(row.email), row.name]));
}

function toMessageOut(row: MessageRow, meEmail: string, names: Map<string, string>) {
  const senderEmail = normalizeEmail(row.sender_email);
  const currentName = names.get(senderEmail)?.trim();
  return {
    id: row.id,
    scope: row.scope,
    senderEmail,
    senderName: currentName || row.sender_name.trim() || fallbackName(senderEmail),
    recipientEmail: row.recipient_email
      ? normalizeEmail(row.recipient_email)
      : null,
    body: row.body,
    createdAt: row.created_at,
    mine: senderEmail === meEmail,
  };
}

/** La otra compañera de un chat privado: autorizada y distinta de mí. */
function requirePeer(
  access: AccessControl,
  meEmail: string,
  peerEmail: string | null | undefined,
): string | null {
  if (peerEmail == null) return null;
  const peer = normalizeEmail(peerEmail);
  if (peer === meEmail) {
    throw new ActionError("No puedes enviarte mensajes a ti misma.");
  }
  if (!authorizedEmails(access).includes(peer)) {
    throw new ActionError(
      "Esa compañera no está en la lista de correos autorizados, así que no se le pueden enviar mensajes.",
      403,
    );
  }
  return peer;
}

/** Mensajes de una conversación, del más nuevo al más viejo. */
async function conversationMessages(
  meEmail: string,
  peer: string | null,
  beforeId: number | null,
  limit: number,
): Promise<MessageRow[]> {
  const before = beforeId !== null ? `&id=lt.${beforeId}` : "";
  if (peer === null) {
    return asRows<MessageRow>(
      await dbRequest(
        "GET",
        `erasmus_messages?select=${MESSAGE_COLUMNS}&scope=eq.group${before}&order=id.desc&limit=${limit}`,
      ),
    );
  }
  // Privado: solo los mensajes entre ella y yo, en los dos sentidos.
  const [sent, received] = await Promise.all([
    dbRequest(
      "GET",
      `erasmus_messages?select=${MESSAGE_COLUMNS}&scope=eq.private&sender_email=eq.${encodeURIComponent(meEmail)}&recipient_email=eq.${encodeURIComponent(peer)}${before}&order=id.desc&limit=${limit}`,
    ),
    dbRequest(
      "GET",
      `erasmus_messages?select=${MESSAGE_COLUMNS}&scope=eq.private&sender_email=eq.${encodeURIComponent(peer)}&recipient_email=eq.${encodeURIComponent(meEmail)}${before}&order=id.desc&limit=${limit}`,
    ),
  ]);
  return [...asRows<MessageRow>(sent), ...asRows<MessageRow>(received)]
    .sort((a, b) => b.id - a.id)
    .slice(0, limit);
}

async function markRead(
  meEmail: string,
  conversationKey: string,
  upToMessageId: number,
): Promise<void> {
  const rows = asRows<{ last_read_message_id: number }>(
    await dbRequest(
      "GET",
      `erasmus_conversation_reads?select=last_read_message_id&user_email=eq.${encodeURIComponent(meEmail)}&conversation_key=eq.${encodeURIComponent(conversationKey)}&limit=1`,
    ),
  );
  const existing = rows[0];
  if (existing && existing.last_read_message_id >= upToMessageId) return;
  await dbRequest(
    "POST",
    "erasmus_conversation_reads?on_conflict=user_email,conversation_key",
    {
      body: {
        user_email: meEmail,
        conversation_key: conversationKey,
        last_read_message_id: upToMessageId,
        updated_at: new Date().toISOString(),
      },
      prefer: "resolution=merge-duplicates,return=minimal",
    },
  );
}


/* ------------------------------------------------------------------ */
/* Cloudinary privado (authenticated)                                  */
/* ------------------------------------------------------------------ */

type CloudinaryCreds = { apiKey: string; apiSecret: string };

function cloudinaryCreds(): CloudinaryCreds | null {
  const config = serverConfig();
  if (!config.cloudinaryApiKey || !config.cloudinaryApiSecret) return null;
  return { apiKey: config.cloudinaryApiKey, apiSecret: config.cloudinaryApiSecret };
}

function requireCloudinaryCreds(): CloudinaryCreds {
  const creds = cloudinaryCreds();
  if (!creds) {
    throw missingConfigError(["CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]);
  }
  return creds;
}

type CloudinaryResult = { status: number; json: Record<string, unknown> | null };

async function cloudinaryRequest(args: {
  method: "GET" | "POST" | "DELETE";
  path: string;
  basicAuth?: CloudinaryCreds;
  formBody?: string;
}): Promise<CloudinaryResult> {
  const headers: Record<string, string> = {};
  if (args.basicAuth) {
    headers.Authorization = `Basic ${Buffer.from(
      `${args.basicAuth.apiKey}:${args.basicAuth.apiSecret}`,
    ).toString("base64")}`;
  }
  if (args.formBody) headers["Content-Type"] = "application/x-www-form-urlencoded";
  let res: Response;
  try {
    res = await fetch(`https://api.cloudinary.com${args.path}`, {
      method: args.method,
      headers,
      body: args.formBody,
      redirect: "manual",
    });
  } catch {
    throw new ActionError(CLOUDINARY_DOWN, 502);
  }
  const text = (await res.text()).slice(0, 20_000);
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

/** Llamada firmada a la Upload API (destroy/rename/explicit). */
async function cloudinarySignedCall(
  creds: CloudinaryCreds,
  kind: MediaKind,
  endpoint: "destroy" | "rename" | "explicit",
  params: Record<string, string>,
): Promise<CloudinaryResult> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signApiParams({ ...params, timestamp }, creds.apiSecret);
  const formBody = new URLSearchParams({
    ...params,
    timestamp,
    api_key: creds.apiKey,
    signature,
  }).toString();
  return cloudinaryRequest({
    method: "POST",
    path: `/v1_1/${CLOUDINARY_CLOUD_NAME}/${kind}/${endpoint}`,
    formBody,
  });
}

/**
 * El preset de subida sin firmar de la etapa anterior ya no se usa: si
 * quedara, cualquiera que supiera su nombre podría subir archivos
 * públicos a la carpeta. Cuando la organizadora entra, el servidor lo
 * elimina (una vez por instancia; si ya no existe, Cloudinary da 404 y
 * no pasa nada). También se puede borrar a mano en Cloudinary, en
 * Settings → Upload → Upload presets.
 */
let legacyPresetRemoval: Promise<void> | null = null;
function ensureLegacyPresetRemoved(): Promise<void> {
  if (!legacyPresetRemoval) {
    legacyPresetRemoval = (async () => {
      const creds = cloudinaryCreds();
      if (!creds) return;
      try {
        await cloudinaryRequest({
          method: "DELETE",
          path: `/v1_1/${CLOUDINARY_CLOUD_NAME}/upload_presets/${LEGACY_UNSIGNED_PRESET}`,
          basicAuth: creds,
        });
      } catch {
        // Sin conexión con Cloudinary ahora mismo: se reintenta en la
        // siguiente instancia y el README explica cómo borrarlo a mano.
        legacyPresetRemoval = null;
      }
    })();
  }
  return legacyPresetRemoval;
}

/**
 * URLs para pintar un medio: enlaces firmados que caducan a la hora
 * (private_download_url), generados aquí solo para quien ha entrado con
 * una cuenta autorizada, para la miniatura y para ver la foto o
 * reproducir el vídeo. Sin firma, la URL directa de un activo
 * authenticated responde 401.
 */
function toPhotoOut(row: PhotoRow, creds: CloudinaryCreds | null) {
  let thumbUrl = "";
  let fullUrl = "";
  if (row.cloudinary_public_id && creds) {
    const spec = deliverySpec(row.kind, row.format);
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAtSec = nowSec + DOWNLOAD_URL_TTL_SEC;
    thumbUrl = expiringDownloadUrl({
      apiKey: creds.apiKey,
      apiSecret: creds.apiSecret,
      kind: row.kind,
      publicId: row.cloudinary_public_id,
      format: spec.thumbExtension,
      transformation: spec.thumbTransformation,
      expiresAtSec,
      timestampSec: nowSec,
      deliveryType: row.delivery_type,
      attachment: false,
    });
    fullUrl = expiringDownloadUrl({
      apiKey: creds.apiKey,
      apiSecret: creds.apiSecret,
      kind: row.kind,
      publicId: row.cloudinary_public_id,
      format: spec.fullExtension,
      transformation: spec.fullTransformation,
      expiresAtSec,
      timestampSec: nowSec,
      deliveryType: row.delivery_type,
      attachment: false,
    });
  }
  return {
    id: row.id,
    albumId: row.album_id,
    kind: row.kind,
    inCloudinary: Boolean(row.cloudinary_public_id),
    isPrivate: row.delivery_type === "authenticated",
    durationSec: row.duration_sec,
    width: row.width,
    height: row.height,
    name: row.name,
    caption: row.caption,
    author: row.author,
    favorite: row.favorite,
    sizeBytes: row.size_bytes,
    createdAt: row.created_at,
    thumbUrl,
    fullUrl,
  };
}

/* ------------------------------------------------------------------ */
/* Acciones                                                            */
/* ------------------------------------------------------------------ */

const tokenField = z.string().min(10).max(4096);
const emailField = z.string().trim().toLowerCase().email().max(200);
const passwordField = z.string().min(6).max(128);

const actions = {
  getAuthConfig: {
    schema: z.object({}),
    handler: async () => authConfig(),
  },

  getAccess: {
    schema: z.object({ token: tokenField }),
    handler: async (args: { token: string }) => {
      const user = await requireAuth(args.token);
      const access = await storedAccessControl();
      const organizer = isOrganizer(user, access);
      if (organizer) await ensureLegacyPresetRemoved();
      const allowed = isMember(user, access);
      // Su nombre queda guardado para la lista de mensajes de las demás.
      // Si aún faltan las tablas de mensajes, la galería abre igual y
      // solo Mensajes pedirá ejecutar el SQL.
      if (allowed) {
        try {
          await rememberProfile(user);
        } catch {
          // Sin perfil de mensajes de momento; no bloquea la galería.
        }
      }
      return {
        allowed,
        isOrganizer: organizer,
        organizerConfigured: access.organizerEmail !== null,
        email: user.email,
      };
    },
  },

  getMembers: {
    schema: z.object({ token: tokenField }),
    handler: async (args: { token: string }) => {
      await requireOrganizer(args.token);
      const access = await storedAccessControl();
      return {
        organizerEmail: access.organizerEmail ?? "",
        allowedEmails: access.allowedEmails,
      };
    },
  },

  setAllowedEmails: {
    schema: z.object({
      token: tokenField,
      emails: z.array(emailField).max(100),
    }),
    handler: async (args: { token: string; emails: string[] }) => {
      const user = await requireOrganizer(args.token);
      const allowedEmails = Array.from(new Set(args.emails)).filter(
        (email) => email !== user.email.trim().toLowerCase(),
      );
      await dbRequest("POST", "erasmus_settings", {
        body: { key: ALLOWED_EMAILS_SETTING, value: JSON.stringify(allowedEmails) },
        prefer: "resolution=merge-duplicates,return=minimal",
      });
      return { ok: true as const, allowedEmails };
    },
  },

  signUpload: {
    schema: z.object({
      token: tokenField,
      kind: z.enum(["image", "video"]),
      fileName: z.string().trim().min(1).max(300),
    }),
    handler: async (args: { token: string; kind: MediaKind; fileName: string }) => {
      await requireMember(args.token);
      const creds = requireCloudinaryCreds();
      const needsConversion = needsConversionForUpload(args.kind, args.fileName);
      const spec = deliverySpec(
        args.kind,
        args.kind === "video" ? (needsConversion ? "mov" : "mp4") : needsConversion ? "heic" : "jpg",
      );
      const allowedFormats =
        args.kind === "video"
          ? "mp4,mov,webm,m4v,3gp,mkv,avi"
          : "jpg,jpeg,png,webp,gif,heic,heif,tiff,tif,bmp,avif,svg";
      const timestamp = Math.floor(Date.now() / 1000);
      // Todo lo que el móvil enviará va firmado: tipo authenticated
      // (privado), carpeta, formatos, miniatura eager y nombre público
      // aleatorio imposible de adivinar. Cambiar cualquier parámetro
      // invalida la firma.
      const signature = signApiParams(
        {
          allowed_formats: allowedFormats,
          asset_folder: CLOUDINARY_FOLDER,
          eager: spec.eager,
          overwrite: "false",
          timestamp: String(timestamp),
          type: "authenticated",
          unique_filename: "true",
          use_filename: "false",
        },
        creds.apiSecret,
      );
      return {
        cloudName: CLOUDINARY_CLOUD_NAME,
        apiKey: creds.apiKey,
        timestamp,
        signature,
        assetFolder: CLOUDINARY_FOLDER,
        eager: spec.eager,
        allowedFormats,
      };
    },
  },

  getDownloadUrls: {
    schema: z.object({
      token: tokenField,
      photoIds: z.array(z.number().int()).min(1).max(500),
    }),
    handler: async (args: { token: string; photoIds: number[] }) => {
      await requireMember(args.token);
      const rows = await photosByIds(args.photoIds);
      const byId = new Map(rows.map((row) => [row.id, row]));
      const creds = cloudinaryCreds();
      const nowSec = Math.floor(Date.now() / 1000);
      const expiresAtSec = nowSec + DOWNLOAD_URL_TTL_SEC;
      const downloads: { id: number; name: string; url: string; expiresAt: number | null }[] = [];
      for (const id of args.photoIds) {
        const row = byId.get(id);
        if (!row || !row.cloudinary_public_id) continue;
        if (!creds) throw missingConfigError(["CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"]);
        const spec = deliverySpec(row.kind, row.format);
        downloads.push({
          id: row.id,
          name: row.name,
          url: expiringDownloadUrl({
            apiKey: creds.apiKey,
            apiSecret: creds.apiSecret,
            kind: row.kind,
            publicId: row.cloudinary_public_id,
            format: spec.fullExtension,
            transformation: spec.fullTransformation,
            expiresAtSec,
            timestampSec: nowSec,
            deliveryType: row.delivery_type,
          }),
          expiresAt: expiresAtSec * 1000,
        });
      }
      return { downloads };
    },
  },

  migrateLegacyMedia: {
    schema: z.object({
      token: tokenField,
      limit: z.number().int().min(1).max(25).default(10),
    }),
    handler: async (args: { token: string; limit: number }) => {
      await requireOrganizer(args.token);
      const creds = requireCloudinaryCreds();
      const legacy = await dbSelectAll<PhotoRow>(
        `erasmus_photos?select=${PHOTO_COLUMNS}&delivery_type=eq.upload&cloudinary_public_id=not.is.null&order=id.asc`,
      );
      const batch = legacy.slice(0, args.limit);
      let migrated = 0;
      let failed = 0;
      for (const row of batch) {
        const publicId = row.cloudinary_public_id;
        if (!publicId) continue;
        // Primero se cambia el tipo a authenticated (la URL pública deja
        // de funcionar, con invalidación de la CDN) y después se generan
        // las versiones eager, que en authenticated no se crean al vuelo.
        const rename = await cloudinarySignedCall(creds, row.kind, "rename", {
          from_public_id: publicId,
          invalidate: "true",
          to_public_id: publicId,
          to_type: "authenticated",
          type: "upload",
        });
        const spec = deliverySpec(row.kind, row.format);
        const explicit = await cloudinarySignedCall(creds, row.kind, "explicit", {
          eager: spec.eager,
          public_id: publicId,
          type: "authenticated",
        });
        if (rename.status === 200 || explicit.status === 200) {
          await dbRequest("PATCH", `erasmus_photos?id=eq.${row.id}`, {
            body: {
              delivery_type: "authenticated",
              cloudinary_url: `https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/${row.kind}/authenticated/${publicId}.${spec.fullExtension}`,
            },
            prefer: "return=minimal",
          });
          migrated += 1;
          if (explicit.status !== 200) failed += 1;
        } else {
          failed += 1;
        }
      }
      return { migrated, failed, remaining: legacy.length - migrated };
    },
  },

  signUp: {
    schema: z.object({
      name: z.string().trim().min(1).max(60),
      email: emailField,
      password: passwordField,
    }),
    handler: async (args: { name: string; email: string; password: string }): Promise<SessionOut> => {
      const { status, json } = await sbAuth("POST", "/auth/v1/signup", {
        body: { email: args.email, password: args.password, data: { name: args.name } },
      });
      if (status >= 400 || !json) {
        const raw = sbErrorMessage(json);
        if (/already|registered|exists/i.test(raw)) {
          throw new ActionError(
            "Ya existe una cuenta con ese correo. Entra con tu contraseña, o revisa tu correo si aún no la has confirmado.",
          );
        }
        throw new ActionError(raw || "No se pudo crear la cuenta. Inténtalo de nuevo.");
      }
      // Con confirmación por correo activada, Supabase devuelve la usuaria
      // sin sesión; y si el correo ya existía, devuelve una usuaria falsa
      // sin identidades, para no filtrar qué correos están registrados.
      const identities = json.identities;
      if (Array.isArray(identities) && identities.length === 0) {
        throw new ActionError(
          "Ya existe una cuenta con ese correo. Entra con tu contraseña, o revisa tu correo si aún no la has confirmado.",
        );
      }
      const session = sessionFromSb(json);
      if (session) return session;
      return { ...emptySession, email: args.email, name: args.name };
    },
  },

  signIn: {
    schema: z.object({ email: emailField, password: passwordField }),
    handler: async (args: { email: string; password: string }): Promise<SessionOut> => {
      const { status, json } = await sbAuth("POST", "/auth/v1/token?grant_type=password", {
        body: { email: args.email, password: args.password },
      });
      const session = sessionFromSb(json);
      if (status === 200 && session) return session;
      const raw = sbErrorMessage(json);
      if (/not confirmed/i.test(raw)) {
        throw new ActionError(
          "Todavía no has confirmado tu correo. Revisa tu bandeja, pulsa el enlace de Supabase y después entra aquí.",
        );
      }
      if (/invalid login/i.test(raw)) {
        throw new ActionError("Correo o contraseña incorrectos. Revísalos y prueba otra vez.");
      }
      throw new ActionError(raw || "No se pudo entrar. Inténtalo de nuevo.");
    },
  },

  requestPasswordReset: {
    schema: z.object({ email: emailField }),
    handler: async (args: { email: string }) => {
      const { status, json } = await sbAuth("POST", "/auth/v1/recover", {
        body: { email: args.email },
      });
      if (status >= 400) {
        const raw = sbErrorMessage(json);
        if (status === 429 || /rate|security purposes|too many/i.test(raw)) {
          throw new ActionError(
            "Se han pedido demasiados correos seguidos. Espera un minuto y prueba otra vez.",
            429,
          );
        }
        throw new ActionError(
          "No se pudo enviar el correo de restablecimiento. Inténtalo de nuevo en un momento.",
        );
      }
      // Supabase responde igual exista o no la cuenta, para no filtrar
      // qué correos están registrados; la app hace lo mismo.
      return { ok: true as const };
    },
  },

  refreshSession: {
    schema: z.object({ refreshToken: z.string().min(10).max(4096) }),
    handler: async (args: { refreshToken: string }): Promise<SessionOut> => {
      const { status, json } = await sbAuth("POST", "/auth/v1/token?grant_type=refresh_token", {
        body: { refresh_token: args.refreshToken },
      });
      const session = sessionFromSb(json);
      if (status === 200 && session) return session;
      throw new ActionError(AUTH_ERROR, 401);
    },
  },

  signOut: {
    schema: z.object({ token: tokenField }),
    handler: async (args: { token: string }) => {
      // El cierre local no depende de que Supabase responda.
      try {
        await sbAuth("POST", "/auth/v1/logout", { bearer: args.token });
      } catch {
        // Se cierra igual en este dispositivo.
      }
      return { ok: true as const };
    },
  },

  getMe: {
    schema: z.object({ token: tokenField }),
    handler: async (args: { token: string }) => {
      const user = await requireAuth(args.token);
      return { userId: user.id, email: user.email, name: user.name };
    },
  },

  updateAccount: {
    schema: z.object({
      token: tokenField,
      name: z.string().trim().min(1).max(60).optional(),
      newPassword: passwordField.optional(),
    }),
    handler: async (args: { token: string; name?: string; newPassword?: string }) => {
      const body: Record<string, unknown> = {};
      if (args.name !== undefined) body.data = { name: args.name };
      if (args.newPassword !== undefined) body.password = args.newPassword;
      if (Object.keys(body).length === 0) {
        const user = await requireAuth(args.token);
        return { ok: true as const, name: user.name };
      }
      const { status, json } = await sbAuth("PUT", "/auth/v1/user", {
        bearer: args.token,
        body,
      });
      if (status === 401 || status === 403) throw new ActionError(AUTH_ERROR, 401);
      if (status >= 400 || !json) {
        throw new ActionError(sbErrorMessage(json) || "No se pudo guardar el cambio.");
      }
      const metadata = json.user_metadata;
      const metaName =
        metadata && typeof metadata === "object"
          ? (metadata as Record<string, unknown>).name
          : undefined;
      return {
        ok: true as const,
        name: typeof metaName === "string" ? metaName : (args.name ?? ""),
      };
    },
  },

  getGallery: {
    schema: z.object({ token: tokenField }),
    handler: async (args: { token: string }) => {
      await requireMember(args.token);
      const albumRows = await dbSelectAll<AlbumRow>(
        "erasmus_albums?select=id,name,created_at&order=name.asc,id.asc",
      );
      const photoRows = await dbSelectAll<{
        album_id: number | null;
        kind: MediaKind;
        delivery_type: "upload" | "authenticated";
        cloudinary_public_id: string | null;
      }>(
        "erasmus_photos?select=album_id,kind,delivery_type,cloudinary_public_id&order=id.asc",
      );
      const counts = new Map<number, number>();
      let unfiled = 0;
      let totalVideos = 0;
      let legacyPublicCount = 0;
      for (const row of photoRows) {
        if (row.kind === "video") totalVideos += 1;
        if (row.cloudinary_public_id && row.delivery_type === "upload") {
          legacyPublicCount += 1;
        }
        if (row.album_id == null) unfiled += 1;
        else counts.set(row.album_id, (counts.get(row.album_id) ?? 0) + 1);
      }
      return {
        albums: albumRows.map((album) => ({
          id: album.id,
          name: album.name,
          count: counts.get(album.id) ?? 0,
          createdAt: album.created_at,
        })),
        totalPhotos: photoRows.length - totalVideos,
        totalVideos,
        unfiledCount: unfiled,
        legacyPublicCount,
      };
    },
  },

  listPhotos: {
    schema: z.object({
      token: tokenField,
      album: z.union([z.literal("all"), z.literal("unfiled"), z.number().int()]).default("all"),
      favoritesOnly: z.boolean().default(false),
      query: z.string().max(120).default(""),
      sort: z.enum(["newest", "oldest", "name"]).default("newest"),
    }),
    handler: async (args: {
      token: string;
      album: "all" | "unfiled" | number;
      favoritesOnly: boolean;
      query: string;
      sort: "newest" | "oldest" | "name";
    }) => {
      await requireMember(args.token);
      const order =
        args.sort === "oldest"
          ? "created_at.asc,id.asc"
          : args.sort === "name"
            ? "name.asc,id.asc"
            : "created_at.desc,id.desc";
      // Hasta 10.000: la galería del grupo puede llegar a ese tamaño y la
      // rejilla del cliente las pinta por tandas.
      let rows = (
        await dbSelectAll<PhotoRow>(
          `erasmus_photos?select=${PHOTO_COLUMNS}&order=${order}`,
        )
      ).slice(0, 10_000);
      if (args.album === "unfiled") rows = rows.filter((row) => row.album_id == null);
      else if (typeof args.album === "number") {
        const albumId = args.album;
        rows = rows.filter((row) => row.album_id === albumId);
      }
      if (args.favoritesOnly) rows = rows.filter((row) => row.favorite);
      const query = args.query.trim().toLowerCase();
      if (query) {
        rows = rows.filter(
          (row) =>
            row.name.toLowerCase().includes(query) ||
            row.caption.toLowerCase().includes(query) ||
            row.author.toLowerCase().includes(query),
        );
      }
      const creds = cloudinaryCreds();
      return { photos: rows.map((row) => toPhotoOut(row, creds)) };
    },
  },

  registerMedia: {
    schema: z.object({
      token: tokenField,
      albumId: z.number().int().nullable().default(null),
      name: z.string().trim().min(1).max(200),
      author: z.string().trim().max(60).default(""),
      kind: z.enum(["image", "video"]),
      publicId: z.string().trim().min(1).max(300),
      secureUrl: z.string().trim().min(1).max(1000),
      format: z.string().trim().max(20).default(""),
      sizeBytes: z.number().int().min(0).max(110 * 1024 * 1024),
      width: z.number().int().min(0).max(100_000).nullable().default(null),
      height: z.number().int().min(0).max(100_000).nullable().default(null),
      durationSec: z.number().min(0).max(86_400).nullable().default(null),
      version: z.number().int().min(0).nullable().default(null),
    }),
    handler: async (args: {
      token: string;
      albumId: number | null;
      name: string;
      author: string;
      kind: MediaKind;
      publicId: string;
      secureUrl: string;
      format: string;
      sizeBytes: number;
      width: number | null;
      height: number | null;
      durationSec: number | null;
      version: number | null;
    }) => {
      await requireMember(args.token);
      requireCloudinaryCreds();
      // Solo se aceptan activos privados (authenticated) de la nube del
      // grupo y del tipo declarado: nada de URLs públicas.
      const expectedPrefix = `https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/${args.kind}/authenticated/`;
      if (
        !args.secureUrl.startsWith(expectedPrefix) ||
        !args.secureUrl.includes(args.publicId) ||
        !/^[A-Za-z0-9][A-Za-z0-9_\-/]*$/.test(args.publicId) ||
        args.publicId.includes("..")
      ) {
        throw new ActionError(
          "Esa subida no es un archivo privado del Cloudinary del grupo y no se ha guardado.",
        );
      }
      if (args.albumId != null && !(await albumExists(args.albumId))) {
        throw new ActionError("Ese álbum ya no existe. Elige otro destino.");
      }
      try {
        const inserted = asRows<{ id: number }>(
          await dbRequest("POST", "erasmus_photos?select=id", {
            body: {
              album_id: args.albumId,
              kind: args.kind,
              cloudinary_public_id: args.publicId,
              cloudinary_url: args.secureUrl,
              delivery_type: "authenticated",
              cloudinary_version: args.version,
              format: args.format.toLowerCase(),
              width: args.width,
              height: args.height,
              duration_sec: args.kind === "video" ? args.durationSec : null,
              name: args.name,
              author: args.author,
              size_bytes: args.sizeBytes,
            },
            prefer: "return=representation",
          }),
        );
        const row = inserted[0];
        if (!row) throw new ActionError("No se pudo guardar en la galería. Inténtalo de nuevo.");
        return { id: row.id };
      } catch (error) {
        // Si el mismo archivo ya estaba registrado (reintento de red), se
        // devuelve su id en vez de duplicarlo en la galería.
        if (error instanceof DbError && error.status === 409) {
          const existing = asRows<{ id: number }>(
            await dbRequest(
              "GET",
              `erasmus_photos?select=id&cloudinary_public_id=eq.${encodeURIComponent(args.publicId)}&limit=1`,
            ),
          );
          const row = existing[0];
          if (row) return { id: row.id };
        }
        throw error;
      }
    },
  },

  createAlbum: {
    schema: z.object({
      token: tokenField,
      name: z.string().trim().min(1).max(80),
    }),
    handler: async (args: { token: string; name: string }) => {
      await requireMember(args.token);
      const inserted = asRows<{ id: number }>(
        await dbRequest("POST", "erasmus_albums?select=id", {
          body: { name: args.name },
          prefer: "return=representation",
        }),
      );
      const row = inserted[0];
      if (!row) throw new ActionError("No se pudo crear el álbum.");
      return { id: row.id };
    },
  },

  renameAlbum: {
    schema: z.object({
      token: tokenField,
      albumId: z.number().int(),
      name: z.string().trim().min(1).max(80),
    }),
    handler: async (args: { token: string; albumId: number; name: string }) => {
      await requireMember(args.token);
      await dbRequest("PATCH", `erasmus_albums?id=eq.${args.albumId}`, {
        body: { name: args.name },
        prefer: "return=minimal",
      });
      return { ok: true as const };
    },
  },

  deleteAlbum: {
    schema: z.object({ token: tokenField, albumId: z.number().int() }),
    handler: async (args: { token: string; albumId: number }) => {
      await requireMember(args.token);
      // Las fotos y vídeos se conservan: pasan a la bandeja sin álbum.
      await dbRequest("PATCH", `erasmus_photos?album_id=eq.${args.albumId}`, {
        body: { album_id: null },
        prefer: "return=minimal",
      });
      await dbRequest("DELETE", `erasmus_albums?id=eq.${args.albumId}`, {
        prefer: "return=minimal",
      });
      return { ok: true as const };
    },
  },

  updatePhoto: {
    schema: z.object({
      token: tokenField,
      photoId: z.number().int(),
      caption: z.string().trim().max(300).optional(),
      author: z.string().trim().max(60).optional(),
      favorite: z.boolean().optional(),
      albumId: z.number().int().nullable().optional(),
    }),
    handler: async (args: {
      token: string;
      photoId: number;
      caption?: string;
      author?: string;
      favorite?: boolean;
      albumId?: number | null;
    }) => {
      await requireMember(args.token);
      const patch: Record<string, unknown> = {};
      if (args.caption !== undefined) patch.caption = args.caption;
      if (args.author !== undefined) patch.author = args.author;
      if (args.favorite !== undefined) patch.favorite = args.favorite;
      if (args.albumId !== undefined) {
        if (args.albumId != null && !(await albumExists(args.albumId))) {
          throw new ActionError("Ese álbum ya no existe. Elige otro destino.");
        }
        patch.album_id = args.albumId;
      }
      if (Object.keys(patch).length > 0) {
        await dbRequest("PATCH", `erasmus_photos?id=eq.${args.photoId}`, {
          body: patch,
          prefer: "return=minimal",
        });
      }
      return { ok: true as const };
    },
  },

  movePhotos: {
    schema: z.object({
      token: tokenField,
      photoIds: z.array(z.number().int()).min(1).max(500),
      albumId: z.number().int().nullable(),
    }),
    handler: async (args: { token: string; photoIds: number[]; albumId: number | null }) => {
      await requireMember(args.token);
      if (args.albumId != null && !(await albumExists(args.albumId))) {
        throw new ActionError("Ese álbum ya no existe. Elige otro destino.");
      }
      await dbRequest("PATCH", `erasmus_photos?id=in.(${args.photoIds.join(",")})`, {
        body: { album_id: args.albumId },
        prefer: "return=minimal",
      });
      return { ok: true as const };
    },
  },

  deletePhotos: {
    schema: z.object({
      token: tokenField,
      photoIds: z.array(z.number().int()).min(1).max(500),
    }),
    handler: async (args: { token: string; photoIds: number[] }) => {
      await requireMember(args.token);
      const rows = await photosByIds(args.photoIds);
      // Primero se destruyen los archivos en Cloudinary (con la clave
      // secreta del servidor e invalidando la CDN, para que ni una URL
      // firmada antigua siga funcionando). Si algo falla, no se toca la
      // galería y se puede reintentar: destruir lo ya destruido responde
      // «not found» y se acepta.
      const cloudinaryRows = rows.filter((row) => row.cloudinary_public_id);
      if (cloudinaryRows.length > 0) {
        const creds = requireCloudinaryCreds();
        let failures = 0;
        for (let i = 0; i < cloudinaryRows.length; i += 5) {
          const chunk = cloudinaryRows.slice(i, i + 5);
          const results = await Promise.all(
            chunk.map((row) =>
              cloudinarySignedCall(creds, row.kind, "destroy", {
                invalidate: "true",
                public_id: row.cloudinary_public_id ?? "",
                type: row.delivery_type,
              }),
            ),
          );
          for (const result of results) {
            const outcome = result.json?.result;
            if (result.status !== 200 || (outcome !== "ok" && outcome !== "not found")) {
              failures += 1;
            }
          }
        }
        if (failures > 0) {
          throw new ActionError(
            `Cloudinary no dejó borrar ${failures} ${failures === 1 ? "archivo" : "archivos"}. No se ha quitado nada de la galería; inténtalo de nuevo en un momento.`,
            502,
          );
        }
      }
      await dbRequest("DELETE", `erasmus_photos?id=in.(${args.photoIds.join(",")})`, {
        prefer: "return=minimal",
      });
      return { ok: true as const };
    },
  },
  getMessagesHome: {
    schema: z.object({ token: tokenField }),
    handler: async (args: { token: string }) => {
      const { user, access } = await requireMemberWithAccess(args.token);
      await rememberProfile(user);
      const meEmail = normalizeEmail(user.email);
      const [names, readRows, groupRows, sentRows, receivedRows] =
        await Promise.all([
          profileNames(),
          dbSelectAll<{
            conversation_key: string;
            last_read_message_id: number;
          }>(
            `erasmus_conversation_reads?select=conversation_key,last_read_message_id&user_email=eq.${encodeURIComponent(meEmail)}`,
          ),
          // Solo mensajes que ella puede ver: el grupo entero y los
          // privados en los que es emisora o receptora. Ningún privado
          // entre otras dos compañeras sale de aquí.
          dbSelectAll<MessageRow>(
            `erasmus_messages?select=${MESSAGE_COLUMNS}&scope=eq.group&order=id.desc`,
          ),
          dbSelectAll<MessageRow>(
            `erasmus_messages?select=${MESSAGE_COLUMNS}&scope=eq.private&sender_email=eq.${encodeURIComponent(meEmail)}&order=id.desc`,
          ),
          dbSelectAll<MessageRow>(
            `erasmus_messages?select=${MESSAGE_COLUMNS}&scope=eq.private&recipient_email=eq.${encodeURIComponent(meEmail)}&order=id.desc`,
          ),
        ]);
      const relevant = [...groupRows, ...sentRows, ...receivedRows]
        .sort((a, b) => b.id - a.id)
        .slice(0, 10000);
      const readUpTo = new Map(
        readRows.map((row) => [row.conversation_key, row.last_read_message_id]),
      );
      let groupLast: MessageRow | null = null;
      let groupUnread = 0;
      const lastByPeer = new Map<string, MessageRow>();
      const unreadByPeer = new Map<string, number>();
      for (const row of relevant) {
        const sender = normalizeEmail(row.sender_email);
        if (row.scope === "group") {
          if (!groupLast) groupLast = row;
          if (
            sender !== meEmail &&
            row.id > (readUpTo.get(GROUP_CONVERSATION_KEY) ?? 0)
          ) {
            groupUnread += 1;
          }
        } else {
          const peer =
            sender === meEmail
              ? normalizeEmail(row.recipient_email ?? "")
              : sender;
          if (!peer || peer === meEmail) continue;
          if (!lastByPeer.has(peer)) lastByPeer.set(peer, row);
          if (sender === peer && row.id > (readUpTo.get(peer) ?? 0)) {
            unreadByPeer.set(peer, (unreadByPeer.get(peer) ?? 0) + 1);
          }
        }
      }
      const organizerEmail = access.organizerEmail
        ? normalizeEmail(access.organizerEmail)
        : null;
      const contacts = authorizedEmails(access)
        .filter((email) => email !== meEmail)
        .map((email) => {
          const last = lastByPeer.get(email) ?? null;
          return {
            email,
            name: names.get(email)?.trim() || fallbackName(email),
            isOrganizer: email === organizerEmail,
            hasAccount: names.has(email),
            lastMessage: last ? toMessageOut(last, meEmail, names) : null,
            unreadCount: unreadByPeer.get(email) ?? 0,
          };
        })
        .sort((a, b) => {
          const aId = a.lastMessage?.id ?? 0;
          const bId = b.lastMessage?.id ?? 0;
          if (aId !== bId) return bId - aId;
          return a.name.localeCompare(b.name, "es");
        });
      return {
        me: {
          email: meEmail,
          name: user.name.trim() || fallbackName(meEmail),
          isOrganizer: isOrganizer(user, access),
        },
        group: {
          lastMessage: groupLast ? toMessageOut(groupLast, meEmail, names) : null,
          unreadCount: groupUnread,
        },
        contacts,
        totalUnread:
          groupUnread +
          contacts.reduce((sum, contact) => sum + contact.unreadCount, 0),
      };
    },
  },

  listMessages: {
    schema: z.object({
      token: tokenField,
      peerEmail: emailField.nullable().default(null),
      beforeId: z.number().int().min(1).nullable().default(null),
      limit: z.number().int().min(1).max(1000).default(100),
    }),
    handler: async (args: {
      token: string;
      peerEmail: string | null;
      beforeId: number | null;
      limit: number;
    }) => {
      const { user, access } = await requireMemberWithAccess(args.token);
      const meEmail = normalizeEmail(user.email);
      const peer = requirePeer(access, meEmail, args.peerEmail);
      const [names, rows] = await Promise.all([
        profileNames(),
        conversationMessages(meEmail, peer, args.beforeId, args.limit + 1),
      ]);
      const hasMore = rows.length > args.limit;
      const page = rows.slice(0, args.limit).reverse();
      return {
        messages: page.map((row) => toMessageOut(row, meEmail, names)),
        hasMore,
      };
    },
  },

  sendMessage: {
    schema: z.object({
      token: tokenField,
      peerEmail: emailField.nullable().default(null),
      body: z.string().trim().min(1).max(2000),
    }),
    handler: async (args: {
      token: string;
      peerEmail: string | null;
      body: string;
    }) => {
      const { user, access } = await requireMemberWithAccess(args.token);
      await rememberProfile(user);
      const meEmail = normalizeEmail(user.email);
      const peer = requirePeer(access, meEmail, args.peerEmail);
      const rows = asRows<MessageRow>(
        await dbRequest("POST", "erasmus_messages", {
          body: {
            scope: peer === null ? "group" : "private",
            sender_user_id: user.id,
            sender_email: meEmail,
            sender_name: user.name.trim(),
            recipient_email: peer,
            body: args.body,
          },
          prefer: "return=representation",
        }),
      );
      const inserted = rows[0];
      if (!inserted) {
        throw new ActionError("No se pudo enviar el mensaje. Inténtalo de nuevo.");
      }
      const names = await profileNames();
      return { message: toMessageOut(inserted, meEmail, names) };
    },
  },

  markConversationRead: {
    schema: z.object({
      token: tokenField,
      peerEmail: emailField.nullable().default(null),
      upToMessageId: z.number().int().min(0),
    }),
    handler: async (args: {
      token: string;
      peerEmail: string | null;
      upToMessageId: number;
    }) => {
      const { user, access } = await requireMemberWithAccess(args.token);
      const meEmail = normalizeEmail(user.email);
      const peer = requirePeer(access, meEmail, args.peerEmail);
      if (args.upToMessageId > 0) {
        // Solo se marca hasta un mensaje que de verdad está en esta
        // conversación y que ella puede ver.
        const rows = asRows<MessageRow>(
          await dbRequest(
            "GET",
            `erasmus_messages?select=${MESSAGE_COLUMNS}&id=eq.${args.upToMessageId}&limit=1`,
          ),
        );
        const row = rows[0];
        const inConversation =
          row !== undefined &&
          (peer === null
            ? row.scope === "group"
            : row.scope === "private" &&
              ((normalizeEmail(row.sender_email) === meEmail &&
                normalizeEmail(row.recipient_email ?? "") === peer) ||
                (normalizeEmail(row.sender_email) === peer &&
                  normalizeEmail(row.recipient_email ?? "") === meEmail)));
        if (inConversation) {
          await markRead(
            meEmail,
            peer ?? GROUP_CONVERSATION_KEY,
            args.upToMessageId,
          );
        }
      }
      return { ok: true as const };
    },
  },

  deleteMessage: {
    schema: z.object({
      token: tokenField,
      messageId: z.number().int(),
    }),
    handler: async (args: { token: string; messageId: number }) => {
      const { user } = await requireMemberWithAccess(args.token);
      const meEmail = normalizeEmail(user.email);
      const rows = asRows<MessageRow>(
        await dbRequest(
          "GET",
          `erasmus_messages?select=${MESSAGE_COLUMNS}&id=eq.${args.messageId}&limit=1`,
        ),
      );
      const row = rows[0];
      if (!row) return { ok: true as const };
      if (normalizeEmail(row.sender_email) !== meEmail) {
        throw new ActionError("Solo puedes borrar tus propios mensajes.", 403);
      }
      await dbRequest("DELETE", `erasmus_messages?id=eq.${args.messageId}`, {
        prefer: "return=minimal",
      });
      return { ok: true as const };
    },
  },

} as const;

export type ActionName = keyof typeof actions;

/** Ejecuta una acción por nombre validando sus argumentos. */
export async function runAction(name: string, rawArgs: unknown): Promise<unknown> {
  const action = (actions as Record<string, (typeof actions)[ActionName] | undefined>)[name];
  if (!action) throw new ActionError("Acción no encontrada.", 404);
  const parsed = action.schema.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    throw new ActionError("Revisa los datos e inténtalo de nuevo.", 400);
  }
  return action.handler(parsed.data as never);
}
