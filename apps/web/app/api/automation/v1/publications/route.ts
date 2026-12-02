import { auditAgentCall, type AuditOutcome } from "@/lib/agent/audit";
import { rpcError, AgentError } from "@/lib/agent/db";
import { requireAutomation } from "@/lib/automation/auth";
import { MAX_BODY_BYTES } from "@/lib/automation/linkedin-video";
import { publicationRpcArgs, publicationSchema } from "@/lib/automation/publications";

export const dynamic = "force-dynamic";

/**
 * POST /api/automation/v1/publications — põe 1 criativo aprovado na Central de publicação como item PRONTO
 * (não publica: o disparo é só pelo painel, com admin + MFA). Peças com a mesma package_key entram no mesmo
 * pacote; reenvio com a mesma dedupe_key devolve o item existente (duplicate: true).
 * Corpo: { package_key, package_title, package_kind?, campaign, destination, caption, media_path?, cover_path?,
 *          first_comment?, dedupe_key }
 *   200 { ok: true, data: { id, package_id, status: "ready", duplicate } }
 * O texto não vai para o log (só tamanho, destino e chaves).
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
  let logArgs: Record<string, unknown> | null = null;
  const respond = async (status: number, body: Record<string, unknown>) => {
    await auditAgentCall(db, { tool: "automation.publication", sender: null, actor, args: logArgs, outcome, error: errorMsg, durationMs: Date.now() - started });
    return Response.json(body, { status });
  };

  let json: unknown;
  try {
    json = JSON.parse(bodyText);
  } catch {
    outcome = "invalid";
    return respond(400, { ok: false, error: "JSON inválido" });
  }
  const parsed = publicationSchema.safeParse(json);
  if (!parsed.success) {
    outcome = "invalid";
    const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(raiz)"}: ${i.message}`);
    errorMsg = issues.join("; ");
    return respond(400, { ok: false, error: "Argumentos inválidos", detalhes: issues });
  }
  const input = parsed.data;
  logArgs = {
    destination: input.destination, package_key: input.package_key, dedupe_key: input.dedupe_key,
    media_path: input.media_path ?? null, cover: Boolean(input.cover_path), caption_chars: input.caption.length,
  };

  try {
    const { data, error } = await db.rpc("automation_publication_create", publicationRpcArgs(actor, input));
    if (error) throw rpcError(error.message);
    outcome = "ok";
    return respond(200, { ok: true, data });
  } catch (error) {
    if (error instanceof AgentError) {
      outcome = error.status >= 500 ? "error" : "invalid";
      errorMsg = error.message;
      return respond(error.status, { ok: false, error: error.message });
    }
    errorMsg = error instanceof Error ? error.message : String(error);
    console.error("[automation publications]", { message: errorMsg });
    return respond(500, { ok: false, error: "Falha ao cadastrar" });
  }
}
