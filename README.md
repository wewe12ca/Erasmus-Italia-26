# ITALIA 2026 🇮🇹

Galería privada de fotos y vídeos cortos del Erasmus, solo para el grupo.
Cada compañera entra con su propia cuenta (correo y contraseña) y solo ve
la galería si la organizadora ha autorizado su correo.

- **Cuentas:** Supabase Auth, proyecto `erasmus-italia-26`. El botón
  «¿ha olvidado su clave?» de la pantalla de acceso envía el correo de
  restablecimiento de Supabase; al pulsar el enlace se vuelve a la app
  y se crea la clave nueva. Para que ese enlace (y el de confirmación
  de cuenta) aterrice en la app, en Supabase → Authentication → URL
  Configuration la **Site URL** tiene que ser la dirección pública de
  la app (`https://erasmus-italia-26.vercel.app`).
- **Fotos y vídeos:** Cloudinary (nube `zifxu9u3`, carpeta
  `erasmus-italia-26`) como archivos **authenticated**: privados, sin URL
  pública. El servidor firma cada subida y cada enlace para ver,
  reproducir o descargar, y esos enlaces caducan a la hora.
- **Álbumes, fichas y lista de correos autorizados:** tablas `erasmus_*`
  en el mismo proyecto Supabase, con Row Level Security y sin políticas:
  solo el servidor de la app puede tocarlas.
- **Mensajes:** chat del grupo para todas las compañeras autorizadas y
  mensajes privados uno a uno que solo ven la que envía y la que recibe
  (comprobado en el servidor en cada acción). Se guardan en las tablas
  `erasmus_messages`, `erasmus_member_profiles` y
  `erasmus_conversation_reads` del mismo proyecto Supabase.
- **Subida en lote:** las fotos se comprimen en el móvil antes de subir
  (máximo 2048 px, JPEG de alta calidad, nítidas) y la miniatura de
  480 px se genera al subir; los vídeos cortos suben tal cual (máximo
  100 MB por vídeo en el plan gratuito de Cloudinary).
- **Servidor:** una función serverless de Vercel (`api/actions.ts` +
  `server/`) que comprueba la sesión en cada acción. Ninguna clave
  secreta va en el código: todo llega por variables de entorno.

## Despliegue en Vercel

Repositorio: **wewe12ca/Erasmus-Italia-26** (público, MIT). Equipo de
Vercel: **MC-IN**. El contenido de esta carpeta va en la raíz del
repositorio, conservando el `LICENSE` que ya tiene.

### 1. Crear las tablas en Supabase (una sola vez)

1. Entra en [supabase.com](https://supabase.com) y abre el proyecto
   **erasmus-italia-26**.
2. Ve a **SQL Editor → New query**.
3. Pega todo el contenido de [`supabase/schema.sql`](supabase/schema.sql)
   y pulsa **Run**.

Eso crea `erasmus_settings`, `erasmus_albums`, `erasmus_photos` y las
tablas de mensajes (`erasmus_messages`, `erasmus_member_profiles` y
`erasmus_conversation_reads`) con Row Level Security activado y sin
políticas. Si se vuelve a ejecutar no rompe nada: si la galería ya
estaba creada de antes de los mensajes, vuelve a ejecutar el archivo
entero para añadir solo las tablas que falten.

### 2. Revisar Cloudinary (una sola vez)

1. Entra en [cloudinary.com](https://cloudinary.com) con la cuenta de la
   nube **zifxu9u3**.
2. En **Settings → Upload → Upload presets**, borra el preset sin firmar
   **erasmus-italia-26** si todavía existe: la app ya no lo usa y, si
   quedara, cualquiera que supiera su nombre podría subir archivos
   públicos a la carpeta. (La app también intenta borrarlo sola la
   primera vez que entra la organizadora, pero mejor comprobarlo.)
3. En **Settings → API Keys** ten a mano la **API Key** y la **API
   Secret** para el paso siguiente. No las mandes por chat ni las pegues
   en el repositorio.

### 3. Variables de entorno en Vercel

En el proyecto de Vercel, **Settings → Environment Variables**, añade
estas variables para **Production** (y para Preview solo si vais a
probar cambios en despliegues de vista previa). Están también en
[`.env.example`](.env.example), sin valores.

| Variable | Valor | Dónde se consigue |
| --- | --- | --- |
| `SUPABASE_URL` | `https://xveaokkkrgdrhdkywyye.supabase.co` | Es pública; déjala así |
| `SUPABASE_PUBLISHABLE_KEY` | Clave publicable (`sb_publishable_…`) | Supabase → Settings → API Keys → Publishable and secret API keys |
| `SUPABASE_SECRET_KEY` | Clave secreta (`sb_secret_…`; también vale la antigua `service_role`) | Misma pantalla. **Secreta:** salta el RLS, solo en Vercel |
| `ORGANIZER_EMAIL` | Correo de la organizadora | El mismo correo con el que se cree su cuenta en la app |
| `CLOUDINARY_CLOUD_NAME` | `zifxu9u3` | Es pública; déjala así |
| `CLOUDINARY_FOLDER` | `erasmus-italia-26` | Carpeta de los archivos |
| `CLOUDINARY_API_KEY` | API Key de Cloudinary | Cloudinary → Settings → API Keys |
| `CLOUDINARY_API_SECRET` | API Secret de Cloudinary | Misma pantalla. **Secreta:** solo en Vercel |

Si falta alguna variable obligatoria, la app no se abre y muestra en
pantalla cuáles faltan (solo los nombres, nunca los valores).

### 4. Desplegar

1. En Vercel, con el equipo **MC-IN**, importa el repositorio
   **wewe12ca/Erasmus-Italia-26**.
2. Framework **Vite**, raíz del proyecto `./`. El resto ya viene en
   [`vercel.json`](vercel.json): `npm install`, `npm run build`, salida
   en `dist` y la función `api/actions.ts` con 60 segundos de margen.
3. Despliega. Para comprobar que el servidor responde y la configuración
   está completa, abre `https://TU-DOMINIO.vercel.app/api/actions`: debe
   responder `{"ok":true,"configured":true,"cloudinaryConfigured":true,
   "organizerConfigured":true,"missing":[]}`.
4. En Supabase, **Authentication → URL Configuration**, pon como
   **Site URL** la dirección de Vercel (`https://TU-DOMINIO.vercel.app`)
   y añade `https://TU-DOMINIO.vercel.app/**` a **Redirect URLs**. Sin
   esto, el correo de confirmación de las cuentas nuevas llevaría a otra
   dirección.

Cada vez que cambies una variable de entorno hay que volver a desplegar
para que el servidor la recoja.

### 5. Primera entrada y subida de las fotos

1. La organizadora se crea su cuenta en la app con el correo de
   `ORGANIZER_EMAIL`, confirma el correo que le manda Supabase y entra.
2. En **Ajustes → «Quién puede entrar»** añade los correos de sus
   compañeras, uno por línea. Cada una se crea su cuenta con ese mismo
   correo; sin estar en la lista, no verá ni una foto.
3. Prueba primero con una tanda pequeña: unas fotos y un vídeo corto.
   Comprueba que se ven, que el vídeo se reproduce y que al descargar
   funciona.
4. Después, los lotes grandes. Si las fotos están en álbumes compartidos
   de Apple, primero hay que guardarlas en el carrete del iPhone
   (álbum compartido → Seleccionar → Compartir → Guardar imágenes) y
   luego subirlas desde la app, creando un álbum por cada álbum de
   Apple. La app avisa si una tanda pasa de 300 elementos, 60 vídeos o
   1,2 GB, para partirla en tandas más seguras.

## Seguridad, en corto

- Crear una cuenta no da acceso: solo entra la organizadora y los correos
  que ella autorice. La comprobación se hace en el servidor en cada
  acción, no solo escondiendo botones.
- Los mensajes privados solo los devuelve el servidor a sus dos
  participantes; el chat del grupo, solo a compañeras autorizadas. Las
  tablas de mensajes llevan RLS sin políticas, como las demás: ni con
  la clave publicable ni con una cuenta se pueden leer por la API REST.
- Las fotos y vídeos son activos authenticated de Cloudinary: la URL
  directa sin firma responde 401. Los enlaces firmados caducan a la
  hora; si alguien comparte uno dentro de esa hora, quien lo reciba verá
  esa foto concreta hasta que caduque, así que no compartáis enlaces
  fuera del grupo.
- Borrar algo en la app destruye también el archivo en Cloudinary.
- La clave secreta de Supabase y la de Cloudinary viven solo en las
  variables de entorno de Vercel. Si alguna se regenera, se cambia allí
  y se vuelve a desplegar; no hay que tocar código.
- El service worker de la PWA solo cachea la carcasa de la app, nunca la
  API ni las fotos y vídeos firmados.

## Desarrollo en local

```bash
npm install
cp .env.example .env.local   # rellena los valores; nunca se sube a GitHub
npx vercel dev               # cliente + función /api/actions, como en Vercel
```

`npm run dev` levanta solo el cliente con Vite (sin la función
`/api/actions`, la galería no cargará datos). `npm run build` comprueba
los tipos y construye el cliente en `dist/`.

## Estructura

```
api/actions.ts        Función serverless de Vercel (única entrada al servidor)
server/actions.ts     Acciones: cuentas, acceso, álbumes, mensajes, subida firmada, descargas
server/cloudinary.ts  Firmas de Cloudinary (subidas y URLs privadas que caducan)
src/App.tsx           Interfaz completa (acceso, galería, mensajes, visor, ajustes)
src/api.ts            Cliente tipado de /api/actions
supabase/schema.sql   Tablas erasmus_* con RLS (ejecutar una vez en Supabase)
vercel.json           Configuración de despliegue
.env.example          Variables de entorno necesarias, sin valores
```

Licencia MIT, como el repositorio.
