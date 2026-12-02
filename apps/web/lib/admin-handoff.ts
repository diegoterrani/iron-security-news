import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Token de handoff da Academy (Super Admin) para o painel: `<payload base64url>.<HMAC-SHA256 base64url>`,
 * assinado com ADMIN_HANDOFF_SECRET (o mesmo NEWS_HANDOFF_SECRET da Academy). Só prova quem é a pessoa;
 * o painel continua exigindo o próprio MFA (aal2) depois da entrada.
 */
export type HandoffClaims = { sub: string; aud: "news-admin"; iat: number; exp: number; jti: string };

export type HandoffCheck =
  | { ok: true; claims: HandoffClaims }
  | { ok: false; reason: "malformed" | "signature" | "audience" | "expired" | "not_yet_valid" };

/** Folga para relógios levemente diferentes entre Vercel e a VPS. */
const SKEW_SECONDS = 30;
const MAX_TTL_SECONDS = 120;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function verifyHandoff(token: string, secret: string, now = Date.now()): HandoffCheck {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: "malformed" };
  const [payload, signature] = parts;
  const expected = createHmac("sha256", secret).update(payload).digest();
  let given: Buffer;
  try {
    given = Buffer.from(signature, "base64url");
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "signature" };

  let claims: Partial<HandoffClaims>;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Partial<HandoffClaims>;
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (
    typeof claims.sub !== "string" || !claims.sub.includes("@") ||
    typeof claims.iat !== "number" || typeof claims.exp !== "number" ||
    typeof claims.jti !== "string" || !UUID.test(claims.jti)
  ) {
    return { ok: false, reason: "malformed" };
  }
  if (claims.aud !== "news-admin") return { ok: false, reason: "audience" };
  const nowSeconds = Math.floor(now / 1000);
  if (claims.iat > nowSeconds + SKEW_SECONDS) return { ok: false, reason: "not_yet_valid" };
  if (claims.exp < nowSeconds - SKEW_SECONDS || claims.exp - claims.iat > MAX_TTL_SECONDS) return { ok: false, reason: "expired" };
  return { ok: true, claims: { ...(claims as HandoffClaims), sub: claims.sub.trim().toLowerCase() } };
}
