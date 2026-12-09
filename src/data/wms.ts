/**
 * O WMS (SwiftShip, feito no Lovable): quem despacha os pedidos pelos Correios
 * e guarda o rastreio de cada envio.
 *
 * Serve aqui para uma pergunta só: o pedido original de um reenvio voltou
 * mesmo ao remetente? O #150490 reenviou R$ 1.069,70 em peças com a
 * observação "ao remetente", e o rastreio do original (#146060) diz "Objeto
 * entregue ao destinatário" em 17/11. Observação não é prova; rastreio é.
 *
 * Cuidado com o código do evento: o WMS grava "entregue ao remetente" com o
 * mesmo código BDE de "entregue ao destinatário", e preenche `delivered_at` nos
 * dois. Quem distingue é a descrição.
 */
import { config } from "../config.js";
import { chamarFerramenta } from "./mcp-client.js";
import { acessoAoWms, wmsAutorizado } from "./wms-oauth.js";

export type Destino =
  | "devolvido"
  | "em_devolucao"
  | "entregue"
  | "em_andamento"
  | "sem_rastreio"
  | "nao_encontrado";

export interface RastreioDoPedido {
  pedido: string;
  destino: Destino;
  codigo: string | null;
  /** Descrição do último evento dos Correios. */
  descricao: string | null;
  /** Data do último evento (ISO). */
  quando: string | null;
}

interface Envio {
  tracking_code?: string | null;
  tracking_status_description?: string | null;
  tracking_last_event_at?: string | null;
  tracking_events?: Array<{ descricao?: string; dtHrCriado?: string }> | null;
  created_at?: string;
}

export function temWms(): boolean {
  const c = config();
  return Boolean(c.WMS_MCP_URL && (c.WMS_TOKEN || wmsAutorizado()));
}

/** Chama uma ferramenta do WMS; com 401, renova o acesso e tenta mais uma vez. */
async function chamarWms(ferramenta: string, argumentos: Record<string, unknown>): Promise<string> {
  const c = config();
  const vez = async (forcar: boolean) => {
    const token = c.WMS_TOKEN ?? (await acessoAoWms(forcar));
    // O nome leva o fim do token: acesso renovado abre conexão nova.
    return chamarFerramenta({ nome: `wms:${token.slice(-8)}`, url: c.WMS_MCP_URL!, token }, ferramenta, argumentos);
  };
  try {
    return await vez(false);
  } catch (e) {
    if (c.WMS_TOKEN || !/\b401\b|unauthori[sz]ed|invalid.token/i.test(String(e))) throw e;
    return vez(true);
  }
}

/** Para onde o envio foi, pelo texto dos Correios. Pura, para teste. */
export function destinoDoEnvio(e: Envio): Destino {
  if (!e.tracking_code) return "sem_rastreio";
  const textos = [
    e.tracking_status_description ?? "",
    ...(e.tracking_events ?? []).map((x) => x.descricao ?? ""),
  ].join(" | ");
  if (/(entregue|devolvid[oa])\s+ao\s+remetente/i.test(textos)) return "devolvido";
  if (/devolu[çc][ãa]o|em\s+devolu|retorno\s+ao\s+remetente|devolvido/i.test(textos)) return "em_devolucao";
  if (/entregue\s+ao\s+destinat/i.test(textos)) return "entregue";
  return "em_andamento";
}

export async function rastreioDoPedido(numero: string): Promise<RastreioDoPedido> {
  const c = config();
  const pedido = `#${numero.replace("#", "")}`;
  const texto = await chamarWms("get_order", { number: numero.replace("#", "") });
  let r: { shipments?: Envio[] } | null = null;
  try {
    r = JSON.parse(texto);
  } catch {
    r = null;
  }
  if (!r?.shipments) return { pedido, destino: "nao_encontrado", codigo: null, descricao: null, quando: null };
  // O envio mais recente é o que vale: reetiquetagem cria outro.
  const e = [...r.shipments].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
  if (!e) return { pedido, destino: "sem_rastreio", codigo: null, descricao: null, quando: null };
  return {
    pedido,
    destino: destinoDoEnvio(e),
    codigo: e.tracking_code ?? null,
    descricao: e.tracking_status_description ?? null,
    quando: e.tracking_last_event_at ?? null,
  };
}
