/**
 * Guard das rotas /api/automation/v1/* (máquina a máquina: o agendamento diário do Plantão Cyber).
 * Mesmo contrato de assinatura da API do agente, com segredos PRÓPRIOS, para que um vazamento de um lado
 * não abra o outro:
 *   Authorization: Bearer <AUTOMATION_TOKEN>
 *   X-Automation-Timestamp: <unix ms>
 *   X-Automation-Signature: hex(HMAC-SHA256(AUTOMATION_HMAC_SECRET, `${ts}.${METHOD}.${path}.${body}`))
 * Ordem: kill switch → segredos distintos dos do agente → Bearer → limite → HMAC + janela → admin no banco.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { agentDb } from "../agent/db";
import { bearerMatches, safeEqual, verifySignature } from "../agent/signature";

export interface AutomationContext {
  db: SupabaseClient;
  /** profiles.id (admin) em nome de quem a automação age (AUTOMATION_ACTOR). */
  actor: string;
}

const deny = (status: number, error: string) => Response.json({ ok: false, error }, { status });

/** A automação faz 2 chamadas por dia; 10 por minuto já é folga e segura força bruta. */
export const AUTOMATION_RATE_LIMIT = 10;

/**
 * Cada credencial de automação tem o seu escopo. "publish" cadastra itens Prontos (não publica nada);
 * "dispatch" é o disparo do agente CMO depois da aprovação no WhatsApp, com token e HMAC PRÓPRIOS, para que
 * quem só cadastra não consiga publicar.
 */
export interface AutomationScope {
  enabledVar: string;
  tokenVar: string;
  secretVar: string;
  rateKey: string;
  /** Segredos de outros escopos que este não pode repetir. */
  distinctFrom: string[];
}

export const PUBLISH_SCOPE: AutomationScope = {
  enabledVar: "AUTOMATION_API_ENABLED", tokenVar: "AUTOMATION_TOKEN", secretVar: "AUTOMATION_HMAC_SECRET",
  rateKey: "automation", distinctFrom: ["AGENT_ADMIN_TOKEN", "AGENT_HMAC_SECRET"],
};

export const DISPATCH_SCOPE: AutomationScope = {
  enabledVar: "CMO_DISPATCH_ENABLED", tokenVar: "CMO_DISPATCH_TOKEN", secretVar: "CMO_DISPATCH_HMAC_SECRET",
  rateKey: "automation-dispatch",
  distinctFrom: ["AGENT_ADMIN_TOKEN", "AGENT_HMAC_SECRET", "AUTOMATION_TOKEN", "AUTOMATION_HMAC_SECRET"],
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Configuração mínima e separada da API do agente. Puro, para teste. */
export function automationConfigProblem(env: NodeJS.ProcessEnv, scope: AutomationScope = PUBLISH_SCOPE): string | null {
  if (env[scope.enabledVar] !== "true") return "disabled";
  const token = env[scope.tokenVar] ?? "";
  const secret = env[scope.secretVar] ?? "";
  if (token.length < 32 || secret.length < 32) return "missing secrets";
  if (safeEqual(token, secret)) return "token equals secret";
  for (const name of scope.distinctFrom) {
    const other = env[name];
    if (!other) continue;
    if (safeEqual(token, other)) return name.startsWith("AGENT_") ? "token reused from agent" : "token reused from another scope";
    if (safeEqual(secret, other)) return name.startsWith("AGENT_") ? "secret reused from agent" : "secret reused from another scope";
  }
  if (!UUID_RE.test(env.AUTOMATION_ACTOR ?? "")) return "missing actor";
  return null;
}

export async function requireAutomation(
  request: Request,
  bodyText: string,
  scope: AutomationScope = PUBLISH_SCOPE,
): Promise<{ ok: true; ctx: AutomationContext } | { ok: false; response: Response }> {
  const problem = automationConfigProblem(process.env, scope);
  if (problem) {
    if (problem !== "disabled") console.error("[automation] configuração inválida", { problem });
    return { ok: false, response: deny(503, "Automation API disabled") };
  }
  if (!bearerMatches(request.headers.get("authorization"), process.env[scope.tokenVar])) {
    return { ok: false, response: deny(401, "Unauthorized") };
  }

  const db = agentDb();
  const { data: limited, error: rlError } = await db.rpc("agent_rate_hit", {
    p_key: scope.rateKey, p_limit: AUTOMATION_RATE_LIMIT, p_window_seconds: 60,
  });
  if (rlError) {
    console.error("[automation] rate limit indisponível", rlError.message);
    return { ok: false, response: deny(503, "Temporarily unavailable") };
  }
  if (limited) return { ok: false, response: deny(429, "Too many requests") };

  const url = new URL(request.url);
  const signed = verifySignature({
    secret: process.env[scope.secretVar] ?? "",
    timestamp: request.headers.get("x-automation-timestamp"),
    signature: request.headers.get("x-automation-signature"),
    method: request.method,
    path: url.pathname,
    body: bodyText,
  });
  if (!signed) return { ok: false, response: deny(401, "Unauthorized") };

  const actor = (process.env.AUTOMATION_ACTOR ?? "").toLowerCase();
  const { data: profile, error } = await db.from("profiles").select("role").eq("id", actor).maybeSingle();
  if (error || profile?.role !== "admin") return { ok: false, response: deny(403, "Forbidden") };

  return { ok: true, ctx: { db, actor } };
}
