import { describe, expect, it } from "vitest";
import {
  COVER_PATH_RE, DESTINATIONS, ITEM_STATE_LABEL, captionLength, captionMaxFor, itemState, mediaPublicUrl, checkCover, coverStorageName, linkedinCaptionLength, MEDIA_PATH_RE, brasiliaToIso, checkFiles, destinationLabel, isDestinationKey, storageName,
} from "../lib/admin/campaigns";

const MB = 1024 * 1024;

describe("campanhas: arquivos", () => {
  it("nome no Storage: posição, sem acento nem espaço, extensão minúscula, e casa com a policy", () => {
    const name = storageName(0, "Dia 02 · Carrossel LinkedIn (final).PDF");
    expect(name).toBe("01-dia-02-carrossel-linkedin-final.pdf");
    expect(MEDIA_PATH_RE.test(`campanhas/0b6f4c1e-1111-4a2b-9c3d-123456789abc/${name}`)).toBe(true);
    expect(storageName(9, "###.jpg")).toBe("10-arquivo.jpg");
  });
  it("confere quantidade, extensão e tamanho por destino", () => {
    expect(checkFiles(DESTINATIONS.ig_reel, [{ name: "a.mp4", size: 17 * MB }])).toBeNull();
    expect(checkFiles(DESTINATIONS.ig_reel, [{ name: "a.mov", size: MB }])).toMatch(/\.mp4/);
    expect(checkFiles(DESTINATIONS.ig_carousel, [{ name: "a.jpg", size: MB }])).toMatch(/2 a 10/);
    expect(checkFiles(DESTINATIONS.ig_carousel, [{ name: "a.jpg", size: MB }, { name: "b.png", size: 9 * MB }])).toMatch(/8 MB/);
    expect(checkFiles(DESTINATIONS.li_member_document, [{ name: "c.pdf", size: 400_000 }])).toBeNull();
  });
  it("só aceita caminhos dentro de campanhas/<uuid>/", () => {
    expect(MEDIA_PATH_RE.test("campanhas/../x.pdf")).toBe(false);
    expect(MEDIA_PATH_RE.test("stories/0b6f4c1e-1111-4a2b-9c3d-123456789abc/a.pdf")).toBe(false);
  });
});

describe("campanhas: capa do Reels", () => {
  it("só o Reels aceita capa; nome casa com a regra do banco", () => {
    expect(DESTINATIONS.ig_reel.cover).toBe(true);
    expect(DESTINATIONS.ig_carousel.cover).toBe(false);
    expect(DESTINATIONS.li_member_video.cover).toBe(false);
    const name = coverStorageName("Capa Boato RSA (9x16).PNG");
    expect(name).toBe("capa-capa-boato-rsa-9x16.png");
    expect(COVER_PATH_RE.test(`campanhas/0b6f4c1e-1111-4a2b-9c3d-123456789abc/${name}`)).toBe(true);
    expect(COVER_PATH_RE.test("campanhas/0b6f4c1e-1111-4a2b-9c3d-123456789abc/capa.mp4")).toBe(false);
    expect(COVER_PATH_RE.test("campanhas/auto/0b6f4c1e-1111-4a2b-9c3d-123456789abc/capa.jpg")).toBe(false);
  });
  it("confere extensão e tamanho da capa (opcional)", () => {
    expect(checkCover(null)).toBeNull();
    expect(checkCover({ name: "capa.jpg", size: 500_000 })).toBeNull();
    expect(checkCover({ name: "capa.webp", size: 500_000 })).toMatch(/\.jpg/);
    expect(checkCover({ name: "capa.png", size: 9 * MB })).toMatch(/8 MB/);
  });
});

describe("campanhas: horário e rótulos", () => {
  it("converte o horário de Brasília para UTC", () => {
    expect(brasiliaToIso("2026-11-27T12:00")).toBe("2026-11-27T15:00:00.000Z");
    expect(brasiliaToIso("27/11/2026 12:00")).toBeNull();
    expect(brasiliaToIso("2026-13-40T99:00")).toBeNull();
  });
  it("destinos e rótulos", () => {
    expect(isDestinationKey("li_org_document")).toBe(true);
    expect(isDestinationKey("constructor")).toBe(false);
    expect(destinationLabel("linkedin", "organization", "document")).toBe("LinkedIn página IRON · Carrossel PDF");
  });
});

describe("campanhas: tamanho da legenda no LinkedIn", () => {
  it("conta o escape e o template de hashtag, igual ao executor", () => {
    // Executor: "Agende \\(7 dias\\): iron.com/a\\_b\n\n{hashtag|\\#|Cibersegurança} {hashtag|\\#|CISO}"
    const expected = "Agende \\(7 dias\\): iron.com/a\\_b\n\n{hashtag|\\#|Cibersegurança} {hashtag|\\#|CISO}".length;
    expect(linkedinCaptionLength("Agende (7 dias): iron.com/a_b\n\n#Cibersegurança #CISO")).toBe(expected);
    expect(linkedinCaptionLength("C#")).toBe(3);
    expect(linkedinCaptionLength("Plantão #3")).toBe("Plantão \\#3".length);
  });
  it("3.000 caracteres crus com hashtags passam do limite no LinkedIn, mas não no Instagram", () => {
    const text = `${"a".repeat(2990)} #CISO`;
    expect(captionLength(DESTINATIONS.li_member_video, text)).toBeGreaterThan(3000);
    expect(captionLength(DESTINATIONS.ig_reel, text)).toBe(2996);
  });
});

describe("central de publicação", () => {
  it("WhatsApp é destino de texto, sem arquivo, com imagem de capa opcional (texto até 1.024 com imagem)", () => {
    const wa = DESTINATIONS.wa_group;
    expect(wa.channel).toBe("whatsapp");
    expect(wa.format).toBe("text");
    expect(wa.max).toBe(0);
    expect(wa.cover).toBe(true);
    expect(wa.captionMax).toBe(1500);
    expect(captionMaxFor("whatsapp", false)).toBe(1500);
    expect(captionMaxFor("whatsapp", true)).toBe(1024);
    expect(captionMaxFor("instagram", true)).toBe(2200);
    expect(checkFiles(wa, [])).toBeNull();
    expect(destinationLabel("whatsapp", "default", "text")).toBe(wa.label);
  });
  it("estado do item: pendente sem horário = Pronto", () => {
    expect(itemState("pending", null)).toBe("ready");
    expect(itemState("pending", "2026-12-02T21:00:00Z")).toBe("pending");
    expect(itemState("published", null)).toBe("published");
    expect(ITEM_STATE_LABEL.ready).toBe("Pronto");
  });
  it("URL pública só para caminhos de campanha", () => {
    const path = "campanhas/0b6f4c1e-1111-4a2b-9c3d-123456789abc/capa-x.jpg";
    expect(mediaPublicUrl("https://abc.supabase.co/", path)).toBe(`https://abc.supabase.co/storage/v1/object/public/media/${path}`);
    expect(mediaPublicUrl("https://abc.supabase.co", "campanhas/../segredo.jpg")).toBeNull();
    expect(mediaPublicUrl("https://abc.supabase.co", "stories/0b6f4c1e-1111-4a2b-9c3d-123456789abc/a.jpg")).toBeNull();
  });
});
