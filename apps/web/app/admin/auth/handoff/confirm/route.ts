import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { agentDb } from "@/lib/agent/db";
import { verifyHandoff } from "@/lib/admin-handoff";
import { createClient } from "@/lib/supabase/server";

const Body = z.object({ token: z.string().min(20).max(2048) });

/**
 * Entrada do Super Admin vindo da Academy. Confere a assinatura e a validade do token, queima o jti
 * (uso único), exige que o e-mail já seja um admin deste painel e abre a sessão dele (aal1). O
 * middleware leva ao MFA antes de qualquer página do /admin: o segundo fator do News continua valendo.
 * Toda recusa responde o mesmo 401, sem dizer o motivo.
 */
export async function POST(req: NextRequest) {
  const deny = () => NextResponse.json({ ok: false }, { status: 401, headers: { "Cache-Control": "no-store" } });
  const secret = process.env.ADMIN_HANDOFF_SECRET;
  if (!secret || secret.length < 32) return deny();

  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return deny();
  const check = verifyHandoff(parsed.data.token, secret);
  if (!check.ok) {
    console.warn("[admin handoff] recusado:", check.reason);
    return deny();
  }
  const { sub: email, jti } = check.claims;

  try {
    const db = agentDb();
    // Uso único: a chave primária recusa o mesmo jti uma segunda vez.
    const burned = await db.from("admin_handoff_jti").insert({ jti, email });
    if (burned.error) {
      console.warn("[admin handoff] jti repetido ou falha ao gravar:", burned.error.code);
      return deny();
    }

    // Só quem já é admin aqui, conferido ANTES de gerar o link: generateLink criaria a conta de um e-mail
    // desconhecido. O handoff nunca cria conta nem promove ninguém.
    const { data: profile } = await db.from("profiles").select("id, role").ilike("email", email.replace(/[\\%_]/g, "\\$&")).maybeSingle();
    if (profile?.role !== "admin") {
      console.warn("[admin handoff] e-mail sem papel admin no painel");
      return deny();
    }
    const { data: link, error: linkError } = await db.auth.admin.generateLink({ type: "magiclink", email });
    if (linkError || link?.user?.id !== profile.id || !link.properties?.hashed_token) return deny();

    const supabase = await createClient();
    const { error } = await supabase.auth.verifyOtp({ type: "magiclink", token_hash: link.properties.hashed_token });
    if (error) return deny();
    return NextResponse.json({ ok: true, next: "/admin/mfa" }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("[admin handoff] erro:", error instanceof Error ? error.message : error);
    return deny();
  }
}
