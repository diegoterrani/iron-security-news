-- Handoff do Super Admin da Academy para o painel (/admin/auth/handoff).
-- Cada token assinado pela Academy tem um jti de uso único: gravado aqui na primeira entrada, uma segunda
-- tentativa com o mesmo token é recusada. Só a service_role (rota do servidor) lê e escreve; sem políticas,
-- anon e authenticated não enxergam nada.
create table if not exists public.admin_handoff_jti (
  jti uuid primary key,
  email text not null,
  used_at timestamptz not null default now()
);

alter table public.admin_handoff_jti enable row level security;
revoke all on public.admin_handoff_jti from public, anon, authenticated;
grant select, insert, delete on public.admin_handoff_jti to service_role;

create index if not exists idx_admin_handoff_jti_used_at on public.admin_handoff_jti (used_at);
