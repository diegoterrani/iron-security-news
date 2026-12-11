#!/usr/bin/env node
/**
 * Disparo da Central de publicação pelo agente CMO, DEPOIS da aprovação do Terrani no WhatsApp.
 * Usa a credencial própria de disparo (não a de cadastro). Só Node 22: nenhuma dependência.
 *
 * Uso:
 *   NEWS_AUTOMATION_URL=https://news.iron-security.com CMO_DISPATCH_TOKEN=... CMO_DISPATCH_HMAC_SECRET=... \
 *   node disparar-publicacao.mjs disparar (--pacote <package_key> | --item <dedupe_key>) --aprovacao whatsapp:PL14 \
 *        [--quando 2026-12-11T18:00:00-03:00]
 *   node disparar-publicacao.mjs status (--pacote <package_key> | --item <dedupe_key>)
 *
 * Saída (stdout, JSON): o "data" da API. Nunca imprime token nem segredo.
 */
import { pathToFileURL } from "node:url";
import { call } from "./agendar-linkedin-video.mjs";

const FLAGS = { "--pacote": "package_key", "--item": "dedupe_key", "--aprovacao": "approval_ref", "--quando": "scheduled_for" };

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  if (cmd !== "disparar" && cmd !== "status") throw new Error("uso: disparar|status (--pacote <chave> | --item <chave>) [--aprovacao canal:id] [--quando ISO]");
  const body = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = FLAGS[rest[i]];
    const value = rest[i + 1];
    if (!key || value === undefined || value.startsWith("--")) throw new Error(`argumento inválido: ${rest[i]}`);
    body[key] = value;
  }
  if (Boolean(body.package_key) === Boolean(body.dedupe_key)) throw new Error("informe --pacote ou --item (um dos dois)");
  if (cmd === "disparar" && !body.approval_ref) throw new Error("disparar exige --aprovacao (ex.: whatsapp:PL14)");
  if (cmd === "status" && (body.approval_ref || body.scheduled_for)) throw new Error("status aceita só --pacote ou --item");
  return { cmd, body };
}

export async function run(argv, env = process.env, fetchImpl = fetch) {
  const { cmd, body } = parseArgs(argv);
  const base = (env.NEWS_AUTOMATION_URL ?? "https://news.iron-security.com").replace(/\/+$/, "");
  const token = env.CMO_DISPATCH_TOKEN;
  const secret = env.CMO_DISPATCH_HMAC_SECRET;
  if (!token || !secret) throw new Error("defina CMO_DISPATCH_TOKEN e CMO_DISPATCH_HMAC_SECRET");
  const path = cmd === "disparar" ? "/api/automation/v1/dispatch" : "/api/automation/v1/dispatch/status";
  return call(base, token, secret, path, body, fetchImpl);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  run(process.argv.slice(2))
    .then((data) => process.stdout.write(`${JSON.stringify(data)}\n`))
    .catch((err) => { process.stderr.write(`erro: ${err.message}\n`); process.exit(1); });
}
