import type { Metadata } from "next";
import Link from "next/link";
import { getViewer, rpcErrorMessage } from "@/lib/admin/data";
import {
  DESTINATIONS, DESTINATION_KEYS, ITEM_STATE_LABEL, itemState, mediaPublicUrl, type DestinationKey,
} from "@/lib/admin/campaigns";
import { fmtDateTime } from "@/lib/admin/labels";
import {
  CHANNEL_LABEL, FORMAT_LABEL, PACKAGE_KIND_LABEL, PUBLICATION_COLS, STATE_CHIP, STATUS_FILTERS, TARGET_LABEL,
  approvalLabel, isStatusFilter, matchesFilter, type PublicationRow,
} from "@/lib/admin/publications";
import { createClient } from "@/lib/supabase/server";
import { DispatchForm } from "./DispatchForm";
import { NewPublicationDialog } from "./NewPublicationDialog";

export const metadata: Metadata = { title: "Publicações" };
export const dynamic = "force-dynamic";

/**
 * Central de publicação: tabela de todas as publicações (rede, formato, status, aprovação, agendamento).
 * Clique na publicação abre o detalhe (/admin/campanhas/<id>) com criativo, textos e disparo.
 */

interface PackageRow { id: string; title: string; kind: string; created_at: string }
interface IntegrationRow { channel: string; lang: string; target: string; status: string; expires_at: string | null }

const CHANNELS = ["instagram", "linkedin", "whatsapp"] as const;

export default async function PublicationsPage({ searchParams }: { searchParams: Promise<{ status?: string; rede?: string }> }) {
  const sp = await searchParams;
  const filter = isStatusFilter(sp.status) ? sp.status : "todas";
  const channel = CHANNELS.find((c) => c === sp.rede) ?? null;

  const supabase = await createClient();
  let query = supabase.from("campaign_posts").select(PUBLICATION_COLS).order("created_at", { ascending: false }).limit(200);
  if (channel) query = query.eq("channel", channel);
  const [viewer, integrations, pkgs, posts] = await Promise.all([
    getViewer(),
    supabase.rpc("integrations_list"),
    supabase.from("publish_packages").select("id, title, kind, created_at").order("created_at", { ascending: false }).limit(50),
    query,
  ]);

  const packages = (pkgs.data ?? []) as PackageRow[];
  const pkgById = new Map(packages.map((p) => [p.id, p]));
  const all = (posts.data ?? []) as PublicationRow[];
  const rows = all.filter((p) => matchesFilter(itemState(p.status, p.scheduled_for), filter));
  const counts = Object.fromEntries(STATUS_FILTERS.map((f) => [f.key, all.filter((p) => matchesFilter(itemState(p.status, p.scheduled_for), f.key)).length]));

  // Disparo geral: pacotes que têm itens Prontos.
  const readyByPkg = new Map<string, number>();
  for (const p of all) {
    if (p.package_id && itemState(p.status, p.scheduled_for) === "ready") readyByPkg.set(p.package_id, (readyByPkg.get(p.package_id) ?? 0) + 1);
  }

  const ints = (integrations.data ?? []) as IntegrationRow[];
  const connected = (ch: string, target: string) => ch === "whatsapp" || ints.some((r) => r.channel === ch && r.lang === "pt"
    && r.target === target && r.status === "active" && (!r.expires_at || new Date(r.expires_at).getTime() > Date.now()));
  const available = Object.fromEntries(
    DESTINATION_KEYS.map((k) => [k, connected(DESTINATIONS[k].channel, DESTINATIONS[k].target)]),
  ) as Record<DestinationKey, boolean>;
  const isAdmin = viewer?.role === "admin";
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const loadError = posts.error ?? pkgs.error;
  const href = (status: string, rede: string | null) => {
    const q = new URLSearchParams();
    if (status !== "todas") q.set("status", status);
    if (rede) q.set("rede", rede);
    const s = q.toString();
    return `/admin/campanhas${s ? `?${s}` : ""}`;
  };

  return (
    <>
      <header className="admin-header">
        <div>
          <h1 className="admin-header__title">Publicações</h1>
          <p className="admin-header__subtitle">Instagram, LinkedIn e WhatsApp. Clique numa publicação para ver o criativo, os textos e disparar.</p>
        </div>
        {isAdmin && <NewPublicationDialog available={available} packages={packages.map(({ id, title }) => ({ id, title }))} />}
      </header>
      <main id="content" className="admin-main">
        {loadError && <p className="form__error" role="alert">{rpcErrorMessage(loadError.message)}</p>}

        {isAdmin && readyByPkg.size > 0 && (
          <section className="panel" aria-labelledby="p-prontos">
            <h2 id="p-prontos" className="section-title">Disparo geral</h2>
            <p className="section-hint">Pacotes com publicações prontas. Disparar tudo manda todas as prontas do pacote de uma vez.</p>
            <ul className="story-list" style={{ marginTop: 10 }}>
              {[...readyByPkg].map(([pkgId, n]) => {
                const pkg = pkgById.get(pkgId);
                return (
                  <li key={pkgId} className="story-card">
                    <div className="story-card__top">
                      <span className="chip">{PACKAGE_KIND_LABEL[pkg?.kind ?? ""] ?? "Pacote"}</span>
                      <strong>{pkg?.title ?? "Pacote"}</strong>
                      <span className="story-card__meta">· {n} pronta{n === 1 ? "" : "s"}</span>
                    </div>
                    <DispatchForm kind="package" id={pkgId} label={pkg?.title ?? "pacote"} count={n} />
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        <section className="panel" aria-labelledby="p-tabela">
          <h2 id="p-tabela" className="sr-only">Publicações</h2>
          <div className="toolbar">
            <nav className="segmented" aria-label="Filtrar por status">
              {STATUS_FILTERS.map((f) => (
                <Link key={f.key} href={href(f.key, channel)} className="segmented__item" aria-current={f.key === filter ? "page" : undefined}>
                  {f.label} ({counts[f.key] ?? 0})
                </Link>
              ))}
            </nav>
            <nav className="segmented" aria-label="Filtrar por rede">
              <Link href={href(filter, null)} className="segmented__item" aria-current={channel === null ? "page" : undefined}>Todas as redes</Link>
              {CHANNELS.map((c) => (
                <Link key={c} href={href(filter, c)} className="segmented__item" aria-current={channel === c ? "page" : undefined}>{CHANNEL_LABEL[c]}</Link>
              ))}
            </nav>
          </div>

          {rows.length === 0 ? <p className="section-hint">Nenhuma publicação neste filtro.</p> : (
            <div className="data-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col"><span className="sr-only">Criativo</span></th>
                    <th scope="col">Publicação</th>
                    <th scope="col">Rede</th>
                    <th scope="col">Formato</th>
                    <th scope="col">Status</th>
                    <th scope="col">Aprovação</th>
                    <th scope="col">Agendamento</th>
                    <th scope="col">Pacote</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((p) => {
                    const state = itemState(p.status, p.scheduled_for);
                    const thumbPath = p.cover ?? p.media.find((m) => /\.(jpe?g|png)$/i.test(m));
                    const thumb = thumbPath ? mediaPublicUrl(supabaseUrl, thumbPath) : null;
                    const detail = `/admin/campanhas/${p.id}`;
                    const pkg = p.package_id ? pkgById.get(p.package_id) : undefined;
                    const target = TARGET_LABEL[p.target];
                    return (
                      <tr key={p.id}>
                        <td>
                          <Link href={detail} tabIndex={-1} aria-hidden="true">
                            {thumb
                              // eslint-disable-next-line @next/next/no-img-element
                              ? <img className="thumb" src={thumb} alt="" width={44} height={44} loading="lazy" />
                              : <span className="thumb thumb--empty">{p.format === "text" ? "Texto" : FORMAT_LABEL[p.format] ?? ""}</span>}
                          </Link>
                        </td>
                        <td>
                          <Link href={detail} className="data-table__main">{p.campaign}</Link>
                          <span className="data-table__sub">{p.doc_title ?? p.caption}</span>
                        </td>
                        <td className="data-table__nowrap">{CHANNEL_LABEL[p.channel]}{target ? ` · ${target}` : ""}</td>
                        <td className="data-table__nowrap">{FORMAT_LABEL[p.format] ?? p.format}{p.media.length > 1 ? ` (${p.media.length})` : ""}{p.cover ? " · capa" : ""}</td>
                        <td><span className={STATE_CHIP[state]}>{ITEM_STATE_LABEL[state]}</span></td>
                        <td className="data-table__nowrap">{approvalLabel(state)}</td>
                        <td className="data-table__nowrap">
                          {state === "published" && p.published_at ? `Publicada ${fmtDateTime(p.published_at)}`
                            : state === "ready" ? "Aguardando disparo"
                            : p.scheduled_for ? fmtDateTime(p.scheduled_for) : "—"}
                        </td>
                        <td className="data-table__nowrap">{pkg?.title ?? "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>
    </>
  );
}
