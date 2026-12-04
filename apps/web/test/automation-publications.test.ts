import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { verifySignature } from "../lib/agent/signature";
import { automationUploadPath, publicationRpcArgs, publicationSchema, uploadRequestSchema } from "../lib/automation/publications";
// @ts-expect-error script .mjs sem tipos (Node puro, roda fora do app)
import { parseManifest, run } from "../../../infra/automation/enviar-publicacao.mjs";

const UUID = "a1b2c3d4-1111-4222-8333-944455556666";
const VIDEO = `campanhas/auto/${UUID}/video.mp4`;
const COVER = `campanhas/auto/${UUID}/cover.png`;
const base = { package_key: "breakdown-cyber-n1", package_title: "Breakdown Formação Cyber N1", campaign: "Breakdown", dedupe_key: "breakdown-n1-ig" };

describe("automação da Central: upload", () => {
  it("corpo vazio continua reservando um vídeo numa pasta nova (contrato do Plantão)", () => {
    const req = uploadRequestSchema.parse({});
    expect(automationUploadPath(req)).toMatch(/^campanhas\/auto\/[0-9a-f-]{36}\/video\.mp4$/);
  });
  it("capa vai para a pasta do vídeo com nome fixo", () => {
    const req = uploadRequestSchema.parse({ kind: "cover", folder: UUID, ext: "png" });
    expect(automationUploadPath(req)).toBe(COVER);
  });
  it("imagem do WhatsApp sem pasta: o servidor cria uma pasta nova", () => {
    const req = uploadRequestSchema.parse({ kind: "cover", ext: "jpg" });
    expect(automationUploadPath(req, () => UUID)).toBe(`campanhas/auto/${UUID}/cover.jpg`);
    expect(automationUploadPath(req)).toMatch(/^campanhas\/auto\/[0-9a-f-]{36}\/cover\.jpg$/);
  });
  it("recusa pasta fora do padrão, extensão livre e campos extras", () => {
    expect(uploadRequestSchema.safeParse({ kind: "cover", folder: "../x", ext: "png" }).success).toBe(false);
    expect(uploadRequestSchema.safeParse({ kind: "cover", folder: UUID, ext: "svg" }).success).toBe(false);
    expect(uploadRequestSchema.safeParse({ path: "campanhas/x.mp4" }).success).toBe(false);
  });
});

describe("automação da Central: cadastro Pronto", () => {
  it("Reels com capa na mesma pasta vira os argumentos da RPC", () => {
    const v = publicationSchema.parse({ ...base, destination: "ig_reel", caption: " Legenda ", media_path: VIDEO, cover_path: COVER });
    expect(v.package_kind).toBe("campanha");
    expect(publicationRpcArgs("actor", v)).toMatchObject({
      p_channel: "instagram", p_target: "default", p_format: "reel", p_caption: "Legenda", p_media: VIDEO, p_cover: COVER, p_first_comment: null,
    });
  });
  it("LinkedIn perfil com 1º comentário", () => {
    const v = publicationSchema.parse({ ...base, destination: "li_member_video", caption: "Texto #SOC", media_path: VIDEO, first_comment: "link" });
    expect(publicationRpcArgs("a", v)).toMatchObject({ p_channel: "linkedin", p_target: "member", p_format: "video", p_first_comment: "link" });
  });
  it("recusa capa de outra pasta, capa fora do Reels, comentário fora do LinkedIn e vídeo no WhatsApp", () => {
    const other = `campanhas/auto/b1b2c3d4-1111-4222-8333-944455556666/cover.png`;
    expect(publicationSchema.safeParse({ ...base, destination: "ig_reel", caption: "x", media_path: VIDEO, cover_path: other }).success).toBe(false);
    expect(publicationSchema.safeParse({ ...base, destination: "li_member_video", caption: "x", media_path: VIDEO, cover_path: COVER }).success).toBe(false);
    expect(publicationSchema.safeParse({ ...base, destination: "ig_reel", caption: "x", media_path: VIDEO, first_comment: "c" }).success).toBe(false);
    expect(publicationSchema.safeParse({ ...base, destination: "wa_group", caption: "x", media_path: VIDEO }).success).toBe(false);
    expect(publicationSchema.safeParse({ ...base, destination: "ig_reel", caption: "x" }).success).toBe(false);
  });
  it("mede o texto do LinkedIn já escapado e o do Instagram até 2.200", () => {
    const tags = "#a ".repeat(800);
    expect(publicationSchema.safeParse({ ...base, destination: "li_member_video", caption: tags, media_path: VIDEO }).success).toBe(false);
    expect(publicationSchema.safeParse({ ...base, destination: "ig_reel", caption: "x".repeat(2201), media_path: VIDEO }).success).toBe(false);
  });
  it("WhatsApp com imagem: aceita a capa (até a do Reels) e limita o texto a 1.024", () => {
    const v = publicationSchema.parse({ ...base, destination: "wa_group", caption: "Plantão", cover_path: COVER });
    expect(publicationRpcArgs("a", v)).toMatchObject({ p_channel: "whatsapp", p_format: "text", p_media: null, p_cover: COVER });
    expect(publicationSchema.safeParse({ ...base, destination: "wa_group", caption: "x".repeat(1025), cover_path: COVER }).success).toBe(false);
    expect(publicationSchema.safeParse({ ...base, destination: "wa_group", caption: "x".repeat(1500) }).success).toBe(true);
    expect(publicationSchema.safeParse({ ...base, destination: "wa_group", caption: "x".repeat(1501) }).success).toBe(false);
  });
  it("só aceita os destinos da automação", () => {
    expect(publicationSchema.safeParse({ ...base, destination: "ig_carousel", caption: "x", media_path: VIDEO }).success).toBe(false);
  });
});

describe("script enviar-publicacao.mjs", () => {
  it("valida o manifesto", () => {
    expect(() => parseManifest({ ...base, items: [] })).toThrow(/1 a 10/);
    expect(() => parseManifest({ ...base, items: [{ destination: "li_member_video", caption_file: "a", dedupe_key: "abc", use_cover: true }], video: "v.mp4", cover: "c.png" })).toThrow(/capa/);
    expect(() => parseManifest({ ...base, items: [{ destination: "wa_group", caption_file: "a", dedupe_key: "abc", use_cover: true }], cover: "c.png" })).not.toThrow();
  });
  it("só WhatsApp com imagem: pede a capa sem pasta e manda cover_path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pub-"));
    await writeFile(join(dir, "c.jpg"), Buffer.alloc(256, 2));
    await writeFile(join(dir, "wa.txt"), "Mensagem");
    await writeFile(join(dir, "m.json"), JSON.stringify({ ...base, cover: "c.jpg", items: [{ destination: "wa_group", caption_file: "wa.txt", dedupe_key: "bd-wa", use_cover: true }] }));
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      if (url.startsWith("https://storage/")) return new Response("{}", { status: 200 });
      const json = JSON.parse(String(init.body));
      calls.push({ url: new URL(url).pathname, body: json });
      if (url.endsWith("/uploads")) return Response.json({ ok: true, data: { path: `campanhas/auto/${UUID}/cover.jpg`, signed_url: "https://storage/x" } });
      return Response.json({ ok: true, data: { id: "i", package_id: "p", status: "ready", duplicate: false } });
    };
    await run([join(dir, "m.json")], { AUTOMATION_TOKEN: "t".repeat(40), AUTOMATION_HMAC_SECRET: "s".repeat(48), NEWS_AUTOMATION_URL: "https://news.test" }, fetchImpl);
    expect(calls[0]!.body).toEqual({ kind: "cover", ext: "jpg" });
    expect(calls[1]!.body).toMatchObject({ destination: "wa_group", caption: "Mensagem", cover_path: `campanhas/auto/${UUID}/cover.jpg` });
    expect(calls[1]!.body).not.toHaveProperty("media_path");
  });
  it("sobe vídeo e capa uma vez, assina cada chamada e cadastra os itens no mesmo pacote", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pub-"));
    await writeFile(join(dir, "v.mp4"), Buffer.alloc(1024, 1));
    await writeFile(join(dir, "c.png"), Buffer.alloc(256, 2));
    await writeFile(join(dir, "ig.txt"), "Legenda IG\n");
    await writeFile(join(dir, "li.txt"), "Legenda LI");
    await writeFile(join(dir, "li-c.txt"), "link");
    await writeFile(join(dir, "m.json"), JSON.stringify({
      ...base, video: "v.mp4", cover: "c.png",
      items: [
        { destination: "ig_reel", caption_file: "ig.txt", dedupe_key: "bd-ig", use_cover: true },
        { destination: "li_member_video", caption_file: "li.txt", first_comment_file: "li-c.txt", dedupe_key: "bd-li" },
      ],
    }));
    const secret = "s".repeat(48);
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      if (url.startsWith("https://storage/")) { calls.push({ url, body: null }); return new Response("{}", { status: 200 }); }
      const path = new URL(url).pathname;
      const body = String(init.body);
      const h = init.headers as Record<string, string>;
      expect(verifySignature({ secret, timestamp: h["x-automation-timestamp"]!, signature: h["x-automation-signature"]!, method: "POST", path, body })).toBe(true);
      const json = JSON.parse(body);
      calls.push({ url: path, body: json });
      if (path.endsWith("/uploads")) {
        const p = json.kind === "cover" ? `campanhas/auto/${json.folder}/cover.${json.ext}` : VIDEO;
        return Response.json({ ok: true, data: { path: p, signed_url: `https://storage/${p}` } });
      }
      return Response.json({ ok: true, data: { id: json.dedupe_key, package_id: "p1", status: "ready", duplicate: false } });
    };
    const out = await run([join(dir, "m.json")], { AUTOMATION_TOKEN: "t".repeat(40), AUTOMATION_HMAC_SECRET: secret, NEWS_AUTOMATION_URL: "https://news.test" }, fetchImpl);
    expect(out.map((o: { destination: string }) => o.destination)).toEqual(["ig_reel", "li_member_video"]);
    const uploads = calls.filter((c) => c.url.endsWith("/uploads"));
    expect(uploads.map((c) => c.body)).toEqual([{}, { kind: "cover", folder: UUID, ext: "png" }]);
    const pubs = calls.filter((c) => c.url.endsWith("/publications")).map((c) => c.body as Record<string, unknown>);
    expect(pubs[0]).toMatchObject({ destination: "ig_reel", caption: "Legenda IG", media_path: VIDEO, cover_path: COVER });
    expect(pubs[1]).toMatchObject({ destination: "li_member_video", media_path: VIDEO, first_comment: "link" });
    expect(pubs[1]).not.toHaveProperty("cover_path");
  });
});
