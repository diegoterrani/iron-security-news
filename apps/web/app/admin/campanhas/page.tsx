import type { Metadata } from "next";
import { ExternalLink, Megaphone, Package } from "lucide-react";
import { getViewer, rpcErrorMessage } from "@/lib/admin/data";
import {
  DESTINATIONS, DESTINATION_KEYS, ITEM_STATE_LABEL, WHATSAPP_STATUS_LABEL, destinationLabel, itemState, mediaPublicUrl,
  type CampaignChannel, type CampaignPostStatus, type DestinationKey, type ItemState,
} from "@/lib/admin/campaigns";
import { fmtDateTime } from "@/lib/admin/labels";
import { createClient } from "@/lib/supabase/server";
import { CampaignForm } from "./CampaignForm";
import { DispatchForm } from "./DispatchForm";
import { ItemEditForm } from "./ItemEditForm";
import { PostActions } from "./PostActions";

export const metadata: Metadata = { title: "Publicações" };
export const dynamic = "force-dynamic";

/**
 * Central de publicação: cada peça aprovada entra como item Pronto num pacote (ex.: Plantão do dia,
 * episódio de campanha) e sai daqui pelo disparo individual ou pelo "Disparar tudo" do pacote.
 */

interface PostRow {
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
  created_at: string;
}

interface PackageRow { id: string; title: string; kind: string; created_at: string }
interface IntegrationRow { channel: string; lang: string; target: string; account_name: string; status: string; expires_at: string | null }
interface WaRow { id: string; status: string; last_error: string | null; sent_at: string | null }

const POST_COLS = "id, package_id, campaign, channel, target, format, caption, first_comment, doc_title, media, cover, status, scheduled_for, published_at, external_id, external_url, last_error, created_at";
const KIND_LABEL: Record<string, string> = { plantao: "Plantão", campanha: "Campanha", story: "Notícia" };
const CHIP: Record<ItemState, string> = {
  ready: "chip chip--ok", pending: "chip", publishing: "chip", published: "chip chip--ok", failed: "chip chip--warn", skipped: "chip",
};
const UUID_RE = /^[0-9a-f-]{36}$/;

export default async function PublicationsPage() {
  const supabase = await createClient();
  const [viewer, integrations, pkgs, loose] = await Promise.all([
    getViewer(),
    supabase.rpc("integrations_list"),
    supabase.from("publish_packages").select("id, title, kind, created_at").order("created_at", { ascending: false }).limit(20),
    supabase.from("campaign_posts").select(POST_COLS).is("package_id", null).order("created_at", { ascending: false }).limit(40),
  ]);
  const packages = (pkgs.data ?? []) as PackageRow[];
  const inPackages = packages.length
    ? await supabase.from("campaign_posts").select(POST_COLS).in("package_id", packages.map((p) => p.id)).order("created_at", { ascending: true })
    : { data: [], error: null };
  const posts = [...((inPackages.data ?? []) as PostRow[]), ...((loose.data ?? []) as PostRow[])];

  // Status real do envio ao grupo (o item WhatsApp guarda o id da fila em external_id).
  const waIds = posts.filter((p) => p.channel === "whatsapp" && p.external_id && UUID_RE.test(p.external_id)).map((p) => p.external_id!);
  const wa = waIds.length ? await supabase.from("whatsapp_posts").select("id, status, last_error, sent_at").in("id", waIds) : { data: [] };
  const waById = new Map(((wa.data ?? []) as WaRow[]).map((w) => [w.id, w]));

  const rows = (integrations.data ?? []) as IntegrationRow[];
  const connected = (channel: string, target: string) => channel === "whatsapp" || rows.some((r) => r.channel === channel && r.lang === "pt"
    && r.target === target && r.status === "active" && (!r.expires_at || new Date(r.expires_at).getTime() > Date.now()));
  const available = Object.fromEntries(
    DESTINATION_KEYS.map((k) => [k, connected(DESTINATIONS[k].channel, DESTINATIONS[k].target)]),
  ) as Record<DestinationKey, boolean>;
  const isAdmin = viewer?.role === "admin";
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const loadError = pkgs.error ?? loose.error ?? inPackages.error;
  const loosePosts = posts.filter((p) => !p.package_id);

  return (
    <>
      <header className="admin-header">
        <div>
          <h1 className="admin-header__title">Publicações</h1>
          <p className="admin-header__subtitle">
            Central de disparo: Instagram, LinkedIn e WhatsApp. As peças aprovadas entram prontas, com texto, título e capa, e saem
            pelo botão de cada item ou pelo Disparar tudo do pacote.
          </p>
        </div>
      </header>
      <main id="content" className="admin-main admin-main--narrow" style={{ maxWidth: 820 }}>
        {loadError && <p className="form__error" role="alert">{rpcErrorMessage(loadError.message)}</p>}

        <section className="panel" aria-labelledby="c-pacotes">
          <h2 id="c-pacotes" className="section-title"><Package className="icon" size={16} aria-hidden="true" /> Pacotes</h2>
          {packages.length === 0 ? <p className="section-hint">Nenhum pacote ainda. Crie uma peça abaixo.</p> : (
            <ul className="story-list">
              {packages.map((pkg) => {
                const items = posts.filter((p) => p.package_id === pkg.id);
                const ready = items.filter((p) => itemState(p.status, p.scheduled_for) === "ready").length;
                return (
                  <li key={pkg.id} className="story-card">
                    <div className="story-card__top">
                      <span className="chip">{KIND_LABEL[pkg.kind] ?? pkg.kind}</span>
                      <strong>{pkg.title}</strong>
                      <span className="story-card__meta">· {items.length} ite{items.length === 1 ? "m" : "ns"} · {ready} pronto{ready === 1 ? "" : "s"} · criado {fmtDateTime(pkg.created_at)}</span>
                    </div>
                    {isAdmin && ready > 0 && <DispatchForm kind="package" id={pkg.id} label={pkg.title} count={ready} />}
                    {items.length === 0 ? <p className="section-hint">Pacote vazio.</p> : (
                      <ul className="story-list">
                        {items.map((p) => <ItemCard key={p.id} p={p} isAdmin={isAdmin} supabaseUrl={supabaseUrl} wa={p.external_id ? waById.get(p.external_id) : undefined} />)}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section className="panel" aria-labelledby="c-nova">
          <h2 id="c-nova" className="section-title"><Megaphone className="icon" size={16} aria-hidden="true" /> Nova peça</h2>
          <p className="section-hint">
            Um destino por vez: para a mesma peça em outra rede, envie de novo escolhendo o mesmo pacote. Vídeo leva de 1 a 10 minutos
            para processar depois do disparo.
          </p>
          {isAdmin
            ? <CampaignForm available={available} packages={packages.map(({ id, title }) => ({ id, title }))} />
            : <p className="form__error" role="alert">Só administradores criam e disparam publicações.</p>}
        </section>

        {loosePosts.length > 0 && (
          <section className="panel" aria-labelledby="c-avulsas">
            <h2 id="c-avulsas" className="section-title">Sem pacote (anteriores à Central)</h2>
            <ul className="story-list">
              {loosePosts.map((p) => <ItemCard key={p.id} p={p} isAdmin={isAdmin} supabaseUrl={supabaseUrl} wa={p.external_id ? waById.get(p.external_id) : undefined} />)}
            </ul>
          </section>
        )}
      </main>
    </>
  );
}

function ItemCard({ p, isAdmin, supabaseUrl, wa }: { p: PostRow; isAdmin: boolean; supabaseUrl: string; wa: WaRow | undefined }) {
  const state = itemState(p.status, p.scheduled_for);
  const dest = destinationLabel(p.channel, p.target, p.format);
  const cover = p.cover ? mediaPublicUrl(supabaseUrl, p.cover) : null;
  const firstImage = p.media.find((m) => /\.(jpe?g|png)$/i.test(m));
  const thumb = cover ?? (firstImage ? mediaPublicUrl(supabaseUrl, firstImage) : null);
  const when = state === "published" && p.published_at ? `Publicada em ${fmtDateTime(p.published_at)}`
    : state === "ready" ? "Aguardando disparo"
    : p.scheduled_for ? `Horário: ${fmtDateTime(p.scheduled_for)}` : "";
  return (
    <li className="story-card">
      <div className="story-card__top">
        <span className={CHIP[state]}>{ITEM_STATE_LABEL[state]}</span>
        <strong>{dest}</strong>
        <span className="story-card__meta">· {p.campaign}</span>
      </div>
      <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
        {thumb && (
          // Prévia da capa (ou do 1º card); bucket público, mesmo arquivo que vai ao ar.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumb} alt={cover ? "Capa" : "Primeiro card"} width={72} height={cover ? 128 : 72} loading="lazy"
            style={{ objectFit: "cover", borderRadius: 6, flex: "0 0 auto" }} />
        )}
        <div style={{ minWidth: 0 }}>
          <p className="story-card__meta">
            {when}
            {p.media.length > 0 && ` · ${p.media.length} arquivo${p.media.length > 1 ? "s" : ""}`}
            {cover && " · com capa"}
          </p>
          {p.doc_title && <p className="story-card__meta"><strong>Título:</strong> {p.doc_title}</p>}
          <p className="story-card__meta" style={{ whiteSpace: "pre-line" }}>{p.caption.length > 280 ? `${p.caption.slice(0, 280)}…` : p.caption}</p>
          {p.first_comment && <p className="story-card__meta"><strong>1º comentário:</strong> {p.first_comment.length > 120 ? `${p.first_comment.slice(0, 120)}…` : p.first_comment}</p>}
        </div>
      </div>
      {wa && (
        <p className={wa.status === "failed" ? "form__error" : "story-card__meta"}>
          {WHATSAPP_STATUS_LABEL[wa.status] ?? wa.status}{wa.sent_at ? ` em ${fmtDateTime(wa.sent_at)}` : ""}{wa.last_error ? `: ${wa.last_error}` : ""}
        </p>
      )}
      {p.last_error && <p className={p.status === "published" ? "alert alert--warn" : "form__error"}>{p.last_error}</p>}
      {p.external_url && (
        <a href={p.external_url} target="_blank" rel="noopener noreferrer">
          <ExternalLink className="icon" size={14} aria-hidden="true" /> Abrir o post
        </a>
      )}
      {isAdmin && state === "ready" && (
        <>
          <ItemEditForm id={p.id} channel={p.channel} caption={p.caption} firstComment={p.first_comment} docTitle={p.doc_title} />
          <DispatchForm kind="item" id={p.id} label={dest} />
        </>
      )}
      {isAdmin && <PostActions id={p.id} status={p.status} />}
    </li>
  );
}
