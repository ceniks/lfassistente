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
import { rastreioDoPedido, temWms, type RastreioDoPedido } from "../data/wms.js";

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
  /** O que a cobrança pergunta, quando há algo além de "qual o motivo?". */
  nota?: string;
  /** Id da cliente na Shopify — para achar o pedido original certo. */
  clienteId?: string | null;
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

  // "Ao remetente": o Correios devolveu e a peça foi reenviada. Explicado
  // aqui, mas `conferirDescontos` confere no rastreio do pedido original.
  if (/ao\s+remetente/i.test([d.observacao, ...d.titulos].join(" "))) {
    return { explicado: true, porque: "ao remetente" };
  }

  // A observação já diz o motivo.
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
  customer: { id: string } | null;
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
      name cancelledAt displayFulfillmentStatus note tags customer { id }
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
        clienteId: o.customer?.id ?? null,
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

/** O número do pedido original citado no título ou na observação. */
export function pedidoOriginal(d: DescontoPersonalizado): string | null {
  const proprio = d.pedido.replace("#", "");
  for (const m of [...d.titulos, d.observacao].join(" ").matchAll(/\b(1\d{5})\b/g)) {
    if (m[1] !== proprio) return m[1];
  }
  return null;
}

const diaBr = (iso: string | null) =>
  iso
    ? new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit" }).format(
        new Date(iso),
      )
    : "?";

/**
 * "Ao remetente" conferido no rastreio. `null` quando o rastreio confirma a
 * devolução — aí não há o que perguntar. Pura, para teste.
 */
export function notaDoAoRemetente(original: string | null, r: RastreioDoPedido | null): string | null {
  if (!original) return "diz “ao remetente”, mas não diz qual é o pedido original — qual é?";
  if (!r) return `não consegui ler o rastreio do pedido original #${original} — ele voltou mesmo ao remetente?`;
  switch (r.destino) {
    case "devolvido":
    case "em_devolucao":
      return null;
    case "entregue":
      return `o rastreio do pedido original #${original} (${r.codigo}) diz *entregue à cliente* em ${diaBr(r.quando)}, não ao remetente — por que o reenvio?`;
    case "em_andamento":
      return `o rastreio do pedido original #${original} ainda não mostra devolução (último: “${r.descricao}” em ${diaBr(r.quando)}) — por que o reenvio?`;
    case "sem_rastreio":
    case "nao_encontrado":
      return `não há rastreio do pedido original #${original} no WMS (pode ser do contrato antigo) — confirmem que voltou ao remetente.`;
  }
}

/** Reenvio sem motivo: o rastreio do original vai junto, para ajudar a responder. */
export function notaDoReenvio(r: RastreioDoPedido): string {
  const onde =
    r.destino === "entregue"
      ? `o original ${r.pedido} foi *entregue à cliente* em ${diaBr(r.quando)}`
      : r.destino === "devolvido" || r.destino === "em_devolucao"
        ? `o original ${r.pedido} voltou ao remetente (${diaBr(r.quando)})`
        : r.destino === "em_andamento"
          ? `o original ${r.pedido} está “${r.descricao}” desde ${diaBr(r.quando)}`
          : `o original ${r.pedido} não tem rastreio no WMS`;
  return `${onde} — qual o motivo do reenvio?`;
}

/**
 * Um pedido anterior da mesma cliente que voltou ao remetente, se houver —
 * olhando os cinco mais recentes antes do reenvio.
 */
async function devolvidoDaCliente(d: DescontoPersonalizado): Promise<RastreioDoPedido | null> {
  const id = d.clienteId?.split("/").pop();
  if (!id) return null;
  const r = await admin<{ orders: { nodes: Array<{ name: string }> } }>(
    `query($q: String!) { orders(first: 6, query: $q, sortKey: CREATED_AT, reverse: true) { nodes { name } } }`,
    { q: `customer_id:${id}` },
  );
  for (const o of r.orders.nodes.filter((x) => x.name !== d.pedido).slice(0, 5)) {
    const t = await rastreioDoPedido(o.name).catch(() => null);
    if (t && (t.destino === "devolvido" || t.destino === "em_devolucao")) return t;
  }
  return null;
}

/** Reenvio "ao remetente" que o rastreio do pedido original confirmou. */
export interface ReenvioConferido {
  pedido: string;
  valor: number;
  /** O pedido original que voltou — o citado, ou outro da mesma cliente. */
  original: string;
  /** A observação citava outro número (digitação errada). */
  citado: string | null;
  codigo: string | null;
  devolvidoEm: string | null;
  emDevolucao: boolean;
}

export interface DescontosDoDia {
  /** Os que ninguém explicou — vão para a cobrança. */
  semMotivo: DescontoPersonalizado[];
  /** Peças 100% de graça: o "pago à mão" é frete, não pagamento a cobrar. */
  cemPorCento: Set<string>;
  /** Para o check-in: os "ao remetente" que o rastreio confirmou. */
  conferidos: ReenvioConferido[];
  /** Quantos descontos personalizados o dia teve, e quanto somaram. */
  total: { quantidade: number; valor: number };
}

export async function conferirDescontos(dia: string): Promise<DescontosDoDia> {
  const todos = await descontosDoDia(dia);
  const semMotivo: DescontoPersonalizado[] = [];
  const conferidos: ReenvioConferido[] = [];
  const conferido = (d: DescontoPersonalizado, r: RastreioDoPedido, citado: string | null) =>
    conferidos.push({
      pedido: d.pedido,
      valor: d.valor,
      original: r.pedido,
      citado: citado && `#${citado}` !== r.pedido ? `#${citado}` : null,
      codigo: r.codigo,
      devolvidoEm: r.quando,
      emDevolucao: r.destino === "em_devolucao",
    });
  for (const d of todos) {
    // O token da loja não tem acesso à lista de cupons; o formato decide.
    const v = classificar(d, pareceCupom, explicacaoDe(d.pedido));
    const original = pedidoOriginal(d);
    const rastreio =
      temWms() && original && (!v.explicado || v.porque === "ao remetente")
        ? await rastreioDoPedido(original).catch(() => null)
        : null;

    if (v.explicado && v.porque === "ao remetente") {
      // Sem WMS, ou sem como ler o rastreio, vale a observação.
      if (!temWms()) continue;
      if (rastreio && (rastreio.destino === "devolvido" || rastreio.destino === "em_devolucao")) {
        conferido(d, rastreio, original);
        continue;
      }
      /*
       * O número citado pode estar errado. O #150490 diz "146060", mas é da
       * Kesllen, cujo pedido devolvido é o #146040 — o 146060 é de outra
       * cliente e foi entregue. Antes de cobrar, procura entre os pedidos da
       * própria cliente um que tenha voltado ao remetente.
       */
      const daCliente = await devolvidoDaCliente(d).catch(() => null);
      if (daCliente) {
        conferido(d, daCliente, original);
        continue;
      }
      const nota = notaDoAoRemetente(original, rastreio);
      if (nota) semMotivo.push({ ...d, nota });
      continue;
    }
    if (v.explicado) continue;
    semMotivo.push(rastreio ? { ...d, nota: notaDoReenvio(rastreio) } : d);
  }
  return {
    semMotivo: dia >= DESCONTO_DESDE ? semMotivo : [],
    cemPorCento: new Set(todos.filter((d) => d.cemPorCento).map((d) => d.pedido)),
    conferidos,
    total: { quantidade: todos.length, valor: todos.reduce((s, d) => s + d.valor, 0) },
  };
}
