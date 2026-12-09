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
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "../config.js";
import { chamarFerramenta } from "./mcp-client.js";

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
  return Boolean(c.WMS_MCP_URL && (c.WMS_TOKEN || (c.WMS_OAUTH_TOKEN_URL && c.WMS_OAUTH_REFRESH_TOKEN)));
}

/* ------------------------------------------------------------------ *
 * Acesso: OAuth com token de renovação
 * ------------------------------------------------------------------ */

const ARQUIVO_OAUTH = process.env.WMS_OAUTH_ARQUIVO ?? "dados/wms-oauth.json";
let acesso: { token: string; vence: number } | null = null;

/**
 * O token de renovação em uso: o do disco, se o servidor já tiver trocado
 * por um novo (rotação), senão o da variável — que só vale na primeira vez.
 */
function refreshAtual(): string {
  try {
    const salvo = JSON.parse(readFileSync(ARQUIVO_OAUTH, "utf8")) as { refresh?: string; origem?: string };
    // Se alguém trocou a variável no Railway (nova autorização), ela vence o disco.
    if (salvo.refresh && salvo.origem === config().WMS_OAUTH_REFRESH_TOKEN) return salvo.refresh;
  } catch {
    /* sem arquivo: primeira vez */
  }
  return config().WMS_OAUTH_REFRESH_TOKEN!;
}

async function tokenDeAcesso(): Promise<string> {
  const c = config();
  if (c.WMS_TOKEN) return c.WMS_TOKEN;
  if (acesso && Date.now() < acesso.vence) return acesso.token;

  const corpo = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshAtual() });
  if (c.WMS_OAUTH_CLIENT_ID) corpo.set("client_id", c.WMS_OAUTH_CLIENT_ID);
  if (c.WMS_OAUTH_CLIENT_SECRET) corpo.set("client_secret", c.WMS_OAUTH_CLIENT_SECRET);
  const r = await fetch(c.WMS_OAUTH_TOKEN_URL!, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: corpo,
    signal: AbortSignal.timeout(30_000),
  });
  const j = (await r.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!r.ok || !j.access_token) {
    // Sem detalhe de token na mensagem: ela pode ir para log e alerta.
    throw new Error(
      `WMS: renovação do acesso recusada (${r.status} ${j.error ?? ""}) — ` +
        "pode ser preciso um administrador autorizar de novo",
    );
  }
  if (j.refresh_token) {
    mkdirSync(dirname(ARQUIVO_OAUTH), { recursive: true });
    writeFileSync(
      ARQUIVO_OAUTH,
      JSON.stringify({ refresh: j.refresh_token, origem: c.WMS_OAUTH_REFRESH_TOKEN, em: new Date().toISOString() }),
    );
  }
  // Um minuto de folga antes de vencer.
  acesso = { token: j.access_token, vence: Date.now() + ((j.expires_in ?? 3600) - 60) * 1000 };
  return acesso.token;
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
  const token = await tokenDeAcesso();
  const texto = await chamarFerramenta(
    // O nome leva o fim do token: acesso renovado abre conexão nova.
    { nome: `wms:${token.slice(-8)}`, url: c.WMS_MCP_URL!, token },
    "get_order",
    { number: numero.replace("#", "") },
  );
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
