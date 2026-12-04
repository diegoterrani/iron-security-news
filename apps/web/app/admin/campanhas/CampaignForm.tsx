"use client";
import { useMemo, useRef, useState } from "react";
import { CalendarClock, PackageCheck, Send, Upload } from "lucide-react";
import {
  COVER, DESTINATIONS, DESTINATION_KEYS, WHATSAPP_IMAGE_CAPTION_MAX, captionLength, captionMaxFor, checkCover, checkFiles, coverStorageName, storageName, type DestinationKey,
} from "@/lib/admin/campaigns";
import { createClient } from "@/lib/supabase/client";
import { createCampaignPost, type CampaignActionState } from "./actions";

/**
 * Nova publicação de campanha. Os arquivos sobem direto do navegador para o Storage do NEWS
 * (media/campanhas/<uuid>/…; a policy só deixa admin com MFA), sem passar pela Vercel, que limita o
 * corpo das requisições. Depois a server action agenda pela RPC, que confere tudo de novo no banco.
 */
type Mode = "hold" | "now" | "at";

export function CampaignForm({ available, packages, onDone }: {
  available: Record<DestinationKey, boolean>;
  /** Pacotes recentes para juntar a peça (ex.: o Reels e o post do LinkedIn do mesmo episódio). */
  packages: { id: string; title: string }[];
  /** Chamado depois de salvar com sucesso (o diálogo fecha). */
  onDone?: (message: string) => void;
}) {
  const firstAvailable = DESTINATION_KEYS.find((k) => available[k]) ?? "ig_reel";
  const [destKey, setDestKey] = useState<DestinationKey>(firstAvailable);
  const [files, setFiles] = useState<File[]>([]);
  const [cover, setCover] = useState<File | null>(null);
  const [caption, setCaption] = useState("");
  // Padrão da Central: a peça entra Pronta e sai pelo botão Disparar.
  const [mode, setMode] = useState<Mode>("hold");
  const [busy, setBusy] = useState<string | null>(null);
  const [state, setState] = useState<CampaignActionState>({});
  const formRef = useRef<HTMLFormElement>(null);
  const dest = DESTINATIONS[destKey];
  const textOnly = dest.max === 0;
  const captionMax = captionMaxFor(dest.channel, Boolean(dest.cover && cover));
  // WhatsApp sempre entra Pronto (o disparo confere o teto de envios).
  const effMode: Mode = dest.channel === "whatsapp" ? "hold" : mode;
  const fileError = useMemo(() => (files.length ? checkFiles(dest, files) : null) ?? (dest.cover ? checkCover(cover) : null), [dest, files, cover]);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setState({});
    const form = new FormData(e.currentTarget);
    const err = checkFiles(dest, files) ?? (dest.cover ? checkCover(cover) : null);
    if (err) return setState({ ok: false, message: err });
    if (captionLength(dest, caption) > captionMax) return setState({ ok: false, message: `Legenda acima de ${captionMax} caracteres.` });
    const when = effMode === "at" ? String(form.get("when") ?? "") : "";
    if (effMode === "at" && !when) return setState({ ok: false, message: "Escolha a data e a hora." });
    if (effMode !== "hold") {
      const where = effMode === "now" ? "agora" : `em ${when.replace("T", " às ")} (Brasília)`;
      if (!confirm(`Publicar ${where} em: ${dest.label}? O post fica público no horário.`)) return;
    }
    const packageId = String(form.get("package_id") ?? "");

    try {
      // 1) Upload (um diretório novo por publicação; nada é sobrescrito).
      const supabase = createClient();
      const folder = `campanhas/${crypto.randomUUID()}`;
      const paths: string[] = [];
      for (const [i, file] of files.entries()) {
        setBusy(`Enviando ${i + 1} de ${files.length}: ${file.name}…`);
        const path = `${folder}/${storageName(i, file.name)}`;
        const { error } = await supabase.storage.from("media").upload(path, file, {
          upsert: false, cacheControl: "31536000", contentType: file.type || undefined,
        });
        if (error) {
          setBusy(null);
          return setState({ ok: false, message: `Falha ao enviar ${file.name}: ${error.message}` });
        }
        paths.push(path);
      }
      // Capa do Reels (na pasta do vídeo) ou imagem do WhatsApp (pasta própria), opcional.
      let coverPath: string | undefined;
      if (dest.cover && cover) {
        setBusy(`Enviando a capa: ${cover.name}…`);
        coverPath = `${folder}/${coverStorageName(cover.name)}`;
        const { error } = await supabase.storage.from("media").upload(coverPath, cover, {
          upsert: false, cacheControl: "31536000", contentType: cover.type || undefined,
        });
        if (error) {
          setBusy(null);
          return setState({ ok: false, message: `Falha ao enviar a capa ${cover.name}: ${error.message}` });
        }
      }
      // 2) Agendamento (regras finais no banco).
      setBusy("Agendando…");
      const r = await createCampaignPost({
        destination: destKey,
        campaign: form.get("campaign"),
        caption,
        first_comment: dest.firstComment ? String(form.get("first_comment") ?? "") : undefined,
        doc_title: String(form.get("doc_title") ?? ""),
        media: paths,
        cover: coverPath,
        mode: effMode,
        package_id: packageId || undefined,
        when: when || undefined,
      });
      setState(r);
      if (r.ok) {
        setFiles([]);
        setCover(null);
        setCaption("");
        formRef.current?.reset();
        onDone?.(r.message ?? "Salvo.");
      }
    } catch (err) {
      setState({ ok: false, message: `Erro inesperado: ${(err as Error).message}` });
    } finally {
      setBusy(null);
    }
  }

  return (
    <form ref={formRef} className="form" onSubmit={onSubmit} autoComplete="off">
      <label className="form__label" htmlFor="c-dest">Destino</label>
      <select id="c-dest" className="input" value={destKey} onChange={(e) => { setDestKey(e.target.value as DestinationKey); setFiles([]); setCover(null); }}>
        {DESTINATION_KEYS.map((k) => (
          <option key={k} value={k} disabled={!available[k]}>{DESTINATIONS[k].label}{available[k] ? "" : " (conta não conectada)"}</option>
        ))}
      </select>

      <label className="form__label" htmlFor="c-package">Pacote</label>
      <select id="c-package" name="package_id" className="input" defaultValue="">
        <option value="">Novo pacote (com o nome da campanha abaixo)</option>
        {packages.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
      </select>

      <label className="form__label" htmlFor="c-campaign">Campanha</label>
      <input id="c-campaign" name="campaign" className="input" required maxLength={80} placeholder="Ex.: Cyber Assessment · Dia 2" />

      {!textOnly && (
        <>
      <label className="form__label" htmlFor="c-files">
        {dest.max > 1 ? `Arquivos (${dest.min} a ${dest.max}, na ordem dos cards)` : "Arquivo"} · {dest.exts.map((x) => `.${x}`).join(", ")} · até {dest.maxMb} MB
      </label>
      <input id="c-files" type="file" className="input" accept={dest.accept} multiple={dest.max > 1} required
        onChange={(e) => setFiles([...(e.target.files ?? [])].sort((a, b) => a.name.localeCompare(b.name, "pt-BR", { numeric: true })))} />
      {files.length > 1 && <p className="section-hint">Ordem: {files.map((f) => f.name).join(" → ")}</p>}
        </>
      )}
      {dest.cover && (
        <>
          <label className="form__label" htmlFor="c-cover">
            {textOnly ? "Imagem de capa (opcional)" : "Capa (opcional)"} · {COVER.exts.map((x) => `.${x}`).join(", ")} · até {COVER.maxMb} MB · {textOnly ? "ideal 1080×1080 ou 1200×628" : "ideal 1080×1920"}
          </label>
          <input id="c-cover" type="file" className="input" accept={COVER.accept}
            onChange={(e) => setCover(e.target.files?.[0] ?? null)} />
          <p className="section-hint">
            {textOnly
              ? `A imagem vai no grupo com o texto como legenda (até ${WHATSAPP_IMAGE_CAPTION_MAX} caracteres). Sem imagem, o WhatsApp monta a prévia do link.`
              : "Sem capa, o Instagram usa o primeiro quadro do vídeo."}
          </p>
        </>
      )}
      {fileError && <p className="form__error" role="alert">{fileError}</p>}

      {dest.needsTitle && (
        <>
          <label className="form__label" htmlFor="c-title">Título do documento (aparece no LinkedIn)</label>
          <input id="c-title" name="doc_title" className="input" required maxLength={200} placeholder="Ex.: O seu conselho já viu o diagnóstico?" />
        </>
      )}

      <label className="form__label" htmlFor="c-caption">Legenda · {captionLength(dest, caption)}/{captionMax}{dest.channel === "linkedin" ? " (hashtags e símbolos contam a mais)" : ""}</label>
      <textarea id="c-caption" name="caption" className="input textarea" rows={10} required maxLength={captionMax}
        value={caption} onChange={(e) => setCaption(e.target.value)}
        placeholder={dest.channel === "linkedin" ? "Texto do post. #Hashtags continuam clicáveis." : dest.channel === "whatsapp" ? "Mensagem do grupo, com o link (o WhatsApp monta a prévia)." : "Legenda do post, com as #hashtags no fim."} />

      {dest.firstComment && (
        <>
          <label className="form__label" htmlFor="c-comment">1º comentário (opcional, bom para o link e as fontes)</label>
          <textarea id="c-comment" name="first_comment" className="input textarea" rows={3} maxLength={1250} />
        </>
      )}

      <fieldset className="form" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="form__label">Quando</legend>
        <label><input type="radio" name="quando" checked={effMode === "hold"} onChange={() => setMode("hold")} /> Deixar pronto (disparo depois, na Central)</label>
        {dest.channel !== "whatsapp" && (
          <>
            <label><input type="radio" name="quando" checked={effMode === "now"} onChange={() => setMode("now")} /> Publicar agora</label>
            <label><input type="radio" name="quando" checked={effMode === "at"} onChange={() => setMode("at")} /> Agendar (horário de Brasília)</label>
          </>
        )}
        {effMode === "at" && <input name="when" type="datetime-local" className="input" required aria-label="Data e hora (Brasília)" />}
      </fieldset>

      <div className="review-actions">
        <button type="submit" className="button button--primary" disabled={busy !== null || !available[destKey] || Boolean(fileError)}>
          {busy ? <Upload className="icon" size={16} aria-hidden="true" />
            : effMode === "hold" ? <PackageCheck className="icon" size={16} aria-hidden="true" />
            : effMode === "now" ? <Send className="icon" size={16} aria-hidden="true" /> : <CalendarClock className="icon" size={16} aria-hidden="true" />}
          {busy ?? (effMode === "hold" ? (textOnly ? "Salvar como pronto" : "Enviar e deixar pronto") : effMode === "now" ? "Enviar e publicar" : "Enviar e agendar")}
        </button>
        {state.message && <p className={state.ok ? "form__ok" : "form__error"} role={state.ok ? "status" : "alert"}>{state.message}</p>}
      </div>
    </form>
  );
}
