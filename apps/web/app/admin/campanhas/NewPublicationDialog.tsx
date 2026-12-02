"use client";
import { useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import type { DestinationKey } from "@/lib/admin/campaigns";
import { CampaignForm } from "./CampaignForm";

/**
 * Botão "+" da Central: abre a nova publicação num <dialog> nativo (foco preso, Esc fecha,
 * acessível sem biblioteca). Ao salvar, fecha e a tabela já vem atualizada pelo revalidatePath da action.
 */
export function NewPublicationDialog({ available, packages }: {
  available: Record<DestinationKey, boolean>;
  packages: { id: string; title: string }[];
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // A chave remonta o formulário a cada abertura: começa sempre limpo.
  const [round, setRound] = useState(0);

  return (
    <>
      <div className="review-actions">
        <button type="button" className="button button--primary" onClick={() => { setNotice(null); setRound((n) => n + 1); ref.current?.showModal(); }}>
          <Plus className="icon" size={16} aria-hidden="true" /> Nova publicação
        </button>
        {notice && <p className="form__ok" role="status">{notice}</p>}
      </div>
      <dialog ref={ref} className="dialog" aria-labelledby="np-title">
        <div className="dialog__head">
          <h2 id="np-title" className="section-title">Nova publicação</h2>
          <button type="button" className="button" onClick={() => ref.current?.close()} aria-label="Fechar">
            <X className="icon" size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="dialog__body">
          <p className="section-hint" style={{ marginTop: 12 }}>
            Suba o criativo (vídeo, imagens ou PDF), a capa e os textos. A peça entra Pronta e sai pelo botão Disparar.
            Para a mesma peça em outra rede, crie de novo escolhendo o mesmo pacote.
          </p>
          <CampaignForm key={round} available={available} packages={packages}
            onDone={(msg) => { ref.current?.close(); setNotice(msg); }} />
        </div>
      </dialog>
    </>
  );
}
