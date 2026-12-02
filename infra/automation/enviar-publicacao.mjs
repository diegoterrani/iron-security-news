#!/usr/bin/env node
/**
 * Põe criativos aprovados na Central de publicação do News como itens PRONTOS (não publica: o disparo é
 * só pelo painel). Sobe o vídeo uma vez, a capa (opcional) na mesma pasta, e cadastra cada destino no
 * mesmo pacote. A mesma capa serve de capa do Reels e de imagem da mensagem do WhatsApp ("use_cover" no
 * item wa_group; com imagem o texto do WhatsApp vai até 1.024 caracteres). Só Node 22 (fetch, crypto, fs): nenhuma dependência.
 *
 * Uso:
 *   NEWS_AUTOMATION_URL=https://news.iron-security.com AUTOMATION_TOKEN=... AUTOMATION_HMAC_SECRET=... \
 *   node enviar-publicacao.mjs manifesto.json
 *
 * manifesto.json (caminhos relativos ao próprio manifesto):
 *   { "package_key": "breakdown-cyber-n1", "package_title": "Breakdown Formação Cyber N1", "package_kind": "campanha",
 *     "campaign": "Breakdown Formação Cyber N1", "video": "video.mp4", "cover": "capa.png",
 *     "items": [
 *       { "destination": "ig_reel", "caption_file": "ig.txt", "dedupe_key": "breakdown-n1-ig", "use_cover": true },
 *       { "destination": "li_member_video", "caption_file": "li.txt", "first_comment_file": "li-comentario.txt",
 *         "dedupe_key": "breakdown-n1-li" },
 *       { "destination": "wa_group", "caption_file": "wa.txt", "dedupe_key": "breakdown-n1-wa", "use_cover": true } ] }
 *
 * Saída (stdout, JSON): [{ destination, id, package_id, status, duplicate }]. Nunca imprime token, segredo,
 * URL assinada nem os textos.
 */
import { readFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { call } from "./agendar-linkedin-video.mjs";

const MAX_VIDEO_BYTES = 300 * 1024 * 1024; // menor limite entre os destinos (Reels)
const MAX_COVER_BYTES = 8 * 1024 * 1024;
const DESTINATIONS = new Set(["ig_reel", "li_member_video", "li_org_video", "wa_group"]);

export function parseManifest(m) {
  for (const k of ["package_key", "package_title", "campaign"]) if (typeof m?.[k] !== "string" || !m[k].trim()) throw new Error(`manifesto sem ${k}`);
  if (!Array.isArray(m.items) || m.items.length === 0 || m.items.length > 10) throw new Error("manifesto precisa de 1 a 10 items");
  for (const it of m.items) {
    if (!DESTINATIONS.has(it.destination)) throw new Error(`destino inválido: ${it.destination}`);
    if (!it.caption_file || !it.dedupe_key) throw new Error(`item ${it.destination} sem caption_file ou dedupe_key`);
    if (it.destination !== "wa_group" && !m.video) throw new Error(`item ${it.destination} precisa do vídeo`);
    if (it.use_cover && (!m.cover || !["ig_reel", "wa_group"].includes(it.destination))) {
      throw new Error("capa só no ig_reel e no wa_group, e com \"cover\" no manifesto");
    }
  }
  if (m.cover && !/\.(png|jpe?g)$/i.test(m.cover)) throw new Error("capa precisa ser PNG ou JPEG");
  return m;
}

async function putSigned(fetchImpl, url, contentType, body, label) {
  const res = await fetchImpl(url, {
    method: "PUT", headers: { "content-type": contentType, "x-upsert": "false" }, body, signal: AbortSignal.timeout(600_000),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
    throw new Error(`upload ${label} → HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
  }
}

export async function run(argv, env = process.env, fetchImpl = fetch) {
  if (argv.length !== 1) throw new Error("uso: node enviar-publicacao.mjs manifesto.json");
  const manifestPath = resolve(argv[0]);
  const dir = dirname(manifestPath);
  const m = parseManifest(JSON.parse(await readFile(manifestPath, "utf8")));
  const base = (env.NEWS_AUTOMATION_URL ?? "https://news.iron-security.com").replace(/\/+$/, "");
  const token = env.AUTOMATION_TOKEN;
  const secret = env.AUTOMATION_HMAC_SECRET;
  if (!token || !secret) throw new Error("defina AUTOMATION_TOKEN e AUTOMATION_HMAC_SECRET");
  const api = (path, payload) => call(base, token, secret, path, payload, fetchImpl);

  let mediaPath;
  let coverPath;
  if (m.video) {
    const file = resolve(dir, m.video);
    const size = (await stat(file)).size;
    if (size <= 0 || size > MAX_VIDEO_BYTES) throw new Error("vídeo vazio ou acima de 300 MB");
    const up = await api("/api/automation/v1/uploads", {});
    await putSigned(fetchImpl, up.signed_url, "video/mp4", await readFile(file), "do vídeo");
    mediaPath = up.path;
  }
  if (m.cover && m.items.some((it) => it.use_cover)) {
    const cfile = resolve(dir, m.cover);
    const csize = (await stat(cfile)).size;
    if (csize <= 0 || csize > MAX_COVER_BYTES) throw new Error("capa vazia ou acima de 8 MB");
    const ext = /\.png$/i.test(cfile) ? "png" : "jpg";
    // Com vídeo, a capa vai na pasta dele (regra do Reels); só WhatsApp, o servidor cria uma pasta nova.
    const req = mediaPath ? { kind: "cover", folder: mediaPath.split("/")[2], ext } : { kind: "cover", ext };
    const cu = await api("/api/automation/v1/uploads", req);
    await putSigned(fetchImpl, cu.signed_url, ext === "png" ? "image/png" : "image/jpeg", await readFile(cfile), "da capa");
    coverPath = cu.path;
  }

  const out = [];
  for (const it of m.items) {
    const caption = (await readFile(resolve(dir, it.caption_file), "utf8")).trim();
    const comment = it.first_comment_file ? (await readFile(resolve(dir, it.first_comment_file), "utf8")).trim() : undefined;
    const data = await api("/api/automation/v1/publications", {
      package_key: m.package_key,
      package_title: m.package_title,
      ...(m.package_kind ? { package_kind: m.package_kind } : {}),
      campaign: m.campaign,
      destination: it.destination,
      caption,
      ...(it.destination !== "wa_group" ? { media_path: mediaPath } : {}),
      ...(it.use_cover && coverPath ? { cover_path: coverPath } : {}),
      ...(comment ? { first_comment: comment } : {}),
      dedupe_key: it.dedupe_key,
    });
    out.push({ destination: it.destination, ...data });
  }
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run(process.argv.slice(2))
    .then((data) => process.stdout.write(`${JSON.stringify(data)}\n`))
    .catch((err) => { process.stderr.write(`erro: ${err.message}\n`); process.exit(1); });
}
