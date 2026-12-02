import type { Metadata } from "next";
import { HandoffForm } from "./HandoffForm";

export const metadata: Metadata = { title: "Entrando pelo painel IRON", robots: { index: false, follow: false } };

export default function Handoff() {
  return (
    <main id="content" className="admin-main admin-main--narrow">
      <section className="panel" aria-labelledby="handoff-title">
        <h1 id="handoff-title" className="section-title">Entrando pelo painel IRON</h1>
        <HandoffForm />
      </section>
    </main>
  );
}
