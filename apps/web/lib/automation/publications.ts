/**
 * Regras puras da automação "criativo aprovado entra Pronto na Central" (fase 2 da Central de publicação).
 * O banco repete todas (automation_publication_create); aqui é para dar erro claro antes da chamada.
 * Nada aqui publica: o item fica Pronto e só sai pelo Disparar do painel (admin + MFA).
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { captionMaxFor, linkedinCaptionLength } from "../admin/campaigns";
import { DEDUPE_KEY_RE, newAutomationMediaPath } from "./linkedin-video";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const AUTOMATION_VIDEO_RE = /^campanhas\/auto\/([0-9a-f-]{36})\/video\.mp4$/;
export const AUTOMATION_COVER_RE = /^campanhas\/auto\/([0-9a-f-]{36})\/cover\.(jpg|png)$/;

/**
 * Pedido de upload. Corpo vazio ("{}") = vídeo numa pasta nova (contrato antigo, usado pelo Plantão).
 * Capa com `folder` = na pasta do vídeo já reservado (Reels). Capa sem `folder` = pasta nova, para a imagem
 * do WhatsApp quando o pacote não tem vídeo. Extensão fixa: o cliente nunca escolhe o nome do arquivo.
 */
export const uploadRequestSchema = z.union([
  z.object({ kind: z.literal("video").optional() }).strict(),
  z.object({ kind: z.literal("cover"), folder: z.string().regex(UUID_RE, "pasta inválida").optional(), ext: z.enum(["jpg", "png"]) }).strict(),
]);
export type UploadRequest = z.output<typeof uploadRequestSchema>;

/** Caminho gerado só pelo servidor, dentro de campanhas/auto/. */
export function automationUploadPath(req: UploadRequest, newUuid: () => string = randomUUID): string {
  if (req.kind === "cover") {
    const path = `campanhas/auto/${(req.folder ?? newUuid()).toLowerCase()}/cover.${req.ext}`;
    if (!AUTOMATION_COVER_RE.test(path)) throw new Error("caminho inválido");
    return path;
  }
  return newAutomationMediaPath();
}

const trimmed = (min: number, max: number) => z.string().transform((s) => s.trim()).pipe(z.string().min(min).max(max));
const KEY = z.string().regex(DEDUPE_KEY_RE, "a-z, 0-9, ponto, _ e -, 3 a 80");

export const publicationSchema = z.object({
  package_key: KEY,
  package_title: trimmed(1, 120),
  package_kind: z.enum(["plantao", "campanha", "story"]).default("campanha"),
  campaign: trimmed(1, 80),
  /** Destinos da automação: Reels, vídeo no LinkedIn (perfil ou página) e texto no grupo do WhatsApp. */
  destination: z.enum(["ig_reel", "li_member_video", "li_org_video", "wa_group"]),
  caption: trimmed(1, 3000),
  media_path: z.string().regex(AUTOMATION_VIDEO_RE, "use o caminho devolvido por /uploads").optional(),
  cover_path: z.string().regex(AUTOMATION_COVER_RE, "use o caminho devolvido por /uploads").optional(),
  first_comment: trimmed(1, 1250).optional(),
  dedupe_key: KEY,
}).strict().superRefine((v, ctx) => {
  const d = AUTOMATION_DESTINATIONS[v.destination];
  const len = d.channel === "linkedin" ? linkedinCaptionLength(v.caption) : v.caption.length;
  // WhatsApp com imagem: o texto vira legenda da imagem (até 1.024).
  const max = captionMaxFor(d.channel, Boolean(v.cover_path));
  if (len > max) {
    ctx.addIssue({ code: "custom", path: ["caption"], message: `texto acima de ${max} caracteres neste destino${d.channel === "whatsapp" && v.cover_path ? " (com imagem)" : ""}` });
  }
  if (d.format === "text" && v.media_path) ctx.addIssue({ code: "custom", path: ["media_path"], message: "WhatsApp não leva vídeo (a imagem vai em cover_path)" });
  if (d.format !== "text" && !v.media_path) ctx.addIssue({ code: "custom", path: ["media_path"], message: "falta o vídeo" });
  if (v.cover_path && d.format === "video") ctx.addIssue({ code: "custom", path: ["cover_path"], message: "capa só no Reels e no WhatsApp" });
  // Reels: a capa fica na pasta do vídeo. WhatsApp: qualquer capa da automação (pode reaproveitar a do Reels).
  if (d.format === "reel" && v.cover_path && v.media_path && AUTOMATION_COVER_RE.exec(v.cover_path)?.[1] !== AUTOMATION_VIDEO_RE.exec(v.media_path)?.[1]) {
    ctx.addIssue({ code: "custom", path: ["cover_path"], message: "a capa precisa estar na pasta do vídeo" });
  }
  if (v.first_comment && d.channel !== "linkedin") ctx.addIssue({ code: "custom", path: ["first_comment"], message: "1º comentário só no LinkedIn" });
});
export type PublicationInput = z.output<typeof publicationSchema>;

export const AUTOMATION_DESTINATIONS = {
  ig_reel: { channel: "instagram", target: "default", format: "reel" },
  li_member_video: { channel: "linkedin", target: "member", format: "video" },
  li_org_video: { channel: "linkedin", target: "organization", format: "video" },
  wa_group: { channel: "whatsapp", target: "default", format: "text" },
} as const;

/** Argumentos da RPC automation_publication_create. */
export function publicationRpcArgs(actor: string, v: PublicationInput) {
  const d = AUTOMATION_DESTINATIONS[v.destination];
  return {
    p_actor: actor,
    p_package_key: v.package_key,
    p_package_title: v.package_title,
    p_package_kind: v.package_kind,
    p_campaign: v.campaign,
    p_channel: d.channel,
    p_target: d.target,
    p_format: d.format,
    p_caption: v.caption,
    p_media: v.media_path ?? null,
    p_cover: v.cover_path ?? null,
    p_first_comment: v.first_comment ?? null,
    p_dedupe_key: v.dedupe_key,
  };
}
