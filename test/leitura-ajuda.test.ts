import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.LEITURAS_FALHAS = join(mkdtempSync(join(tmpdir(), "lf-leit-")), "l.json");
vi.mock("../src/agent/redacao.js", () => ({
  transcreverImagem: vi.fn(),
  transcreverPdf: vi.fn(),
  extrairCamposDoComprovante: vi.fn(async () => ({
    valor: 312.4, data: "2026-12-11", hora: "09:15", bancoDestino: "PagSeguro Internet", codigo: null,
  })),
}));
const { lerComAjuda, leiturasRegistradas } = await import("../src/data/comprovantes.js");

// Um formato que as regras não conhecem: data por extenso em inglês.
const novo = `Banco X — Transfer receipt
Amount BRL 312.40
Dec 11th 2026, 9:15 AM
To: L&F F. PAGSEGURO INTERNET IP S.A.`;

describe("formato novo de comprovante", () => {
  it("as regras não leem; o modelo lê, e o caso fica registrado", async () => {
    const c = (await lerComAjuda("x.jpg", novo, "2026-12-11"))!;
    expect(c.valor).toBe(312.4);
    expect(c.quando).toBe("2026-12-11 09:15:00");
    expect(c.trilho).toBe("pagbank");
    const l = leiturasRegistradas();
    expect(l).toHaveLength(1);
    expect(l[0].resolvidaPeloModelo).toBe(true);
  });
});
