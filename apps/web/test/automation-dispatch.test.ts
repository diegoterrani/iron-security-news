import { describe, expect, it } from "vitest";
import { verifySignature } from "../lib/agent/signature";
import { DISPATCH_SCOPE, automationConfigProblem } from "../lib/automation/auth";
import { dispatchRpcArgs, dispatchSchema, statusSchema } from "../lib/automation/dispatch";
// @ts-expect-error script .mjs sem tipos (Node puro, roda fora do app)
import { parseArgs, run } from "../../../infra/automation/disparar-publicacao.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
const ACTOR = "00000000-0000-4000-8000-00000000000a";
const env = (over: Record<string, string | undefined> = {}) => ({
  CMO_DISPATCH_ENABLED: "true", CMO_DISPATCH_TOKEN: C, CMO_DISPATCH_HMAC_SECRET: D,
  AUTOMATION_TOKEN: A, AUTOMATION_HMAC_SECRET: B, AUTOMATION_ACTOR: ACTOR, ...over,
}) as unknown as NodeJS.ProcessEnv;
const NOW = Date.parse("2026-12-11T15:00:00Z");
const schema = dispatchSchema(() => NOW);

describe("credencial de disparo do CMO", () => {
  it("válida com segredos próprios", () => {
    expect(automationConfigProblem(env(), DISPATCH_SCOPE)).toBeNull();
  });
  it("desligada sem o kill switch próprio, mesmo com a automação de cadastro ligada", () => {
    expect(automationConfigProblem(env({ CMO_DISPATCH_ENABLED: undefined, AUTOMATION_API_ENABLED: "true" }), DISPATCH_SCOPE)).toBe("disabled");
  });
  it("recusa reaproveitar o token ou o segredo do cadastro (quem só cadastra não pode disparar)", () => {
    expect(automationConfigProblem(env({ CMO_DISPATCH_TOKEN: A }), DISPATCH_SCOPE)).toBe("token reused from another scope");
    expect(automationConfigProblem(env({ CMO_DISPATCH_HMAC_SECRET: B }), DISPATCH_SCOPE)).toBe("secret reused from another scope");
    expect(automationConfigProblem(env({ CMO_DISPATCH_HMAC_SECRET: C }), DISPATCH_SCOPE)).toBe("token equals secret");
    expect(automationConfigProblem(env({ CMO_DISPATCH_TOKEN: "curto" }), DISPATCH_SCOPE)).toBe("missing secrets");
  });
});

describe("pedido de disparo", () => {
  it("pacote agora, com a aprovação", () => {
    const v = schema.parse({ package_key: "plantao-2026-12-11", approval_ref: "whatsapp:PL14" });
    expect(dispatchRpcArgs(ACTOR, v)).toEqual({
      p_actor: ACTOR, p_approval_ref: "whatsapp:PL14", p_package_key: "plantao-2026-12-11", p_dedupe_key: null, p_when: null,
    });
  });
  it("item às 18h de Brasília vira UTC", () => {
    const v = schema.parse({ dedupe_key: "plantao-12-11-ig", approval_ref: "whatsapp:PL14", scheduled_for: "2026-12-11T18:00:00-03:00" });
    expect(dispatchRpcArgs(ACTOR, v).p_when).toBe("2026-12-11T21:00:00.000Z");
  });
  it("recusa sem aprovação, com os dois alvos, sem alvo, horário sem fuso, no passado ou longe demais", () => {
    expect(schema.safeParse({ package_key: "abc" }).success).toBe(false);
    expect(schema.safeParse({ package_key: "abc", approval_ref: "ok" }).success).toBe(false);
    expect(schema.safeParse({ package_key: "abc", dedupe_key: "abd", approval_ref: "whatsapp:1" }).success).toBe(false);
    expect(schema.safeParse({ approval_ref: "whatsapp:1" }).success).toBe(false);
    expect(schema.safeParse({ package_key: "abc", approval_ref: "whatsapp:1", scheduled_for: "2026-12-11T18:00:00" }).success).toBe(false);
    expect(schema.safeParse({ package_key: "abc", approval_ref: "whatsapp:1", scheduled_for: "2026-12-10T18:00:00-03:00" }).success).toBe(false);
    expect(schema.safeParse({ package_key: "abc", approval_ref: "whatsapp:1", scheduled_for: "2027-03-01T18:00:00-03:00" }).success).toBe(false);
    expect(schema.safeParse({ package_key: "abc", approval_ref: "whatsapp:1", extra: 1 }).success).toBe(false);
  });
  it("status pede um alvo só", () => {
    expect(statusSchema.safeParse({ package_key: "abc" }).success).toBe(true);
    expect(statusSchema.safeParse({}).success).toBe(false);
    expect(statusSchema.safeParse({ package_key: "abc", dedupe_key: "abd" }).success).toBe(false);
  });
});

describe("script disparar-publicacao.mjs", () => {
  it("valida os argumentos", () => {
    expect(() => parseArgs(["disparar", "--pacote", "abc"])).toThrow(/aprovacao/);
    expect(() => parseArgs(["disparar", "--pacote", "abc", "--item", "abd", "--aprovacao", "whatsapp:1"])).toThrow(/um dos dois/);
    expect(() => parseArgs(["publicar", "--pacote", "abc"])).toThrow(/uso/);
    expect(parseArgs(["status", "--item", "abc"])).toEqual({ cmd: "status", body: { dedupe_key: "abc" } });
  });
  it("assina com a credencial de disparo e chama a rota certa", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      const body = String(init.body);
      const h = init.headers as Record<string, string>;
      expect(h.authorization).toBe(`Bearer ${C}`);
      expect(verifySignature({ secret: D, timestamp: h["x-automation-timestamp"]!, signature: h["x-automation-signature"]!, method: "POST", path, body })).toBe(true);
      calls.push({ path, body: JSON.parse(body) });
      return Response.json({ ok: true, data: { dispatched: [] } });
    };
    const e = { CMO_DISPATCH_TOKEN: C, CMO_DISPATCH_HMAC_SECRET: D, NEWS_AUTOMATION_URL: "https://news.test" };
    await run(["disparar", "--pacote", "plantao-x", "--aprovacao", "whatsapp:PL14", "--quando", "2026-12-11T18:00:00-03:00"], e, fetchImpl);
    await run(["status", "--pacote", "plantao-x"], e, fetchImpl);
    expect(calls).toEqual([
      { path: "/api/automation/v1/dispatch", body: { package_key: "plantao-x", approval_ref: "whatsapp:PL14", scheduled_for: "2026-12-11T18:00:00-03:00" } },
      { path: "/api/automation/v1/dispatch/status", body: { package_key: "plantao-x" } },
    ]);
  });
  it("não roda sem a credencial de disparo (a de cadastro não serve)", async () => {
    await expect(run(["status", "--item", "abc"], { AUTOMATION_TOKEN: A, AUTOMATION_HMAC_SECRET: B })).rejects.toThrow(/CMO_DISPATCH_TOKEN/);
  });
});
