/**
 * Perguntas que não precisam do agente.
 *
 * Cada passagem pelo agente custa dezenas de milhares de tokens e de 30 a 60
 * segundos, porque ele carrega o prompt e as ferramentas e decide o que
 * consultar. Para uma pergunta cuja resposta é um número só, isso é
 * desperdício puro: reconhecer a pergunta por padrão de texto custa zero, e a
 * consulta direta leva menos de um segundo.
 */

/** "rastreio 146040" → o número do pedido; `null` se não for esse pedido. */
export function pedidoDeRastreio(texto: string): string | null {
  return texto.trim().match(/^rastreio\s+(?:do\s+pedido\s+)?#?(\d{6})\b/i)?.[1] ?? null;
}

/** "Conectar WMS", "autorizar o wms" — pede o link de autorização do WMS. */
export function pedidoDeConectarWms(texto: string): boolean {
  const t = texto.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  return /\bwms\b/.test(t) && /\b(conect|autoriz|link)\w*/.test(t);
}

/**
 * "Quantas peças tem no site?" e variações.
 *
 * Exige as duas coisas — falar de peças/estoque **e** do site/loja — para não
 * sequestrar perguntas parecidas que querem outra coisa ("quantas peças
 * vendemos ontem", "estoque de tecido") e que o agente responde melhor.
 */
export function perguntaDeEstoqueNoSite(texto: string): boolean {
  const t = texto
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");

  const sobreEstoque = /\b(pecas?|estoque|unidades)\b/.test(t);
  const sobreSite = /\b(site|loja|shopify|no ar|disponive(l|is))\b/.test(t);
  const outraCoisa = /\b(vend|tecido|rolo|oficina|producao|corte|galpao|ontem|semana|mes)\w*/.test(t);

  // "estoque no site", seco, já é a pergunta inteira: não exige "quantas".
  return sobreEstoque && sobreSite && !outraCoisa;
}
