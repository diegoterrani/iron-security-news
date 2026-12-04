import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ExternalLink, FileText } from "lucide-react";
import { getViewer, rpcErrorMessage } from "@/lib/admin/data";
import { ITEM_STATE_LABEL, WHATSAPP_STATUS_LABEL, destinationLabel, itemState, mediaPublicUrl } from "@/lib/admin/campaigns";
import { fmtDateTime } from "@/lib/admin/labels";
import {
  CHANNEL_LABEL, FORMAT_LABEL, PACKAGE_KIND_LABEL, PUBLICATION_COLS, STATE_CHIP, TARGET_LABEL, approvalLabel, fileName, mediaKind,
  type PublicationRow,
} from "@/lib/admin/publications";
import { createClient } from "@/lib/supabase/server";
import { DispatchForm } from "../DispatchForm";
import { ItemEditForm } from "../ItemEditForm";
import { PostActions } from "../PostActions";

export const metadata: Metadata = { title: "Publicação" };
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Detalhe da publicação: criativo, capa, textos, estado, histórico e as ações (editar, disparar, cancelar). */
export default async function PublicationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const supabase = await createClient();
  const [viewer, res] = await Promise.all([
    getViewer(),
    supabase.from("campaign_posts").select(PUBLICATION_COLS).eq("id", id).maybeSingle(),
  ]);
  if (res.error) {
    return <main id="content" className="admin-main"><p className="form__error" role="alert">{rpcErrorMessage(res.error.message)}</p></main>;
  }
  const p = res.data as PublicationRow | null;
  if (!p) notFound();

  const [pkg, author, wa] = await Promise.all([
    p.package_id ? supabase.from("publish_packages").select("id, title, kind").eq("id", p.package_id).maybeSingle() : null,
    p.created_by ? supabase.from("profiles").select("display_name, email").eq("id", p.created_by).maybeSingle() : null,
    p.channel === "whatsapp" && p.external_id && UUID_RE.test(p.external_id)
      ? supabase.from("whatsapp_posts").select("status, last_error, sent_at").eq("id", p.external_id).maybeSingle()
      : null,
  ]);
  const pack = pkg?.data as { id: string; title: string; kind: string } | null | undefined;
  const who = author?.data as { display_name: string | null; email: string } | null | undefined;
  const waRow = wa?.data as { status: string; last_error: string | null; sent_at: string | null } | null | undefined;

  const state = itemState(p.status, p.scheduled_for);
  const isAdmin = viewer?.role === "admin";
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const dest = destinationLabel(p.channel, p.target, p.format);
  const cover = p.cover ? mediaPublicUrl(supabaseUrl, p.cover) : null;
  const target = TARGET_LABEL[p.target];
  const vertical = p.format === "reel";

  return (
    <>
      <header className="admin-header">
        <div>
          <Link href="/admin/campanhas" className="back-link"><ArrowLeft className="icon" size={14} aria-hidden="true" /> Publicações</Link>
          <h1 className="admin-header__title">{p.campaign}</h1>
          <p className="admin-header__subtitle">
            <span className={STATE_CHIP[state]}>{ITEM_STATE_LABEL[state]}</span> {dest}
          </p>
        </div>
      </header>
      <main id="content" className="admin-main">
        <div className="detail-grid">
          <div style={{ display: "grid", gap: 16, minWidth: 0 }}>
            {p.media.length > 0 && (
              <section className="panel" aria-labelledby="d-criativo">
                <h2 id="d-criativo" className="section-title">Criativo ({p.media.length} arquivo{p.media.length > 1 ? "s" : ""})</h2>
                <div className={p.media.length > 1 || mediaKind(p.media[0]!) === "image" ? "media-grid" : undefined} style={{ marginTop: 12 }}>
                  {p.media.map((m, i) => {
                    const url = mediaPublicUrl(supabaseUrl, m);
                    if (!url) return null;
                    const kind = mediaKind(m);
                    if (kind === "video") {
                      return (
                        <video key={m} className={`media-video${vertical ? " media-video--portrait" : ""}`} src={url} controls preload="metadata"
                          poster={cover ?? undefined} aria-label={`Vídeo ${fileName(m)}`} />
                      );
                    }
                    if (kind === "image") {
                      return (
                        <figure key={m}>
                          {/* eslint-disable-next-line @next/next/no-img-element */}
                          <img src={url} alt={`Card ${i + 1}`} loading="lazy" />
                          <figcaption>{i + 1}. {fileName(m)}</figcaption>
                        </figure>
                      );
                    }
                    return (
                      <a key={m} className="button" href={url} target="_blank" rel="noopener noreferrer">
                        <FileText className="icon" size={14} aria-hidden="true" /> Abrir {fileName(m)}
                      </a>
                    );
                  })}
                </div>
              </section>
            )}

            {cover && (
              <section className="panel" aria-labelledby="d-capa">
                <h2 id="d-capa" className="section-title">{p.channel === "whatsapp" ? "Imagem da mensagem" : "Capa"}</h2>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={cover} alt={p.channel === "whatsapp" ? "Imagem que vai com a mensagem no grupo" : "Capa do Reels"} loading="lazy"
                  style={{ display: "block", width: p.channel === "whatsapp" ? 320 : 200, maxWidth: "100%", height: "auto", marginTop: 12 }} />
                <p className="section-hint">{fileName(p.cover!)}</p>
              </section>
            )}

            <section className="panel" aria-labelledby="d-texto">
              <h2 id="d-texto" className="section-title">{p.channel === "whatsapp" ? "Mensagem" : "Descrição (legenda)"} · {p.caption.length} caracteres</h2>
              {p.doc_title && <p className="story-card__meta" style={{ marginTop: 10 }}><strong>Título do documento:</strong> {p.doc_title}</p>}
              <p className="text-block">{p.caption}</p>
              {p.first_comment && (
                <>
                  <h3 className="form__label" style={{ marginTop: 14 }}>1º comentário</h3>
                  <p className="text-block">{p.first_comment}</p>
                </>
              )}
              {isAdmin && state === "ready" && (
                <div style={{ marginTop: 14 }}>
                  <ItemEditForm id={p.id} channel={p.channel} caption={p.caption} firstComment={p.first_comment} docTitle={p.doc_title} hasCover={Boolean(p.cover)} />
                </div>
              )}
            </section>
          </div>

          <div style={{ display: "grid", gap: 16, minWidth: 0 }}>
            {isAdmin && (state === "ready" || state === "pending" || state === "failed" || state === "skipped") && (
              <section className="panel" aria-labelledby="d-acoes">
                <h2 id="d-acoes" className="section-title">Ações</h2>
                {state === "ready" && <DispatchForm kind="item" id={p.id} label={dest} />}
                <PostActions id={p.id} status={p.status} />
              </section>
            )}

            <section className="panel" aria-labelledby="d-resumo">
              <h2 id="d-resumo" className="section-title">Resumo</h2>
              <dl className="kv">
                <dt>Rede</dt><dd>{CHANNEL_LABEL[p.channel]}{target ? ` · ${target}` : ""}</dd>
                <dt>Formato</dt><dd>{FORMAT_LABEL[p.format] ?? p.format}</dd>
                <dt>Status</dt><dd>{ITEM_STATE_LABEL[state]}</dd>
                <dt>Aprovação</dt><dd>{approvalLabel(state)}{who ? ` por ${who.display_name ?? who.email}` : ""} em {fmtDateTime(p.created_at)}</dd>
                <dt>Agendamento</dt>
                <dd>{state === "ready" ? "Aguardando disparo" : p.scheduled_for ? fmtDateTime(p.scheduled_for) : "—"}</dd>
                {p.published_at && (<><dt>Publicada em</dt><dd>{fmtDateTime(p.published_at)}</dd></>)}
                <dt>Pacote</dt><dd>{pack ? `${PACKAGE_KIND_LABEL[pack.kind] ?? "Pacote"} · ${pack.title}` : "—"}</dd>
                {p.external_id && p.channel !== "whatsapp" && (<><dt>ID na rede</dt><dd>{p.external_id}</dd></>)}
              </dl>
              {waRow && (
                <p className={waRow.status === "failed" ? "form__error" : "story-card__meta"} style={{ marginTop: 10 }}>
                  {WHATSAPP_STATUS_LABEL[waRow.status] ?? waRow.status}{waRow.sent_at ? ` em ${fmtDateTime(waRow.sent_at)}` : ""}{waRow.last_error ? `: ${waRow.last_error}` : ""}
                </p>
              )}
              {p.last_error && <p className={p.status === "published" ? "alert alert--warn" : "form__error"} style={{ marginTop: 10 }}>{p.last_error}</p>}
              {p.external_url && (
                <p style={{ marginTop: 10 }}>
                  <a href={p.external_url} target="_blank" rel="noopener noreferrer">
                    <ExternalLink className="icon" size={14} aria-hidden="true" /> Abrir o post na rede
                  </a>
                </p>
              )}
            </section>
          </div>
        </div>
      </main>
    </>
  );
}
