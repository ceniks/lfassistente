/**
 * Desconto personalizado: quem deu, quanto e por quê.
 *
 * Desconto personalizado é o que a atendente digita à mão no pedido
 * preliminar — não é cupom, não é promoção automática do site. Em 15 dias de
 * novembro e dezembro foram 112 pedidos assim. A maior parte se explica
 * sozinha (influenciadora, cupom da loja digitado à mão, troca, reenvio de
 * pedido que voltou ao remetente), mas uma parte não: o #152027 reenviou
 * R$ 709,80 em peças com a observação "reenvio 151217 - solicitado por Roni",
 * sem dizer por que o reenvio foi preciso.
 *
 * As regras abaixo decidem o que o assistente consegue dar por explicado
 * sozinho, olhando título do desconto, observação e tags. O resto vai para a
 * cobrança no grupo, pedindo o motivo. A lista de regras é para crescer com
 * o tempo: cada observação nova que se mostrar suficiente vira uma regra.
 *
 * O motivo pode chegar de dois jeitos: escrito na observação do pedido
 * ("Motivo: …" ou qualquer motivo reconhecido abaixo), ou respondido no grupo
 * marcando o assistente com o número do pedido. A loja dá ao assistente só
 * leitura na Shopify, então a resposta do grupo fica guardada aqui, em disco.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { admin, canceladoSemEnvio } from "../data/shopify.js";

const ARQUIVO = process.env.EXPLICACOES_DESCONTO ?? "dados/explicacoes-desconto.json";

/**
 * A partir de quando a cobrança de desconto vale. 08/12 é o dia do #152027,
 * o pedido que motivou a regra; o que ficou antes não entra.
 */
export const DESCONTO_DESDE = process.env.DESCONTO_DESDE ?? "2026-12-08";

/** Desconto abaixo disto é arredondamento de centavos, não decisão. */
const MINIMO = 1;

export interface DescontoPersonalizado {
  pedido: string;
  /** Títulos dos descontos personalizados, como a atendente escreveu. */
  titulos: string[];
  /** Valor de cada desconto sem título — é como a promoção de conjunto aparece. */
  semTitulo?: number[];
  /** Quanto o desconto personalizado tirou das peças. */
  valor: number;
  observacao: string;
  tags: string[];
  /** As peças saíram 100% de graça: o que foi "pago" é só o frete. */
  cemPorCento: boolean;
}

export type Veredito =
  | { explicado: true; porque: string }
  | { explicado: false };

/* ------------------------------------------------------------------ *
 * Regras
 * ------------------------------------------------------------------ */

/** Palavras que, na observação, já são o motivo. */
const MOTIVOS =
  /motivo\s*:|ajust|extravi|n[ãa]o\s+receb|avaria|danific|defeit|errad|trocad|falt(a|ou)\s|atras|roubad|ao\s+remetente|devolvid/i;

/**
 * Título com cara de cupom: uma palavra só, maiúscula, com letra —
 * MEUCARRINHO, RECUPERA35, PRIMEIRA5, TROCA144801XGF. "147837" (só número) e
 * "REENVIO PEDIDO 150383" (frase) não são.
 */
export const pareceCupom = (t: string) => /^(?=.*[A-Z])[A-Z0-9]{4,24}$/.test(t.trim());

/**
 * A promoção de conjunto do site dá R$ 100 ou R$ 140 por conjunto, num
 * desconto sem título — é assim que aparece em centenas de pedidos do site. O
 * mesmo desconto sem título, desses valores, num pedido preliminar é a
 * atendente aplicando a mesma promoção.
 */
export function ehPromocaoDeConjunto(v: number): boolean {
  for (let a = 0; a <= 6; a++) for (let b = 0; a + b <= 6; b++) {
    if (a + b > 0 && Math.abs(a * 100 + b * 140 - v) < 0.02) return true;
  }
  return false;
}

/**
 * Explicado sem ninguém dizer nada? Pura, para teste. `ehCupom` diz se um
 * título é um cupom da loja.
 */
export function classificar(
  d: DescontoPersonalizado,
  ehCupom: (titulo: string) => boolean = pareceCupom,
  explicacaoNoGrupo?: string,
): Veredito {
  const tudo = [...d.titulos, d.observacao, ...d.tags].join(" ");

  // Envio para influenciadora: não se cobra (pedido do Luis em 09/12).
  if (/influenc/i.test(tudo)) return { explicado: true, porque: "influenciadora" };
  // Amostra para criadora do TikTok — mesma natureza do envio a influenciadora
  // (tag "Tiktok amostra", às vezes escrita "Titok").
  if (/amostra|ti[ck]?t[o0]k/i.test(d.tags.join(" "))) return { explicado: true, porque: "amostra TikTok" };
  // Autorizado pelo dono: a decisão já foi tomada por quem cobra a explicação.
  if (/autorizad[oa] (pelo |por )?luis/i.test(d.observacao)) return { explicado: true, porque: "autorizado pelo Luis" };
  if (d.valor < MINIMO) return { explicado: true, porque: "arredondamento" };
  if (explicacaoNoGrupo) return { explicado: true, porque: explicacaoNoGrupo };

  // Cupom da loja digitado à mão, ou cupom de troca.
  if (
    d.titulos.some((t) => ehCupom(t) || /^troca/i.test(t)) ||
    /\bcupom\b|apresentou desconto|recebeu o (cupom|desconto)/i.test(tudo)
  ) {
    return { explicado: true, porque: "cupom da loja" };
  }
  if (/\btroca\b/i.test(tudo)) return { explicado: true, porque: "troca" };

  // Ações da loja: a promoção de conjunto, sem título.
  if (!d.titulos.length && (d.semTitulo ?? []).length && (d.semTitulo ?? []).every(ehPromocaoDeConjunto)) {
    return { explicado: true, porque: "promoção de conjunto" };
  }
  if (/blazer brinde|presente l&f|black friday|promo[çc][ãa]o/i.test(tudo)) {
    return { explicado: true, porque: "ação da loja" };
  }

  // A observação já diz o motivo — inclusive "ao remetente": o Correios
  // devolveu e a peça foi reenviada.
  if (MOTIVOS.test(d.observacao) || d.titulos.some((t) => MOTIVOS.test(t))) {
    return { explicado: true, porque: "motivo na observação" };
  }

  return { explicado: false };
}

/* ------------------------------------------------------------------ *
 * Explicações dadas no grupo
 * ------------------------------------------------------------------ */

interface Explicacao {
  motivo: string;
  em: string;
}

function lerExplicacoes(): Record<string, Explicacao> {
  try {
    return JSON.parse(readFileSync(ARQUIVO, "utf8")) as Record<string, Explicacao>;
  } catch {
    return {};
  }
}

export function registrarExplicacao(pedido: string, motivo: string): void {
  const todas = lerExplicacoes();
  todas[pedido] = { motivo, em: new Date().toISOString() };
  mkdirSync(dirname(ARQUIVO), { recursive: true });
  writeFileSync(ARQUIVO, JSON.stringify(todas, null, 1));
}

export function explicacaoDe(pedido: string): string | undefined {
  return lerExplicacoes()[pedido]?.motivo;
}

/**
 * O motivo dentro de uma mensagem do grupo: tira a marcação, o número do
 * pedido e o "motivo:". Sobra menos de 8 letras, não é motivo.
 */
export function motivoDoTexto(texto: string, pedido: string): string | null {
  const limpo = texto
    .replace(/@\d+/g, " ")
    .replace(new RegExp(`#?${pedido.replace("#", "")}`, "g"), " ")
    .replace(/\bpedido\b/gi, " ")
    .replace(/\bmotivo\s*:?/gi, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s\-–—:,.]+/, "")
    .trim();
  return limpo.replace(/[^\p{L}]/gu, "").length >= 8 ? limpo : null;
}

/* ------------------------------------------------------------------ *
 * Busca
 * ------------------------------------------------------------------ */

interface No {
  name: string;
  cancelledAt: string | null;
  displayFulfillmentStatus: string | null;
  note: string | null;
  tags: string[];
  subtotalPriceSet: { shopMoney: { amount: string } };
  discountApplications: {
    nodes: Array<{ __typename: string; title?: string; value?: { amount?: string } }>;
  };
  lineItems: {
    nodes: Array<{
      discountAllocations: Array<{
        allocatedAmountSet: { shopMoney: { amount: string } };
        discountApplication: { __typename: string };
      }>;
    }>;
  };
}

const CONSULTA = `query($q: String!, $c: String) {
  orders(first: 100, query: $q, after: $c) {
    pageInfo { hasNextPage endCursor }
    nodes {
      name cancelledAt displayFulfillmentStatus note tags
      subtotalPriceSet { shopMoney { amount } }
      discountApplications(first: 10) { nodes { __typename value { ... on MoneyV2 { amount } } ... on ManualDiscountApplication { title } } }
      lineItems(first: 50) { nodes { discountAllocations {
        allocatedAmountSet { shopMoney { amount } }
        discountApplication { __typename }
      } } }
    }
  }
}`;

/**
 * Pedidos criados no dia com desconto personalizado.
 *
 * Só pedido preliminar: é onde a atendente digita desconto. O desconto sem
 * nome que aparece em pedido do site vem de aplicativo de promoção, não de
 * gente. Cancelado sem envio fica de fora, como na cobrança de pagamento.
 */
export async function descontosDoDia(dia: string): Promise<DescontoPersonalizado[]> {
  const q =
    `created_at:>='${dia}T00:00:00-03:00' created_at:<='${dia}T23:59:59-03:00' ` +
    `source_name:shopify_draft_order`;
  const fora: DescontoPersonalizado[] = [];
  let c: string | null = null;
  do {
    const r: { orders: { pageInfo: { hasNextPage: boolean; endCursor: string }; nodes: No[] } } =
      await admin(CONSULTA, { q, c });
    for (const o of r.orders.nodes) {
      const manuais = o.discountApplications.nodes.filter(
        (d) => d.__typename === "ManualDiscountApplication",
      );
      if (!manuais.length || canceladoSemEnvio(o)) continue;
      const valor = o.lineItems.nodes
        .flatMap((l) => l.discountAllocations)
        .filter((a) => a.discountApplication.__typename === "ManualDiscountApplication")
        .reduce((s, a) => s + Number(a.allocatedAmountSet.shopMoney.amount), 0);
      fora.push({
        pedido: o.name,
        titulos: manuais.map((d) => (d.title ?? "").trim()).filter(Boolean),
        semTitulo: manuais
          .filter((d) => !(d.title ?? "").trim())
          .map((d) => Number(d.value?.amount ?? NaN)),
        valor: Math.round(valor * 100) / 100,
        observacao: (o.note ?? "").trim(),
        tags: o.tags,
        cemPorCento: valor > 0 && Number(o.subtotalPriceSet.shopMoney.amount) < 0.01,
      });
    }
    c = r.orders.pageInfo.hasNextPage ? r.orders.pageInfo.endCursor : null;
  } while (c);
  return fora;
}

export interface DescontosDoDia {
  /** Os que ninguém explicou — vão para a cobrança. */
  semMotivo: DescontoPersonalizado[];
  /** Peças 100% de graça: o "pago à mão" é frete, não pagamento a cobrar. */
  cemPorCento: Set<string>;
}

export async function conferirDescontos(dia: string): Promise<DescontosDoDia> {
  const todos = await descontosDoDia(dia);
  // O token da loja não tem acesso à lista de cupons; o formato decide.
  const semMotivo = todos.filter(
    (d) => !classificar(d, pareceCupom, explicacaoDe(d.pedido)).explicado,
  );
  return {
    semMotivo: dia >= DESCONTO_DESDE ? semMotivo : [],
    cemPorCento: new Set(todos.filter((d) => d.cemPorCento).map((d) => d.pedido)),
  };
}
