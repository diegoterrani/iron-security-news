import { DISPATCH_SCOPE } from "@/lib/automation/auth";
import { dispatchRpcArgs, dispatchSchema } from "@/lib/automation/dispatch";
import { signedRpcRoute } from "@/lib/automation/signed-route";

export const dynamic = "force-dynamic";

/**
 * POST /api/automation/v1/dispatch — disparo da Central pelo agente CMO, depois da aprovação do Terrani no
 * WhatsApp. Credencial própria (CMO_DISPATCH_TOKEN + CMO_DISPATCH_HMAC_SECRET); a de cadastro não dispara.
 * Corpo: { package_key | dedupe_key, approval_ref: "whatsapp:PL14", scheduled_for?: ISO com fuso }
 *   200 { ok: true, data: { scheduled_for, approval_ref, dispatched: [...], already: [...], failed: [...] } }
 * Só item Pronto sai; item já disparado vem em "already" (reenvio seguro). Mesmas checagens do painel:
 * conta conectada, teto de 10 envios por dia no WhatsApp, limite de texto. O link público sai em /dispatch/status.
 */
export async function POST(request: Request) {
  return signedRpcRoute(request, {
    scope: DISPATCH_SCOPE,
    tool: "automation.dispatch",
    schema: dispatchSchema(),
    rpc: "automation_publication_dispatch",
    args: dispatchRpcArgs,
    logArgs: (v) => ({ package_key: v.package_key ?? null, dedupe_key: v.dedupe_key ?? null, approval_ref: v.approval_ref, scheduled_for: v.scheduled_for ?? null }),
  });
}
