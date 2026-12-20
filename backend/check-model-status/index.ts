// ============================================================
// Supabase Edge Function : check-model-status
// À appeler périodiquement (cron Supabase toutes les 30s-1min,
// ou appelée par le front en polling) pour chaque modèle en
// statut "en_cours". Interroge Luma AI, et dès que le modèle
// est prêt : télécharge le .glb/.usdz, les stocke dans le
// bucket "modeles-3d", et passe le plat en statut "pret".
// ============================================================

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const LUMA_API_KEY = Deno.env.get("LUMA_API_KEY")!;

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

serve(async (_req) => {
  const { data: jobsEnCours } = await supabase
    .from("modeles_3d")
    .select("id, plat_id, provider_job_id")
    .eq("statut_generation", "en_cours");

  if (!jobsEnCours || jobsEnCours.length === 0) {
    return json({ message: "Aucun job en cours" });
  }

  const resultats = [];

  for (const job of jobsEnCours) {
    try {
      const statutLuma = await checkLumaJobStatus(job.provider_job_id);

      if (statutLuma.state === "completed") {
        const glbBytes = await fetch(statutLuma.glb_url).then((r) => r.arrayBuffer());
        const glbPath = `${job.plat_id}/model.glb`;

        await supabase.storage
          .from("modeles-3d")
          .upload(glbPath, glbBytes, { contentType: "model/gltf-binary", upsert: true });

        let usdzPath: string | null = null;
        if (statutLuma.usdz_url) {
          const usdzBytes = await fetch(statutLuma.usdz_url).then((r) => r.arrayBuffer());
          usdzPath = `${job.plat_id}/model.usdz`;
          await supabase.storage
            .from("modeles-3d")
            .upload(usdzPath, usdzBytes, { contentType: "model/vnd.usdz+zip", upsert: true });
        }

        await supabase
          .from("modeles_3d")
          .update({
            statut_generation: "termine",
            glb_storage_path: glbPath,
            usdz_storage_path: usdzPath,
            termine_at: new Date().toISOString(),
          })
          .eq("id", job.id);

        await supabase
          .from("plats")
          .update({ statut: "pret" })
          .eq("id", job.plat_id);

        resultats.push({ job: job.id, statut: "termine" });
      } else if (statutLuma.state === "failed") {
        await supabase
          .from("modeles_3d")
          .update({ statut_generation: "echec" })
          .eq("id", job.id);

        await supabase
          .from("plats")
          .update({ statut: "erreur", erreur_message: "Échec de la génération 3D (provider)" })
          .eq("id", job.plat_id);

        resultats.push({ job: job.id, statut: "echec" });
      } else {
        resultats.push({ job: job.id, statut: "toujours_en_cours" });
      }
    } catch (err) {
      console.error(`Erreur sur le job ${job.id}:`, err);
    }
  }

  return json({ resultats });
});

async function checkLumaJobStatus(jobId: string) {
  const response = await fetch(`https://api.lumalabs.ai/dream-machine/v1/generations/${jobId}`, {
    headers: { "Authorization": `Bearer ${LUMA_API_KEY}` },
  });
  const data = await response.json();
  // Adapter aux champs réels renvoyés par l'API Luma AI
  return {
    state: data.state as "en_cours" | "completed" | "failed",
    glb_url: data.assets?.glb as string | undefined,
    usdz_url: data.assets?.usdz as string | undefined,
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
