import { describe, expect, it } from "vitest";
import { approvalLabel, fileName, isStatusFilter, matchesFilter, mediaKind } from "../lib/admin/publications";

describe("central de publicação: tabela e detalhe", () => {
  it("filtros de status casam com o estado do item", () => {
    expect(matchesFilter("ready", "prontas")).toBe(true);
    expect(matchesFilter("pending", "prontas")).toBe(false);
    expect(matchesFilter("pending", "agendadas")).toBe(true);
    expect(matchesFilter("publishing", "agendadas")).toBe(true);
    expect(matchesFilter("failed", "erros")).toBe(true);
    expect(matchesFilter("skipped", "canceladas")).toBe(true);
    expect(matchesFilter("published", "todas")).toBe(true);
  });
  it("só aceita filtros conhecidos vindos da URL", () => {
    expect(isStatusFilter("prontas")).toBe(true);
    expect(isStatusFilter("'; drop table")).toBe(false);
    expect(isStatusFilter(undefined)).toBe(false);
  });
  it("aprovação: tudo que entrou na Central está aprovado, menos o cancelado", () => {
    expect(approvalLabel("ready")).toBe("Aprovada");
    expect(approvalLabel("published")).toBe("Aprovada");
    expect(approvalLabel("skipped")).toBe("Cancelada");
  });
  it("tipo de mídia pela extensão e nome do arquivo", () => {
    expect(mediaKind("campanhas/x/01-a.MP4")).toBe("video");
    expect(mediaKind("campanhas/x/02-b.jpeg")).toBe("image");
    expect(mediaKind("campanhas/x/doc.pdf")).toBe("pdf");
    expect(mediaKind("campanhas/x/sem-ext")).toBe("other");
    expect(fileName("campanhas/0b6f/01-capa.png")).toBe("01-capa.png");
  });
});
