-- ============================================================
-- Alpha Korner 3D — Schéma Supabase (Postgres)
-- À exécuter dans l'éditeur SQL du projet Supabase
-- ============================================================

-- Extension pour les UUID
create extension if not exists "uuid-ossp";

-- ---------------------------------------------------------
-- Table : restaurants
-- Un restaurateur = un compte admin = un restaurant
-- ---------------------------------------------------------
create table restaurants (
  id uuid primary key default uuid_generate_v4(),
  owner_id uuid references auth.users(id) on delete cascade not null,
  nom text not null,
  slug text unique not null,              -- utilisé dans l'URL publique client (/carte/:slug)
  created_at timestamptz default now()
);

-- ---------------------------------------------------------
-- Table : plats (dishes)
-- ---------------------------------------------------------
create table plats (
  id uuid primary key default uuid_generate_v4(),
  restaurant_id uuid references restaurants(id) on delete cascade not null,
  nom text not null,
  prix text not null,
  description text,
  categorie text,                          -- ex: "Rolls", "Bowls", "Entrées"...
  thumbnail_url text,                      -- image 2D de prévisualisation (carte client)
  statut text not null default 'attente'   -- attente | traitement | pret | erreur
    check (statut in ('attente','traitement','pret','erreur')),
  erreur_message text,                     -- rempli si statut = erreur
  publie boolean default false,            -- visible côté client uniquement si true
  ordre integer default 0,                 -- pour trier l'affichage dans la carte
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

-- ---------------------------------------------------------
-- Table : videos_source
-- La vidéo 360° brute envoyée par le restaurateur, par plat
-- ---------------------------------------------------------
create table videos_source (
  id uuid primary key default uuid_generate_v4(),
  plat_id uuid references plats(id) on delete cascade not null,
  storage_path text not null,              -- chemin dans le bucket Supabase Storage "videos-source"
  duree_secondes integer,
  taille_octets bigint,
  created_at timestamptz default now()
);

-- ---------------------------------------------------------
-- Table : modeles_3d
-- Le résultat généré par le pipeline IA (Luma AI ou autre provider)
-- ---------------------------------------------------------
create table modeles_3d (
  id uuid primary key default uuid_generate_v4(),
  plat_id uuid references plats(id) on delete cascade not null,
  video_source_id uuid references videos_source(id),
  provider text not null default 'luma',   -- 'luma' | 'meshroom' | 'polycam' ...
  provider_job_id text,                    -- identifiant du job côté API externe (pour polling)
  glb_storage_path text,                   -- modèle .glb (Android / web)
  usdz_storage_path text,                  -- modèle .usdz (iPhone AR Quick Look)
  poly_count integer,
  statut_generation text not null default 'en_cours'
    check (statut_generation in ('en_cours','termine','echec')),
  created_at timestamptz default now(),
  termine_at timestamptz
);

-- ---------------------------------------------------------
-- Index utiles
-- ---------------------------------------------------------
create index idx_plats_restaurant on plats(restaurant_id);
create index idx_plats_statut on plats(statut);
create index idx_videos_plat on videos_source(plat_id);
create index idx_modeles_plat on modeles_3d(plat_id);

-- ---------------------------------------------------------
-- Trigger updated_at automatique sur plats
-- ---------------------------------------------------------
create or replace function set_updated_at()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

create trigger trg_plats_updated_at
before update on plats
for each row execute function set_updated_at();

-- ============================================================
-- ROW LEVEL SECURITY (RLS)
-- ============================================================
alter table restaurants enable row level security;
alter table plats enable row level security;
alter table videos_source enable row level security;
alter table modeles_3d enable row level security;

-- --- restaurants : seul le propriétaire (admin) voit/modifie son resto ---
create policy "admin_select_own_restaurant"
on restaurants for select
using (auth.uid() = owner_id);

create policy "admin_update_own_restaurant"
on restaurants for update
using (auth.uid() = owner_id);

create policy "admin_insert_own_restaurant"
on restaurants for insert
with check (auth.uid() = owner_id);

-- --- plats : admin a tous les droits sur les plats de SON restaurant ---
create policy "admin_manage_own_plats"
on plats for all
using (
  restaurant_id in (select id from restaurants where owner_id = auth.uid())
)
with check (
  restaurant_id in (select id from restaurants where owner_id = auth.uid())
);

-- --- plats : accès public en LECTURE SEULE, uniquement si publié ---
create policy "public_read_published_plats"
on plats for select
to anon
using (publie = true and statut = 'pret');

-- --- videos_source : réservé à l'admin propriétaire ---
create policy "admin_manage_own_videos"
on videos_source for all
using (
  plat_id in (
    select p.id from plats p
    join restaurants r on r.id = p.restaurant_id
    where r.owner_id = auth.uid()
  )
);

-- --- modeles_3d : admin gère, client lit seulement si plat publié ---
create policy "admin_manage_own_modeles"
on modeles_3d for all
using (
  plat_id in (
    select p.id from plats p
    join restaurants r on r.id = p.restaurant_id
    where r.owner_id = auth.uid()
  )
);

create policy "public_read_modeles_of_published_plats"
on modeles_3d for select
to anon
using (
  plat_id in (select id from plats where publie = true and statut = 'pret')
);

-- ============================================================
-- STORAGE BUCKETS (à créer aussi via l'interface Supabase > Storage,
-- ou avec le SQL ci-dessous si l'extension storage est accessible)
-- ============================================================
-- bucket "videos-source"  -> privé, accessible admin uniquement (upload vidéos brutes)
-- bucket "modeles-3d"     -> public en lecture (le client doit pouvoir charger les .glb/.usdz)
-- bucket "thumbnails"     -> public en lecture (images de prévisualisation carte)

insert into storage.buckets (id, name, public)
values
  ('videos-source', 'videos-source', false),
  ('modeles-3d', 'modeles-3d', true),
  ('thumbnails', 'thumbnails', true)
on conflict (id) do nothing;

-- Policy storage : admin peut uploader ses propres vidéos
create policy "admin_upload_own_videos"
on storage.objects for insert
to authenticated
with check (bucket_id = 'videos-source');

create policy "admin_read_own_videos"
on storage.objects for select
to authenticated
using (bucket_id = 'videos-source');

-- Policy storage : tout le monde peut lire les modèles 3D et miniatures publiés
create policy "public_read_modeles_3d"
on storage.objects for select
to public
using (bucket_id = 'modeles-3d');

create policy "public_read_thumbnails"
on storage.objects for select
to public
using (bucket_id = 'thumbnails');

-- Policy storage : seul le backend (service_role, via l'Edge Function) écrit dans modeles-3d
create policy "service_write_modeles_3d"
on storage.objects for insert
to service_role
with check (bucket_id = 'modeles-3d');
