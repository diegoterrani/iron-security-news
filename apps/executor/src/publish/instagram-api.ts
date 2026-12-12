/**
 * Cliente mínimo da API de publicação do Instagram (graph.instagram.com ou graph.facebook.com), §8.4.
 * Só o que a publicação de carrossel e a renovação do token precisam. O token vai no header
 * Authorization (não na URL), então não aparece em log de proxy nem em mensagem de erro.
 */
export interface IgApiDeps {
  graphVersion: string;
  /** "instagram" = token IGAA (graph.instagram.com); "facebook" = token EAA de usuário do sistema (graph.facebook.com). */
  host?: "instagram" | "facebook";
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** Erro da Graph API com o código que decide o que fazer (§8.4 "Erros"). */
export class IgApiError extends Error {
  constructor(
    message: string,
    public readonly code: number | null,
    public readonly httpStatus: number,
    public readonly subcode: number | null = null,
  ) {
    super(message);
    this.name = "IgApiError";
  }
  /** 190 = token inválido/expirado/revogado → reconectar. */
  get needsReauth() {
    return this.code === 190;
  }
  /** Limite de uso: tentar de novo mais tarde. */
  get rateLimited() {
    return this.code !== null && [4, 17, 32, 613].includes(this.code);
  }
}

const TIMEOUT_MS = 20_000;
/**
 * media_publish pode demorar bem mais que as outras chamadas (o Instagram publica e só depois responde).
 * Em 12/12/2026 três Reels saíram no perfil enquanto a chamada estourava os 20 s: o post virava "failed"
 * e o reenvio duplicava. Por isso esta chamada tem prazo maior e, se ainda assim cair, conferimos o contêiner.
 */
const PUBLISH_TIMEOUT_MS = 90_000;
/** Conferências do contêiner depois de uma falha de rede no media_publish (10 s entre elas, ~1 min). */
const CONFIRM_ATTEMPTS = 6;
/** Margem de relógio ao procurar a mídia recém-publicada no perfil. */
const CLOCK_MARGIN_MS = 5 * 60_000;
const BASE = "https://graph.instagram.com";
const hostBase = (h: IgApiDeps["host"]) => (h === "facebook" ? "https://graph.facebook.com" : BASE);

/** Remove qualquer coisa parecida com token de uma mensagem antes de gravar/logar. */
export function scrub(msg: string): string {
  return msg.replace(/access_token=[^&\s"]+/gi, "access_token=***").replace(/\bIG[A-Za-z0-9_-]{20,}/g, "IG***").slice(0, 300);
}

async function call(
  deps: IgApiDeps, token: string, method: "GET" | "POST", path: string, params: Record<string, string> = {}, timeoutMs = TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  // Os endpoints de publicação (/{ig-user-id}/media, media_publish, status_code) são iguais nos dois hosts.
  const url = new URL(`${hostBase(deps.host)}/${deps.graphVersion}/${path}`);
  const init: RequestInit = {
    method,
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (method === "GET") for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  else init.body = new URLSearchParams(params);
  let res: Response;
  try {
    res = await (deps.fetchImpl ?? fetch)(url, init);
  } catch (err) {
    throw new IgApiError(`rede: ${scrub((err as Error).message)}`, null, 0);
  }
  let json: Record<string, unknown> = {};
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    /* corpo vazio ou não-JSON */
  }
  const e = json.error as { message?: string; code?: number; error_subcode?: number; error_user_msg?: string } | undefined;
  if (!res.ok || e) {
    const msg = e?.error_user_msg || e?.message || `HTTP ${res.status}`;
    throw new IgApiError(scrub(msg), typeof e?.code === "number" ? e.code : null, res.status, e?.error_subcode ?? null);
  }
  return json;
}

const idOf = (j: Record<string, unknown>, what: string): string => {
  const id = String(j.id ?? "");
  if (!/^\d+$/.test(id)) throw new IgApiError(`resposta sem id (${what})`, null, 200);
  return id;
};

export interface CarouselInput {
  igUserId: string;
  token: string;
  imageUrls: string[]; // JPEG públicos, na ordem
  caption: string;
}

/**
 * Publica um carrossel: um contêiner por imagem → contêiner CAROUSEL → espera FINISHED → media_publish.
 * Devolve o id da mídia e o permalink.
 */
export async function publishCarousel(deps: IgApiDeps, input: CarouselInput): Promise<IgPublished> {
  if (input.imageUrls.length < 2 || input.imageUrls.length > 10) throw new IgApiError("carrossel precisa de 2 a 10 imagens", null, 0);
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const children: string[] = [];
  for (const image_url of input.imageUrls) {
    children.push(idOf(await call(deps, input.token, "POST", `${input.igUserId}/media`, { image_url, is_carousel_item: "true" }), "item"));
  }
  const creationId = idOf(
    await call(deps, input.token, "POST", `${input.igUserId}/media`, { media_type: "CAROUSEL", children: children.join(","), caption: input.caption }),
    "carrossel",
  );
  // O Instagram baixa e processa as imagens de forma assíncrona: esperar até ~90 s.
  let status = "";
  for (let i = 0; i < 30; i++) {
    const s = await call(deps, input.token, "GET", creationId, { fields: "status_code,status" });
    status = String(s.status_code ?? "");
    if (status === "FINISHED") break;
    if (status === "ERROR" || status === "EXPIRED") throw new IgApiError(`processamento do carrossel: ${scrub(String(s.status ?? status))}`, null, 200);
    await sleep(3000);
  }
  if (status !== "FINISHED") throw new IgApiError("o Instagram não terminou de processar o carrossel a tempo", null, 200);
  return publishContainer(deps, input.token, input.igUserId, creationId, input.caption, sleep);
}

export interface ReelInput {
  igUserId: string;
  token: string;
  videoUrl: string; // MP4 público (H.264 + AAC, 9:16)
  caption: string;
  /** Capa própria (JPEG público, ideal 1080×1920). Sem ela, o Instagram usa o 1º quadro do vídeo. */
  coverUrl?: string;
}

/**
 * Publica um Reels: contêiner REELS com video_url → espera FINISHED → media_publish.
 * O Instagram baixa e processa o vídeo de forma assíncrona; vídeos de 1 minuto levam de 30 s a alguns minutos,
 * então espera até ~6 min (o job tem `protect`, não se sobrepõe a si mesmo).
 */
export async function publishReel(deps: IgApiDeps, input: ReelInput): Promise<IgPublished> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const creationId = idOf(
    await call(deps, input.token, "POST", `${input.igUserId}/media`, {
      media_type: "REELS", video_url: input.videoUrl, caption: input.caption, share_to_feed: "true",
      ...(input.coverUrl ? { cover_url: input.coverUrl } : {}),
    }),
    "reels",
  );
  let status = "";
  for (let i = 0; i < 72; i++) {
    await sleep(5000);
    const s = await call(deps, input.token, "GET", creationId, { fields: "status_code,status" });
    status = String(s.status_code ?? "");
    if (status === "FINISHED") break;
    if (status === "ERROR" || status === "EXPIRED") throw new IgApiError(`processamento do vídeo: ${scrub(String(s.status ?? status))}`, null, 200);
  }
  if (status !== "FINISHED") throw new IgApiError("o Instagram não terminou de processar o vídeo a tempo", null, 200);
  return publishContainer(deps, input.token, input.igUserId, creationId, input.caption, sleep);
}

/** Resultado da publicação. mediaId null = o Instagram confirmou que publicou, mas não achamos o id/link. */
export interface IgPublished {
  mediaId: string | null;
  permalink: string | null;
  /** Aviso que não impede a publicação (o post saiu; não reenviar). */
  warning?: string;
}

/** Falha de rede/timeout ou erro 5xx: o Instagram pode ter publicado mesmo sem responder. */
const uncertain = (err: unknown) => err instanceof IgApiError && (err.httpStatus === 0 || err.httpStatus >= 500);

/**
 * media_publish à prova de timeout. Um contêiner só pode ser publicado uma vez, então:
 * - se a chamada cair por rede/5xx, consulta o status_code do contêiner;
 * - PUBLISHED: o post saiu → procura a mídia (mesma legenda, publicada a partir desta tentativa) e devolve id e link;
 * - FINISHED: antes de tentar de novo, procura a mídia no perfil (o status pode demorar a virar PUBLISHED);
 *   se não achar, repete o media_publish no mesmo contêiner (não duplica);
 * - depois da 1ª falha incerta, nenhum erro vira "falha definitiva": sem confirmação, o erro pede para
 *   conferir o perfil antes de reenviar (o post pode ter saído).
 */
async function publishContainer(
  deps: IgApiDeps, token: string, igUserId: string, creationId: string, caption: string, sleep: (ms: number) => Promise<void>,
): Promise<IgPublished> {
  const tryPublish = async (): Promise<IgPublished> => {
    const mediaId = idOf(await call(deps, token, "POST", `${igUserId}/media_publish`, { creation_id: creationId }, PUBLISH_TIMEOUT_MS), "publish");
    return { mediaId, permalink: await permalinkOf(deps, token, mediaId) };
  };
  // Só aceita mídia publicada a partir daqui (margem para diferença de relógio com o Instagram).
  const since = Date.now() - CLOCK_MARGIN_MS;
  let lastErr: unknown;
  try {
    return await tryPublish();
  } catch (err) {
    if (!uncertain(err)) throw err;
    lastErr = err;
  }
  for (let i = 0; i < CONFIRM_ATTEMPTS; i++) {
    await sleep(10_000);
    let status = "";
    try {
      status = String((await call(deps, token, "GET", creationId, { fields: "status_code" })).status_code ?? "");
    } catch (err) {
      lastErr = err;
      continue;
    }
    if (status === "PUBLISHED") {
      const found = await findPublished(deps, token, igUserId, caption, since);
      return found ?? {
        mediaId: null, permalink: null,
        warning: "O Instagram confirmou a publicação, mas não respondeu com o link. Confira o perfil; não reenvie.",
      };
    }
    if (status === "FINISHED") {
      const found = await findPublished(deps, token, igUserId, caption, since);
      if (found) return found;
      try {
        return await tryPublish();
      } catch (err) {
        lastErr = err; // pode ser "já publicado": confere de novo na próxima volta
      }
      continue;
    }
    if (status === "ERROR" || status === "EXPIRED") {
      lastErr = new IgApiError(`contêiner ${status}`, null, 200);
      break;
    }
  }
  const why = lastErr instanceof IgApiError ? lastErr.message : "sem resposta";
  throw new IgApiError(`sem confirmação do Instagram (${why}). Confira o perfil antes de reenviar.`, null, 0);
}

/** Procura, entre as mídias mais recentes do perfil, a mais nova com exatamente esta legenda e publicada desde `since`. */
async function findPublished(
  deps: IgApiDeps, token: string, igUserId: string, caption: string, since: number,
): Promise<IgPublished | null> {
  try {
    const j = await call(deps, token, "GET", `${igUserId}/media`, { fields: "id,caption,permalink,timestamp", limit: "10" });
    const list = Array.isArray(j.data) ? (j.data as Array<Record<string, unknown>>) : [];
    const want = caption.trim();
    const hits = list
      .filter((m) => typeof m.caption === "string" && m.caption.trim() === want && /^\d+$/.test(String(m.id ?? "")))
      .map((m) => ({ m, at: Date.parse(String(m.timestamp ?? "")) }))
      .filter((h) => Number.isFinite(h.at) && h.at >= since)
      .sort((a, b) => b.at - a.at);
    const hit = hits[0]?.m;
    if (!hit) return null;
    const permalink = typeof hit.permalink === "string" && hit.permalink.startsWith("https://") ? hit.permalink : null;
    return { mediaId: String(hit.id), permalink };
  } catch {
    return null;
  }
}

async function permalinkOf(deps: IgApiDeps, token: string, mediaId: string): Promise<string | null> {
  try {
    const m = await call(deps, token, "GET", mediaId, { fields: "permalink" });
    return typeof m.permalink === "string" && m.permalink.startsWith("https://") ? m.permalink : null;
  } catch {
    return null; // Já publicado: sem permalink não é falha.
  }
}

/** Renova o token longo por mais 60 dias (precisa ter mais de 24 h e ainda estar válido). */
export async function refreshLongLivedToken(deps: Pick<IgApiDeps, "fetchImpl">, token: string): Promise<{ token: string; expiresIn: number }> {
  const url = new URL(`${BASE}/refresh_access_token`);
  url.searchParams.set("grant_type", "ig_refresh_token");
  // Este endpoint só aceita o token na query (documentação da API); a URL não é logada.
  url.searchParams.set("access_token", token);
  let res: Response;
  try {
    res = await (deps.fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new IgApiError(`rede: ${scrub((err as Error).message)}`, null, 0);
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const e = json.error as { message?: string; code?: number } | undefined;
  if (!res.ok || e) throw new IgApiError(scrub(e?.message ?? `HTTP ${res.status}`), typeof e?.code === "number" ? e.code : null, res.status);
  const t = typeof json.access_token === "string" ? json.access_token : "";
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : 0;
  if (!t || expiresIn <= 0) throw new IgApiError("resposta de renovação inválida", null, res.status);
  return { token: t, expiresIn };
}

/**
 * Legenda dentro dos limites do Instagram (2.200 caracteres, 30 hashtags): texto + CTA padrão + hashtags.
 * Se faltar espaço, encurta só o texto: o CTA e as hashtags ficam inteiros.
 */
export function buildCaption(caption: string, hashtags: string[], cta = ""): string {
  const tags = [...new Set(hashtags.filter((h) => /^#\w+$/u.test(h)))].slice(0, 30);
  const inCaption = (caption.match(/#\w+/gu) ?? []).length;
  const room = Math.max(0, 30 - inCaption);
  const tagLine = tags.slice(0, room).join(" ");
  const max = 2200;
  const tail = [cta.trim(), tagLine].filter(Boolean).join("\n\n");
  const body = caption.trim();
  if (!tail) return body.slice(0, max);
  const reserved = tail.length + 2;
  const text = body.length + reserved > max ? `${body.slice(0, Math.max(0, max - reserved - 1)).trimEnd()}…` : body;
  return text ? `${text}\n\n${tail}` : tail;
}
