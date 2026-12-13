// Cliente de la API de la app: cada método hace POST a /api/actions
// (función serverless de Vercel) con { action, args }. El servidor
// comprueba la sesión de Supabase en cada llamada y devuelve el error
// ya redactado en español cuando algo falla.

export type AuthConfig = {
  configured: boolean;
  cloudinaryConfigured: boolean;
  organizerConfigured: boolean;
  /** Variables de entorno obligatorias que faltan en Vercel (solo nombres). */
  missing: string[];
};

export type SessionResult = {
  needsConfirmation: boolean;
  accessToken: string | null;
  refreshToken: string | null;
  expiresAt: number | null;
  userId: string | null;
  email: string | null;
  name: string | null;
};

export type Album = {
  id: number;
  name: string;
  count: number;
  createdAt: string;
};

export type GalleryResult = {
  albums: Album[];
  totalPhotos: number;
  totalVideos: number;
  unfiledCount: number;
  legacyPublicCount: number;
};

export type Photo = {
  id: number;
  albumId: number | null;
  kind: "image" | "video";
  inCloudinary: boolean;
  isPrivate: boolean;
  durationSec: number | null;
  width: number | null;
  height: number | null;
  name: string;
  caption: string;
  author: string;
  favorite: boolean;
  sizeBytes: number;
  createdAt: string;
  thumbUrl: string;
  fullUrl: string;
};

export type UploadSignature = {
  cloudName: string;
  apiKey: string;
  timestamp: number;
  signature: string;
  assetFolder: string;
  eager: string;
  allowedFormats: string;
};

export type ChatMessage = {
  id: number;
  scope: "group" | "private";
  senderEmail: string;
  senderName: string;
  recipientEmail: string | null;
  body: string;
  createdAt: string;
  mine: boolean;
};

export type MessagesHomeResult = {
  me: { email: string; name: string; isOrganizer: boolean };
  group: { lastMessage: ChatMessage | null; unreadCount: number };
  contacts: {
    email: string;
    name: string;
    isOrganizer: boolean;
    hasAccount: boolean;
    lastMessage: ChatMessage | null;
    unreadCount: number;
  }[];
  totalUnread: number;
};

async function call<T>(action: string, args: Record<string, unknown>): Promise<T> {
  let res: Response;
  try {
    res = await fetch("/api/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, args }),
    });
  } catch {
    throw new Error("No hay conexión con la galería. Revisa tu conexión e inténtalo de nuevo.");
  }
  let data: unknown = null;
  try {
    data = (await res.json()) as unknown;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const message =
      data && typeof data === "object" && "error" in data
        ? (data as { error?: unknown }).error
        : null;
    throw new Error(
      typeof message === "string" && message
        ? message
        : "Algo ha fallado. Inténtalo de nuevo en un momento.",
    );
  }
  return data as T;
}

export const api = {
  getAuthConfig: (args: Record<string, never>) => call<AuthConfig>("getAuthConfig", args),

  getAccess: (args: { token: string }) =>
    call<{
      allowed: boolean;
      isOrganizer: boolean;
      organizerConfigured: boolean;
      email: string;
    }>("getAccess", args),

  getMembers: (args: { token: string }) =>
    call<{ organizerEmail: string; allowedEmails: string[] }>("getMembers", args),

  setAllowedEmails: (args: { token: string; emails: string[] }) =>
    call<{ ok: true; allowedEmails: string[] }>("setAllowedEmails", args),

  signUpload: (args: { token: string; kind: "image" | "video"; fileName: string }) =>
    call<UploadSignature>("signUpload", args),

  getDownloadUrls: (args: { token: string; photoIds: number[] }) =>
    call<{
      downloads: { id: number; name: string; url: string; expiresAt: number | null }[];
    }>("getDownloadUrls", args),

  migrateLegacyMedia: (args: { token: string; limit: number }) =>
    call<{ migrated: number; failed: number; remaining: number }>(
      "migrateLegacyMedia",
      args,
    ),

  signUp: (args: { name: string; email: string; password: string }) =>
    call<SessionResult>("signUp", args),

  signIn: (args: { email: string; password: string }) =>
    call<SessionResult>("signIn", args),

  requestPasswordReset: (args: { email: string }) =>
    call<{ ok: true }>("requestPasswordReset", args),

  refreshSession: (args: { refreshToken: string }) =>
    call<SessionResult>("refreshSession", args),

  signOut: (args: { token: string }) => call<{ ok: true }>("signOut", args),

  getMe: (args: { token: string }) =>
    call<{ userId: string; email: string; name: string }>("getMe", args),

  updateAccount: (args: { token: string; name?: string; newPassword?: string }) =>
    call<{ ok: true; name: string }>("updateAccount", args),

  getGallery: (args: { token: string }) => call<GalleryResult>("getGallery", args),

  listPhotos: (args: {
    token: string;
    album: "all" | "unfiled" | number;
    favoritesOnly: boolean;
    query: string;
    sort: "newest" | "oldest" | "name";
  }) => call<{ photos: Photo[] }>("listPhotos", args),

  registerMedia: (args: {
    token: string;
    albumId: number | null;
    name: string;
    author: string;
    kind: "image" | "video";
    publicId: string;
    secureUrl: string;
    format: string;
    sizeBytes: number;
    width: number | null;
    height: number | null;
    durationSec: number | null;
    version: number | null;
  }) => call<{ id: number }>("registerMedia", args),

  createAlbum: (args: { token: string; name: string }) =>
    call<{ id: number }>("createAlbum", args),

  renameAlbum: (args: { token: string; albumId: number; name: string }) =>
    call<{ ok: true }>("renameAlbum", args),

  deleteAlbum: (args: { token: string; albumId: number }) =>
    call<{ ok: true }>("deleteAlbum", args),

  updatePhoto: (args: {
    token: string;
    photoId: number;
    caption?: string;
    author?: string;
    favorite?: boolean;
    albumId?: number | null;
  }) => call<{ ok: true }>("updatePhoto", args),

  movePhotos: (args: { token: string; photoIds: number[]; albumId: number | null }) =>
    call<{ ok: true }>("movePhotos", args),

  deletePhotos: (args: { token: string; photoIds: number[] }) =>
    call<{ ok: true }>("deletePhotos", args),

  getMessagesHome: (args: { token: string }) =>
    call<MessagesHomeResult>("getMessagesHome", args),

  listMessages: (args: {
    token: string;
    peerEmail: string | null;
    beforeId?: number | null;
    limit: number;
  }) =>
    call<{ messages: ChatMessage[]; hasMore: boolean }>("listMessages", args),

  sendMessage: (args: { token: string; peerEmail: string | null; body: string }) =>
    call<{ message: ChatMessage }>("sendMessage", args),

  markConversationRead: (args: {
    token: string;
    peerEmail: string | null;
    upToMessageId: number;
  }) => call<{ ok: true }>("markConversationRead", args),

  deleteMessage: (args: { token: string; messageId: number }) =>
    call<{ ok: true }>("deleteMessage", args),
};

/** Tipo de la respuesta de un método de la API: ApiResponse<typeof api, "listPhotos">. */
export type ApiResponse<TApi, TName extends keyof TApi> =
  TApi[TName] extends (...args: never[]) => Promise<infer TResult> ? TResult : never;
