import type { CampaignChannel, CampaignPostStatus, ItemState } from "./campaigns";

/** Linha de campaign_posts como a Central de publicação lê (lista e detalhe). */
export interface PublicationRow {
  id: string;
  package_id: string | null;
  campaign: string;
  channel: CampaignChannel;
  target: string;
  format: string;
  caption: string;
  first_comment: string | null;
  doc_title: string | null;
  media: string[];
  cover: string | null;
  status: CampaignPostStatus;
  scheduled_for: string | null;
  published_at: string | null;
  external_id: string | null;
  external_url: string | null;
  last_error: string | null;
  created_by: string | null;
  created_at: string;
}

export const PUBLICATION_COLS =
  "id, package_id, campaign, channel, target, format, caption, first_comment, doc_title, media, cover, status, scheduled_for, published_at, external_id, external_url, last_error, created_by, created_at";

export const CHANNEL_LABEL: Record<CampaignChannel, string> = { instagram: "Instagram", linkedin: "LinkedIn", whatsapp: "WhatsApp" };

export const FORMAT_LABEL: Record<string, string> = {
  reel: "Reels", carousel: "Carrossel", video: "Vídeo", document: "Carrossel PDF", image: "Imagem", text: "Texto",
};

export const TARGET_LABEL: Record<string, string> = { member: "Perfil", organization: "Página IRON", default: "" };

export const PACKAGE_KIND_LABEL: Record<string, string> = { plantao: "Plantão", campanha: "Campanha", story: "Notícia" };

export const STATE_CHIP: Record<ItemState, string> = {
  ready: "chip chip--ok", pending: "chip", publishing: "chip", published: "chip chip--ok", failed: "chip chip--warn", skipped: "chip",
};

/** Filtro de status da tabela (?status=). */
export const STATUS_FILTERS = [
  { key: "todas", label: "Todas" },
  { key: "prontas", label: "Prontas" },
  { key: "agendadas", label: "Agendadas" },
  { key: "publicadas", label: "Publicadas" },
  { key: "erros", label: "Com erro" },
  { key: "canceladas", label: "Canceladas" },
] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number]["key"];

export const isStatusFilter = (v: unknown): v is StatusFilter => STATUS_FILTERS.some((f) => f.key === v);

export function matchesFilter(state: ItemState, filter: StatusFilter): boolean {
  switch (filter) {
    case "todas": return true;
    case "prontas": return state === "ready";
    case "agendadas": return state === "pending" || state === "publishing";
    case "publicadas": return state === "published";
    case "erros": return state === "failed";
    case "canceladas": return state === "skipped";
  }
}

/**
 * Aprovação: a peça só entra na Central depois de aprovada no projeto, então todo item existe aprovado.
 * Cancelado é a única forma de "desaprovar".
 */
export const approvalLabel = (state: ItemState) => (state === "skipped" ? "Cancelada" : "Aprovada");

export type MediaKind = "video" | "image" | "pdf" | "other";
export function mediaKind(path: string): MediaKind {
  const ext = (path.match(/\.([A-Za-z0-9]+)$/)?.[1] ?? "").toLowerCase();
  if (ext === "mp4") return "video";
  if (ext === "jpg" || ext === "jpeg" || ext === "png") return "image";
  if (ext === "pdf") return "pdf";
  return "other";
}

export const fileName = (path: string) => path.split("/").pop() ?? path;
