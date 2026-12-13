-- Tablas de Erasmus Italia 26 en el proyecto Supabase «erasmus-italia-26».
--
-- Cómo usarlo: Supabase → proyecto erasmus-italia-26 → SQL Editor →
-- New query → pega todo este archivo → Run. Solo hay que hacerlo una
-- vez; si se vuelve a ejecutar no rompe nada (todo es «if not exists»).
--
-- Seguridad: todas las tablas llevan Row Level Security activado y
-- ninguna política, así que ni la clave publicable ni una cuenta de
-- compañera pueden leerlas o escribirlas por la API REST. Solo el
-- servidor de la app (función de Vercel), con la clave secreta de
-- Supabase guardada en sus variables de entorno, accede a ellas tras
-- comprobar la sesión y que el correo está autorizado.
--
-- Las fotos y vídeos en sí no viven aquí: están en Cloudinary como
-- archivos authenticated (privados). Aquí solo va su ficha.
--
-- Mensajes: el chat del grupo (scope = 'group', para todas las
-- autorizadas) y los privados uno a uno (scope = 'private', solo los
-- leen quien envía y recipient_email; lo comprueba el servidor en cada
-- acción). Si la galería ya estaba creada sin mensajes, vuelve a
-- ejecutar este archivo entero: añade solo las tablas que falten.

create table if not exists public.erasmus_settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.erasmus_albums (
  id bigint generated always as identity primary key,
  name text not null check (char_length(name) between 1 and 80),
  created_at timestamptz not null default now()
);

create table if not exists public.erasmus_photos (
  id bigint generated always as identity primary key,
  album_id bigint references public.erasmus_albums (id) on delete set null,
  kind text not null default 'image' check (kind in ('image', 'video')),
  cloudinary_public_id text,
  cloudinary_url text,
  -- «authenticated» = privado, solo con URL firmada por el servidor.
  -- «upload» = archivos antiguos con URL pública, que la app convierte
  -- a authenticated desde Ajustes.
  delivery_type text not null default 'authenticated'
    check (delivery_type in ('upload', 'authenticated')),
  cloudinary_version bigint,
  format text not null default '',
  width integer,
  height integer,
  duration_sec double precision,
  name text not null,
  caption text not null default '',
  author text not null default '',
  favorite boolean not null default false,
  size_bytes bigint not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists erasmus_photos_album_id_idx
  on public.erasmus_photos (album_id);
create index if not exists erasmus_photos_created_at_idx
  on public.erasmus_photos (created_at desc, id desc);
-- Un archivo de Cloudinary, una sola ficha en la galería.
create unique index if not exists erasmus_photos_cloudinary_public_id_key
  on public.erasmus_photos (cloudinary_public_id)
  where cloudinary_public_id is not null;


-- Nombre de cada compañera autorizada cuando entra, para verla por su
-- nombre en la lista de mensajes y no solo por su correo.
create table if not exists public.erasmus_member_profiles (
  email text primary key,
  user_id text not null,
  name text not null default '',
  updated_at timestamptz not null default now()
);

create table if not exists public.erasmus_messages (
  id bigint generated always as identity primary key,
  scope text not null default 'group' check (scope in ('group', 'private')),
  sender_user_id text not null,
  sender_email text not null,
  sender_name text not null default '',
  recipient_email text,
  body text not null check (char_length(body) between 1 and 2000),
  created_at timestamptz not null default now(),
  check (
    (scope = 'group' and recipient_email is null)
    or (scope = 'private' and recipient_email is not null)
  )
);

create index if not exists erasmus_messages_scope_id_idx
  on public.erasmus_messages (scope, id desc);
create index if not exists erasmus_messages_sender_email_id_idx
  on public.erasmus_messages (sender_email, id desc);
create index if not exists erasmus_messages_recipient_email_id_idx
  on public.erasmus_messages (recipient_email, id desc);

-- Último mensaje visto por cada compañera en cada conversación
-- ('group' o el correo de la otra), para los avisos de no leídos.
create table if not exists public.erasmus_conversation_reads (
  user_email text not null,
  conversation_key text not null,
  last_read_message_id bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_email, conversation_key)
);

alter table public.erasmus_settings enable row level security;
alter table public.erasmus_albums enable row level security;
alter table public.erasmus_photos enable row level security;
alter table public.erasmus_member_profiles enable row level security;
alter table public.erasmus_messages enable row level security;
alter table public.erasmus_conversation_reads enable row level security;

-- Sin políticas a propósito (ver arriba). Además se quitan los permisos
-- por defecto a los roles públicos y se dejan solo para service_role,
-- que es el rol con el que entra la clave secreta del servidor.
revoke all on table public.erasmus_settings from anon, authenticated;
revoke all on table public.erasmus_albums from anon, authenticated;
revoke all on table public.erasmus_photos from anon, authenticated;
revoke all on table public.erasmus_member_profiles from anon, authenticated;
revoke all on table public.erasmus_messages from anon, authenticated;
revoke all on table public.erasmus_conversation_reads from anon, authenticated;

grant all on table public.erasmus_settings to service_role;
grant all on table public.erasmus_albums to service_role;
grant all on table public.erasmus_photos to service_role;
grant all on table public.erasmus_member_profiles to service_role;
grant all on table public.erasmus_messages to service_role;
grant all on table public.erasmus_conversation_reads to service_role;
grant usage, select on sequence public.erasmus_albums_id_seq to service_role;
grant usage, select on sequence public.erasmus_photos_id_seq to service_role;
grant usage, select on sequence public.erasmus_messages_id_seq to service_role;
