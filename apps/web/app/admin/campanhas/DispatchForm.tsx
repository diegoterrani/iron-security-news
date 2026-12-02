"use client";
import { useActionState, useState } from "react";
import { CalendarClock, Send } from "lucide-react";
import { dispatchItem, dispatchPackage, type CampaignActionState } from "./actions";

/**
 * Botão de disparo: individual (um item Pronto) ou geral (todos os Prontos do pacote).
 * Sem horário = sai agora; com horário (Brasília) = agenda. Regras finais nas RPCs publish_*.
 */
export function DispatchForm({ kind, id, label, count }: {
  kind: "item" | "package";
  id: string;
  /** Texto do confirm (destino do item ou título do pacote). */
  label: string;
  /** Quantos itens Prontos o pacote tem (só no disparo geral). */
  count?: number;
}) {
  const [state, action, pending] = useActionState<CampaignActionState, FormData>(kind === "item" ? dispatchItem : dispatchPackage, {});
  const [schedule, setSchedule] = useState(false);
  const what = kind === "item" ? `o item "${label}"` : `os ${count ?? 0} itens prontos de "${label}"`;
  return (
    <form action={action} className="review-actions" onSubmit={(e) => {
      const when = String(new FormData(e.currentTarget).get("when") ?? "");
      const at = schedule && when ? `em ${when.replace("T", " às ")} (Brasília)` : "agora";
      if (!confirm(`Disparar ${what} ${at}? O que sair fica público.`)) e.preventDefault();
    }}>
      <input type="hidden" name={kind === "item" ? "id" : "package_id"} value={id} />
      {schedule && <input name="when" type="datetime-local" className="input" required aria-label="Data e hora (Brasília)" />}
      <button type="submit" className={kind === "package" ? "button button--primary" : "button"} disabled={pending || state.ok === true}>
        {schedule ? <CalendarClock className="icon" size={14} aria-hidden="true" /> : <Send className="icon" size={14} aria-hidden="true" />}
        {kind === "package" ? (schedule ? "Agendar tudo" : "Disparar tudo") : (schedule ? "Agendar" : "Disparar")}
      </button>
      <label className="section-hint">
        <input type="checkbox" checked={schedule} onChange={(e) => setSchedule(e.target.checked)} /> com horário
      </label>
      {state.message && <p className={state.ok ? "form__ok" : "form__error"} role={state.ok ? "status" : "alert"}>{state.message}</p>}
    </form>
  );
}
