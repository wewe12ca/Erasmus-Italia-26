// Service worker de Erasmus Italia 26.
//
// Solo cachea la carcasa de la app (HTML y archivos estáticos con hash)
// para que se pueda instalar y abrir rápido. Nunca cachea /api ni las
// fotos/vídeos de Cloudinary: son privados, llevan enlaces firmados que
// caducan a la hora y no deben quedar guardados en el dispositivo.

const CACHE_NAME = "erasmus-italia-26-v1";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Solo mismo origen y solo GET: la API y Cloudinary van siempre a red.
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;

  if (event.request.mode === "navigate") {
    // Red primero para recoger siempre la última versión; la copia
    // guardada solo sirve si no hay conexión.
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put("/index.html", copy));
          return response;
        })
        .catch(() => caches.match("/index.html")),
    );
    return;
  }

  // Archivos estáticos (JS/CSS con hash, iconos, manifiesto): caché
  // primero y, si no están, red y se guardan para la próxima vez.
  event.respondWith(
    caches.match(event.request).then(
      (cached) =>
        cached ??
        fetch(event.request).then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        }),
    ),
  );
});
