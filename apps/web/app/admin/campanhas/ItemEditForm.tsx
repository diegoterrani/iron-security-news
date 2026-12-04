"use client";
import { useActionState, useState } from "react";
import { Save } from "lucide-react";
import { captionMaxFor, linkedinCaptionLength, type CampaignChannel } from "@/lib/admin/campaigns";
import { updateItem, type CampaignActionState } from "./actions";

/** Edita texto, 1º comentário e título de um item Pronto (depois do disparo o texto fica travado no banco). */
export function ItemEditForm({ id, channel, caption, firstComment, docTitle, hasCover = false }: {
  id: string;
  channel: CampaignChannel;
  caption: string;
  firstComment: string | null;
  docTitle: string | null;
  /** Com capa/imagem o WhatsApp aceita até 1.024 caracteres. */
  hasCover?: boolean;
}) {
  const [state, action, pending] = useActionState<CampaignActionState, FormData>(updateItem, {});
  const [text, setText] = useState(caption);
  // Mesma contagem da criação: no LinkedIn conta o texto escapado.
  const len = channel === "linkedin" ? linkedinCaptionLength(text.trim()) : text.trim().length;
  const max = captionMaxFor(channel, hasCover);
  return (
    <details>
      <summary className="section-hint">Editar texto</summary>
      <form action={action} className="form">
        <input type="hidden" name="id" value={id} />
        <input type="hidden" name="channel" value={channel} />
        <input type="hidden" name="has_cover" value={hasCover ? "1" : "0"} />
        {docTitle !== null && (
          <>
            <label className="form__label" htmlFor={`t-${id}`}>Título do documento</label>
            <input id={`t-${id}`} name="doc_title" className="input" maxLength={200} required defaultValue={docTitle} />
          </>
        )}
        <label className="form__label" htmlFor={`c-${id}`}>Texto · {len}/{max}</label>
        <textarea id={`c-${id}`} name="caption" className="input textarea" rows={8} required maxLength={max}
          value={text} onChange={(e) => setText(e.target.value)} />
        {channel === "linkedin" && (
          <>
            <label className="form__label" htmlFor={`f-${id}`}>1º comentário (opcional)</label>
            <textarea id={`f-${id}`} name="first_comment" className="input textarea" rows={3} maxLength={1250} defaultValue={firstComment ?? ""} />
          </>
        )}
        <div className="review-actions">
          <button type="submit" className="button" disabled={pending || len > max}>
            <Save className="icon" size={14} aria-hidden="true" /> Salvar texto
          </button>
          {state.message && <p className={state.ok ? "form__ok" : "form__error"} role={state.ok ? "status" : "alert"}>{state.message}</p>}
        </div>
      </form>
    </details>
  );
}
