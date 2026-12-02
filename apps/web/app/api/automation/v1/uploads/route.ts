import { auditAgentCall, type AuditOutcome } from "@/lib/agent/audit";
import { requireAutomation } from "@/lib/automation/auth";
import { MAX_BODY_BYTES, MEDIA_BUCKET } from "@/lib/automation/linkedin-video";
import { automationUploadPath, uploadRequestSchema } from "@/lib/automation/publications";

export const dynamic = "force-dynamic";

/**
 * POST /api/automation/v1/uploads — reserva um caminho e devolve uma URL de upload assinada do Storage
 * (vale 2 h, uso único, sem sobrescrever). O arquivo vai direto do cliente ao Storage, porque a função da
 * Vercel não aceita corpos grandes.
 *   200 { ok: true, data: { path, signed_url } }
 * Corpo (assinado como os demais):
 *   {}                                              → vídeo MP4 numa pasta nova (campanhas/auto/<uuid>/video.mp4)
 *   { kind: "cover", folder: "<uuid>", ext: "png" } → capa do Reels na pasta do vídeo (…/<uuid>/cover.png)
 *   { kind: "cover", ext: "jpg" }                    → imagem do WhatsApp numa pasta nova (…/<novo uuid>/cover.jpg)
 */
export async function POST(request: Request) {
  const started = Date.now();
  const bodyText = await request.text();
  if (bodyText.length > MAX_BODY_BYTES) return Response.json({ ok: false, error: "Payload too large" }, { status: 413 });

  const auth = await requireAutomation(request, bodyText);
  if (!auth.ok) return auth.response;
  const { db, actor } = auth.ctx;

  let outcome: AuditOutcome = "error";
  let errorMsg: string | undefined;
  let req;
  try {
    req = uploadRequestSchema.parse(JSON.parse(bodyText || "{}"));
  } catch {
    await auditAgentCall(db, { tool: "automation.upload", sender: null, actor, args: null, outcome: "invalid", error: "corpo inválido", durationMs: Date.now() - started });
    return Response.json({ ok: false, error: "Argumentos inválidos" }, { status: 400 });
  }
  const path = automationUploadPath(req);
  const respond = async (status: number, body: Record<string, unknown>) => {
    await auditAgentCall(db, { tool: "automation.upload", sender: null, actor, args: { path }, outcome, error: errorMsg, durationMs: Date.now() - started });
    return Response.json(body, { status });
  };

  const { data, error } = await db.storage.from(MEDIA_BUCKET).createSignedUploadUrl(path);
  if (error || !data?.signedUrl) {
    errorMsg = error?.message ?? "sem URL";
    console.error("[automation upload] falha ao assinar", { message: errorMsg });
    return respond(500, { ok: false, error: "Falha ao preparar o upload" });
  }
  outcome = "ok";
  return respond(200, { ok: true, data: { path, signed_url: data.signedUrl } });
}
