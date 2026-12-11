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

/** Objeto como a ferramenta `rastreio` do WMS devolve. */
export interface ObjetoRastreado {
  pedido?: string;
  codigo?: string | null;
  situacao?: string;
  entregue_em?: string | null;
  devolvido_em?: string | null;
  eventos?: Array<{ data?: string; descricao?: string }>;
}

/** Situação do WMS → destino do envio. Pura, para teste. */
export function destinoDaSituacao(situacao: string | undefined, codigo: string | null | undefined): Destino {
  if (!codigo) return "sem_rastreio";
  switch (situacao) {
    case "devolvido":
      return "devolvido";
    case "em_devolucao":
      return "em_devolucao";
    case "entregue":
      return "entregue";
    case "nao_encontrado":
      return "nao_encontrado";
    case "sem_rastreio":
      return "sem_rastreio";
    default:
      // postado, em_transito, saiu_para_entrega, aguardando_retirada, extraviado…
      return "em_andamento";
  }
}

/**
 * Um pedido pode ter mais de um envio (reetiquetagem, envio parcial). O que
 * decide é o que importa para a pergunta: se algum voltou, voltou; se algum
 * foi entregue, foi entregue; senão, o mais recente com código. Pura, para teste.
 */
export function escolherObjeto(objetos: ObjetoRastreado[]): ObjetoRastreado | null {
  const comCodigo = objetos.filter((o) => o.codigo);
  const ordem = ["devolvido", "em_devolucao", "entregue"];
  for (const s of ordem) {
    const o = comCodigo.find((x) => x.situacao === s);
    if (o) return o;
  }
  return comCodigo[0] ?? objetos[0] ?? null;
}

/**
 * O rastreio do pedido pela ferramenta `rastreio` do WMS, que já diz a
 * situação (`devolvido`, `entregue`…) lendo a API dos Correios — inclusive a
 * diferença entre "entregue ao destinatário" e "entregue ao remetente", que o
 * código BDE sozinho não faz.
 */
export async function rastreioDoPedido(numero: string): Promise<RastreioDoPedido> {
  const pedido = `#${numero.replace("#", "")}`;
  /*
   * O WMS às vezes responde "Não foi possível consultar os dados solicitados"
   * e, segundos depois, a mesma consulta funciona — foi assim com o #148729 em
   * 11/12. Tudo indica a primeira consulta aos Correios depois de o token deles
   * vencer, ou sem nada em cache. Três tentativas, com respiro, antes de
   * desistir.
   */
  let r: { objetos?: ObjetoRastreado[] } | null = null;
  let ultimo = "";
  for (let tentativa = 1; tentativa <= 3 && !r; tentativa++) {
    if (tentativa > 1) await new Promise((ok) => setTimeout(ok, 4000 * (tentativa - 1)));
    ultimo = await chamarWms("rastreio", { pedidos: [pedido] }).catch((e) => String(e));
    try {
      r = JSON.parse(ultimo);
    } catch {
      r = null;
    }
  }
  // Erro do WMS vem como texto; sobe para quem chamou tratar como "sem leitura".
  if (!r) throw new Error(`WMS: ${ultimo.slice(0, 160)}`);
  const o = escolherObjeto(r?.objetos ?? []);
  if (!o) return { pedido, destino: "nao_encontrado", codigo: null, descricao: null, quando: null };
  return {
    pedido,
    destino: destinoDaSituacao(o.situacao, o.codigo),
    codigo: o.codigo ?? null,
    descricao: o.eventos?.[0]?.descricao ?? null,
    quando: o.devolvido_em ?? o.entregue_em ?? o.eventos?.[0]?.data ?? null,
  };
}
