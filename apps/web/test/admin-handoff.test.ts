import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyHandoff } from "../lib/admin-handoff";

const SECRET = "s".repeat(48);
const NOW = 1_800_000_000_000;

function sign(claims: Record<string, unknown>, secret = SECRET): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${createHmac("sha256", secret).update(payload).digest("base64url")}`;
}

const base = () => ({ sub: "Admin@Iron-Security.com", aud: "news-admin", iat: NOW / 1000, exp: NOW / 1000 + 60, jti: randomUUID() });

describe("verifyHandoff", () => {
  it("accepts a fresh token signed with the shared secret and lower-cases the e-mail", () => {
    const check = verifyHandoff(sign(base()), SECRET, NOW + 5_000);
    expect(check).toMatchObject({ ok: true, claims: { sub: "admin@iron-security.com", aud: "news-admin" } });
  });

  it("rejects another secret, a tampered payload and garbage", () => {
    expect(verifyHandoff(sign(base(), "x".repeat(48)), SECRET, NOW)).toEqual({ ok: false, reason: "signature" });
    const [, signature] = sign(base()).split(".");
    const forged = Buffer.from(JSON.stringify({ ...base(), sub: "outro@exemplo.com" })).toString("base64url");
    expect(verifyHandoff(`${forged}.${signature}`, SECRET, NOW)).toEqual({ ok: false, reason: "signature" });
    expect(verifyHandoff("nada", SECRET, NOW)).toEqual({ ok: false, reason: "malformed" });
  });

  it("rejects an expired token, a long-lived one, a future one and another audience", () => {
    expect(verifyHandoff(sign(base()), SECRET, NOW + 120_000)).toEqual({ ok: false, reason: "expired" });
    expect(verifyHandoff(sign({ ...base(), exp: NOW / 1000 + 3600 }), SECRET, NOW)).toEqual({ ok: false, reason: "expired" });
    expect(verifyHandoff(sign({ ...base(), iat: NOW / 1000 + 600, exp: NOW / 1000 + 660 }), SECRET, NOW)).toEqual({ ok: false, reason: "not_yet_valid" });
    expect(verifyHandoff(sign({ ...base(), aud: "outro" }), SECRET, NOW)).toEqual({ ok: false, reason: "audience" });
  });
});
