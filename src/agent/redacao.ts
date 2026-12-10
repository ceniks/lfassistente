/**
 * Geração de texto puro, sem agente.
 *
 * As duas leituras — a do resumo das 8h e a do boletim — são texto entra, texto
 * sai: recebem o relatório já montado e devolvem dois parágrafos. Não precisam
 * de ferramenta, de MCP nem de loop de decisão.
 *
 * Usar o SDK do agente para isso custa caro de um jeito que não aparece: ele
 * carrega o prompt de sistema e as definições de ferramenta a cada chamada.
 * Medido em 15/09/2026, com o mesmo pedido de dois parágrafos:
 *
 *     SDK do agente   20.964 tokens de entrada
 *     API direta          81 tokens de entrada
 *
 * São 258 vezes mais para escrever exatamente o mesmo texto. O agente continua
 * certo para a conversa no WhatsApp, onde ele precisa escolher ferramentas e
 * buscar dados; para redigir um parágrafo sobre números já calculados, não.
 */
import Anthropic from "@anthropic-ai/sdk";
import { config, exigir } from "../config.js";

let cliente: Anthropic | null = null;

function api(): Anthropic {
  if (!cliente)
    cliente = new Anthropic({ apiKey: exigir("ANTHROPIC_API_KEY") });
  return cliente;
}

const SISTEMA =
  "Você escreve a leitura diária da operação da L&F, uma marca brasileira de alfaiataria feminina. " +
  "Escreve para o dono da empresa, que conhece o negócio a fundo e não precisa de explicação de conceito. " +
  "Use exatamente os números que receber; não recalcule nada e não invente comparação que não esteja no texto.";

/**
 * Pede um texto ao modelo e devolve o que ele escreveu.
 *
 * O raciocínio estendido vem desligado, e isso não é economia de centavos: com
 * ele ligado o modelo gasta o orçamento de saída pensando e **trunca o texto no
 * meio da frase**. Foi assim que a leitura das 8h saiu cortada em "a falha nos
 * disparos de carrin". Medido no mesmo pedido, em 15/09:
 *
 *     com raciocínio, teto 1.200   1.200 tokens de saída, texto cortado
 *     com raciocínio, teto 4.000   1.035 tokens de saída, 541 caracteres
 *     sem raciocínio, teto 1.200     299 tokens de saída, 738 caracteres
 *
 * Sem raciocínio sai mais texto, inteiro, por um terço dos tokens. Para redigir
 * um parágrafo sobre números já calculados não há o que deliberar.
 */
export async function redigir(
  prompt: string,
  maxTokens = 1500,
): Promise<string> {
  const corpo = {
    model: config().CLAUDE_MODEL,
    max_tokens: maxTokens,
    system: SISTEMA,
    messages: [{ role: "user" as const, content: prompt }],
  };

  // Nem todo modelo aceita desligar o raciocínio explicitamente. Se este não
  // aceitar, vale mais entregar a leitura com raciocínio ligado do que falhar.
  let r: Anthropic.Message;
  try {
    r = await api().messages.create({
      ...corpo,
      thinking: { type: "disabled" },
    });
  } catch {
    r = await api().messages.create(corpo);
  }

  /*
   * O custo da leitura, no log.
   *
   * É a única chamada paga do boletim inteiro — todas as outras APIs são
   * gratuitas —, então registrar os tokens é o que permite responder "quanto
   * custa esse relatório por dia" sem abrir fatura nenhuma.
   */
  const u = r.usage;
  console.log(
    `[redacao] ${config().CLAUDE_MODEL} · entrada ${u.input_tokens} tokens · ` +
      `saída ${u.output_tokens} tokens`,
  );

  const texto = r.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();

  if (!texto) throw new Error("modelo não devolveu texto");

  // Truncar a leitura é pior que não ter leitura: uma frase cortada parece
  // dado faltando, e quem lê não sabe o que ficou de fora.
  if (r.stop_reason === "max_tokens") {
    throw new Error(`leitura truncada no teto de ${maxTokens} tokens`);
  }

  return texto;
}

/**
 * Lê um comprovante que veio como imagem.
 *
 * Boa parte dos comprovantes chega como print do app do banco, não como PDF —
 * o do #141585 é um JPG do Itaú. Não há OCR no container do Railway e instalar
 * tesseract para ler cinco imagens por dia é caro demais em imagem e em
 * manutenção; o modelo já está aqui, já é pago por chamada e lê print de banco
 * sem treino nenhum.
 *
 * Devolve texto, de propósito: a extração de valor, data e instituição
 * continua sendo a mesma do PDF, testável sem rede e sem modelo. O modelo é
 * só o olho, nunca o juiz — ele não decide se o pagamento existe.
 */
export async function transcreverImagem(
  imagem: Buffer,
  tipo: "image/jpeg" | "image/png" | "image/webp" | "image/gif",
): Promise<string> {
  const r = await api().messages.create({
    model: config().CLAUDE_MODEL,
    max_tokens: 700,
    system:
      "Você transcreve comprovantes bancários. Devolva apenas o texto visível na imagem, " +
      "linha por linha, preservando valores, datas, horários, nomes e números exatamente " +
      "como aparecem. Não resuma, não interprete, não acrescente nada.",
    messages: [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: tipo, data: imagem.toString("base64") } },
          { type: "text", text: "Transcreva este comprovante." },
        ],
      },
    ],
  });

  return r.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

/**
 * Lê um PDF que é só imagem.
 *
 * Muito comprovante chega como PDF "impresso" a partir de um print — o
 * arquivo é um PDF, mas por dentro é uma foto, sem uma letra de texto. O
 * `pdfjs` devolve string vazia e o comprovante era tratado como inexistente:
 * foi assim que o #149913, com o Pix anexado, saiu cobrado no grupo como
 * pedido sem rastro.
 *
 * O modelo lê o PDF direto, sem precisar converter para imagem — o que
 * evitaria instalar biblioteca de renderização no container só para isso.
 */
export async function transcreverPdf(pdf: Buffer): Promise<string> {
  const r = await api().messages.create({
    model: config().CLAUDE_MODEL,
    max_tokens: 700,
    system:
      "Você transcreve comprovantes bancários. Devolva apenas o texto visível no documento, " +
      "linha por linha, preservando valores, datas, horários, nomes e números exatamente " +
      "como aparecem. Não resuma, não interprete, não acrescente nada.",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") },
          },
          { type: "text", text: "Transcreva este comprovante." },
        ],
      },
    ],
  });

  return r.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

export interface CamposDoComprovante {
  valor: number | null;
  /** AAAA-MM-DD */
  data: string | null;
  /** HH:MM ou HH:MM:SS */
  hora: string | null;
  /** Instituição de quem RECEBEU o dinheiro. */
  bancoDestino: string | null;
  codigo: string | null;
}

/**
 * Plano B da leitura: quando o formato do comprovante é novo e as regras não
 * reconhecem a data ou o valor, o modelo lê o texto já transcrito e devolve os
 * campos. Assim um banco novo não vira "não consegui ler" até alguém
 * programar o formato — e cada caso fica registrado para virar regra.
 *
 * Continua valendo: o modelo não confirma pagamento nenhum. Ele só diz onde
 * procurar; quem confirma é o extrato ou o gateway.
 */
export async function extrairCamposDoComprovante(
  texto: string,
  referencia: string,
): Promise<CamposDoComprovante | null> {
  const r = await api().messages.create({
    model: config().CLAUDE_MODEL,
    max_tokens: 300,
    system:
      "Você extrai dados de comprovantes de pagamento brasileiros. Responda SÓ um JSON, sem texto em volta, " +
      'no formato {"valor": número em reais com ponto decimal, "data": "AAAA-MM-DD", "hora": "HH:MM:SS" ou null, ' +
      '"bancoDestino": instituição de quem RECEBEU o dinheiro (não de quem pagou) ou null, ' +
      '"codigo": código/ID da transação ou null}. Use null para o que não estiver no texto. ' +
      `Se o ano não aparecer, use o ano mais próximo de ${referencia}. Não invente nada.`,
    messages: [{ role: "user", content: texto.slice(0, 6000) }],
  });
  const bruto = r.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  try {
    const j = JSON.parse(bruto.slice(bruto.indexOf("{"), bruto.lastIndexOf("}") + 1)) as Record<string, unknown>;
    return {
      valor: typeof j.valor === "number" ? j.valor : null,
      data: typeof j.data === "string" ? j.data : null,
      hora: typeof j.hora === "string" ? j.hora : null,
      bancoDestino: typeof j.bancoDestino === "string" ? j.bancoDestino : null,
      codigo: typeof j.codigo === "string" ? j.codigo : null,
    };
  } catch {
    return null;
  }
}
