import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CONFIRMACOES = join(mkdtempSync(join(tmpdir(), "lf-conf-")), "c.json");
const await_import = await import("../src/cobranca/confirmacao.js");
const { lerPedido, linhaDoResultado } = await_import;

const G = "120363420444124026@g.us";
const BOT = new Set(["5511991846835@s.whatsapp.net", "42752876245001@lid"]);
const key = (id = "A1") => ({ id, remoteJid: G, fromMe: false, participant: "133603631570965@lid" });

describe("pergunta no grupo do atendimento", () => {
  it("print com o assistente marcado na legenda", () => {
    const p = lerPedido(
      {
        key: key(),
        message: {
          imageMessage: {
            mimetype: "image/jpeg",
            caption: "@42752876245001 caiu?",
            contextInfo: { mentionedJid: ["42752876245001@lid"] },
          },
        },
      },
      G,
      BOT,
    );
    expect(p?.midia?.arquivo).toBe("whatsapp-A1.jpg");
    expect(p?.pedido).toBeNull();
  });

  it("resposta a uma mensagem com comprovante usa a mídia citada", () => {
    const p = lerPedido(
      {
        key: key("B2"),
        message: { conversation: "@42752876245001 pedido 149913, pode conferir?" },
        contextInfo: {
          stanzaId: "Q9",
          participant: "133603631570965@lid",
          mentionedJid: ["42752876245001@lid"],
          quotedMessage: { documentMessage: { fileName: "comprovante.pdf", mimetype: "application/pdf" } },
        },
      },
      G,
      BOT,
    );
    expect(p?.midia?.arquivo).toBe("comprovante.pdf");
    expect((p?.midia?.mensagem as any).key.id).toBe("Q9");
    expect(p?.pedido).toBe("149913");
  });

  it("marcação de outra pessoa não é pergunta para o assistente", () => {
    const p = lerPedido(
      {
        key: key(),
        message: {
          imageMessage: { caption: "@66580650143934 confirma", contextInfo: { mentionedJid: ["66580650143934@lid"] } },
        },
      },
      G,
      BOT,
    );
    expect(p).toBeNull();
  });

  it("mensagem de outro grupo é ignorada", () => {
    const p = lerPedido(
      { key: { ...key(), remoteJid: "999@g.us" }, message: { conversation: "@42752876245001 149913" } },
      G,
      BOT,
    );
    expect(p).toBeNull();
  });

  it("marcação pelo texto, quando a Evolution não traz mentionedJid", () => {
    const p = lerPedido({ key: key(), message: { conversation: "@5511991846835 149826" } }, G, BOT);
    expect(p?.pedido).toBe("149826");
    expect(p?.midia).toBeNull();
  });
});

const c = {
  arquivo: "a.jpg",
  valor: 405.74,
  quando: "2026-12-01 15:29:51",
  dia: "2026-12-01",
  trilho: "pagbank" as const,
  instituicao: "PagBank",
  codigo: null,
};

describe("resposta", () => {
  it("caiu diz valor, hora do comprovante e onde está", () => {
    expect(linhaDoResultado(c, { estado: "caiu", descricao: "Pix de REGINA, na conta PagBank", lancamento: "x" }).replace(/\u00a0/g, " ")).toBe(
      "✅ *Caiu.* R$ 405,74 (comprovante de 01/12 às 15:29) — Pix de REGINA, na conta PagBank.",
    );
  });

  it("mesmo pagamento para outro pedido é apontado", () => {
    const l = linhaDoResultado(c, {
      estado: "repetido",
      descricao: "Pix de REGINA",
      outroPedido: true,
      antes: { lancamento: "x", pedido: "149000", em: "2026-12-01T18:00:00Z", descricao: "" },
    });
    expect(l).toContain("⚠️");
    expect(l).toContain("#149000");
    expect(l).toContain("01/12 às 15:00");
  });

  it("aguardando promete voltar", () => {
    expect(linhaDoResultado(c, { estado: "aguardando" })).toContain("em até 1 hora");
  });
});

describe("prazo de uma hora", () => {
  it("o aviso de uma hora diz o valor e que avisa se entrar depois", () => {
    const { avisoDeUmaHora } = await_import;
    const l = avisoDeUmaHora("149913", c).replace(/ /g, " ");
    expect(l).toContain("Pedido #149913");
    expect(l).toContain("R$ 405,74");
    expect(l).toContain("1 hora");
    expect(l).toContain("aviso aqui");
  });
});

describe("comprovante sem hora", () => {
  it("mostra só a data, não 'às 00:00'", async () => {
    const { quandoBr } = await import("../src/data/conferencia-comprovantes.js");
    expect(quandoBr("2026-12-04 00:00:00")).toBe("04/12");
    expect(quandoBr("2026-12-04 10:36:00")).toBe("04/12 às 10:36");
  });
});

describe("pedido cancelado", () => {
  it("cancelado sem envio sai da cobrança; cancelado depois de enviado continua", async () => {
    const { canceladoSemEnvio } = await import("../src/data/shopify.js");
    expect(canceladoSemEnvio({ cancelledAt: "2026-12-08T18:46:46Z", displayFulfillmentStatus: "UNFULFILLED" })).toBe(true);
    expect(canceladoSemEnvio({ cancelledAt: "2026-12-08T18:46:46Z", displayFulfillmentStatus: "FULFILLED" })).toBe(false);
    expect(canceladoSemEnvio({ cancelledAt: "2026-12-08T18:46:46Z", displayFulfillmentStatus: "PARTIALLY_FULFILLED" })).toBe(false);
    expect(canceladoSemEnvio({ cancelledAt: null, displayFulfillmentStatus: "UNFULFILLED" })).toBe(false);
  });

  it("a resposta no grupo diz que está tudo certo", async () => {
    const { mensagemDeCancelado } = await import("../src/cobranca/confirmacao.js");
    expect(mensagemDeCancelado("152001")).toContain("cancelado e não foi enviado");
  });
});
