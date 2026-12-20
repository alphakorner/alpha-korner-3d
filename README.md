# Alpha Korner 3D — Carte restaurant en 3D / AR

Système complet : un restaurateur filme son plat en vidéo à 360° depuis
l'espace Admin, le pipeline génère automatiquement un modèle 3D
réaliste, et le client final le consulte sur la carte en le faisant
tourner, zoomer, ou en le posant sur sa table en réalité augmentée.

## Architecture

```
┌─────────────┐      upload vidéo       ┌──────────────────┐
│   ADMIN     │ ──────────────────────> │ Supabase Storage  │
│ (restaurateur)                        │  bucket           │
└─────────────┘                         │  "videos-source"  │
                                        └────────┬──────────┘
                                                 │ déclenche
                                                 ▼
                                   ┌──────────────────────────┐
                                   │ Edge Function            │
                                   │ generate-3d-model        │
                                   │  -> appelle Luma AI       │
                                   └────────┬─────────────────┘
                                            │ polling (check-model-status)
                                            ▼
                                   ┌──────────────────────────┐
                                   │ Supabase Storage          │
                                   │ bucket "modeles-3d"       │
                                   │ (.glb + .usdz)            │
                                   └────────┬─────────────────┘
                                            │ statut = "pret"
                                            ▼
┌─────────────┐    lecture seule   ┌──────────────────┐
│   CLIENT    │ <───────────────── │  Postgres (plats) │
│ (carte 3D)  │                    └──────────────────┘
└─────────────┘
```

## Stack

- **Frontend** : HTML/JS + [`<model-viewer>`](https://modelviewer.dev) (Google) pour la rotation tactile, le zoom et l'AR (WebXR Android / Quick Look iOS)
- **Backend** : Supabase (Postgres + Auth + Storage + Edge Functions en Deno/TypeScript)
- **Pipeline IA** : [Luma AI Dream Machine API](https://lumalabs.ai/dream-machine/api) — reconstruction 3D photoréaliste à partir d'une vidéo 360°
- **Dépôt** : GitHub

## Mise en place

### 1. Supabase
1. Créer un projet sur [supabase.com](https://supabase.com)
2. Exécuter `backend/schema.sql` dans l'éditeur SQL du projet
3. Vérifier que les buckets `videos-source`, `modeles-3d`, `thumbnails` sont bien créés (Storage)
4. Récupérer `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (Project Settings > API)

### 2. Luma AI
1. Créer un compte sur [lumalabs.ai](https://lumalabs.ai) — le plan gratuit suffit pour tester
2. Générer une clé API (Dream Machine API)
3. La renseigner comme secret Supabase :
   ```
   supabase secrets set LUMA_API_KEY=luma_xxxxx
   ```

### 3. Déployer les Edge Functions
```bash
supabase functions deploy generate-3d-model
supabase functions deploy check-model-status
```

### 4. Planifier le polling du statut (cron)
Dans Supabase > Database > Cron Jobs, planifier `check-model-status`
toutes les 30 secondes à 1 minute (ou brancher un `pg_cron` qui appelle
la fonction via `net.http_post`).

### 5. Frontend
Le fichier `index.html` est une démo autonome (modèle 3D d'exemple).
Pour le brancher au vrai backend : remplacer la liste statique `DISHES`
par une requête Supabase (`select * from plats where publie = true`),
et construire les URLs des modèles avec
`supabase.storage.from('modeles-3d').getPublicUrl(glb_storage_path)`.

## Faire évoluer le pipeline IA

Toute la logique d'appel au provider est isolée dans la fonction
`generateModelFromVideo()` (fichier `backend/generate-3d-model/index.ts`).
Pour remplacer Luma AI par une solution open source auto-hébergée
(Meshroom/AliceVision, COLMAP) et éliminer le coût à l'usage une fois
le volume plus important : seule cette fonction est à réécrire, le
reste du système (DB, statuts, storage, frontend) ne change pas.

## Sécurité (RLS)

- L'espace **Admin** ne voit et ne modifie que les plats de **son propre**
  restaurant (`restaurant_id` lié à `auth.uid()`).
- L'espace **Client** (accès anonyme) ne lit **que** les plats avec
  `publie = true` et `statut = 'pret'` — jamais les plats en cours de
  traitement ou non publiés.
- Les vidéos sources brutes restent **privées** (bucket non public) ;
  seuls les modèles 3D finaux publiés sont exposés publiquement.
