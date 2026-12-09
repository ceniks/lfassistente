import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pasta = mkdtempSync(join(tmpdir(), "lf-desc-"));
process.env.EXPLICACOES_DESCONTO = join(pasta, "e.json");
process.env.PENDENCIAS = join(pasta, "p.json");
const { classificar, motivoDoTexto } = await import("../src/cobranca/descontos.js");
const { comDescontos } = await import("../src/cobranca/index.js");
const { montarCobranca } = await import("../src/cobranca/mensagem.js");

const d = (titulos: string[], observacao = "", tags: string[] = [], valor = 500) => ({
  pedido: "#1",
  titulos,
  valor,
  observacao,
  tags,
  cemPorCento: false,
});
const CUPONS = new Set(["MEUCARRINHO", "RECUPERA35", "ESQUENTABLACK"]);
const ehCupom = (t: string) => CUPONS.has(t.toUpperCase());
const v = (x: ReturnType<typeof d>, grupo?: string) => classificar(x, ehCupom, grupo);

describe("o que o assistente dá por explicado sozinho (casos reais)", () => {
  it("#152027 — reenvio 'solicitado por Roni', sem motivo: cobra", () => {
    expect(v(d(["reenvio 151217"], "reenvio 151217 - solicitado por Roni", ["ALINE"], 709.8)).explicado).toBe(false);
  });
  it("influenciadora, por tag ou por texto: não cobra", () => {
    expect(v(d(["Desconto personalizado"], "", ["Influencer GN"])).explicado).toBe(true);
    expect(v(d(["Desconto personalizado"], "Influencer peça não recebida")).explicado).toBe(true);
  });
  it("cupom da loja digitado à mão e cupom de troca: não cobra", () => {
    expect(v(d(["MEUCARRINHO"])).explicado).toBe(true);
    expect(v(d(["Cupom apresentado pela cliente"])).explicado).toBe(true);
    expect(v(d(["TROCA144801XGF"])).explicado).toBe(true);
  });
  it("ao remetente: o motivo está dito", () => {
    expect(v(d(["Envio referente ao número de pedido 146060/ ao remetente."])).explicado).toBe(true);
  });
  it("ação da loja: blazer brinde, presente", () => {
    expect(v(d(["Blazer brinde - pedido 145673"])).explicado).toBe(true);
    expect(v(d(["PRESENTE L&F"])).explicado).toBe(true);
  });
  it("centavos de arredondamento: não cobra", () => {
    expect(v(d(["Desconto personalizado"], "", [], 0.01)).explicado).toBe(true);
  });
  it("motivo escrito na observação fecha", () => {
    expect(v(d(["reenvio 151217"], "reenvio 151217 - Motivo: Correios extraviou")).explicado).toBe(true);
  });
  it("motivo dado no grupo fecha", () => {
    expect(v(d(["reenvio 151217"]), "cliente não recebeu").explicado).toBe(true);
  });
  it("brinde 'liberado por Roni' sem motivo: cobra", () => {
    expect(v(d(["BRINDE LIBERADO POR RONI"])).explicado).toBe(false);
  });
});

describe("motivo dentro da mensagem do grupo", () => {
  it("tira marcação, número e 'motivo:'", () => {
    expect(motivoDoTexto("@42752876245001 152027 motivo: cliente não recebeu, Correios extraviou", "152027")).toBe(
      "cliente não recebeu, Correios extraviou",
    );
  });
  it("só o número não é motivo", () => {
    expect(motivoDoTexto("@42752876245001 pedido 152027", "152027")).toBeNull();
  });
});

describe("cobrança com descontos", () => {
  it("pedido 100% de desconto sai da cobrança de pagamento e entra na de desconto", () => {
    const pagamentos = [
      { pedido: "#152027", tipo: "sem-contrapartida" as const, valor: 65.68, motivo: "declarado manual, sem cobrança" },
      { pedido: "#9", tipo: "sem-contrapartida" as const, valor: 100, motivo: "declarado pix" },
    ];
    const r = comDescontos(pagamentos, {
      semMotivo: [{ ...d(["reenvio 151217"], "reenvio 151217 - solicitado por Roni", [], 709.8), pedido: "#152027", cemPorCento: true }],
      cemPorCento: new Set(["#152027"]),
    });
    expect(r.map((x) => `${x.pedido}:${x.tipo}:${x.valor}`)).toEqual(["#9:sem-contrapartida:100", "#152027:desconto:709.8"]);
  });

  it("a mensagem separa pagamento de desconto, cada um com sua instrução", () => {
    const t = montarCobranca("2026-12-09", {
      novas: [
        { pedido: "#9", tipo: "sem-contrapartida", valor: 100, motivo: "declarado pix", desde: "2026-12-09", cobradaEm: [] },
        { pedido: "#152027", tipo: "desconto", valor: 709.8, motivo: "desconto personalizado “reenvio 151217” — qual o motivo?", responsavel: "Aline Bueno", desde: "2026-12-09", cobradaEm: [] },
      ],
      antigas: [],
      resolvidas: [],
    })!;
    expect(t).toContain("1 pedido(s) sem explicação, R$ 100,00");
    expect(t).toContain("*Descontos personalizados sem motivo* — 1 pedido(s), R$ 709,80");
    expect(t).toContain("• #152027 (Aline Bueno) — R$ 709,80");
    expect(t).toContain("motivo:");
  });
});

describe("ajustes com os 16 dias reais", () => {
  it("cupom pelo formato do título, e cupom de troca junto de outro desconto", () => {
    expect(classificar(d(["MEUCARRINHO"]), undefined).explicado).toBe(true);
    expect(classificar(d(["Desconto personalizado", "TROCA135507HSU"]), undefined).explicado).toBe(true);
    expect(classificar(d(["147837"], "novo pedido solicitado por Roni, sobre o envio do pedido 147837"), undefined).explicado).toBe(false);
  });
  it("promoção de conjunto sem título (R$ 100, R$ 140, R$ 240)", () => {
    expect(classificar({ ...d([]), semTitulo: [100] }, undefined).explicado).toBe(true);
    expect(classificar({ ...d([]), semTitulo: [240] }, undefined).explicado).toBe(true);
    expect(classificar({ ...d([]), semTitulo: [57.02] }, undefined).explicado).toBe(false);
  });
});

describe("amostra do TikTok e autorização do Luis", () => {
  it("tag 'Tiktok amostra' (e 'Titok amostra') não é cobrada", () => {
    expect(classificar(d(["Desconto personalizado"], "", ["Tiktok amostra"]), undefined).explicado).toBe(true);
    expect(classificar(d(["Desconto personalizado"], "", ["Titok amostra"]), undefined).explicado).toBe(true);
  });
  it("'Desconto autorizado por Luis e Roni' não é cobrado", () => {
    expect(classificar(d(["Desconto personalizado"], "Desconto autorizado por Luis e Roni"), undefined).explicado).toBe(true);
  });
});
