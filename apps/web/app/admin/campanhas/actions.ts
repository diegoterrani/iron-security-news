"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getViewer, rpcErrorMessage } from "@/lib/admin/data";
import {
  COVER_PATH_RE, DESTINATIONS, MEDIA_PATH_RE, type Destination, brasiliaToIso, captionLength, captionMaxFor, destinationLabel, extOf, isDestinationKey, linkedinCaptionLength,
} from "@/lib/admin/campaigns";
import { createClient } from "@/lib/supabase/server";

export type CampaignActionState = { ok?: boolean; message?: string };

const optionalText = (max: number) => z.string().trim().max(max).optional().transform((v) => (v ? v : null));

const Input = z.object({
  destination: z.string().refine(isDestinationKey, "Destino inválido."),
  campaign: z.string().trim().min(1, "Dê um nome à campanha.").max(80, "Nome da campanha com até 80 caracteres."),
  caption: z.string().trim().min(1, "Escreva a legenda.").max(3000),
  first_comment: optionalText(1250),
  doc_title: optionalText(200),
  media: z.array(z.string().regex(MEDIA_PATH_RE, "Arquivo inválido.")).max(10),
  cover: z.string().regex(COVER_PATH_RE, "Capa inválida.").optional(),
  when: z.string().trim().optional(),
  /** "now" | "at" (agenda em `when`) | "hold" (fica Pronto, dispara depois). */
  mode: z.enum(["now", "at", "hold"]).default("now"),
  /** Pacote existente; vazio = cria um pacote novo com o nome da campanha. */
  package_id: z.string().uuid().optional(),
});

/**
 * Agenda a publicação depois que o navegador subiu os arquivos. Papel admin, MFA, arquivos e conta
 * conectada são conferidos de novo na RPC campaign_post_create (banco).
 */
export async function createCampaignPost(raw: unknown): Promise<CampaignActionState> {
  const viewer = await getViewer();
  if (viewer?.role !== "admin") return { ok: false, message: "Só administradores publicam campanhas." };
  const parsed = Input.safeParse(raw);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Dados inválidos." };
  const d = parsed.data;
  const dest: Destination = DESTINATIONS[d.destination as keyof typeof DESTINATIONS];
  // No LinkedIn conta o texto já escapado (cada #hashtag e símbolo reservado ocupa mais), senão a
  // publicação agendada falharia na hora marcada.
  const captionMax = captionMaxFor(dest.channel, Boolean(d.cover));
  if (captionLength(dest, d.caption) > captionMax) {
    return { ok: false, message: `Legenda com até ${captionMax} caracteres${dest.channel === "whatsapp" && d.cover ? " no WhatsApp com imagem" : ""}${dest.channel === "linkedin" ? " no LinkedIn (hashtags e símbolos contam a mais)" : ""}.` };
  }
  if (d.media.length < dest.min || d.media.length > dest.max) return { ok: false, message: "Quantidade de arquivos errada para este destino." };
  if (d.media.some((m) => !dest.exts.includes(extOf(m)))) return { ok: false, message: "Arquivo não serve para este destino." };
  // WhatsApp sai só pelo botão Disparar (confere o teto de envios no banco).
  const hold = d.mode === "hold" || dest.channel === "whatsapp";
  // Reels: a capa fica na pasta do vídeo. WhatsApp: a imagem vai sozinha, na pasta dela.
  if (d.cover && (!dest.cover || (dest.format === "reel" && d.cover.split("/")[1] !== d.media[0]?.split("/")[1]))) {
    return { ok: false, message: "Capa inválida para este destino." };
  }
  if (dest.needsTitle && !d.doc_title) return { ok: false, message: "Dê um título ao documento." };
  let when: string | null = null;
  if (!hold && d.mode === "at") {
    when = brasiliaToIso(d.when ?? "");
    if (!when) return { ok: false, message: "Data e hora inválidas." };
  }

  const supabase = await createClient();
  // Todo item novo entra num pacote: o escolhido ou um novo com o nome da campanha.
  let packageId = d.package_id ?? null;
  if (!packageId) {
    const pkg = await supabase.rpc("publish_package_create", { p_title: d.campaign, p_kind: "campanha" });
    if (pkg.error) return { ok: false, message: rpcErrorMessage(pkg.error.message) };
    packageId = (pkg.data as { id: string }).id;
  }
  const { data, error } = await supabase.rpc("campaign_post_create", {
    p_campaign: d.campaign,
    p_channel: dest.channel,
    p_target: dest.target,
    p_format: dest.format,
    p_caption: d.caption,
    p_media: d.media,
    p_scheduled_for: when,
    p_first_comment: dest.firstComment ? d.first_comment : null,
    p_doc_title: d.doc_title,
    // Só manda p_cover quando há capa: assim o painel segue funcionando mesmo antes da migration da capa rodar.
    ...(dest.cover && d.cover ? { p_cover: d.cover } : {}),
    p_package: packageId,
    p_hold: hold,
  });
  if (error) return { ok: false, message: rpcErrorMessage(error.message) };
  console.info(JSON.stringify({ module: "campaign", event: hold ? "ready" : "scheduled", destination: d.destination, files: d.media.length, cover: Boolean(d.cover) }));
  revalidatePath("/admin/campanhas");
  if (hold) return { ok: true, message: "Pronto na Central: dispare no botão do item ou em Disparar tudo." };
  const at = (data as { scheduled_for?: string } | null)?.scheduled_for;
  const label = at && when
    ? `Agendada para ${new Date(at).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" })} (Brasília).`
    : "Na fila: sai em até 1 minuto (vídeo pode levar alguns minutos para processar).";
  return { ok: true, message: label };
}

const Id = z.string().uuid();

async function call(fn: "campaign_post_cancel" | "campaign_post_retry", form: FormData): Promise<CampaignActionState> {
  const id = Id.safeParse(form.get("id"));
  if (!id.success) return { ok: false, message: "Publicação inválida." };
  const supabase = await createClient();
  const { error } = await supabase.rpc(fn, { p_id: id.data });
  if (error) {
    return {
      ok: false,
      message: error.message.includes("INVALID_STATE") ? "A publicação mudou de estado. Recarregue a página." : rpcErrorMessage(error.message),
    };
  }
  revalidatePath("/admin/campanhas");
  return { ok: true };
}

export async function cancelCampaignPost(_prev: CampaignActionState, form: FormData): Promise<CampaignActionState> {
  const r = await call("campaign_post_cancel", form);
  return r.ok ? { ok: true, message: "Cancelada." } : r;
}

export async function retryCampaignPost(_prev: CampaignActionState, form: FormData): Promise<CampaignActionState> {
  const r = await call("campaign_post_retry", form);
  return r.ok ? { ok: true, message: "Na fila de novo: sai em até 1 minuto." } : r;
}

// ---------------------------------------------------------------------------
// Central de publicação: disparo e edição (regras de verdade nas RPCs publish_*).

const When = z.string().trim().optional().transform((v) => (v ? v : undefined));

function whenFrom(form: FormData): { ok: true; when: string | null } | { ok: false; message: string } {
  const raw = When.parse(form.get("when") ?? undefined);
  if (!raw) return { ok: true, when: null };
  const iso = brasiliaToIso(raw);
  return iso ? { ok: true, when: iso } : { ok: false, message: "Data e hora inválidas." };
}

const fmtBrt = (iso: string) => new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" });

/** Dispara um item Pronto (agora ou no horário escolhido). */
export async function dispatchItem(_prev: CampaignActionState, form: FormData): Promise<CampaignActionState> {
  const id = Id.safeParse(form.get("id"));
  if (!id.success) return { ok: false, message: "Item inválido." };
  const w = whenFrom(form);
  if (!w.ok) return w;
  const supabase = await createClient();
  const { error } = await supabase.rpc("publish_item_dispatch", { p_id: id.data, ...(w.when ? { p_when: w.when } : {}) });
  if (error) {
    return { ok: false, message: error.message.includes("INVALID_STATE") ? "O item mudou de estado. Recarregue a página." : rpcErrorMessage(error.message) };
  }
  console.info(JSON.stringify({ module: "central", event: "dispatch_item", scheduled: Boolean(w.when) }));
  revalidatePath("/admin/campanhas");
  return { ok: true, message: w.when ? `Agendado para ${fmtBrt(w.when)} (Brasília).` : "Disparado: sai em até 1 minuto." };
}

/** Dispara todos os itens Prontos do pacote. Item com problema não segura os outros; o erro volta na mensagem. */
export async function dispatchPackage(_prev: CampaignActionState, form: FormData): Promise<CampaignActionState> {
  const id = Id.safeParse(form.get("package_id"));
  if (!id.success) return { ok: false, message: "Pacote inválido." };
  const w = whenFrom(form);
  if (!w.ok) return w;
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("publish_package_dispatch", { p_package: id.data, ...(w.when ? { p_when: w.when } : {}) });
  if (error) return { ok: false, message: rpcErrorMessage(error.message) };
  const r = data as { dispatched: number; failed: { channel: string; format: string; error: string }[] };
  console.info(JSON.stringify({ module: "central", event: "dispatch_package", dispatched: r.dispatched, failed: r.failed.length, scheduled: Boolean(w.when) }));
  revalidatePath("/admin/campanhas");
  const head = `${r.dispatched} disparado${r.dispatched === 1 ? "" : "s"}${w.when ? ` para ${fmtBrt(w.when)} (Brasília)` : ""}.`;
  if (r.failed.length === 0) return { ok: true, message: head };
  return { ok: false, message: `${head} Não saíram: ${r.failed.map((f) => `${destinationLabel(f.channel, "default", f.format)}: ${f.error}`).join(" · ")}` };
}

const Edit = z.object({
  id: z.string().uuid(),
  caption: z.string().trim().min(1, "Escreva o texto.").max(3000),
  first_comment: optionalText(1250),
  doc_title: optionalText(200),
  channel: z.enum(["instagram", "linkedin", "whatsapp"]),
  /** "1" quando o item tem capa/imagem (no WhatsApp o texto encurta para 1.024). */
  has_cover: z.enum(["0", "1"]).default("0"),
});

/** Edita o texto de um item Pronto. No LinkedIn mede o texto já escapado, como na criação. */
export async function updateItem(_prev: CampaignActionState, form: FormData): Promise<CampaignActionState> {
  const parsed = Edit.safeParse(Object.fromEntries(form));
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "Dados inválidos." };
  const d = parsed.data;
  const max = captionMaxFor(d.channel, d.has_cover === "1");
  const len = d.channel === "linkedin" ? linkedinCaptionLength(d.caption) : d.caption.length;
  if (len > max) return { ok: false, message: `Texto com até ${max} caracteres${d.channel === "linkedin" ? " no LinkedIn (hashtags e símbolos contam a mais)" : ""}.` };
  const supabase = await createClient();
  const { error } = await supabase.rpc("publish_item_update", {
    p_id: d.id, p_caption: d.caption, p_first_comment: d.first_comment, p_doc_title: d.doc_title,
  });
  if (error) {
    return { ok: false, message: error.message.includes("INVALID_STATE") ? "O item já foi disparado; o texto não muda mais." : rpcErrorMessage(error.message) };
  }
  revalidatePath("/admin/campanhas");
  return { ok: true, message: "Texto salvo." };
}
