// ITALIA 2026 🇮🇹 — galería privada de fotos del grupo.
//
// Versión standalone para Vercel. Flujo: una pantalla de acceso pide la
// cuenta personal de cada compañera (correo y contraseña de Supabase;
// quien no tiene cuenta se la crea ahí). Las claves de Supabase y de
// Cloudinary viven solo en las variables de entorno del servidor en
// Vercel, nunca en el código ni en el móvil; si falta alguna, la app
// muestra qué variable falta. Dentro: muro de fotos y vídeos cortos
// guardados en Cloudinary como archivos authenticated (privados, sin URL
// pública: el servidor firma cada subida y cada URL de visualización solo
// tras comprobar la sesión y que el correo está autorizado, y caducan a la hora), álbumes
// del grupo, subida en lote con compresión de las fotos en el propio móvil
// (máximo 2048 px, JPEG de alta calidad y miniatura de 480 px generada al
// subir, para que se vean nítidas ocupando poco), búsqueda, favoritas,
// selección múltiple para mover/descargar/borrar y visor a pantalla
// completa. Y mensajes: chat del grupo para todas las autorizadas y
// privados uno a uno que solo ven la que envía y la que recibe, con
// aviso de no leídos. Todo el texto de la interfaz está en español.

import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode, type TouchEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";

/* Límites de cada campo, los mismos que valida el servidor
   (server/actions.ts), para que el navegador avise antes de enviar. */
const FIELDS = {
  signUp: {
    name: { maxLength: 60, required: true },
    email: { maxLength: 200, required: true },
    password: { minLength: 6, maxLength: 128, required: true },
  },
  signIn: {
    email: { maxLength: 200, required: true },
    password: { minLength: 6, maxLength: 128, required: true },
  },
  requestPasswordReset: { email: { maxLength: 200, required: true } },
  listPhotos: { query: { maxLength: 120 } },
  createAlbum: { name: { maxLength: 80, required: true } },
  renameAlbum: { name: { maxLength: 80, required: true } },
  updateAccount: {
    name: { maxLength: 60 },
    newPassword: { minLength: 6, maxLength: 128 },
  },
  updatePhoto: {
    caption: { maxLength: 300 },
    author: { maxLength: 60 },
  },
  sendMessage: {
    body: { maxLength: 2000, required: true },
  },
} as const;

/** Franja superior del área segura (notch) con el color de fondo. */
function SafeAreaTopScrim({ backgroundColor }: { backgroundColor: string }) {
  return (
    <div
      aria-hidden="true"
      style={{ backgroundColor }}
      className="pointer-events-none fixed inset-x-0 top-0 z-40 h-[env(safe-area-inset-top)]"
    />
  );
}

/* Compresión al subir: se busca que quepan unas 10.000 fotos sin perder
 * nitidez. La foto guardada conserva hasta 2048 px en su lado largo (más
 * que la pantalla de cualquier móvil y de sobra para verla a pantalla
 * completa) en JPEG de alta calidad; la miniatura de la galería es de
 * 480 px. Una foto de móvil de 3-4 MB queda así en unos 300-600 KB. */
const MAX_PHOTO_SIDE = 2048;
const LARGE_BATCH_COUNT = 300;
const LARGE_BATCH_VIDEOS = 60;
const LARGE_BATCH_BYTES = 1200 * 1024 * 1024;
const UPLOAD_CONCURRENCY = 3;
const VIDEO_UPLOAD_CONCURRENCY = 2;
const GRID_PAGE_SIZE = 300;

/* Cloudinary privado del grupo: las fotos y los vídeos se suben directos
 * desde el móvil como archivos authenticated (privados), con una firma
 * que emite el servidor de la app tras comprobar la sesión. La clave
 * secreta nunca llega al móvil. Límites del plan gratuito: 10 MB por foto
 * y 100 MB por vídeo. */
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

type MediaKind = "image" | "video";

type ActiveUpload = { name: string; kind: MediaKind; percent: number };

type UploadProgress = {
  done: number;
  total: number;
  failed: number;
  uploaded: number;
  photosUploaded: number;
  videosUploaded: number;
  originalBytes: number;
  storedBytes: number;
  batchOriginalBytes: number;
  active: ActiveUpload[];
};

type UploadSummary = {
  uploaded: number;
  photosUploaded: number;
  videosUploaded: number;
  failed: number;
  failedReasons: string[];
  originalBytes: number;
  storedBytes: number;
};

const SESSION_STORAGE_KEY = "erasmus-italia-26-session";
const LEGACY_CODE_STORAGE_KEY = "erasmus-italia-26-code";
const LEGACY_NAME_STORAGE_KEY = "erasmus-italia-26-name";

type GalleryData = ApiResponse<typeof api, "getGallery">;
type Album = GalleryData["albums"][number];
type Photo = ApiResponse<typeof api, "listPhotos">["photos"][number];
type AlbumFilter = "all" | "unfiled" | number;
type SortMode = "newest" | "oldest" | "name";
type ChatMessage = ApiResponse<typeof api, "listMessages">["messages"][number];

type SessionData = ApiResponse<typeof api, "signIn">;
type Session = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  userId: string;
  email: string;
  name: string;
};

function toSession(data: SessionData): Session | null {
  if (data.needsConfirmation || !data.accessToken || !data.refreshToken || !data.expiresAt) {
    return null;
  }
  return {
    accessToken: data.accessToken,
    refreshToken: data.refreshToken,
    expiresAt: data.expiresAt,
    userId: data.userId ?? "",
    email: data.email ?? "",
    name: data.name ?? "",
  };
}

function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Session>;
    if (
      typeof parsed.accessToken === "string" &&
      typeof parsed.refreshToken === "string" &&
      typeof parsed.expiresAt === "number"
    ) {
      return {
        accessToken: parsed.accessToken,
        refreshToken: parsed.refreshToken,
        expiresAt: parsed.expiresAt,
        userId: typeof parsed.userId === "string" ? parsed.userId : "",
        email: typeof parsed.email === "string" ? parsed.email : "",
        name: typeof parsed.name === "string" ? parsed.name : "",
      };
    }
  } catch {
    // Sesión ilegible: se vuelve a entrar.
  }
  return null;
}


type RecoveryLink = { accessToken: string; refreshToken: string; expiresAt: number };

/** Enlace de «¿ha olvidado su clave?»: Supabase devuelve a la app con los
 * tokens en el fragmento (#access_token=…&type=recovery). Se recogen una
 * sola vez al abrir y se limpia la dirección para que no queden a la
 * vista ni en el historial. */
function takeRecoveryLink(): { link: RecoveryLink | null; error: string } {
  try {
    const hash = window.location.hash.replace(/^#/, "");
    if (!hash) return { link: null, error: "" };
    const params = new URLSearchParams(hash);
    const type = params.get("type");
    if (type !== "recovery" && !params.get("error_description")) {
      return { link: null, error: "" };
    }
    window.history.replaceState(
      null,
      "",
      window.location.pathname + window.location.search,
    );
    const accessToken = params.get("access_token") ?? "";
    const refreshToken = params.get("refresh_token") ?? "";
    const expiresIn = Number(params.get("expires_in") ?? "");
    if (type === "recovery" && accessToken && refreshToken) {
      return {
        link: {
          accessToken,
          refreshToken,
          expiresAt:
            Date.now() +
            (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
        },
        error: "",
      };
    }
    return {
      link: null,
      error:
        "El enlace del correo ha caducado o ya se ha usado. Si era para restablecer tu contraseña, escribe tu correo y pulsa «¿ha olvidado su clave?» para recibir uno nuevo.",
    };
  } catch {
    return { link: null, error: "" };
  }
}

export function App() {
  const queryClient = useQueryClient();
  const config = useQuery({
    queryKey: ["auth-config"],
    queryFn: () => api.getAuthConfig({}),
  });
  const [session, setSession] = useState<Session | null>(() => {
    // Limpieza de la etapa anterior: el código compartido ya no se usa.
    localStorage.removeItem(LEGACY_CODE_STORAGE_KEY);
    localStorage.removeItem(LEGACY_NAME_STORAGE_KEY);
    return loadSession();
  });
  const [booting, setBooting] = useState(true);
  // Enlace del correo de «¿ha olvidado su clave?», si se ha llegado
  // desde él: primero se crea la clave nueva y después se entra.
  const [recovery] = useState(takeRecoveryLink);
  const [recoveryDone, setRecoveryDone] = useState(false);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  // Crear una cuenta no da acceso: solo entra la organizadora y los correos
  // que ella autorice. Se comprueba en el servidor en cada visita.
  const access = useQuery({
    queryKey: ["access", session?.accessToken],
    queryFn: () => api.getAccess({ token: session?.accessToken ?? "" }),
    enabled: Boolean(session && config.data?.configured),
  });

  const persist = (next: Session | null) => {
    if (next) localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(next));
    else localStorage.removeItem(SESSION_STORAGE_KEY);
    setSession(next);
  };

  // Al abrir la app: si la sesión guardada está caducada o a punto de
  // caducar, se renueva con el token de refresco; si ya no vale, se pide
  // entrar de nuevo con la cuenta.
  useEffect(() => {
    let cancelled = false;
    const current = sessionRef.current;
    if (!current || current.expiresAt > Date.now() + 60_000) {
      setBooting(false);
      return;
    }
    api
      .refreshSession({ refreshToken: current.refreshToken })
      .then((data) => {
        if (!cancelled) persist(toSession(data));
      })
      .catch(() => {
        if (!cancelled) persist(null);
      })
      .finally(() => {
        if (!cancelled) setBooting(false);
      });
    return () => {
      cancelled = true;
    };
    // Solo al montar la app.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Renovación periódica mientras la app está abierta, para que una sesión
  // larga subiendo fotos no caduque a mitad.
  useEffect(() => {
    if (!session) return;
    const id = window.setInterval(() => {
      const current = sessionRef.current;
      if (!current) return;
      if (current.expiresAt - Date.now() < 5 * 60_000) {
        api
          .refreshSession({ refreshToken: current.refreshToken })
          .then((data) => persist(toSession(data)))
          .catch(() => persist(null));
      }
    }, 60_000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.userId]);

  const signOut = () => {
    const current = sessionRef.current;
    persist(null);
    queryClient.clear();
    if (current) {
      void api.signOut({ token: current.accessToken }).catch(() => undefined);
    }
  };

  if (booting || config.isPending) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--bg)] text-[var(--dim)]">
        <p>Cargando…</p>
      </div>
    );
  }

  if (config.error || !config.data) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[var(--bg)] px-6 text-center text-[var(--text)]">
        <p>No se pudo conectar con la galería.</p>
        <button
          type="button"
          className="rounded-full bg-[var(--accent)] px-5 py-2 font-semibold text-[var(--on-accent)]"
          onClick={() => config.refetch()}
        >
          Reintentar
        </button>
      </div>
    );
  }

  if (config.data.missing.length > 0) {
    return <ServerConfigScreen missing={config.data.missing} />;
  }

  if (recovery.link && !recoveryDone) {
    return (
      <ResetPasswordScreen
        link={recovery.link}
        onDone={(next) => {
          setRecoveryDone(true);
          persist(next);
        }}
        onCancel={() => setRecoveryDone(true)}
      />
    );
  }

  if (!session) {
    return (
      <Gate
        onSignedIn={(next) => persist(next)}
        initialError={recovery.error}
      />
    );
  }

  if (access.isPending) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[var(--bg)] text-[var(--dim)]">
        <p>Cargando…</p>
      </div>
    );
  }

  if (access.error || !access.data) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[var(--bg)] px-6 text-center text-[var(--text)]">
        <p>No se pudo comprobar tu acceso a la galería.</p>
        {access.error instanceof Error && access.error.message && (
          <p className="max-w-md text-sm text-[var(--dim)]">{access.error.message}</p>
        )}
        <button
          type="button"
          className="rounded-full bg-[var(--accent)] px-5 py-2 font-semibold text-[var(--on-accent)]"
          onClick={() => access.refetch()}
        >
          Reintentar
        </button>
        <button
          type="button"
          className="rounded-full border border-[var(--border)] px-5 py-2 font-medium"
          onClick={signOut}
        >
          Salir
        </button>
      </div>
    );
  }

  if (!access.data.organizerConfigured) {
    return <ServerConfigScreen missing={["ORGANIZER_EMAIL"]} onSignOut={signOut} />;
  }

  if (!access.data.allowed) {
    return (
      <AccessPendingScreen
        email={session.email}
        onRetry={() => access.refetch()}
        onSignOut={signOut}
      />
    );
  }

  return (
    <Gallery
      token={session.accessToken}
      name={session.name}
      email={session.email}
      isOrganizer={access.data.isOrganizer}
      onNameChange={(next) => {
        const current = sessionRef.current;
        if (current) persist({ ...current, name: next });
      }}
      onSignOut={signOut}
    />
  );
}

/* ------------------------------------------------------------------ */
/* Pantalla de acceso: cuentas personales de Supabase                  */
/* ------------------------------------------------------------------ */

function AccessPendingScreen({
  email,
  onRetry,
  onSignOut,
}: {
  email: string;
  onRetry: () => void;
  onSignOut: () => void;
}) {
  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center px-6 py-10 text-center">
        <p className="text-sm font-semibold tracking-widest text-[var(--accent)]">
          GALERÍA PRIVADA DEL GRUPO
        </p>
        <h1 className="font-display mt-3 text-4xl font-extrabold leading-tight">
          Tu cuenta aún no tiene acceso
        </h1>
        <p className="mt-4 text-[var(--dim)]">
          Has entrado con <span className="font-medium text-[var(--text)]">{email}</span>,
          pero ese correo todavía no está autorizado. Crear una cuenta no basta:
          pide a la organizadora que añada tu correo en Ajustes, en «Quién
          puede entrar», y después pulsa «Ya me han autorizado».
        </p>
        <button
          type="button"
          className="mt-6 rounded-full bg-[var(--accent)] px-6 py-3 text-lg font-semibold text-[var(--on-accent)]"
          onClick={onRetry}
        >
          Ya me han autorizado
        </button>
        <button
          type="button"
          className="mt-3 rounded-full border border-[var(--border)] px-5 py-2 font-medium"
          onClick={onSignOut}
        >
          Salir
        </button>
      </main>
    </div>
  );
}

function Gate({
  onSignedIn,
  initialError = "",
}: {
  onSignedIn: (session: Session) => void;
  initialError?: string;
}) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [nameInput, setNameInput] = useState("");
  const [emailInput, setEmailInput] = useState("");
  const [passwordInput, setPasswordInput] = useState("");
  const [confirmInput, setConfirmInput] = useState("");
  const [error, setError] = useState(initialError);
  const [notice, setNotice] = useState("");
  const [resetSentTo, setResetSentTo] = useState("");

  const signIn = useMutation({
    mutationFn: () => api.signIn({ email: emailInput.trim(), password: passwordInput }),
    onSuccess: (data) => {
      const next = toSession(data);
      if (next) onSignedIn(next);
      else setError("No se pudo iniciar la sesión. Inténtalo de nuevo.");
    },
    onError: (err) =>
      setError(err instanceof Error ? err.message : "No se pudo entrar. Inténtalo de nuevo."),
  });

  const signUp = useMutation({
    mutationFn: () =>
      api.signUp({
        name: nameInput.trim(),
        email: emailInput.trim(),
        password: passwordInput,
      }),
    onSuccess: (data) => {
      const next = toSession(data);
      if (next) {
        onSignedIn(next);
        return;
      }
      // Supabase pide confirmar el correo antes del primer acceso.
      setMode("signin");
      setPasswordInput("");
      setConfirmInput("");
      setError("");
      setNotice(
        "Cuenta creada. Te hemos enviado un correo de confirmación: pulsa el enlace que te manda Supabase y después entra aquí con tu correo y tu contraseña. Para ver la galería, la organizadora tiene que autorizar tu correo en Ajustes.",
      );
    },
    onError: (err) =>
      setError(err instanceof Error ? err.message : "No se pudo crear la cuenta."),
  });

  const requestReset = useMutation({
    mutationFn: (email: string) => api.requestPasswordReset({ email }),
    onSuccess: (_data, email) => {
      setError("");
      setResetSentTo(email);
      setNotice(
        `Si existe una cuenta con ${email}, te hemos enviado un correo para restablecer tu contraseña. Revisa tu bandeja de entrada (y la carpeta de spam) y pulsa el enlace para crear una clave nueva.`,
      );
    },
    onError: (err) =>
      setError(
        err instanceof Error
          ? err.message
          : "No se pudo enviar el correo. Inténtalo de nuevo.",
      ),
  });

  const forgotPassword = () => {
    const email = emailInput.trim();
    if (!email || !email.includes("@")) {
      setNotice("");
      setError(
        "Escribe primero tu correo arriba y luego pulsa «¿ha olvidado su clave?» para recibir el enlace de restablecimiento.",
      );
      document.getElementById("gate-email")?.focus();
      return;
    }
    setError("");
    setNotice("");
    requestReset.mutate(email);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError("");
    setNotice("");
    const email = emailInput.trim();
    if (!email || !email.includes("@")) {
      setError("Escribe un correo válido.");
      return;
    }
    if (mode === "signup") {
      if (!nameInput.trim()) {
        setError("Escribe tu nombre: se usa para firmar las fotos y los vídeos que subas.");
        return;
      }
      if (passwordInput.length < 6) {
        setError("La contraseña debe tener al menos 6 caracteres.");
        return;
      }
      if (passwordInput !== confirmInput) {
        setError("Las dos contraseñas no coinciden.");
        return;
      }
      signUp.mutate();
    } else {
      if (!passwordInput) {
        setError("Escribe tu contraseña.");
        return;
      }
      signIn.mutate();
    }
  };

  const switchMode = (next: "signin" | "signup") => {
    setMode(next);
    setError("");
    setNotice("");
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center px-6 py-10">
        <p className="text-center text-sm font-semibold tracking-widest text-[var(--accent)]">
          GALERÍA PRIVADA DEL GRUPO
        </p>
        <h1 className="font-display mt-3 text-center text-5xl font-extrabold leading-tight">
          ITALIA
          <br />
          2026 🇮🇹
        </h1>
        <div className="mx-auto mt-5 flex w-40 overflow-hidden rounded-full" aria-hidden="true">
          <span className="h-1.5 flex-1 bg-[#008c45]" />
          <span className="h-1.5 flex-1 bg-[#d9d9d9]" />
          <span className="h-1.5 flex-1 bg-[#c1272d]" />
        </div>
        <p className="mt-5 text-center text-[var(--dim)]">
          Todas las fotos y los vídeos del Erasmus, en un solo sitio y solo para vosotras.
          Cada una entra con su propia cuenta, con su correo y su contraseña.
        </p>

        <div
          className="mt-8 grid grid-cols-2 gap-1 rounded-full bg-[var(--surface)] p-1"
          role="tablist"
          aria-label="Entrar o crear cuenta"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === "signin"}
            className={`rounded-full px-4 py-2 font-semibold ${
              mode === "signin"
                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                : "text-[var(--dim)]"
            }`}
            onClick={() => switchMode("signin")}
          >
            Ya tengo cuenta
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "signup"}
            className={`rounded-full px-4 py-2 font-semibold ${
              mode === "signup"
                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                : "text-[var(--dim)]"
            }`}
            onClick={() => switchMode("signup")}
          >
            Crear mi cuenta
          </button>
        </div>

        <form onSubmit={submit} className="mt-6 flex flex-col gap-4">
          {mode === "signup" && (
            <div>
              <label htmlFor="gate-name" className="mb-1 block text-sm font-medium">
                Tu nombre
              </label>
              <input
                {...FIELDS.signUp.name}
                id="gate-name"
                type="text"
                autoComplete="nickname"
                placeholder="Ej.: Lucía"
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
              />
              <p className="mt-1 text-xs text-[var(--dim)]">
                Se usa para firmar las fotos y los vídeos que subas.
              </p>
            </div>
          )}
          <div>
            <label htmlFor="gate-email" className="mb-1 block text-sm font-medium">
              Tu correo
            </label>
            {mode === "signin" ? (
              <input
                {...FIELDS.signIn.email}
                id="gate-email"
                type="email"
                autoComplete="email"
                placeholder="tu@correo.com"
                value={emailInput}
                onChange={(e) => setEmailInput(e.target.value)}
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
              />
            ) : (
              <input
                {...FIELDS.signUp.email}
                id="gate-email"
                type="email"
                autoComplete="email"
                placeholder="tu@correo.com"
                value={emailInput}
                onChange={(e) => setEmailInput(e.target.value)}
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
              />
            )}
          </div>
          <div>
            <label htmlFor="gate-password" className="mb-1 block text-sm font-medium">
              Contraseña
            </label>
            {mode === "signin" ? (
              <input
                {...FIELDS.signIn.password}
                id="gate-password"
                type="password"
                autoComplete="current-password"
                placeholder="Tu contraseña"
                value={passwordInput}
                onChange={(e) => setPasswordInput(e.target.value)}
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
              />
            ) : (
              <input
                {...FIELDS.signUp.password}
                id="gate-password"
                type="password"
                autoComplete="new-password"
                placeholder="Mínimo 6 caracteres"
                value={passwordInput}
                onChange={(e) => setPasswordInput(e.target.value)}
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
              />
            )}
          </div>
          {mode === "signup" && (
            <div>
              <label htmlFor="gate-password-confirm" className="mb-1 block text-sm font-medium">
                Repite la contraseña
              </label>
              <input
                {...FIELDS.signUp.password}
                id="gate-password-confirm"
                type="password"
                autoComplete="new-password"
                placeholder="La misma contraseña otra vez"
                value={confirmInput}
                onChange={(e) => setConfirmInput(e.target.value)}
                className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
              />
            </div>
          )}
          {notice && (
            <p role="status" className="text-sm font-medium text-[var(--accent)]">
              {notice}
            </p>
          )}
          {error && (
            <p role="alert" className="text-sm font-medium text-[var(--accent-red)]">
              {error}
            </p>
          )}
          <button
            type="submit"
            disabled={signIn.isPending || signUp.isPending}
            className="rounded-full bg-[var(--accent)] px-6 py-3 text-lg font-semibold text-[var(--on-accent)] disabled:opacity-60"
          >
            {mode === "signin" ? "Entrar a la galería" : "Crear cuenta"}
          </button>
        </form>

        <div className="mt-8 flex justify-center">
          <InstallButton />
        </div>

        <div className="mt-4 flex justify-center">
          <button
            type="button"
            disabled={
              requestReset.isPending ||
              signIn.isPending ||
              signUp.isPending ||
              (resetSentTo !== "" && resetSentTo === emailInput.trim())
            }
            className="rounded-full px-5 py-2 font-medium text-[var(--accent)] underline underline-offset-4 disabled:opacity-60"
            onClick={forgotPassword}
          >
            {requestReset.isPending
              ? "Enviando el correo…"
              : resetSentTo !== "" && resetSentTo === emailInput.trim()
                ? "Correo enviado: revisa tu bandeja de entrada"
                : "¿ha olvidado su clave?"}
          </button>
        </div>
      </main>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Nueva contraseña tras pulsar el enlace del correo                  */
/* ------------------------------------------------------------------ */

function ResetPasswordScreen({
  link,
  onDone,
  onCancel,
}: {
  link: RecoveryLink;
  onDone: (session: Session) => void;
  onCancel: () => void;
}) {
  const [passwordInput, setPasswordInput] = useState("");
  const [confirmInput, setConfirmInput] = useState("");
  const [error, setError] = useState("");
  const [changed, setChanged] = useState(false);

  const save = useMutation({
    mutationFn: async (value: string) => {
      await api.updateAccount({ token: link.accessToken, newPassword: value });
      // Con la clave ya cambiada, se entra directamente con la sesión
      // del enlace; si no se puede leer la cuenta, se entra a mano.
      try {
        return await api.getMe({ token: link.accessToken });
      } catch {
        return null;
      }
    },
    onSuccess: (me) => {
      if (me) {
        onDone({
          accessToken: link.accessToken,
          refreshToken: link.refreshToken,
          expiresAt: link.expiresAt,
          userId: me.userId,
          email: me.email,
          name: me.name,
        });
      } else {
        setChanged(true);
      }
    },
    onError: (err) => {
      const message = err instanceof Error ? err.message : "";
      setError(
        /caducado|sesión/i.test(message)
          ? "El enlace ha caducado o ya se ha usado. Vuelve a la pantalla de acceso, escribe tu correo y pulsa «¿ha olvidado su clave?» para recibir uno nuevo."
          : message || "No se pudo cambiar la contraseña. Inténtalo de nuevo.",
      );
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError("");
    if (passwordInput.length < 6) {
      setError("La contraseña debe tener al menos 6 caracteres.");
      return;
    }
    if (passwordInput !== confirmInput) {
      setError("Las dos contraseñas no coinciden.");
      return;
    }
    save.mutate(passwordInput);
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center px-6 py-10">
        <p className="text-center text-sm font-semibold tracking-widest text-[var(--accent)]">
          GALERÍA PRIVADA DEL GRUPO
        </p>
        <h1 className="font-display mt-3 text-center text-4xl font-extrabold leading-tight">
          Crea una contraseña nueva
        </h1>
        {changed ? (
          <>
            <p role="status" className="mt-5 text-center font-medium text-[var(--accent)]">
              Contraseña cambiada. Ya puedes entrar con tu correo y tu clave
              nueva.
            </p>
            <button
              type="button"
              className="mt-6 rounded-full bg-[var(--accent)] px-6 py-3 text-lg font-semibold text-[var(--on-accent)]"
              onClick={onCancel}
            >
              Entrar a la galería
            </button>
          </>
        ) : (
          <>
            <p className="mt-5 text-center text-[var(--dim)]">
              Has llegado desde el correo de restablecimiento. Escribe tu
              clave nueva y entrarás directamente.
            </p>
            <form onSubmit={submit} className="mt-6 flex flex-col gap-4">
              <div>
                <label htmlFor="reset-password" className="mb-1 block text-sm font-medium">
                  Contraseña nueva
                </label>
                <input
                  {...FIELDS.updateAccount.newPassword}
                  id="reset-password"
                  type="password"
                  autoComplete="new-password"
                  placeholder="Mínimo 6 caracteres"
                  value={passwordInput}
                  onChange={(e) => setPasswordInput(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
                />
              </div>
              <div>
                <label htmlFor="reset-password-confirm" className="mb-1 block text-sm font-medium">
                  Repite la contraseña nueva
                </label>
                <input
                  {...FIELDS.updateAccount.newPassword}
                  id="reset-password-confirm"
                  type="password"
                  autoComplete="new-password"
                  placeholder="La misma contraseña otra vez"
                  value={confirmInput}
                  onChange={(e) => setConfirmInput(e.target.value)}
                  className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
                />
              </div>
              {error && (
                <p role="alert" className="text-sm font-medium text-[var(--accent-red)]">
                  {error}
                </p>
              )}
              <button
                type="submit"
                disabled={save.isPending}
                className="rounded-full bg-[var(--accent)] px-6 py-3 text-lg font-semibold text-[var(--on-accent)] disabled:opacity-60"
              >
                {save.isPending ? "Guardando…" : "Guardar la clave nueva y entrar"}
              </button>
            </form>
            <div className="mt-4 flex justify-center">
              <button
                type="button"
                className="rounded-full px-5 py-2 font-medium text-[var(--dim)]"
                onClick={onCancel}
              >
                Volver a la pantalla de acceso
              </button>
            </div>
          </>
        )}
      </main>
    </div>
  );
}


/* ------------------------------------------------------------------ */
/* Falta configuración del servidor (variables de entorno de Vercel)  */
/* ------------------------------------------------------------------ */

function ServerConfigScreen({
  missing,
  onSignOut,
}: {
  missing: string[];
  onSignOut?: () => void;
}) {
  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center px-6 py-10">
        <p className="text-center text-sm font-semibold tracking-widest text-[var(--accent)]">
          GALERÍA PRIVADA DEL GRUPO
        </p>
        <h1 className="font-display mt-3 text-center text-5xl font-extrabold leading-tight">
          ITALIA
          <br />
          2026 🇮🇹
        </h1>
        <div className="mx-auto mt-5 flex w-40 overflow-hidden rounded-full" aria-hidden="true">
          <span className="h-1.5 flex-1 bg-[#008c45]" />
          <span className="h-1.5 flex-1 bg-[#d9d9d9]" />
          <span className="h-1.5 flex-1 bg-[#c1272d]" />
        </div>

        <h2 className="font-display mt-8 text-center text-2xl font-bold">
          Falta terminar la configuración
        </h2>
        <p className="mt-3 text-[var(--dim)]">
          La galería aún no se puede abrir porque en el servidor de Vercel
          faltan estas variables de entorno:
        </p>
        <ul className="mt-4 flex flex-col gap-2">
          {missing.map((name) => (
            <li
              key={name}
              className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 font-mono text-sm"
            >
              {name}
            </li>
          ))}
        </ul>
        <p className="mt-4 text-sm text-[var(--dim)]">
          Quien organiza el grupo las añade en Vercel, en el proyecto de la
          app, en Settings → Environment Variables, siguiendo el README del
          repositorio, y vuelve a desplegar. Las claves secretas van solo
          ahí: nunca en el código ni por chat.
        </p>
        {onSignOut && (
          <button
            type="button"
            className="mt-6 rounded-full border border-[var(--border)] px-5 py-2 font-medium"
            onClick={onSignOut}
          >
            Salir
          </button>
        )}
      </main>
    </div>
  );
}

/**
 * Convierte a privados (authenticated) las fotos y vídeos subidos antes
 * del cambio, que aún tienen URL pública en Cloudinary. Va por tandas
 * hasta que no queda ninguno.
 */
function MigrateLegacyButton({
  token,
  count,
  onDone,
}: {
  token: string;
  count: number;
  onDone: () => void;
}) {
  const [working, setWorking] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");

  const run = async () => {
    setWorking(true);
    setError("");
    let remaining = count;
    try {
      while (remaining > 0) {
        const result = await api.migrateLegacyMedia({ token, limit: 10 });
        remaining = result.remaining;
        setProgress(
          remaining > 0
            ? `Quedan ${remaining.toLocaleString("es-ES")} por hacer privados…`
            : "Ya está todo privado.",
        );
        if (result.migrated === 0) {
          setError(
            "Cloudinary no dejó convertir algunos archivos. Revisa la conexión e inténtalo de nuevo.",
          );
          break;
        }
      }
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "No se pudieron hacer privados los archivos.",
      );
    } finally {
      setWorking(false);
      onDone();
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        disabled={working}
        className="rounded-full bg-[var(--accent)] px-5 py-2 font-semibold text-[var(--on-accent)] disabled:opacity-60"
        onClick={() => void run()}
      >
        {working
          ? "Haciéndolos privados…"
          : `Hacer privados los ${count.toLocaleString("es-ES")} archivos antiguos`}
      </button>
      {progress && (
        <p role="status" className="text-sm text-[var(--dim)]">
          {progress}
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm font-medium text-[var(--accent-red)]">
          {error}
        </p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Botón de instalación PWA                                            */
/* ------------------------------------------------------------------ */

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: string }>;
};

function InstallButton() {
  const [deferred, setDeferred] = useState<InstallPromptEvent | null>(null);
  const [showIosHint, setShowIosHint] = useState(false);

  useEffect(() => {
    const handler = (event: Event) => {
      event.preventDefault();
      setDeferred(event as InstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", handler);
    return () => {
      window.removeEventListener("beforeinstallprompt", handler);
    };
  }, []);

  const standalone =
    typeof window !== "undefined" &&
    (window.matchMedia("(display-mode: standalone)").matches ||
      (window.navigator as Navigator & { standalone?: boolean }).standalone === true);
  if (standalone) return null;

  if (!deferred) {
    return (
      <div className="text-center">
        <button
          type="button"
          className="rounded-full border border-[var(--border)] px-5 py-2 font-medium"
          onClick={() => setShowIosHint((v) => !v)}
        >
          Instalar la app
        </button>
        {showIosHint && (
          <p className="mx-auto mt-2 max-w-xs text-xs text-[var(--dim)]">
            En iPhone: toca Compartir y luego «Añadir a pantalla de inicio». En
            Android y en el PC, el navegador ofrece instalarla desde su menú.
          </p>
        )}
      </div>
    );
  }

  return (
    <button
      type="button"
      className="rounded-full border border-[var(--border)] px-5 py-2 font-medium"
      onClick={async () => {
        await deferred.prompt();
        await deferred.userChoice;
        setDeferred(null);
      }}
    >
      Instalar la app
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Galería                                                             */
/* ------------------------------------------------------------------ */

function Gallery({
  token,
  name,
  email,
  isOrganizer,
  onNameChange,
  onSignOut,
}: {
  token: string;
  name: string;
  email: string;
  isOrganizer: boolean;
  onNameChange: (name: string) => void;
  onSignOut: () => void;
}) {
  const queryClient = useQueryClient();
  const [section, setSection] = useState<"gallery" | "messages">("gallery");
  const [filter, setFilter] = useState<AlbumFilter>("all");
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortMode>("newest");
  const [selectionMode, setSelectionMode] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [lightbox, setLightbox] = useState<number | null>(null);
  const [albumModal, setAlbumModal] = useState<
    | { mode: "create" }
    | { mode: "rename"; album: Album }
    | null
  >(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [moveTarget, setMoveTarget] = useState<{ photoIds: number[] } | null>(null);
  const [uploadDest, setUploadDest] = useState<number | null>(null);
  const [uploading, setUploading] = useState<UploadProgress | null>(null);
  const [uploadSummary, setUploadSummary] = useState<UploadSummary | null>(null);
  const [pendingBatch, setPendingBatch] = useState<{ files: File[]; totalBytes: number } | null>(null);
  const [visibleCount, setVisibleCount] = useState(GRID_PAGE_SIZE);
  const [uploadError, setUploadError] = useState("");
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Firmas de subida que emite el servidor (válidas una hora): se pide una
  // por tipo de archivo y se reutiliza en toda la tanda, para no llamar al
  // servidor miles de veces subiendo el lote entero.
  const signatureCacheRef = useRef<
    Map<string, { signature: ApiResponse<typeof api, "signUpload">; fetchedAt: number }>
  >(new Map());

  const getUploadSignature = async (kind: MediaKind, fileName: string) => {
    const extension = fileName.split(".").pop()?.toLowerCase() ?? "";
    const needsConversion =
      kind === "video"
        ? extension !== "mp4" && extension !== "webm"
        : ["heic", "heif", "tiff", "tif", "bmp"].includes(extension);
    const key = `${kind}:${needsConversion ? "convert" : "direct"}`;
    const cached = signatureCacheRef.current.get(key);
    if (cached && Date.now() - cached.fetchedAt < 45 * 60_000) return cached.signature;
    const signature = await api.signUpload({ token, kind, fileName });
    signatureCacheRef.current.set(key, { signature, fetchedAt: Date.now() });
    return signature;
  };

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["gallery"] });
    void queryClient.invalidateQueries({ queryKey: ["photos"] });
  };

  const gallery = useQuery({
    queryKey: ["gallery", token],
    queryFn: () => api.getGallery({ token }),
  });
  const photosQuery = useQuery({
    queryKey: ["photos", token, filter, favoritesOnly, query, sort],
    queryFn: () =>
      api.listPhotos({ token, album: filter, favoritesOnly, query, sort }),
    enabled: section === "gallery",
    // Los enlaces firmados caducan a la hora: se renuevan antes si la
    // galería sigue abierta.
    refetchInterval: 50 * 60_000,
  });
  // Para el aviso de mensajes sin leer en la cabecera, también estando
  // en la galería. La pantalla de mensajes usa la misma consulta.
  const messagesHome = useQuery({
    queryKey: ["messages-home", token],
    queryFn: () => api.getMessagesHome({ token }),
    refetchInterval: 15_000,
  });
  const unreadMessages = messagesHome.data?.totalUnread ?? 0;

  const accessDenied =
    (gallery.error instanceof Error && gallery.error.message.includes("sesión ha caducado")) ||
    (photosQuery.error instanceof Error && photosQuery.error.message.includes("sesión ha caducado"));

  useEffect(() => {
    if (typeof filter === "number") setUploadDest(filter);
  }, [filter]);

  // Con miles de fotos, la rejilla se pinta por tandas para que el móvil
  // no se atasque; el botón «Mostrar más» va añadiendo.
  useEffect(() => {
    setVisibleCount(GRID_PAGE_SIZE);
  }, [filter, favoritesOnly, query, sort]);

  const albums = gallery.data?.albums ?? [];
  const photos = photosQuery.data?.photos ?? [];

  const exitSelection = () => {
    setSelectionMode(false);
    setSelected(new Set());
  };

  const toggleSelected = (id: number) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const authorName = name;

  const processFiles = async (files: File[], confirmedLargeBatch = false) => {
    if (uploading !== null) {
      setUploadError("Espera a que termine la subida actual antes de añadir más fotos y vídeos.");
      return;
    }
    const media = files
      .map((file) => ({ file, kind: mediaKindOf(file) }))
      .filter((item): item is { file: File; kind: MediaKind } => item.kind !== null);
    if (media.length === 0) {
      setUploadError("No hay fotos ni vídeos en esa selección.");
      return;
    }
    // Límites del plan gratuito de Cloudinary: 100 MB por vídeo. Las fotos
    // se comprimen antes de subir, así que su límite de 10 MB solo afecta
    // a formatos que el móvil no sabe abrir (p. ej. algún HEIC).
    const oversizedVideos = media.filter(
      (item) => item.kind === "video" && item.file.size > MAX_VIDEO_BYTES,
    );
    const accepted = media.filter((item) => !oversizedVideos.includes(item));
    if (accepted.length === 0) {
      setUploadError(
        oversizedVideos.length === 1
          ? `«${oversizedVideos[0]?.file.name}» pasa de 100 MB y Cloudinary gratis no lo acepta. Recórtalo o súbelo en calidad menor.`
          : `${oversizedVideos.length} vídeos pasan de 100 MB y Cloudinary gratis no los acepta. Recórtalos o súbelos en calidad menor.`,
      );
      return;
    }
    const batchOriginalBytes = accepted.reduce((sum, item) => sum + item.file.size, 0);
    const batchVideos = accepted.filter((item) => item.kind === "video").length;
    // Un lote enorme de golpe puede tardar mucho y, si se corta la
    // conexión, hay que repetirlo entero: se avisa y se sugiere partirlo.
    // Los vídeos pesan mucho más que las fotos, así que su tanda es menor.
    if (
      !confirmedLargeBatch &&
      (accepted.length > LARGE_BATCH_COUNT ||
        batchVideos > LARGE_BATCH_VIDEOS ||
        batchOriginalBytes > LARGE_BATCH_BYTES)
    ) {
      setUploadError("");
      setUploadSummary(null);
      setPendingBatch({
        files: accepted.map((item) => item.file),
        totalBytes: batchOriginalBytes,
      });
      return;
    }
    setPendingBatch(null);
    setUploadError(
      oversizedVideos.length > 0
        ? `${oversizedVideos.length} ${oversizedVideos.length === 1 ? "vídeo pasa" : "vídeos pasan"} de 100 MB y no se ${oversizedVideos.length === 1 ? "subirá" : "subirán"}: Cloudinary gratis no acepta vídeos tan grandes.`
        : "",
    );
    setUploadSummary(null);
    let done = 0;
    let failed = 0;
    let uploaded = 0;
    let photosUploaded = 0;
    let videosUploaded = 0;
    let originalBytes = 0;
    let storedBytes = 0;
    let nextIndex = 0;
    const failedReasons: string[] = [];
    const active = new Map<number, ActiveUpload>();
    const report = () =>
      setUploading({
        done,
        total: accepted.length,
        failed,
        uploaded,
        photosUploaded,
        videosUploaded,
        originalBytes,
        storedBytes,
        batchOriginalBytes,
        active: Array.from(active.values()),
      });
    report();

    // Los vídeos suben de dos en dos como máximo: pesan mucho y saturar la
    // conexión con tres a la vez solo hace que todos vayan lentos.
    let activeVideos = 0;
    const videoWaiters: Array<() => void> = [];
    const acquireVideoSlot = async () => {
      if (activeVideos < VIDEO_UPLOAD_CONCURRENCY) {
        activeVideos += 1;
        return;
      }
      await new Promise<void>((resolve) => videoWaiters.push(resolve));
      activeVideos += 1;
    };
    const releaseVideoSlot = () => {
      activeVideos -= 1;
      videoWaiters.shift()?.();
    };

    const uploadOne = async (index: number, file: File, kind: MediaKind) => {
      active.set(index, { name: file.name, kind, percent: 0 });
      report();
      try {
        let toUpload: File = file;
        let name = file.name;
        if (kind === "image") {
          // Primero se comprime en este dispositivo (2048 px, JPEG calidad
          // 0,86) y solo se sube ya comprimida a Cloudinary.
          const prepared = await preparePhotoForUpload(file);
          toUpload = prepared.file;
          name = prepared.name;
          if (toUpload.size > MAX_IMAGE_BYTES) {
            throw new Error(
              `«${file.name}» sigue pasando de 10 MB tras comprimirla y Cloudinary gratis no la acepta.`,
            );
          }
        } else {
          await acquireVideoSlot();
        }
        try {
          const uploadSignature = await getUploadSignature(kind, toUpload.name);
          const result = await uploadToCloudinary(toUpload, kind, uploadSignature, (percent) => {
            const current = active.get(index);
            if (current) {
              active.set(index, { ...current, percent });
              report();
            }
          });
          await api.registerMedia({
            token,
            albumId: uploadDest,
            name,
            author: authorName,
            kind,
            publicId: result.publicId,
            secureUrl: result.secureUrl,
            format: result.format,
            sizeBytes: result.bytes,
            width: result.width,
            height: result.height,
            durationSec: result.durationSec,
            version: result.version,
          });
          uploaded += 1;
          if (kind === "video") videosUploaded += 1;
          else photosUploaded += 1;
          originalBytes += file.size;
          storedBytes += result.bytes;
        } finally {
          if (kind === "video") releaseVideoSlot();
        }
      } catch (error) {
        failed += 1;
        const reason =
          error instanceof Error && error.message
            ? error.message
            : `No se pudo subir «${file.name}».`;
        if (failedReasons.length < 3) failedReasons.push(reason);
      } finally {
        active.delete(index);
        done += 1;
        report();
      }
    };

    const worker = async () => {
      while (nextIndex < accepted.length) {
        const index = nextIndex;
        nextIndex += 1;
        const item = accepted[index];
        if (!item) break;
        await uploadOne(index, item.file, item.kind);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(UPLOAD_CONCURRENCY, accepted.length) }, () => worker()),
    );
    setUploading(null);
    setUploadSummary({
      uploaded,
      photosUploaded,
      videosUploaded,
      failed,
      failedReasons,
      originalBytes,
      storedBytes,
    });
    invalidate();
  };

  const onFilesPicked = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (files.length > 0) void processFiles(files);
  };

  const deleteSelected = useMutation({
    mutationFn: (ids: number[]) => api.deletePhotos({ token, photoIds: ids }),
    onError: () => setUploadError("No se pudieron borrar los elementos seleccionados."),
    onSettled: () => {
      exitSelection();
      setLightbox(null);
      invalidate();
    },
  });

  const downloadSelected = async () => {
    try {
      // Enlaces de descarga que caducan a la hora, generados por el
      // servidor solo para quien ha entrado con su cuenta.
      const { downloads } = await api.getDownloadUrls({
        token,
        photoIds: Array.from(selected),
      });
      for (const download of downloads) {
        const a = document.createElement("a");
        a.href = download.url;
        a.download = download.name;
        a.target = "_blank";
        a.rel = "noreferrer";
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
    } catch (err) {
      setUploadError(
        err instanceof Error ? err.message : "No se pudieron preparar las descargas.",
      );
    }
  };

  if (accessDenied) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-[var(--bg)] px-6 text-center text-[var(--text)]">
        <h2 className="font-display text-3xl font-bold">Tu sesión ha caducado</h2>
        <p className="max-w-sm text-[var(--dim)]">
          Por seguridad, las sesiones caducan pasado un tiempo. Vuelve a entrar
          con tu correo y tu contraseña para seguir viendo las fotos.
        </p>
        <button
          type="button"
          className="rounded-full bg-[var(--accent)] px-6 py-3 font-semibold text-[var(--on-accent)]"
          onClick={onSignOut}
        >
          Volver a entrar
        </button>
      </div>
    );
  }

  return (
    <div
      className="min-h-screen bg-[var(--bg)] text-[var(--text)]"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const files = Array.from(e.dataTransfer.files ?? []);
        if (files.length > 0) void processFiles(files);
      }}
    >
      <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--bg)] pt-safe">
        <div className="mx-auto flex w-full max-w-6xl items-center gap-2 px-4 py-3">
          <h1 className="font-display whitespace-nowrap text-xl font-extrabold leading-none sm:text-2xl">
            ITALIA&nbsp;2026&nbsp;🇮🇹
          </h1>
          <span className="hidden text-sm text-[var(--dim)] sm:inline">
            {gallery.data
              ? `${gallery.data.totalPhotos.toLocaleString("es-ES")} fotos · ${gallery.data.totalVideos.toLocaleString("es-ES")} vídeos · ${albums.length} álbumes`
              : ""}
          </span>
          <span className="hidden max-w-44 truncate text-sm text-[var(--dim)] lg:inline" title={email}>
            {name || email}
          </span>
          <nav
            aria-label="Secciones"
            className="ml-auto flex items-center gap-1 rounded-full bg-[var(--surface)] p-1"
          >
            <button
              type="button"
              aria-pressed={section === "gallery"}
              className={`rounded-full px-3 py-1.5 text-sm font-semibold sm:px-4 ${
                section === "gallery"
                  ? "bg-[var(--accent)] text-[var(--on-accent)]"
                  : "text-[var(--dim)]"
              }`}
              onClick={() => setSection("gallery")}
            >
              Fotos
            </button>
            <button
              type="button"
              aria-pressed={section === "messages"}
              aria-label={
                unreadMessages > 0
                  ? `Mensajes, ${unreadMessages} sin leer`
                  : "Mensajes"
              }
              className={`relative rounded-full px-3 py-1.5 text-sm font-semibold sm:px-4 ${
                section === "messages"
                  ? "bg-[var(--accent)] text-[var(--on-accent)]"
                  : "text-[var(--dim)]"
              }`}
              onClick={() => setSection("messages")}
            >
              Mensajes
              {unreadMessages > 0 && (
                <span
                  aria-hidden="true"
                  className="absolute -right-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--accent-red)] px-1 text-[11px] font-bold text-white"
                >
                  {unreadMessages > 99 ? "99+" : unreadMessages}
                </span>
              )}
            </button>
          </nav>
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-label="Ajustes y cuenta"
              className="rounded-full border border-[var(--border)] px-3 py-2 text-sm font-medium sm:px-4"
              onClick={() => setSettingsOpen(true)}
            >
              Ajustes
            </button>
            <button
              type="button"
              aria-label="Cerrar sesión"
              className="hidden rounded-full border border-[var(--border)] px-4 py-2 text-sm font-medium sm:block"
              onClick={onSignOut}
            >
              Salir
            </button>
          </div>
        </div>
        <div className="flex" aria-hidden="true">
          <span className="h-0.5 flex-1 bg-[#008c45]" />
          <span className="h-0.5 flex-1 bg-[#d9d9d9]" />
          <span className="h-0.5 flex-1 bg-[#c1272d]" />
        </div>
      </header>

      {section === "messages" ? (
        <Messages token={token} email={email} isOrganizer={isOrganizer} />
      ) : (
      <main className="mx-auto w-full max-w-6xl px-4 pb-32">
        {(gallery.data?.legacyPublicCount ?? 0) > 0 && (
          <section className="mt-4 rounded-2xl border border-[var(--gold)] p-4" role="alert">
            <p className="font-semibold">
              Quedan {(gallery.data?.legacyPublicCount ?? 0).toLocaleString("es-ES")}{" "}
              archivos antiguos con enlace público en Cloudinary.
            </p>
            <p className="mb-3 mt-1 text-sm text-[var(--dim)]">
              Se subieron antes del modo privado. Hazlos privados para que solo
              se puedan ver dentro de la app, con enlaces firmados.
            </p>
            {isOrganizer ? (
              <MigrateLegacyButton
                token={token}
                count={gallery.data?.legacyPublicCount ?? 0}
                onDone={invalidate}
              />
            ) : (
              <p className="text-sm text-[var(--dim)]">
                La organizadora puede hacerlos privados desde su cuenta.
              </p>
            )}
          </section>
        )}
        {/* Barra de subida */}
        <section className="mt-4 rounded-2xl bg-[var(--surface)] p-4">
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className="rounded-full bg-[var(--accent)] px-6 py-3 text-base font-semibold text-[var(--on-accent)] disabled:opacity-60"
              disabled={uploading !== null}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploading ? "Subiendo…" : "Subir fotos y vídeos"}
            </button>
            <label className="flex items-center gap-2 text-sm">
              <span className="text-[var(--dim)]">Destino:</span>
              <select
                aria-label="Álbum de destino de la subida"
                className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-2"
                value={uploadDest === null ? "none" : String(uploadDest)}
                onChange={(e) =>
                  setUploadDest(e.target.value === "none" ? null : Number(e.target.value))
                }
              >
                <option value="none">Sin álbum</option>
                {albums.map((a) => (
                  <option key={a.id} value={String(a.id)}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
            <p className="text-sm text-[var(--dim)]">
              Elige cientos de golpe o arrástralos aquí.
            </p>
          </div>
          <p className="mt-2 text-sm text-[var(--dim)]">
            Las fotos y los vídeos se guardan privados en Cloudinary
            (authenticated): sin enlace público, solo se ven dentro de la app
            tras entrar con tu cuenta. Cada foto se comprime en tu móvil antes
            de subirse: máximo {MAX_PHOTO_SIDE} px y JPEG de alta calidad, para
            que se siga viendo nítida a pantalla completa ocupando poco. Los
            vídeos cortos se suben tal cual (máximo 100 MB cada uno); con wifi
            irán mucho más rápido.
          </p>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*,video/*"
            multiple
            className="hidden"
            aria-label="Elegir fotos y vídeos para subir"
            onChange={onFilesPicked}
          />
          {pendingBatch && (
            <div className="mt-3 rounded-xl border border-[var(--gold)] p-3" role="alert">
              <p className="font-semibold">
                Ese lote es muy grande:{" "}
                {describeBatch(pendingBatch.files)} (
                {formatBytes(pendingBatch.totalBytes)} en total).
              </p>
              <p className="mt-1 text-sm text-[var(--dim)]">
                Mejor súbelo en partes: unas {LARGE_BATCH_COUNT} fotos o unos{" "}
                {LARGE_BATCH_VIDEOS} vídeos por tanda, a ser posible con wifi.
                Tardará menos por tanda y, si se corta la conexión, solo
                repites esa parte. Aun así, puedes subirlo entero si quieres;
                no cierres la app hasta que termine.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  className="rounded-full bg-[var(--accent)] px-5 py-2 font-semibold text-[var(--on-accent)]"
                  onClick={() => void processFiles(pendingBatch.files, true)}
                >
                  Subir igualmente
                </button>
                <button
                  type="button"
                  className="rounded-full border border-[var(--border)] px-5 py-2 font-medium"
                  onClick={() => setPendingBatch(null)}
                >
                  Cancelar y dividirlo
                </button>
              </div>
            </div>
          )}
          {uploading && (
            <div className="mt-3">
              <div
                className="h-2.5 overflow-hidden rounded-full bg-[var(--border)]"
                role="progressbar"
                aria-label="Progreso de la subida"
                aria-valuemin={0}
                aria-valuemax={uploading.total}
                aria-valuenow={uploading.done}
              >
                <div
                  className="h-full bg-[var(--accent)] transition-all"
                  style={{ width: `${Math.round((uploading.done / uploading.total) * 100)}%` }}
                />
              </div>
              <p className="mt-1 text-sm text-[var(--dim)]" role="status">
                Subiendo a Cloudinary {uploading.done.toLocaleString("es-ES")} de{" "}
                {uploading.total.toLocaleString("es-ES")} (
                {Math.round((uploading.done / uploading.total) * 100)} %)
                {uploading.photosUploaded > 0
                  ? ` · ${uploading.photosUploaded.toLocaleString("es-ES")} fotos`
                  : ""}
                {uploading.videosUploaded > 0
                  ? ` · ${uploading.videosUploaded.toLocaleString("es-ES")} vídeos`
                  : ""}
                {uploading.failed > 0 ? ` · ${uploading.failed} con error` : ""}
              </p>
              {uploading.active.map((item) => (
                <p key={item.name} className="truncate text-sm text-[var(--dim)]">
                  {item.kind === "video" ? "Vídeo" : "Foto"} «{item.name}»:{" "}
                  {item.percent} %
                </p>
              ))}
              <p className="text-sm text-[var(--dim)]">
                Lote: {formatBytes(uploading.batchOriginalBytes)} en total
                {uploading.uploaded > 0
                  ? ` · ya guardado: ${formatBytes(uploading.originalBytes)} → ${formatBytes(uploading.storedBytes)}`
                  : ""}
              </p>
            </div>
          )}
          {uploadSummary && uploadSummary.uploaded > 0 && (
            <div className="mt-3 rounded-xl bg-[var(--bg)] p-3" role="status">
              <p className="font-semibold">
                {uploadSummary.photosUploaded > 0
                  ? `${uploadSummary.photosUploaded.toLocaleString("es-ES")} ${uploadSummary.photosUploaded === 1 ? "foto subida" : "fotos subidas"}`
                  : ""}
                {uploadSummary.photosUploaded > 0 && uploadSummary.videosUploaded > 0
                  ? " y "
                  : ""}
                {uploadSummary.videosUploaded > 0
                  ? `${uploadSummary.videosUploaded.toLocaleString("es-ES")} ${uploadSummary.videosUploaded === 1 ? "vídeo subido" : "vídeos subidos"}`
                  : ""}
                {uploadSummary.failed > 0
                  ? ` · ${uploadSummary.failed} no se pudieron subir`
                  : ""}
              </p>
              <p className="mt-1 text-sm text-[var(--dim)]">
                Antes: {formatBytes(uploadSummary.originalBytes)} · Guardado en
                Cloudinary: {formatBytes(uploadSummary.storedBytes)}
                {uploadSummary.originalBytes > 0
                  ? ` · ahorro del ${Math.max(0, Math.round((1 - uploadSummary.storedBytes / uploadSummary.originalBytes) * 100))} %`
                  : ""}
              </p>
              {uploadSummary.failedReasons.map((reason) => (
                <p key={reason} className="mt-1 text-sm text-[var(--accent-red)]">
                  {reason}
                </p>
              ))}
              <button
                type="button"
                className="mt-2 rounded-full border border-[var(--border)] px-4 py-1.5 text-sm font-medium"
                onClick={() => setUploadSummary(null)}
              >
                Entendido
              </button>
            </div>
          )}
          {uploadError && (
            <p role="alert" className="mt-2 text-sm font-medium text-[var(--accent-red)]">
              {uploadError}
            </p>
          )}
          {dragging && (
            <p className="mt-2 text-sm font-semibold text-[var(--accent)]">
              Suelta las fotos y los vídeos para subirlos.
            </p>
          )}
        </section>

        {/* Álbumes */}
        <nav aria-label="Álbumes" className="mt-5 flex flex-wrap items-center gap-2">
          <AlbumChip
            label={`Todas (${((gallery.data?.totalPhotos ?? 0) + (gallery.data?.totalVideos ?? 0)).toLocaleString("es-ES")})`}
            active={filter === "all" && !favoritesOnly}
            onClick={() => {
              setFilter("all");
              setFavoritesOnly(false);
            }}
          />
          <AlbumChip
            label={`Sin álbum (${gallery.data?.unfiledCount ?? 0})`}
            active={filter === "unfiled" && !favoritesOnly}
            onClick={() => {
              setFilter("unfiled");
              setFavoritesOnly(false);
            }}
          />
          <AlbumChip
            label="★ Favoritas"
            active={favoritesOnly}
            onClick={() => setFavoritesOnly((v) => !v)}
          />
          {albums.map((album) => (
            <span key={album.id} className="inline-flex items-center">
              <AlbumChip
                label={`${album.name} (${album.count})`}
                active={filter === album.id && !favoritesOnly}
                onClick={() => {
                  setFilter(album.id);
                  setFavoritesOnly(false);
                }}
              />
              <button
                type="button"
                aria-label={`Editar álbum ${album.name}`}
                className="px-2 text-[var(--dim)]"
                onClick={() => setAlbumModal({ mode: "rename", album })}
              >
                ✎
              </button>
            </span>
          ))}
          <button
            type="button"
            className="rounded-full border border-dashed border-[var(--dim)] px-4 py-2 text-sm font-medium"
            onClick={() => setAlbumModal({ mode: "create" })}
          >
            + Nuevo álbum
          </button>
        </nav>

        {/* Buscar y ordenar */}
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <input
            {...FIELDS.listPhotos.query}
            type="search"
            aria-label="Buscar fotos y vídeos"
            placeholder="Buscar por nombre, pie o autora…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="min-w-52 flex-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2"
          />
          <label className="flex items-center gap-2 text-sm">
            <span className="text-[var(--dim)]">Orden:</span>
            <select
              aria-label="Ordenar fotos y vídeos"
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2 py-2"
              value={sort}
              onChange={(e) => setSort(e.target.value as SortMode)}
            >
              <option value="newest">Más recientes</option>
              <option value="oldest">Más antiguas</option>
              <option value="name">Por nombre</option>
            </select>
          </label>
          <button
            type="button"
            className={`rounded-full px-4 py-2 text-sm font-medium ${
              selectionMode
                ? "bg-[var(--accent)] text-[var(--on-accent)]"
                : "border border-[var(--border)]"
            }`}
            onClick={() => (selectionMode ? exitSelection() : setSelectionMode(true))}
          >
            {selectionMode ? "Terminar selección" : "Seleccionar"}
          </button>
        </div>

        {/* Rejilla de fotos */}
        {photosQuery.isPending ? (
          <p className="mt-10 text-center text-[var(--dim)]">Cargando fotos y vídeos…</p>
        ) : photosQuery.error ? (
          <div className="mt-10 text-center">
            <p className="text-[var(--dim)]">No se pudieron cargar las fotos y los vídeos.</p>
            <button
              type="button"
              className="mt-3 rounded-full border border-[var(--border)] px-5 py-2 font-medium"
              onClick={() => photosQuery.refetch()}
            >
              Reintentar
            </button>
          </div>
        ) : photos.length === 0 ? (
          <div className="mt-12 px-4 text-center">
            <p className="font-display text-3xl font-bold">
              {gallery.data &&
              gallery.data.totalPhotos + gallery.data.totalVideos === 0
                ? "Todavía no hay fotos ni vídeos"
                : "Nada por aquí"}
            </p>
            <p className="mx-auto mt-2 max-w-md text-[var(--dim)]">
              {gallery.data &&
              gallery.data.totalPhotos + gallery.data.totalVideos === 0
                ? "Subid las primeras fotos y vídeos del Erasmus con el botón «Subir fotos y vídeos». Se guardan privados en Cloudinary y los veréis todas al momento, solo dentro de la app."
                : "Nada coincide con este álbum o esta búsqueda. Prueba con otro filtro."}
            </p>
          </div>
        ) : (
          <>
          <ul className="mt-4 grid grid-cols-3 gap-1.5 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6">
            {photos.slice(0, visibleCount).map((photo, index) => (
              <li key={photo.id} className="relative">
                <button
                  type="button"
                  aria-label={
                    selectionMode
                      ? `${selected.has(photo.id) ? "Quitar de la selección" : "Seleccionar"} ${photo.name}`
                      : photo.kind === "video"
                        ? `Ver el vídeo ${photo.name}`
                        : `Ver ${photo.name} a pantalla completa`
                  }
                  className="block aspect-square w-full overflow-hidden rounded-lg"
                  onClick={() => {
                    if (selectionMode) toggleSelected(photo.id);
                    else setLightbox(index);
                  }}
                >
                  <img
                    src={photo.thumbUrl}
                    alt={photo.caption || photo.name}
                    loading="lazy"
                    className="h-full w-full object-cover"
                  />
                </button>
                {photo.kind === "video" && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute bottom-1.5 left-1.5 flex items-center gap-1 rounded-full bg-black/60 px-2 py-0.5 text-xs font-semibold text-white"
                  >
                    ▶{photo.durationSec ? ` ${formatDuration(photo.durationSec)}` : ""}
                  </span>
                )}
                {photo.favorite && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-1.5 top-1.5 text-lg text-[var(--gold)] drop-shadow"
                  >
                    ★
                  </span>
                )}
                {selectionMode && (
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none absolute left-1.5 top-1.5 flex h-7 w-7 items-center justify-center rounded-full border-2 text-sm font-bold ${
                      selected.has(photo.id)
                        ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                        : "border-white bg-black/30 text-transparent"
                    }`}
                  >
                    ✓
                  </span>
                )}
              </li>
            ))}
          </ul>
          {photos.length > visibleCount && (
            <div className="mt-5 text-center">
              <button
                type="button"
                className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-6 py-3 font-medium"
                onClick={() => setVisibleCount((count) => count + GRID_PAGE_SIZE)}
              >
                Mostrar más (quedan{" "}
                {(photos.length - visibleCount).toLocaleString("es-ES")})
              </button>
            </div>
          )}
          </>
        )}
      </main>
      )}

      {/* Barra de selección */}
      {section === "gallery" && selectionMode && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-[var(--border)] bg-[var(--surface)] pb-safe">
          <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center gap-2 px-4 py-3">
            <span className="font-medium" role="status">
              {selected.size} seleccionadas
            </span>
            <div className="ml-auto flex flex-wrap gap-2">
              <button
                type="button"
                disabled={selected.size === 0}
                className="rounded-full border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-50"
                onClick={() => setMoveTarget({ photoIds: Array.from(selected) })}
              >
                Mover a álbum
              </button>
              <button
                type="button"
                disabled={selected.size === 0}
                className="rounded-full border border-[var(--border)] px-4 py-2 text-sm font-medium disabled:opacity-50"
                onClick={() => void downloadSelected()}
              >
                Descargar
              </button>
              <button
                type="button"
                disabled={selected.size === 0 || deleteSelected.isPending}
                className="rounded-full bg-[var(--accent-red)] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
                onClick={() => deleteSelected.mutate(Array.from(selected))}
              >
                Borrar
              </button>
            </div>
          </div>
        </div>
      )}

      {albumModal && (
        <AlbumModal
          token={token}
          modal={albumModal}
          onClose={() => setAlbumModal(null)}
          onDone={() => {
            setAlbumModal(null);
            invalidate();
          }}
        />
      )}
      {settingsOpen && (
        <SettingsModal
          token={token}
          name={name}
          email={email}
          legacyPublicCount={gallery.data?.legacyPublicCount ?? 0}
          isOrganizer={isOrganizer}
          onNameChange={onNameChange}
          onChanged={invalidate}
          onClose={() => setSettingsOpen(false)}
          onSignOut={onSignOut}
        />
      )}
      {moveTarget && (
        <MoveModal
          token={token}
          albums={albums}
          photoIds={moveTarget.photoIds}
          onClose={() => setMoveTarget(null)}
          onDone={() => {
            setMoveTarget(null);
            exitSelection();
            invalidate();
          }}
        />
      )}
      {lightbox !== null && photos[lightbox] && (
        <Lightbox
          token={token}
          albums={albums}
          photos={photos}
          index={lightbox}
          onClose={() => setLightbox(null)}
          onNavigate={setLightbox}
          onChanged={invalidate}
          onMove={(photo) => {
            setLightbox(null);
            setMoveTarget({ photoIds: [photo.id] });
          }}
          onDelete={(photo) => {
            setLightbox(null);
            deleteSelected.mutate([photo.id]);
          }}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Mensajes: chat del grupo y privados uno a uno                       */
/* ------------------------------------------------------------------ */

type ConversationSelection =
  | { kind: "group" }
  | { kind: "private"; email: string; name: string };

function Messages({
  token,
  email,
  isOrganizer,
}: {
  token: string;
  email: string;
  isOrganizer: boolean;
}) {
  const queryClient = useQueryClient();
  const [selected, setSelected] = useState<ConversationSelection | null>(null);
  const [search, setSearch] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [limit, setLimit] = useState(100);
  const [sendError, setSendError] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastMarkedRef = useRef("");
  const autoSelectedRef = useRef(false);

  const home = useQuery({
    queryKey: ["messages-home", token],
    queryFn: () => api.getMessagesHome({ token }),
    refetchInterval: 8_000,
  });

  const peerEmail = selected?.kind === "private" ? selected.email : null;
  const conversationKey = selected
    ? selected.kind === "group"
      ? "group"
      : selected.email
    : "";
  const conversation = useQuery({
    queryKey: ["messages", token, conversationKey, limit],
    queryFn: () => api.listMessages({ token, peerEmail, limit }),
    enabled: selected !== null,
    refetchInterval: 4_000,
  });
  const messages = conversation.data?.messages ?? [];
  const latestMessage = messages[messages.length - 1];

  const selectConversation = (next: ConversationSelection | null) => {
    setSelected(next);
    setLimit(100);
    setSendError("");
    setConfirmDeleteId(null);
  };

  // En pantallas anchas se abre directamente el chat del grupo; en el
  // móvil se empieza por la lista, como en cualquier app de mensajes.
  useEffect(() => {
    if (!autoSelectedRef.current && home.data && window.innerWidth >= 768) {
      autoSelectedRef.current = true;
      setSelected({ kind: "group" });
    }
  }, [home.data]);

  // Al ver una conversación, sus mensajes quedan marcados como leídos.
  useEffect(() => {
    if (!selected || !latestMessage) return;
    const markKey = `${conversationKey}:${latestMessage.id}`;
    if (lastMarkedRef.current === markKey) return;
    lastMarkedRef.current = markKey;
    void api
      .markConversationRead({
        token,
        peerEmail,
        upToMessageId: latestMessage.id,
      })
      .then(() => {
        void queryClient.invalidateQueries({ queryKey: ["messages-home"] });
      })
      .catch(() => undefined);
  }, [selected, latestMessage, conversationKey, peerEmail, token, queryClient]);

  // Bajar al último mensaje al abrir la conversación y cuando llega uno
  // nuevo si ya se estaba cerca del final (o es propio).
  const prevConversationRef = useRef("");
  useEffect(() => {
    const box = scrollRef.current;
    if (!box || !selected) return;
    const changedConversation = prevConversationRef.current !== conversationKey;
    prevConversationRef.current = conversationKey;
    const nearBottom =
      box.scrollHeight - box.scrollTop - box.clientHeight < 320;
    if (changedConversation || nearBottom || latestMessage?.mine) {
      box.scrollTop = box.scrollHeight;
    }
  }, [messages, selected, conversationKey, latestMessage]);

  const send = useMutation({
    mutationFn: (body: string) => api.sendMessage({ token, peerEmail, body }),
    onSuccess: (data) => {
      setDrafts((prev) => ({ ...prev, [conversationKey]: "" }));
      setSendError("");
      queryClient.setQueryData<{ messages: ChatMessage[]; hasMore: boolean }>(
        ["messages", token, conversationKey, limit],
        (prev) =>
          prev && !prev.messages.some((m) => m.id === data.message.id)
            ? { ...prev, messages: [...prev.messages, data.message] }
            : prev,
      );
      void queryClient.invalidateQueries({ queryKey: ["messages-home"] });
    },
    onError: (err) =>
      setSendError(
        err instanceof Error ? err.message : "No se pudo enviar el mensaje.",
      ),
  });

  const deleteMessage = useMutation({
    mutationFn: (messageId: number) => api.deleteMessage({ token, messageId }),
    onSuccess: () => {
      setConfirmDeleteId(null);
      void queryClient.invalidateQueries({ queryKey: ["messages"] });
      void queryClient.invalidateQueries({ queryKey: ["messages-home"] });
    },
    onError: (err) =>
      setSendError(
        err instanceof Error ? err.message : "No se pudo borrar el mensaje.",
      ),
  });

  const draft = drafts[conversationKey] ?? "";
  const submitDraft = () => {
    const body = draft.trim();
    if (!body || send.isPending) return;
    setSendError("");
    send.mutate(body);
  };

  const contacts = (home.data?.contacts ?? []).filter((contact) => {
    const q = search.trim().toLowerCase();
    return (
      !q ||
      contact.name.toLowerCase().includes(q) ||
      contact.email.toLowerCase().includes(q)
    );
  });

  const selectedTitle =
    selected?.kind === "group"
      ? "Chat del grupo"
      : selected?.kind === "private"
        ? selected.name
        : "";
  const selectedSubtitle =
    selected?.kind === "group"
      ? "Todas las compañeras autorizadas"
      : selected?.kind === "private"
        ? `Privado · solo ${selected.name} y tú`
        : "";

  return (
    <main className="mx-auto w-full max-w-6xl md:px-4 md:py-4">
      <div className="grid h-[calc(100dvh-4.25rem)] md:h-[calc(100dvh-6.5rem)] md:grid-cols-[340px_1fr] md:overflow-hidden md:rounded-2xl md:border md:border-[var(--border)]">
        {/* Lista de conversaciones */}
        <section
          aria-label="Conversaciones"
          className={`min-h-0 flex-col bg-[var(--bg)] md:flex md:border-r md:border-[var(--border)] ${
            selected ? "hidden" : "flex"
          }`}
        >
          <div className="border-b border-[var(--border)] px-4 py-3">
            <h2 className="font-display text-2xl font-extrabold">Mensajes</h2>
            <p className="mt-0.5 text-sm text-[var(--dim)]">
              El chat del grupo es para todas las autorizadas. Los privados
              solo los veis la que envía y la que recibe.
            </p>
            <input
              type="search"
              aria-label="Buscar compañera"
              placeholder="Buscar compañera…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="mt-3 w-full rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 py-2"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto pb-safe">
            {home.isPending ? (
              <p className="px-4 py-8 text-center text-[var(--dim)]">
                Cargando mensajes…
              </p>
            ) : home.error ? (
              <div className="px-4 py-8 text-center">
                <p className="text-[var(--dim)]">
                  {home.error instanceof Error
                    ? home.error.message
                    : "No se pudieron cargar los mensajes."}
                </p>
                <button
                  type="button"
                  className="mt-3 rounded-full border border-[var(--border)] px-5 py-2 font-medium"
                  onClick={() => home.refetch()}
                >
                  Reintentar
                </button>
              </div>
            ) : (
              <>
                <ConversationRow
                  title="Chat del grupo"
                  subtitle="Todas las compañeras autorizadas"
                  avatarLabel="G"
                  avatarEmail="grupo@erasmus"
                  lastMessage={home.data?.group.lastMessage ?? null}
                  unreadCount={home.data?.group.unreadCount ?? 0}
                  active={selected?.kind === "group"}
                  groupPreview
                  onClick={() => selectConversation({ kind: "group" })}
                />
                <h3 className="px-4 pb-1 pt-4 text-sm font-semibold text-[var(--dim)]">
                  Mensajes privados
                </h3>
                {contacts.length === 0 ? (
                  <p className="px-4 py-3 text-sm text-[var(--dim)]">
                    {search.trim()
                      ? "Ninguna compañera coincide con esa búsqueda."
                      : isOrganizer
                        ? "Todavía no hay compañeras autorizadas. Añade sus correos en Ajustes, en «Quién puede entrar», y aparecerán aquí para escribirles en privado."
                        : "Todavía no hay más compañeras autorizadas. Cuando la organizadora autorice sus correos en Ajustes, aparecerán aquí."}
                  </p>
                ) : (
                  contacts.map((contact) => (
                    <ConversationRow
                      key={contact.email}
                      title={contact.name}
                      subtitle={
                        contact.hasAccount
                          ? contact.email
                          : `${contact.email} · aún no ha entrado`
                      }
                      avatarLabel={initialsOf(contact.name)}
                      avatarEmail={contact.email}
                      badge={contact.isOrganizer ? "Organizadora" : undefined}
                      lastMessage={contact.lastMessage}
                      unreadCount={contact.unreadCount}
                      active={
                        selected?.kind === "private" &&
                        selected.email === contact.email
                      }
                      onClick={() =>
                        selectConversation({
                          kind: "private",
                          email: contact.email,
                          name: contact.name,
                        })
                      }
                    />
                  ))
                )}
                <p className="px-4 py-4 text-xs text-[var(--dim)]">
                  Has entrado como {home.data?.me.name || email} ({email}).
                </p>
              </>
            )}
          </div>
        </section>

        {/* Conversación abierta */}
        <section
          aria-label={selected ? `Conversación: ${selectedTitle}` : "Conversación"}
          className={`min-h-0 flex-col bg-[var(--surface)] md:flex ${
            selected ? "flex" : "hidden"
          }`}
        >
          {!selected ? (
            <div className="flex flex-1 items-center justify-center px-6 text-center">
              <div>
                <p className="font-display text-3xl font-bold">
                  Elige una conversación
                </p>
                <p className="mt-2 text-[var(--dim)]">
                  El chat del grupo o un mensaje privado con una compañera.
                </p>
              </div>
            </div>
          ) : (
            <>
              <header className="flex items-center gap-2 border-b border-[var(--border)] bg-[var(--bg)] px-3 py-2.5">
                <button
                  type="button"
                  aria-label="Volver a la lista de mensajes"
                  className="rounded-full px-2 py-1 text-xl leading-none md:hidden"
                  onClick={() => selectConversation(null)}
                >
                  ←
                </button>
                <Avatar
                  label={
                    selected.kind === "group" ? "G" : initialsOf(selected.name)
                  }
                  email={selected.kind === "group" ? "grupo@erasmus" : selected.email}
                />
                <div className="min-w-0">
                  <h2 className="truncate font-semibold leading-tight">
                    {selectedTitle}
                  </h2>
                  <p className="truncate text-sm text-[var(--dim)]">
                    {selectedSubtitle}
                  </p>
                </div>
              </header>

              <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-4">
                {conversation.isPending ? (
                  <p className="py-8 text-center text-[var(--dim)]">
                    Cargando mensajes…
                  </p>
                ) : conversation.error ? (
                  <div className="py-8 text-center">
                    <p className="text-[var(--dim)]">
                      {conversation.error instanceof Error
                        ? conversation.error.message
                        : "No se pudieron cargar los mensajes."}
                    </p>
                    <button
                      type="button"
                      className="mt-3 rounded-full border border-[var(--border)] bg-[var(--bg)] px-5 py-2 font-medium"
                      onClick={() => conversation.refetch()}
                    >
                      Reintentar
                    </button>
                  </div>
                ) : messages.length === 0 ? (
                  <div className="mx-auto max-w-sm py-10 text-center">
                    <p className="font-display text-2xl font-bold">
                      {selected.kind === "group"
                        ? "Todavía no hay mensajes en el grupo"
                        : `Todavía no habéis hablado`}
                    </p>
                    <p className="mt-2 text-sm text-[var(--dim)]">
                      {selected.kind === "group"
                        ? "Escribe el primero: lo verán todas las compañeras autorizadas."
                        : `Escribe el primer mensaje a ${selected.name}. Solo lo veréis vosotras dos.`}
                    </p>
                  </div>
                ) : (
                  <>
                    {conversation.data?.hasMore && limit < 1000 && (
                      <div className="mb-3 text-center">
                        <button
                          type="button"
                          className="rounded-full border border-[var(--border)] bg-[var(--bg)] px-4 py-1.5 text-sm font-medium"
                          onClick={() => setLimit((value) => Math.min(1000, value + 200))}
                        >
                          Ver mensajes anteriores
                        </button>
                      </div>
                    )}
                    <ol className="flex flex-col gap-1.5">
                      {messages.map((message, index) => {
                        const previous = messages[index - 1];
                        const showDay =
                          !previous ||
                          dayKey(previous.createdAt) !== dayKey(message.createdAt);
                        return (
                          <li key={message.id}>
                            {showDay && (
                              <p className="my-3 text-center">
                                <span className="rounded-full bg-[var(--bg)] px-3 py-1 text-xs font-medium text-[var(--dim)]">
                                  {dayLabel(message.createdAt)}
                                </span>
                              </p>
                            )}
                            <div
                              className={`flex ${message.mine ? "justify-end" : "justify-start"}`}
                            >
                              <div
                                className={`max-w-[82%] rounded-2xl px-3.5 py-2 sm:max-w-[70%] ${
                                  message.mine
                                    ? "rounded-br-md bg-[var(--accent)] text-[var(--on-accent)]"
                                    : "rounded-bl-md bg-[var(--bg)] text-[var(--text)]"
                                }`}
                              >
                                {!message.mine && (
                                  <p className="text-xs font-bold text-[var(--accent)]">
                                    {message.senderName}
                                  </p>
                                )}
                                <p className="whitespace-pre-wrap break-words">
                                  {message.body}
                                </p>
                                <p
                                  className={`mt-0.5 text-right text-[11px] ${
                                    message.mine
                                      ? "text-[var(--on-accent)] opacity-80"
                                      : "text-[var(--dim)]"
                                  }`}
                                >
                                  <time dateTime={message.createdAt}>
                                    {message.mine ? "Tú · " : ""}
                                    {formatMessageTime(message.createdAt)}
                                  </time>
                                </p>
                              </div>
                            </div>
                            {message.mine &&
                              (confirmDeleteId === message.id ? (
                                <p className="mt-1 flex items-center justify-end gap-2 text-sm">
                                  <span className="text-[var(--dim)]">
                                    ¿Borrar este mensaje?
                                  </span>
                                  <button
                                    type="button"
                                    className="font-semibold text-[var(--accent-red)]"
                                    disabled={deleteMessage.isPending}
                                    onClick={() => deleteMessage.mutate(message.id)}
                                  >
                                    Sí, borrar
                                  </button>
                                  <button
                                    type="button"
                                    className="font-medium"
                                    onClick={() => setConfirmDeleteId(null)}
                                  >
                                    No
                                  </button>
                                </p>
                              ) : (
                                <p className="mt-0.5 text-right">
                                  <button
                                    type="button"
                                    aria-label="Borrar mi mensaje"
                                    className="text-xs text-[var(--dim)] underline"
                                    onClick={() => setConfirmDeleteId(message.id)}
                                  >
                                    Borrar
                                  </button>
                                </p>
                              ))}
                          </li>
                        );
                      })}
                    </ol>
                  </>
                )}
              </div>

              <form
                className="border-t border-[var(--border)] bg-[var(--bg)] px-3 pb-safe pt-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  submitDraft();
                }}
              >
                {sendError && (
                  <p role="alert" className="mb-2 text-sm font-medium text-[var(--accent-red)]">
                    {sendError}
                  </p>
                )}
                <div className="flex items-end gap-2 pb-2">
                  <label className="sr-only" htmlFor="message-draft">
                    Escribe un mensaje
                  </label>
                  <textarea
                    {...FIELDS.sendMessage.body}
                    id="message-draft"
                    rows={1}
                    placeholder={
                      selected.kind === "group"
                        ? "Mensaje para el grupo…"
                        : `Mensaje privado para ${selected.name}…`
                    }
                    value={draft}
                    onChange={(event) =>
                      setDrafts((prev) => ({
                        ...prev,
                        [conversationKey]: event.target.value,
                      }))
                    }
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault();
                        submitDraft();
                      }
                    }}
                    className="max-h-32 min-h-11 flex-1 resize-y rounded-2xl border border-[var(--border)] bg-[var(--surface)] px-4 py-2.5"
                  />
                  <button
                    type="submit"
                    disabled={!draft.trim() || send.isPending}
                    className="rounded-full bg-[var(--accent)] px-5 py-2.5 font-semibold text-[var(--on-accent)] disabled:opacity-50"
                  >
                    {send.isPending ? "Enviando…" : "Enviar"}
                  </button>
                </div>
                {draft.length > 1800 && (
                  <p className="pb-1 text-right text-xs text-[var(--dim)]">
                    {draft.length.toLocaleString("es-ES")} / 2.000 caracteres
                  </p>
                )}
              </form>
            </>
          )}
        </section>
      </div>
    </main>
  );
}

function ConversationRow({
  title,
  subtitle,
  avatarLabel,
  avatarEmail,
  badge,
  lastMessage,
  unreadCount,
  active,
  groupPreview = false,
  onClick,
}: {
  title: string;
  subtitle: string;
  avatarLabel: string;
  avatarEmail: string;
  badge?: string;
  lastMessage: ChatMessage | null;
  unreadCount: number;
  active: boolean;
  groupPreview?: boolean;
  onClick: () => void;
}) {
  const preview = lastMessage
    ? lastMessage.mine
      ? `Tú: ${lastMessage.body}`
      : groupPreview
        ? `${lastMessage.senderName}: ${lastMessage.body}`
        : lastMessage.body
    : "Sin mensajes todavía";
  return (
    <button
      type="button"
      aria-label={`${title}${unreadCount > 0 ? `, ${unreadCount} sin leer` : ""}`}
      aria-pressed={active}
      className={`flex w-full items-center gap-3 px-4 py-3 text-left ${
        active ? "bg-[var(--surface)]" : ""
      }`}
      onClick={onClick}
    >
      <Avatar label={avatarLabel} email={avatarEmail} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="truncate font-semibold">{title}</span>
          {badge && (
            <span className="shrink-0 rounded-full bg-[var(--surface)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent)]">
              {badge}
            </span>
          )}
          {lastMessage && (
            <time
              dateTime={lastMessage.createdAt}
              className={`ml-auto shrink-0 text-xs ${
                unreadCount > 0
                  ? "font-bold text-[var(--accent)]"
                  : "text-[var(--dim)]"
              }`}
            >
              {formatListTime(lastMessage.createdAt)}
            </time>
          )}
        </span>
        <span className="mt-0.5 flex items-center gap-2">
          <span
            className={`min-w-0 flex-1 truncate text-sm ${
              unreadCount > 0
                ? "font-semibold text-[var(--text)]"
                : "text-[var(--dim)]"
            }`}
          >
            {preview}
          </span>
          {unreadCount > 0 && (
            <span
              aria-hidden="true"
              className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[11px] font-bold text-[var(--on-accent)]"
            >
              {unreadCount > 99 ? "99+" : unreadCount}
            </span>
          )}
        </span>
        <span className="block truncate text-xs text-[var(--dim)]">
          {subtitle}
        </span>
      </span>
    </button>
  );
}

const AVATAR_COLORS = [
  "bg-[#006341]",
  "bg-[#c1272d]",
  "bg-[#8a5a12]",
  "bg-[#2456a6]",
  "bg-[#6d3ba8]",
  "bg-[#0f766e]",
  "bg-[#b03a5b]",
  "bg-[#4d6218]",
];

function Avatar({ label, email }: { label: string; email: string }) {
  let hash = 0;
  for (const char of email) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const color = AVATAR_COLORS[hash % AVATAR_COLORS.length] ?? AVATAR_COLORS[0];
  return (
    <span
      aria-hidden="true"
      className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-sm font-bold text-white ${color}`}
    >
      {label}
    </span>
  );
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.[0] ?? "?";
  const second = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : "";
  return `${first}${second}`.toUpperCase();
}

function dayKey(iso: string): string {
  const date = new Date(iso);
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function isToday(date: Date): boolean {
  const now = new Date();
  return dayKey(date.toISOString()) === dayKey(now.toISOString());
}

function isYesterday(date: Date): boolean {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  return dayKey(date.toISOString()) === dayKey(yesterday.toISOString());
}

function formatClock(date: Date): string {
  return date.toLocaleTimeString("es-ES", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (isToday(date)) return formatClock(date);
  if (isYesterday(date)) return `ayer, ${formatClock(date)}`;
  return `${date.toLocaleDateString("es-ES", {
    day: "numeric",
    month: "short",
  })}, ${formatClock(date)}`;
}

function formatListTime(iso: string): string {
  const date = new Date(iso);
  if (isToday(date)) return formatClock(date);
  if (isYesterday(date)) return "Ayer";
  return date.toLocaleDateString("es-ES", {
    day: "numeric",
    month: "short",
  });
}

function dayLabel(iso: string): string {
  const date = new Date(iso);
  if (isToday(date)) return "Hoy";
  if (isYesterday(date)) return "Ayer";
  return date.toLocaleDateString("es-ES", {
    weekday: "long",
    day: "numeric",
    month: "long",
  });
}

function AlbumChip({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      className={`rounded-full px-4 py-2 text-sm font-medium ${
        active
          ? "bg-[var(--accent)] text-[var(--on-accent)]"
          : "border border-[var(--border)] bg-[var(--surface)]"
      }`}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Modales                                                             */
/* ------------------------------------------------------------------ */

function ModalShell({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <div
      className="fixed inset-0 z-40 flex items-end justify-center bg-black/50 sm:items-center"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={onClose}
    >
      <div
        className="max-h-[88vh] w-full max-w-md overflow-y-auto rounded-t-3xl bg-[var(--bg)] p-5 pb-safe text-[var(--text)] sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="font-display text-2xl font-bold">{title}</h2>
          <button
            type="button"
            aria-label="Cerrar"
            className="rounded-full border border-[var(--border)] px-3 py-1 text-lg"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function AlbumModal({
  token,
  modal,
  onClose,
  onDone,
}: {
  token: string;
  modal: { mode: "create" } | { mode: "rename"; album: Album };
  onClose: () => void;
  onDone: () => void;
}) {
  const [name, setName] = useState(modal.mode === "rename" ? modal.album.name : "");
  const [error, setError] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const create = useMutation({
    mutationFn: (value: string) => api.createAlbum({ token, name: value }),
    onError: () => setError("No se pudo crear el álbum."),
    onSuccess: onDone,
  });
  const rename = useMutation({
    mutationFn: (value: string) =>
      api.renameAlbum({
        token,
        albumId: modal.mode === "rename" ? modal.album.id : 0,
        name: value,
      }),
    onError: () => setError("No se pudo renombrar el álbum."),
    onSuccess: onDone,
  });
  const remove = useMutation({
    mutationFn: () =>
      api.deleteAlbum({ token, albumId: modal.mode === "rename" ? modal.album.id : 0 }),
    onError: () => setError("No se pudo borrar el álbum."),
    onSuccess: onDone,
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const value = name.trim();
    if (!value) {
      setError("El álbum necesita un nombre.");
      return;
    }
    if (modal.mode === "create") create.mutate(value);
    else rename.mutate(value);
  };

  return (
    <ModalShell
      title={modal.mode === "create" ? "Nuevo álbum" : "Editar álbum"}
      onClose={onClose}
    >
      <form onSubmit={submit} className="flex flex-col gap-3">
        <div>
          <label htmlFor="album-name" className="mb-1 block text-sm font-medium">
            Nombre del álbum
          </label>
          {modal.mode === "create" ? (
            <input
              {...FIELDS.createAlbum.name}
              id="album-name"
              type="text"
              placeholder="Ej.: Roma, Florencia, La nieve en los Alpes…"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
            />
          ) : (
            <input
              {...FIELDS.renameAlbum.name}
              id="album-name"
              type="text"
              placeholder="Ej.: Roma, Florencia, La nieve en los Alpes…"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
            />
          )}
        </div>
        {error && (
          <p role="alert" className="text-sm font-medium text-[var(--accent-red)]">
            {error}
          </p>
        )}
        <button
          type="submit"
          disabled={create.isPending || rename.isPending}
          className="rounded-full bg-[var(--accent)] px-6 py-3 font-semibold text-[var(--on-accent)] disabled:opacity-60"
        >
          {modal.mode === "create" ? "Crear álbum" : "Guardar nombre"}
        </button>
      </form>
      {modal.mode === "rename" && (
        <div className="mt-6 border-t border-[var(--border)] pt-4">
          {confirmingDelete ? (
            <div className="flex flex-col gap-2">
              <p className="text-sm">
                ¿Borrar «{modal.album.name}»? Sus fotos y vídeos no se borran:
                pasan a «Sin álbum».
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="flex-1 rounded-full bg-[var(--accent-red)] px-4 py-2 font-semibold text-white disabled:opacity-60"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate()}
                >
                  Sí, borrar álbum
                </button>
                <button
                  type="button"
                  className="flex-1 rounded-full border border-[var(--border)] px-4 py-2 font-medium"
                  onClick={() => setConfirmingDelete(false)}
                >
                  Cancelar
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="w-full rounded-full border border-[var(--accent-red)] px-4 py-2 font-medium text-[var(--accent-red)]"
              onClick={() => setConfirmingDelete(true)}
            >
              Borrar este álbum
            </button>
          )}
        </div>
      )}
    </ModalShell>
  );
}

function MoveModal({
  token,
  albums,
  photoIds,
  onClose,
  onDone,
}: {
  token: string;
  albums: Album[];
  photoIds: number[];
  onClose: () => void;
  onDone: () => void;
}) {
  const [error, setError] = useState("");
  const move = useMutation({
    mutationFn: (albumId: number | null) => api.movePhotos({ token, photoIds, albumId }),
    onError: () => setError("No se pudieron mover los elementos."),
    onSuccess: onDone,
  });
  return (
    <ModalShell title="Mover a…" onClose={onClose}>
      <div className="flex flex-col gap-2">
        <button
          type="button"
          className="rounded-xl border border-[var(--border)] px-4 py-3 text-left font-medium disabled:opacity-60"
          disabled={move.isPending}
          onClick={() => move.mutate(null)}
        >
          Sin álbum
        </button>
        {albums.map((album) => (
          <button
            key={album.id}
            type="button"
            className="rounded-xl border border-[var(--border)] px-4 py-3 text-left font-medium disabled:opacity-60"
            disabled={move.isPending}
            onClick={() => move.mutate(album.id)}
          >
            {album.name}
            <span className="text-[var(--dim)]"> · {album.count} elementos</span>
          </button>
        ))}
        {error && (
          <p role="alert" className="text-sm font-medium text-[var(--accent-red)]">
            {error}
          </p>
        )}
      </div>
    </ModalShell>
  );
}

function MembersSection({ token }: { token: string }) {
  const queryClient = useQueryClient();
  const members = useQuery({
    queryKey: ["members", token],
    queryFn: () => api.getMembers({ token }),
  });
  const [emailsText, setEmailsText] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const save = useMutation({
    mutationFn: (emails: string[]) => api.setAllowedEmails({ token, emails }),
    onSuccess: (result) => {
      setEmailsText(result.allowedEmails.join("\n"));
      setMessage(
        result.allowedEmails.length === 0
          ? "Lista guardada: de momento solo entras tú."
          : `Lista guardada: pueden entrar ${result.allowedEmails.length} ${result.allowedEmails.length === 1 ? "compañera" : "compañeras"} además de ti.`,
      );
      setError("");
      void queryClient.invalidateQueries({ queryKey: ["members"] });
    },
    onError: (err) =>
      setError(err instanceof Error ? err.message : "No se pudo guardar la lista."),
  });

  const value = emailsText ?? (members.data?.allowedEmails.join("\n") ?? "");

  return (
    <div className="border-t border-[var(--border)] pt-4">
      <p className="mb-1 text-sm font-medium">Quién puede entrar</p>
      <p className="text-sm text-[var(--dim)]">
        Solo entras tú
        {members.data?.organizerEmail ? ` (${members.data.organizerEmail})` : ""} y
        los correos que pongas aquí, uno por línea. Crear una cuenta no basta:
        si un correo no está en esta lista, no verá ni una foto. Añade los
        correos de tus compañeras y diles que se creen su cuenta con ese
        mismo correo.
      </p>
      <label htmlFor="settings-allowed-emails" className="mb-1 mt-3 block text-sm font-medium">
        Correos autorizados
      </label>
      <textarea
        id="settings-allowed-emails"
        rows={6}
        placeholder={"lucia@correo.com\nmarta@correo.com"}
        value={value}
        onChange={(e) => setEmailsText(e.target.value)}
        className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
      />
      {message && (
        <p role="status" className="mt-2 text-sm font-medium text-[var(--accent)]">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm font-medium text-[var(--accent-red)]">
          {error}
        </p>
      )}
      <button
        type="button"
        disabled={save.isPending || members.isPending}
        className="mt-3 rounded-full bg-[var(--accent)] px-6 py-3 font-semibold text-[var(--on-accent)] disabled:opacity-60"
        onClick={() => {
          const emails = value
            .split(/[\n,;]+/)
            .map((email) => email.trim().toLowerCase())
            .filter(Boolean);
          const invalid = emails.find((email) => !email.includes("@"));
          if (invalid) {
            setError(`«${invalid}» no parece un correo válido.`);
            setMessage("");
            return;
          }
          setError("");
          setMessage("");
          save.mutate(emails);
        }}
      >
        Guardar quién puede entrar
      </button>
    </div>
  );
}

function SettingsModal({
  token,
  name,
  email,
  legacyPublicCount,
  isOrganizer,
  onNameChange,
  onChanged,
  onClose,
  onSignOut,
}: {
  token: string;
  name: string;
  email: string;
  legacyPublicCount: number;
  isOrganizer: boolean;
  onNameChange: (name: string) => void;
  onChanged: () => void;
  onClose: () => void;
  onSignOut: () => void;
}) {
  const [nameInput, setNameInput] = useState(name);
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const saveName = useMutation({
    mutationFn: (value: string) => api.updateAccount({ token, name: value }),
    onError: (err) =>
      setError(err instanceof Error ? err.message : "No se pudo guardar el nombre."),
    onSuccess: (result) => {
      onNameChange(result.name);
      setMessage("Nombre guardado.");
      setError("");
    },
  });

  const changePassword = useMutation({
    mutationFn: (value: string) => api.updateAccount({ token, newPassword: value }),
    onError: (err) =>
      setError(err instanceof Error ? err.message : "No se pudo cambiar la contraseña."),
    onSuccess: () => {
      setMessage("Contraseña cambiada. La próxima vez entra con la nueva.");
      setError("");
      setNewPassword("");
      setConfirmPassword("");
    },
  });

  const submitPassword = (event: FormEvent) => {
    event.preventDefault();
    setMessage("");
    setError("");
    if (newPassword.length < 6) {
      setError("La contraseña nueva debe tener al menos 6 caracteres.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("Las dos contraseñas no coinciden.");
      return;
    }
    changePassword.mutate(newPassword);
  };

  return (
    <ModalShell title="Ajustes" onClose={onClose}>
      <div className="flex flex-col gap-6">
        <div>
          <p className="mb-1 text-sm font-medium">Tu cuenta</p>
          <p className="text-sm text-[var(--dim)]">
            {name ? `${name} · ` : ""}
            {email}
          </p>
          <p className="mt-1 text-xs text-[var(--dim)]">
            Es tu cuenta personal de la galería: solo tú entras con ella.
          </p>
        </div>

        <div>
          <label htmlFor="settings-name" className="mb-1 block text-sm font-medium">
            Tu nombre
          </label>
          <div className="flex gap-2">
            <input
              {...FIELDS.updateAccount.name}
              id="settings-name"
              type="text"
              placeholder="Ej.: Lucía"
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              className="flex-1 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
            />
            <button
              type="button"
              disabled={saveName.isPending}
              className="rounded-full border border-[var(--border)] px-4 py-2 font-medium disabled:opacity-60"
              onClick={() => {
                const value = nameInput.trim();
                if (!value) {
                  setError("El nombre no puede quedar vacío.");
                  setMessage("");
                  return;
                }
                setError("");
                setMessage("");
                saveName.mutate(value);
              }}
            >
              Guardar
            </button>
          </div>
          <p className="mt-1 text-xs text-[var(--dim)]">
            Firma las fotos y los vídeos que subas desde este móvil.
          </p>
        </div>

        <form onSubmit={submitPassword} className="flex flex-col gap-3">
          <div>
            <label htmlFor="settings-new-password" className="mb-1 block text-sm font-medium">
              Cambiar mi contraseña
            </label>
            <input
              {...FIELDS.updateAccount.newPassword}
              id="settings-new-password"
              type="password"
              autoComplete="new-password"
              placeholder="Contraseña nueva (mínimo 6 caracteres)"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
            />
          </div>
          <div>
            <label htmlFor="settings-confirm-password" className="mb-1 block text-sm font-medium">
              Repite la contraseña nueva
            </label>
            <input
              {...FIELDS.updateAccount.newPassword}
              id="settings-confirm-password"
              type="password"
              autoComplete="new-password"
              placeholder="La misma contraseña otra vez"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3"
            />
          </div>
          <button
            type="submit"
            disabled={changePassword.isPending}
            className="rounded-full bg-[var(--accent)] px-6 py-3 font-semibold text-[var(--on-accent)] disabled:opacity-60"
          >
            Cambiar contraseña
          </button>
        </form>

        {isOrganizer && <MembersSection token={token} />}

        {/* Solo la organizadora: las compañeras no ven estos textos. */}
        {isOrganizer && (
        <div className="border-t border-[var(--border)] pt-4">
          <p className="mb-1 text-sm font-medium">Fotos y vídeos privados en Cloudinary</p>
          <p className="text-sm text-[var(--dim)]">
            Se guardan en vuestra cuenta de Cloudinary como archivos privados
            (authenticated), en la carpeta «erasmus-italia-26». Sin entrar con
            una cuenta autorizada no se pueden ver: la URL directa sin firma
            no funciona, y el servidor solo entrega enlaces firmados que
            caducan a la hora, para las miniaturas, el visor, los vídeos y
            las descargas. Si borráis algo en la app, el archivo se destruye
            también en Cloudinary. Ojo: si alguien comparte un enlace dentro
            de esa hora, quien lo reciba podrá ver esa foto concreta hasta
            que caduque, así que no compartáis enlaces fuera del grupo.
          </p>
          {legacyPublicCount > 0 && (
            <div className="mt-3">
              <p className="mb-2 text-sm text-[var(--dim)]">
                Quedan {legacyPublicCount.toLocaleString("es-ES")} archivos
                antiguos con enlace público, de antes del modo privado.
                {isOrganizer ? "" : " La organizadora puede hacerlos privados desde su cuenta."}
              </p>
              {isOrganizer && (
                <MigrateLegacyButton
                  token={token}
                  count={legacyPublicCount}
                  onDone={onChanged}
                />
              )}
            </div>
          )}
          {isOrganizer && (
            <div className="mt-4">
              <p className="mb-1 text-sm font-medium">Claves del servidor</p>
              <p className="text-xs text-[var(--dim)]">
                Las claves de Supabase y de Cloudinary viven solo en las
                variables de entorno de Vercel (SUPABASE_PUBLISHABLE_KEY,
                SUPABASE_SECRET_KEY, CLOUDINARY_API_KEY y
                CLOUDINARY_API_SECRET), nunca en el código ni en esta app.
                Si regeneráis alguna, se cambia allí, en Settings →
                Environment Variables, y se vuelve a desplegar.
              </p>
            </div>
          )}
        </div>
        )}

        {message && (
          <p role="status" className="text-sm font-medium text-[var(--accent)]">
            {message}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm font-medium text-[var(--accent-red)]">
            {error}
          </p>
        )}

        <div className="flex flex-col gap-3 border-t border-[var(--border)] pt-4">
          <InstallButton />
          <button
            type="button"
            className="rounded-full border border-[var(--border)] px-4 py-2 font-medium"
            onClick={onSignOut}
          >
            Cerrar sesión en este móvil
          </button>
        </div>
      </div>
    </ModalShell>
  );
}

/* ------------------------------------------------------------------ */
/* Visor a pantalla completa                                           */
/* ------------------------------------------------------------------ */

function Lightbox({
  token,
  albums,
  photos,
  index,
  onClose,
  onNavigate,
  onChanged,
  onMove,
  onDelete,
}: {
  token: string;
  albums: Album[];
  photos: Photo[];
  index: number;
  onClose: () => void;
  onNavigate: (index: number) => void;
  onChanged: () => void;
  onMove: (photo: Photo) => void;
  onDelete: (photo: Photo) => void;
}) {
  const photo = photos[index];
  const [caption, setCaption] = useState("");
  const [author, setAuthor] = useState("");
  const [error, setError] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const touchX = useRef<number | null>(null);

  useEffect(() => {
    if (photo) {
      setCaption(photo.caption);
      setAuthor(photo.author);
      setConfirmingDelete(false);
      setError("");
    }
  }, [photo?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
      if (event.key === "ArrowRight" && index < photos.length - 1) onNavigate(index + 1);
      if (event.key === "ArrowLeft" && index > 0) onNavigate(index - 1);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [index, photos.length, onClose, onNavigate]);

  const update = useMutation({
    mutationFn: (args: { caption?: string; author?: string; favorite?: boolean }) =>
      api.updatePhoto({ token, photoId: photo ? photo.id : 0, ...args }),
    onError: () => setError("No se pudo guardar el cambio."),
    onSettled: onChanged,
  });

  if (!photo) return null;
  const albumName =
    photo.albumId == null
      ? "Sin álbum"
      : (albums.find((a) => a.id === photo.albumId)?.name ?? "Sin álbum");

  const onTouchEnd = (event: TouchEvent) => {
    if (touchX.current === null) return;
    // Al usar los controles del vídeo no se cambia de elemento deslizando.
    if ((event.target as HTMLElement).closest("video")) {
      touchX.current = null;
      return;
    }
    const endX = event.changedTouches[0]?.clientX ?? touchX.current;
    const delta = endX - touchX.current;
    touchX.current = null;
    if (delta < -40 && index < photos.length - 1) onNavigate(index + 1);
    else if (delta > 40 && index > 0) onNavigate(index - 1);
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black text-white">
      <div className="flex items-center gap-2 px-4 pb-2 pt-safe">
        <span className="text-sm text-white/70" role="status">
          {index + 1} de {photos.length}
        </span>
        <div className="ml-auto flex gap-2">
          <button
            type="button"
            aria-label={photo.favorite ? "Quitar de favoritas" : "Marcar como favorita"}
            className="rounded-full bg-white/10 px-4 py-2 text-lg"
            onClick={() => update.mutate({ favorite: !photo.favorite })}
          >
            <span className={photo.favorite ? "text-[var(--gold)]" : ""}>★</span>
          </button>
          <button
            type="button"
            aria-label={`Descargar ${photo.name}`}
            className="rounded-full bg-white/10 px-4 py-2 font-medium"
            onClick={async () => {
              try {
                const { downloads } = await api.getDownloadUrls({
                  token,
                  photoIds: [photo.id],
                });
                const download = downloads[0];
                if (!download) throw new Error("No se pudo preparar la descarga.");
                const a = document.createElement("a");
                a.href = download.url;
                a.download = download.name;
                a.target = "_blank";
                a.rel = "noreferrer";
                document.body.appendChild(a);
                a.click();
                a.remove();
              } catch (err) {
                setError(
                  err instanceof Error ? err.message : "No se pudo preparar la descarga.",
                );
              }
            }}
          >
            Descargar
          </button>
          <button
            type="button"
            aria-label="Cerrar visor"
            className="rounded-full bg-white/10 px-4 py-2 text-lg"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
      </div>

      <div
        className="relative flex min-h-0 flex-1 items-center justify-center"
        onTouchStart={(e) => {
          touchX.current = e.touches[0]?.clientX ?? null;
        }}
        onTouchEnd={onTouchEnd}
      >
        {photo.kind === "video" ? (
          <video
            key={photo.id}
            src={photo.fullUrl}
            poster={photo.thumbUrl}
            controls
            playsInline
            preload="metadata"
            aria-label={photo.caption || photo.name}
            className="max-h-full max-w-full"
          />
        ) : (
          <img
            src={photo.fullUrl}
            alt={photo.caption || photo.name}
            className="max-h-full max-w-full object-contain"
          />
        )}
        {index > 0 && (
          <button
            type="button"
            aria-label="Anterior"
            className="absolute left-2 top-1/2 -translate-y-1/2 rounded-full bg-black/50 px-4 py-3 text-2xl"
            onClick={() => onNavigate(index - 1)}
          >
            ‹
          </button>
        )}
        {index < photos.length - 1 && (
          <button
            type="button"
            aria-label="Siguiente"
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full bg-black/50 px-4 py-3 text-2xl"
            onClick={() => onNavigate(index + 1)}
          >
            ›
          </button>
        )}
      </div>

      <div className="max-h-[38vh] overflow-y-auto px-4 pb-safe pt-2">
        <p className="text-sm text-white/70">
          {albumName} · {formatDate(photo.createdAt)}
          {photo.author
            ? ` · ${photo.kind === "video" ? "Vídeo" : "Foto"} de ${photo.author}`
            : ""}
          {photo.kind === "video" && photo.durationSec
            ? ` · ${formatDuration(photo.durationSec)}`
            : ""}{" "}
          · {formatBytes(photo.sizeBytes)}
        </p>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          <div>
            <label htmlFor="lightbox-caption" className="mb-1 block text-xs text-white/70">
              {photo.kind === "video" ? "Pie del vídeo" : "Pie de foto"}
            </label>
            <input
              {...FIELDS.updatePhoto.caption}
              id="lightbox-caption"
              type="text"
              placeholder="Ej.: Atardecer en el Coliseo"
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
              className="w-full rounded-lg bg-white/10 px-3 py-2 text-white placeholder:text-white/40"
            />
          </div>
          <div>
            <label htmlFor="lightbox-author" className="mb-1 block text-xs text-white/70">
              Autora
            </label>
            <input
              {...FIELDS.updatePhoto.author}
              id="lightbox-author"
              type="text"
              placeholder={photo.kind === "video" ? "Quién grabó el vídeo" : "Quién hizo la foto"}
              value={author}
              onChange={(e) => setAuthor(e.target.value)}
              className="w-full rounded-lg bg-white/10 px-3 py-2 text-white placeholder:text-white/40"
            />
          </div>
        </div>
        {error && (
          <p role="alert" className="mt-2 text-sm font-medium text-red-300">
            {error}
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2 pb-3">
          <button
            type="button"
            className="rounded-full bg-white px-5 py-2 font-semibold text-black disabled:opacity-60"
            disabled={update.isPending}
            onClick={() => update.mutate({ caption: caption.trim(), author: author.trim() })}
          >
            Guardar pie y autora
          </button>
          <button
            type="button"
            className="rounded-full bg-white/10 px-5 py-2 font-medium"
            onClick={() => onMove(photo)}
          >
            Mover a álbum
          </button>
          {confirmingDelete ? (
            <>
              <span className="self-center text-sm">
                {photo.kind === "video"
                  ? "¿Borrar este vídeo de la galería?"
                  : "¿Borrar esta foto de la galería?"}
                {photo.inCloudinary
                  ? " El archivo se destruirá también en Cloudinary, para siempre."
                  : " Se borrará para siempre."}
              </span>
              <button
                type="button"
                className="rounded-full bg-[var(--accent-red)] px-5 py-2 font-semibold text-white"
                onClick={() => onDelete(photo)}
              >
                Sí, borrar
              </button>
              <button
                type="button"
                className="rounded-full bg-white/10 px-5 py-2 font-medium"
                onClick={() => setConfirmingDelete(false)}
              >
                Cancelar
              </button>
            </>
          ) : (
            <button
              type="button"
              className="rounded-full bg-white/10 px-5 py-2 font-medium text-red-300"
              onClick={() => setConfirmingDelete(true)}
            >
              {photo.kind === "video" ? "Borrar vídeo" : "Borrar foto"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Utilidades                                                          */
/* ------------------------------------------------------------------ */

type PreparedPhoto = {
  name: string;
  /** Archivo listo para subir a Cloudinary (ya comprimido si hacía falta). */
  file: File;
};

/**
 * Comprime una foto en el navegador antes de subirla a Cloudinary,
 * cuidando la nitidez:
 * - lado largo máximo de 2048 px (no se agranda nunca una foto pequeña);
 * - reducción por pasos con suavizado de alta calidad, que conserva el
 *   detalle mejor que un único salto grande;
 * - JPEG con calidad 0,86; solo si una foto muy detallada sigue pasando
 *   de ~550 KB se baja un poco la calidad (0,82 y, en el peor caso,
 *   0,78), sin tocar más la resolución;
 * - si la foto ya viene pequeña y ligera, se guarda tal cual, sin
 *   recomprimir, para no perder nada;
 * - la miniatura de 480 px la sirve Cloudinary como transformación, así
 *   que no hay que subirla aparte.
 * Al pasar por el lienzo también se pierde el EXIF (ubicación incluida).
 */
async function preparePhotoForUpload(file: File): Promise<PreparedPhoto> {
  const decoded = await decodeImage(file);
  if (!decoded) {
    // Formato que este navegador no sabe abrir (p. ej. HEIC en algunos
    // Android): se sube el original tal cual a Cloudinary, que lo
    // convierte al servirlo, para no bloquear la subida.
    return { name: file.name, file };
  }
  try {
    const { source, width, height } = decoded;
    const fullCanvas = renderScaled(source, width, height, MAX_PHOTO_SIDE);

    const alreadySmall =
      Math.max(width, height) <= MAX_PHOTO_SIDE &&
      file.size <= 550 * 1024 &&
      (file.type === "image/jpeg" || file.type === "image/webp" || file.type === "image/png");
    // GIF animados y SVG se guardan tal cual: pasarlos por el lienzo los
    // dejaría en una imagen fija o rasterizada.
    const keepAsIs = alreadySmall || file.type === "image/gif" || file.type === "image/svg+xml";

    let fullBlob: Blob = file;
    if (!keepAsIs) {
      let encoded = await encodeJpeg(fullCanvas, 0.86);
      if (encoded.size > 550 * 1024) encoded = await encodeJpeg(fullCanvas, 0.82);
      if (encoded.size > 550 * 1024) encoded = await encodeJpeg(fullCanvas, 0.78);
      // Si comprimir no ahorra nada y la resolución ya era la buena, se
      // conserva el original, que es el más nítido.
      if (encoded.size < file.size || Math.max(width, height) > MAX_PHOTO_SIDE) {
        fullBlob = encoded;
      }
    }

    const converted = fullBlob !== file;
    const name = converted
      ? /\.[^.]+$/.test(file.name)
        ? file.name.replace(/\.[^.]+$/, ".jpg")
        : `${file.name}.jpg`
      : file.name;
    return {
      name,
      file: converted
        ? new File([fullBlob], name, { type: "image/jpeg" })
        : file,
    };
  } finally {
    decoded.close();
  }
}

/** Foto o vídeo según el tipo del archivo (con la extensión de reserva). */
function mediaKindOf(file: File): MediaKind | null {
  if (file.type.startsWith("image/")) return "image";
  if (file.type.startsWith("video/")) return "video";
  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (["jpg", "jpeg", "png", "webp", "gif", "heic", "heif", "avif"].includes(extension)) {
    return "image";
  }
  if (["mp4", "mov", "webm", "m4v", "3gp", "mkv", "avi"].includes(extension)) {
    return "video";
  }
  return null;
}

/** «1.200 fotos y 80 vídeos» para el aviso de lote grande. */
function describeBatch(files: File[]): string {
  let photos = 0;
  let videos = 0;
  for (const file of files) {
    if (mediaKindOf(file) === "video") videos += 1;
    else photos += 1;
  }
  const parts: string[] = [];
  if (photos > 0) {
    parts.push(`${photos.toLocaleString("es-ES")} ${photos === 1 ? "foto" : "fotos"}`);
  }
  if (videos > 0) {
    parts.push(`${videos.toLocaleString("es-ES")} ${videos === 1 ? "vídeo" : "vídeos"}`);
  }
  return parts.join(" y ");
}

type CloudinaryUploadResult = {
  publicId: string;
  secureUrl: string;
  format: string;
  bytes: number;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  version: number | null;
};

type UploadSignature = ApiResponse<typeof api, "signUpload">;

/**
 * Sube un archivo directo a Cloudinary como archivo privado
 * (authenticated), con la firma que ha emitido el servidor de la app tras
 * comprobar la sesión: la clave secreta nunca llega al móvil. Ante un
 * corte de red o un error temporal de Cloudinary se reintenta un par de
 * veces antes de darlo por fallido, porque en tandas de cientos siempre
 * hay algún tropiezo.
 */
async function uploadToCloudinary(
  file: File,
  kind: MediaKind,
  uploadSignature: UploadSignature,
  onProgress: (percent: number) => void,
): Promise<CloudinaryUploadResult> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await uploadToCloudinaryOnce(file, kind, uploadSignature, onProgress);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error("Error de subida");
      const retryable = (error as { retryable?: boolean }).retryable === true;
      if (!retryable || attempt === 2) break;
      onProgress(0);
      await new Promise((resolve) => window.setTimeout(resolve, 1500 * (attempt + 1)));
    }
  }
  throw lastError ?? new Error(`No se pudo subir «${file.name}».`);
}

function uploadToCloudinaryOnce(
  file: File,
  kind: MediaKind,
  uploadSignature: UploadSignature,
  onProgress: (percent: number) => void,
): Promise<CloudinaryUploadResult> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append("file", file);
    // Exactamente los parámetros que firmó el servidor, ni uno más: si se
    // cambiara cualquiera (tipo, carpeta, formatos, miniatura), Cloudinary
    // rechazaría la subida por firma inválida.
    form.append("api_key", uploadSignature.apiKey);
    form.append("timestamp", String(uploadSignature.timestamp));
    form.append("signature", uploadSignature.signature);
    form.append("type", "authenticated");
    form.append("asset_folder", uploadSignature.assetFolder);
    form.append("eager", uploadSignature.eager);
    form.append("allowed_formats", uploadSignature.allowedFormats);
    form.append("overwrite", "false");
    form.append("unique_filename", "true");
    form.append("use_filename", "false");
    const xhr = new XMLHttpRequest();
    xhr.open(
      "POST",
      `https://api.cloudinary.com/v1_1/${uploadSignature.cloudName}/${kind}/upload`,
    );
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };
    xhr.onerror = () => {
      const error = new Error(
        `Se cortó la conexión subiendo «${file.name}». Revisa la wifi y prueba otra vez.`,
      ) as Error & { retryable?: boolean };
      error.retryable = true;
      reject(error);
    };
    xhr.onload = () => {
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(xhr.responseText) as Record<string, unknown>;
      } catch {
        json = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && json) {
        const publicId = json.public_id;
        const secureUrl = json.secure_url;
        if (typeof publicId === "string" && typeof secureUrl === "string") {
          onProgress(100);
          resolve({
            publicId,
            secureUrl,
            format: typeof json.format === "string" ? json.format : "",
            bytes: typeof json.bytes === "number" ? json.bytes : file.size,
            width: typeof json.width === "number" ? json.width : null,
            height: typeof json.height === "number" ? json.height : null,
            durationSec: typeof json.duration === "number" ? json.duration : null,
            version: typeof json.version === "number" ? json.version : null,
          });
          return;
        }
      }
      const detail =
        json &&
        typeof json.error === "object" &&
        json.error !== null &&
        typeof (json.error as Record<string, unknown>).message === "string"
          ? ((json.error as Record<string, unknown>).message as string)
          : "";
      const error = new Error(
        detail
          ? `Cloudinary rechazó «${file.name}»: ${detail}`
          : `Cloudinary no aceptó «${file.name}» (error ${xhr.status}).`,
      ) as Error & { retryable?: boolean };
      // 5xx y 429 son temporales; un 4xx (firma, formato, tamaño) no se
      // arregla reintentando.
      error.retryable = xhr.status >= 500 || xhr.status === 429;
      reject(error);
    };
    xhr.send(form);
  });
}

type DecodedImage = {
  source: CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
};

async function decodeImage(file: File): Promise<DecodedImage | null> {
  try {
    // "from-image" aplica la orientación EXIF para que las fotos verticales
    // del móvil no salgan giradas al comprimirlas.
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    if (bitmap.width > 0 && bitmap.height > 0) {
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => bitmap.close(),
      };
    }
    bitmap.close();
  } catch {
    // Se prueba con un elemento de imagen, que abre algunos formatos más.
  }
  try {
    const url = URL.createObjectURL(file);
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("no se pudo abrir la imagen"));
      img.src = url;
    });
    if (image.naturalWidth === 0 || image.naturalHeight === 0) {
      URL.revokeObjectURL(url);
      return null;
    }
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    };
  } catch {
    return null;
  }
}

/**
 * Dibuja la imagen con el lado largo como máximo `maxSide`, reduciendo por
 * mitades con suavizado de alta calidad: así el detalle se conserva y la
 * foto no se ve borrosa. El fondo blanco evita que las transparencias
 * salgan negras al guardar en JPEG.
 */
function renderScaled(
  source: CanvasImageSource,
  width: number,
  height: number,
  maxSide: number,
): HTMLCanvasElement {
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));

  let current: CanvasImageSource = source;
  let currentWidth = width;
  let currentHeight = height;
  while (Math.max(currentWidth, currentHeight) / 2 >= Math.max(targetWidth, targetHeight)) {
    const nextWidth = Math.max(1, Math.round(currentWidth / 2));
    const nextHeight = Math.max(1, Math.round(currentHeight / 2));
    const step = document.createElement("canvas");
    step.width = nextWidth;
    step.height = nextHeight;
    const stepContext = step.getContext("2d");
    if (!stepContext) break;
    stepContext.imageSmoothingEnabled = true;
    stepContext.imageSmoothingQuality = "high";
    stepContext.drawImage(current, 0, 0, nextWidth, nextHeight);
    current = step;
    currentWidth = nextWidth;
    currentHeight = nextHeight;
  }

  const canvas = document.createElement("canvas");
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("sin contexto 2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, targetWidth, targetHeight);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(current, 0, 0, targetWidth, targetHeight);
  return canvas;
}

async function encodeJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", quality),
  );
  if (!blob) throw new Error("no se pudo comprimir la foto");
  return blob;
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("es-ES", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  if (minutes < 60) return `${minutes}:${String(rest).padStart(2, "0")}`;
  const hours = Math.floor(minutes / 60);
  return `${hours}:${String(minutes % 60).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

function formatBytes(bytes: number): string {
  if (!bytes) return "0 KB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2).replace(".", ",")} GB`;
}
