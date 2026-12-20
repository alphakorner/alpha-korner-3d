// ============================================================
// Supabase Edge Function : generate-3d-model
// Déclenchée après l'upload d'une vidéo 360° depuis l'Admin.
// Rôle : envoyer la vidéo au provider IA (Luma AI par défaut),
// suivre le job, récupérer le modèle .glb généré, le stocker,
// et mettre à jour le statut du plat.
//
// Déploiement :
//   supabase functions deploy generate-3d-model
//
// Variables d'environnement nécessaires (supabase secrets set) :
//   LUMA_API_KEY            -> clé API Luma AI
//   SUPABASE_URL             -> auto-injectée par Supabase
//   SUPABASE_SERVICE_ROLE_KEY -> auto-injectée par Supabase
// ============================================================

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const LUMA_API_KEY = Deno.env.get("LUMA_API_KEY")!;

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

// ------------------------------------------------------------
// Point d'entrée HTTP de la fonction
// Appelé par l'Admin avec { plat_id, video_storage_path }
// ------------------------------------------------------------
serve(async (req) => {
  try {
    const { plat_id, video_storage_path } = await req.json();

    if (!plat_id || !video_storage_path) {
      return json({ error: "plat_id et video_storage_path requis" }, 400);
    }

    // 1. Marquer le plat "en traitement"
    await supabase
      .from("plats")
      .update({ statut: "traitement" })
      .eq("id", plat_id);

    // 2. Générer une URL signée temporaire vers la vidéo
    //    (Luma AI doit pouvoir télécharger la vidéo depuis une URL publique/signée)
    const { data: signedUrlData, error: signErr } = await supabase
      .storage
      .from("videos-source")
      .createSignedUrl(video_storage_path, 3600); // 1h de validité

    if (signErr || !signedUrlData) {
      await markError(plat_id, "Impossible de générer l'URL signée de la vidéo");
      return json({ error: signErr?.message }, 500);
    }

    // 3. Lancer la génération 3D via l'API Luma AI
    const modelId = await generateModelFromVideo(signedUrlData.signedUrl);

    // 4. Enregistrer le job en base (statut "en_cours", polling à suivre)
    const { data: videoRow } = await supabase
      .from("videos_source")
      .select("id")
      .eq("plat_id", plat_id)
      .eq("storage_path", video_storage_path)
      .single();

    await supabase.from("modeles_3d").insert({
      plat_id,
      video_source_id: videoRow?.id ?? null,
      provider: "luma",
      provider_job_id: modelId,
      statut_generation: "en_cours",
    });

    return json({ success: true, job_id: modelId });
  } catch (err) {
    console.error(err);
    return json({ error: String(err) }, 500);
  }
});

// ------------------------------------------------------------
// generateModelFromVideo()
// Fonction ISOLÉE exprès : c'est le SEUL endroit qui connaît
// le provider utilisé. Pour changer de provider (ex: passer à
// un pipeline Meshroom auto-hébergé pour éliminer le coût à
// l'usage), il suffit de réécrire cette fonction — rien d'autre
// dans le reste du backend ne change.
// ------------------------------------------------------------
async function generateModelFromVideo(videoUrl: string): Promise<string> {
  const response = await fetch("https://api.lumalabs.ai/dream-machine/v1/generations", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${LUMA_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      // NB : adapter le payload exact à la doc officielle Luma AI
      // (endpoint "Captures" / reconstruction 3D à partir de vidéo),
      // la structure ci-dessous est indicative.
      video_url: videoUrl,
      output_format: "glb",
    }),
  });

  if (!response.ok) {
    throw new Error(`Erreur API Luma AI : ${response.status} ${await response.text()}`);
  }

  const data = await response.json();
  return data.id as string; // identifiant du job à utiliser pour le polling
}

// ------------------------------------------------------------
// Marque le plat en erreur avec un message explicite
// ------------------------------------------------------------
async function markError(plat_id: string, message: string) {
  await supabase
    .from("plats")
    .update({ statut: "erreur", erreur_message: message })
    .eq("id", plat_id);
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
