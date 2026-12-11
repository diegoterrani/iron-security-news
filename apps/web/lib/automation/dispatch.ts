/**
 * Disparo da Central pela automação do agente CMO (11/12/2026): depois que o Terrani aprova a peça no
 * WhatsApp, o CMO manda disparar o item (dedupe_key) ou o pacote inteiro (package_key), agora ou num horário.
 * Regras puras, para teste; o banco repete todas (automation_publication_dispatch / _status).
 */
import { z } from "zod";
import { DEDUPE_KEY_RE } from "./linkedin-video";

/** Referência da aprovação, gravada na auditoria de cada item: "<canal>:<id>", ex.: "whatsapp:PL14". */
export const APPROVAL_REF_RE = /^[a-z0-9]{2,20}:[A-Za-z0-9._#/-]{1,80}$/;
const KEY = z.string().regex(DEDUPE_KEY_RE, "a-z, 0-9, ponto, _ e -, 3 a 80");
/** Horário com fuso explícito (ex.: 2026-12-11T18:00:00-03:00), para não depender do fuso do servidor. */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_AHEAD_MS = 60 * 24 * 60 * 60 * 1000;

const target = {
  package_key: KEY.optional(),
  dedupe_key: KEY.optional(),
};
const oneTarget = (v: { package_key?: string; dedupe_key?: string }) => Boolean(v.package_key) !== Boolean(v.dedupe_key);

export function dispatchSchema(now: () => number = Date.now) {
  return z.object({
    ...target,
    approval_ref: z.string().regex(APPROVAL_REF_RE, "use <canal>:<id>, ex.: whatsapp:PL14"),
    scheduled_for: z.string().regex(ISO_WITH_ZONE, "use ISO 8601 com fuso, ex.: 2026-12-11T18:00:00-03:00").optional(),
  }).strict().superRefine((v, ctx) => {
    if (!oneTarget(v)) ctx.addIssue({ code: "custom", path: ["package_key"], message: "informe package_key ou dedupe_key (um dos dois)" });
    if (v.scheduled_for) {
      const at = Date.parse(v.scheduled_for);
      const t = now();
      if (Number.isNaN(at) || at < t - 5 * 60_000 || at > t + MAX_AHEAD_MS) {
        ctx.addIssue({ code: "custom", path: ["scheduled_for"], message: "horário entre agora e os próximos 60 dias" });
      }
    }
  });
}
export type DispatchInput = z.output<ReturnType<typeof dispatchSchema>>;

export const statusSchema = z.object(target).strict().refine(oneTarget, { message: "informe package_key ou dedupe_key (um dos dois)" });
export type StatusInput = z.output<typeof statusSchema>;

export function dispatchRpcArgs(actor: string, v: DispatchInput) {
  return {
    p_actor: actor,
    p_approval_ref: v.approval_ref,
    p_package_key: v.package_key ?? null,
    p_dedupe_key: v.dedupe_key ?? null,
    p_when: v.scheduled_for ? new Date(v.scheduled_for).toISOString() : null,
  };
}

export function statusRpcArgs(v: StatusInput) {
  return { p_package_key: v.package_key ?? null, p_dedupe_key: v.dedupe_key ?? null };
}
