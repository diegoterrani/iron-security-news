import { DISPATCH_SCOPE } from "@/lib/automation/auth";
import { statusRpcArgs, statusSchema } from "@/lib/automation/dispatch";
import { signedRpcRoute } from "@/lib/automation/signed-route";

export const dynamic = "force-dynamic";

/**
 * POST /api/automation/v1/dispatch/status — estado dos itens de um pacote (package_key) ou de um item
 * (dedupe_key), com o link público quando já saiu. POST (e não GET) para que a chave vá no corpo assinado.
 *   200 { ok: true, data: { items: [{ dedupe_key, channel, format, status, scheduled_for, published_at, external_url, error }] } }
 * status: ready | scheduled | publishing | published | failed | skipped. WhatsApp não tem link público.
 */
export async function POST(request: Request) {
  return signedRpcRoute(request, {
    scope: DISPATCH_SCOPE,
    tool: "automation.dispatch_status",
    schema: statusSchema,
    rpc: "automation_publication_status",
    args: (_actor, v) => statusRpcArgs(v),
    logArgs: (v) => ({ package_key: v.package_key ?? null, dedupe_key: v.dedupe_key ?? null }),
  });
}
