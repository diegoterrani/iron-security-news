/**
 * Esqueleto comum das rotas de automação assinadas: lê o corpo, confere token + HMAC do escopo, valida com
 * zod, chama a RPC e registra uma linha de auditoria (sem textos, só os argumentos de controle).
 */
import type { ZodType } from "zod";
import { auditAgentCall, type AuditOutcome } from "@/lib/agent/audit";
import { AgentError, rpcError } from "@/lib/agent/db";
import { requireAutomation, type AutomationScope } from "./auth";
import { MAX_BODY_BYTES } from "./linkedin-video";

export async function signedRpcRoute<T>(request: Request, opts: {
  scope: AutomationScope;
  tool: string;
  schema: ZodType<T>;
  rpc: string;
  args: (actor: string, input: T) => Record<string, unknown>;
  logArgs: (input: T) => Record<string, unknown>;
}): Promise<Response> {
  const started = Date.now();
  const bodyText = await request.text();
  if (bodyText.length > MAX_BODY_BYTES) return Response.json({ ok: false, error: "Payload too large" }, { status: 413 });

  const auth = await requireAutomation(request, bodyText, opts.scope);
  if (!auth.ok) return auth.response;
  const { db, actor } = auth.ctx;

  let outcome: AuditOutcome = "error";
  let errorMsg: string | undefined;
  let logArgs: Record<string, unknown> | null = null;
  const respond = async (status: number, body: Record<string, unknown>) => {
    await auditAgentCall(db, { tool: opts.tool, sender: null, actor, args: logArgs, outcome, error: errorMsg, durationMs: Date.now() - started });
    return Response.json(body, { status });
  };

  let json: unknown;
  try {
    json = JSON.parse(bodyText);
  } catch {
    outcome = "invalid";
    return respond(400, { ok: false, error: "JSON inválido" });
  }
  const parsed = opts.schema.safeParse(json);
  if (!parsed.success) {
    outcome = "invalid";
    const issues = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(raiz)"}: ${i.message}`);
    errorMsg = issues.join("; ");
    return respond(400, { ok: false, error: "Argumentos inválidos", detalhes: issues });
  }
  logArgs = opts.logArgs(parsed.data);

  try {
    const { data, error } = await db.rpc(opts.rpc, opts.args(actor, parsed.data));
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
    console.error(`[${opts.tool}]`, { message: errorMsg });
    return respond(500, { ok: false, error: "Falha no banco do News" });
  }
}
