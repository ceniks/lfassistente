import { describe, expect, it } from "vitest";
import { destinoDoEnvio } from "../src/data/wms.js";
import { notaDoAoRemetente, notaDoReenvio, pedidoOriginal } from "../src/cobranca/descontos.js";

// Situações reais lidas no WMS em 09/12.
describe("destino do envio pelo texto dos Correios", () => {
  it("#146060: BDE 'entregue ao destinatário' é entrega à cliente", () => {
    expect(destinoDoEnvio({ tracking_code: "AE158139607BR", tracking_status_description: "Objeto entregue ao destinatário" })).toBe("entregue");
  });
  it("#146520: BDE 'entregue ao remetente' é devolução, mesmo com o mesmo código BDE", () => {
    expect(destinoDoEnvio({ tracking_code: "AE184296680BR", tracking_status_description: "Objeto entregue ao remetente" })).toBe("devolvido");
  });
  it("em transferência é andamento; sem código é sem rastreio", () => {
    expect(destinoDoEnvio({ tracking_code: "X", tracking_status_description: "Objeto em transferência - por favor aguarde" })).toBe("em_andamento");
    expect(destinoDoEnvio({ tracking_code: null })).toBe("sem_rastreio");
  });
});

const d = (titulos: string[], observacao = "", pedido = "#150490") => ({
  pedido, titulos, observacao, tags: [], valor: 1069.7, cemPorCento: true,
});

describe("ao remetente conferido no rastreio", () => {
  it("acha o pedido original no título", () => {
    expect(pedidoOriginal(d(["Envio referente ao número de pedido 146060/ ao remetente."]))).toBe("146060");
  });
  it("devolvido de verdade: nada a perguntar", () => {
    expect(notaDoAoRemetente("146520", { pedido: "#146520", destino: "devolvido", codigo: "AE184296680BR", descricao: "Objeto entregue ao remetente", quando: "2026-11-30T15:24:40+00:00" })).toBeNull();
  });
  it("#150490: o original foi entregue à cliente — cobra", () => {
    const n = notaDoAoRemetente("146060", { pedido: "#146060", destino: "entregue", codigo: "AE158139607BR", descricao: "Objeto entregue ao destinatário", quando: "2026-11-17T13:39:45+00:00" })!;
    expect(n).toContain("entregue à cliente* em 17/11");
    expect(n).toContain("#146060");
  });
  it("sem número do original: pergunta qual é", () => {
    expect(notaDoAoRemetente(null, null)).toContain("qual é");
  });
  it("reenvio sem motivo leva o rastreio do original junto", () => {
    expect(notaDoReenvio({ pedido: "#151217", destino: "entregue", codigo: "X", descricao: "", quando: "2026-12-08T15:00:00+00:00" })).toContain("entregue à cliente* em 08/12");
  });
});

import { destinoDaSituacao, escolherObjeto } from "../src/data/wms.js";
describe("ferramenta rastreio do WMS (11/12)", () => {
  it("#146040: situação devolvido", () => {
    expect(destinoDaSituacao("devolvido", "AE156136165BR")).toBe("devolvido");
  });
  it("#150490: aguardando retirada é andamento; sem código é sem rastreio", () => {
    expect(destinoDaSituacao("aguardando_retirada", "AE246074186BR")).toBe("em_andamento");
    expect(destinoDaSituacao("sem_rastreio", null)).toBe("sem_rastreio");
  });
  it("com dois envios, o que tem código e o que voltou decidem", () => {
    const o = escolherObjeto([
      { pedido: "#150490", codigo: "AE246074186BR", situacao: "aguardando_retirada" },
      { pedido: "#150490", codigo: null, situacao: "sem_rastreio" },
    ]);
    expect(o?.codigo).toBe("AE246074186BR");
  });
});
