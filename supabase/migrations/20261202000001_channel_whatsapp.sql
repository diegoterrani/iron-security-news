-- Central de publicação: o WhatsApp (grupo) vira um destino como os outros. Em arquivo próprio porque um valor
-- novo de enum só pode ser usado depois que a transação que o criou termina (a migration seguinte o usa).
alter type public.channel add value if not exists 'whatsapp';
