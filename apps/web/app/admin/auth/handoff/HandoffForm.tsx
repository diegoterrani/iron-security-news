"use client";
import { useEffect, useRef, useState } from "react";

/**
 * O token chega no fragmento (#t=...), que não vai em Referer nem em logs. É lido uma vez, apagado da
 * barra de endereço e enviado por POST à rota que abre a sessão.
 */
export function HandoffForm() {
  const [failed, setFailed] = useState(false);
  const sent = useRef(false);

  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    const token = new URLSearchParams(window.location.hash.slice(1)).get("t");
    window.history.replaceState(null, "", window.location.pathname);
    if (!token) {
      setFailed(true);
      return;
    }
    fetch("/admin/auth/handoff/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
      credentials: "same-origin",
    })
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as { ok?: boolean; next?: string } | null;
        if (res.ok && body?.ok) window.location.replace(body.next ?? "/admin/mfa");
        else setFailed(true);
      })
      .catch(() => setFailed(true));
  }, []);

  if (!failed) return <p aria-live="polite">Confirmando sua identidade…</p>;
  return (
    <div role="alert">
      <p>Não foi possível entrar por este link. Ele vale por um minuto e só pode ser usado uma vez.</p>
      <p>
        <a className="button" href="/admin/login">Entrar com o link por e-mail</a>
      </p>
    </div>
  );
}
