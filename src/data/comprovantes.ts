/**
 * Lê o comprovante que a atendente anexou no pedido.
 *
 * O problema que isto resolve: pedido pago à mão não tem identificador de
 * pagamento, então o conferidor procurava por coincidência de valor — e
 * errava nos dois casos que aparecem toda semana. O #140812 foi pago na
 * véspera por link, fora da janela do dia. O #140825 foi pago em dois Pix,
 * 425,74 no Mercado Pago e 339,55 direto na conta, e nenhum lançamento tinha
 * o valor cheio de 765,29.
 *
 * O comprovante resolve os dois porque diz as três coisas que faltavam: o
 * valor de cada parte, a hora exata e **para qual instituição** o dinheiro
 * foi. Com isso a busca deixa de ser adivinhação e vira verificação: procurar
 * 425,74 no Mercado Pago no dia 22, não procurar 765,29 em todo lugar.
 *
 * O que este módulo NÃO faz: confiar no comprovante. Ele é um documento que a
 * cliente mandou por WhatsApp — pode ser de outro pedido, pode ser montagem.
 * Aqui ele só diz onde procurar; quem confirma é sempre o gateway ou o
 * extrato.
 */

/** Para onde o comprovante diz que o dinheiro foi. */
import { transcreverImagem, transcreverPdf } from "../agent/redacao.js";

export type Trilho =
  | "mercadopago"
  | "pagbank"
  | "pagarme"
  | "link"
  | "desconhecido";

export interface Comprovante {
  arquivo: string;
  valor: number;
  /** "2026-09-22 13:49:27", na hora que está impressa no documento. */
  quando: string;
  dia: string;
  trilho: Trilho;
  /** Instituição como está escrita no documento, para o relatório. */
  instituicao: string;
  /** Código da transação, quando o comprovante traz (links de pagamento). */
  codigo: string | null;
  /**
   * O outro banco que aparece no documento, quando aparecem dois — em geral o
   * de quem pagou. Se o dinheiro não estiver no trilho principal, procura-se
   * aqui antes de dizer "não encontrei".
   */
  alternativa?: Trilho;
}

/**
 * O texto do PDF.
 *
 * Mesmo caminho dos holerites: o build `legacy` do pdfjs é o que roda em Node
 * sem DOM, e o import é dinâmico para não atrasar a subida do serviço.
 * Depender de `pdftotext` instalado no container não é opção — no Railway ele
 * não existe.
 */
export async function textoDePdf(pdf: Buffer): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(pdf),
    useSystemFonts: true,
  }).promise;

  const partes: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const pagina = await doc.getPage(i);
    const conteudo = await pagina.getTextContent();
    partes.push(
      conteudo.items
        .map((it) => ("str" in it ? it.str : ""))
        .join(" ")
        .replace(/\s+/g, " "),
    );
  }
  return partes.join("\n");
}

const MESES = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

/**
 * A data e a hora do pagamento, nos dois formatos que os bancos usam.
 *
 * O Banco do Brasil escreve "22/09/2026 às 13:49:27"; o Itaú escreve
 * "01 out. 2026, 17:59:59". Sem o segundo, todo print do app do Itaú virava
 * documento ilegível e o pedido voltava para a lista de não encontrados.
 */
function dataDe(
  texto: string,
  referencia?: string,
): { dia: string; hora: string } | null {
  // "22/09/2026 às 13:49:27" e também "14/11/2026" seco — recibo de link de
  // pagamento não traz hora, e exigi-la descartava o documento inteiro.
  const barra = texto.match(
    /(\d{2})\/(\d{2})\/(\d{4})(?:[,\s]*(?:às|as)?\s*(\d{2}:\d{2}(?::\d{2})?))?/,
  );
  if (barra) {
    const [, dd, mm, aaaa, hora] = barra;
    return { dia: `${aaaa}-${mm}-${dd}`, hora: completar(hora) };
  }

  // "01 out. 2026, 17:59:59" — Itaú.
  // Também "5/dezembro/2026 às 16:58:55" — Mercado Pago — e
  // "10 Dez, 2026 • 12:31:38" — InfinitePay, com vírgula depois do mês e
  // ponto no meio antes da hora.
  const extenso = texto.match(
    /(\d{1,2})\s*(?:de\s*|\/\s*)?([a-zç]{3,})\.?,?\s*(?:de\s*|\/\s*)?(\d{4})(?:[\s,•·|\-–—]*(?:às|as)?\s*(\d{2}:\d{2}(?::\d{2})?))?/i,
  );
  if (extenso) {
    const [, dd, mes, aaaa, hora] = extenso;
    const i = MESES.indexOf(mes.slice(0, 3).toLowerCase());
    if (i >= 0) return montar(aaaa, i + 1, dd, hora);
  }

  /*
   * "segunda-feira, 16 de nov. 15:20" — print do app do banco, sem ano.
   *
   * O ano não está no documento porque, para quem olha o celular, ele é
   * óbvio. Aqui o óbvio vem do dia que está sendo conferido; sem ele, o
   * comprovante era descartado e o pedido virava cobrança indevida.
   */
  const semAno = texto.match(
    /(\d{1,2})\s*de\s*([a-zç]{3,})\.?[,\s]*(?:às|as)?\s*(\d{2}:\d{2}(?::\d{2})?)/i,
  );
  if (semAno && referencia) {
    const [, dd, mes, hora] = semAno;
    const i = MESES.indexOf(mes.slice(0, 3).toLowerCase());
    if (i >= 0) {
      const ano = Number(referencia.slice(0, 4));
      const tentativa = montar(String(ano), i + 1, dd, hora)!;
      /*
       * Comprovante de dezembro lido em janeiro cairia no ano errado. Se a
       * data adivinhada ficou bem à frente da referência, é do ano anterior.
       */
      return tentativa.dia > diasAdiante(referencia, 45)
        ? montar(String(ano - 1), i + 1, dd, hora)
        : tentativa;
    }
  }

  return null;
}

function montar(
  aaaa: string,
  mes: number,
  dd: string,
  hora?: string,
): { dia: string; hora: string } {
  return {
    dia: `${aaaa}-${String(mes).padStart(2, "0")}-${dd.padStart(2, "0")}`,
    hora: completar(hora),
  };
}

function diasAdiante(dia: string, n: number): string {
  const d = new Date(`${dia}T12:00:00-03:00`);
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}

const completar = (hora?: string) =>
  !hora ? "00:00:00" : hora.length === 5 ? `${hora}:00` : hora;

/** "1.289,09" -> 1289.09 */
function numeroBr(txt: string): number {
  return Number(txt.replace(/\./g, "").replace(",", "."));
}

/**
 * De onde é a conta que recebeu.
 *
 * O nome do banco no comprovante é o do **destino**, e é isso que distingue os
 * dois Pix do #140825: um foi para "MERCADO PAGO IP LTDA." e o outro para
 * "PAGSEGURO INTERNET IP S.A.". O primeiro é gateway e se confere na API do
 * Mercado Pago; o segundo caiu na conta da empresa e se confere no extrato.
 */
const BANCOS: Array<[RegExp, Trilho, string]> = [
  [/MERCADO\s*PAGO/, "mercadopago", "Mercado Pago"],
  [/PAGSEGURO|PAGBANK/, "pagbank", "PagBank"],
  [/PAGAR\.?\s?ME/, "pagarme", "Pagar.me"],
];

/** O banco que aparece primeiro no trecho. */
function primeiroBanco(t: string): { trilho: Trilho; instituicao: string; i: number } | null {
  let melhor: { trilho: Trilho; instituicao: string; i: number } | null = null;
  for (const [re, trilho, instituicao] of BANCOS) {
    const m = re.exec(t);
    if (m && (!melhor || m.index < melhor.i)) melhor = { trilho, instituicao, i: m.index };
  }
  return melhor;
}

/** Como a L&F aparece como recebedora: "L&f Fashion", "Lf Fashion", "L & F FASHION LTDA". */
const NOME_DA_LOJA = /L\s*&?\s*F\s+FASHION|L\s*&\s*F\b/g;

function trilhoDe(texto: string): { trilho: Trilho; instituicao: string; alternativa?: Trilho } {
  const t = texto.toUpperCase();

  /*
   * Destino é o banco que vem logo depois do nome da loja — não o primeiro
   * banco do documento. O comprovante do Mercado Pago do #151231 começa com
   * "mercado pago" no cabeçalho e na origem (de onde a cliente pagou), e só
   * depois diz "Lf Fashion — PAGSEGURO INTERNET". Lido pelo primeiro nome, ia
   * procurar no Mercado Pago um Pix que estava na conta do PagBank.
   */
  const presentes = BANCOS.filter(([re]) => re.test(t)).map(([, trilho]) => trilho);
  for (const m of t.matchAll(NOME_DA_LOJA)) {
    const b = primeiroBanco(t.slice(m.index ?? 0, (m.index ?? 0) + 220));
    if (b) {
      const alternativa = presentes.find((x) => x !== b.trilho);
      return { trilho: b.trilho, instituicao: b.instituicao, ...(alternativa ? { alternativa } : {}) };
    }
  }

  const b = primeiroBanco(t);
  if (b) {
    const alternativa = presentes.find((x) => x !== b.trilho);
    return { trilho: b.trilho, instituicao: b.instituicao, ...(alternativa ? { alternativa } : {}) };
  }
  // `pl_`, `ch_` e `or_` são os prefixos de link, cobrança e pedido na
  // Pagar.me. Onde eles aparecem, o adquirente está dito sem ser nomeado.
  if (/\b(?:PL|CH|OR)_[A-Z0-9]{10,}\b/.test(t)) {
    return { trilho: "pagarme", instituicao: "Pagar.me" };
  }

  /*
   * Recibo de link de pagamento não nomeia o adquirente em lugar nenhum — o
   * do #140812 só diz "Link de Pagamento" e "Vendido por: L F FASHION". O que
   * ele tem é o código da transação, que é prova melhor que qualquer nome:
   * procura-se esse código nos adquirentes, sem depender de valor.
   */
  if (/LINK DE PAGAMENTO|C[ÓO]DIGO DA TRANSA[ÇC][ÃA]O/.test(t)) {
    return { trilho: "link", instituicao: "link de pagamento" };
  }

  return { trilho: "desconhecido", instituicao: "" };
}

/**
 * Extrai o que importa de um comprovante.
 *
 * Dois formatos reais, e um padrão para cada: o comprovante de Pix do banco
 * ("R$ 425,74 … 22/09/2026 às 13:49:27") e o recibo de link de pagamento
 * ("Valor do pagamento R$ 1.289,09 … Data do pagamento: 25/09/2026 às
 * 22:07:11 … Código da transação: <uuid>"). Documento que não caia em nenhum
 * dos dois devolve `null` — comprovante ilegível não deve virar casamento
 * inventado.
 */
export function lerComprovante(
  arquivo: string,
  texto: string,
  referencia?: string,
): Comprovante | null {
  texto = semSobrescrito(texto);
  const valores = [...texto.matchAll(/R\$\s*([\d.]+,\d{2})/g)].map((m) => numeroBr(m[1]));
  const data = dataDe(texto, referencia);
  if (!valores.length || !data) return null;

  const { dia, hora } = data;
  /*
   * O identificador do pagamento, onde quer que ele esteja.
   *
   * A Pagar.me escreve "Código da cobrança pl_…" e ainda batiza o arquivo com
   * o id da cobrança (`ch_dRyjzYpHL5hNOrbM_authorization_1.pdf`). Qualquer um
   * dos dois é prova direta, bem melhor que coincidência de valor.
   */
  const codigo =
    texto.match(/C[óo]digo da (?:transa[çc][ãa]o|cobran[çc]a):?\s*([A-Za-z0-9_-]{8,})/)?.[1] ??
    texto.match(/\b((?:pl_|ch_|or_)[A-Za-z0-9]{10,})\b/)?.[1] ??
    arquivo.match(/^((?:ch|pl|or)_[A-Za-z0-9]{10,})/)?.[1] ??
    null;

  return {
    arquivo,
    // O maior valor do documento é o do pagamento: recibo de link repete o
    // valor no total e nos itens, e taxa nunca é o maior número da página.
    valor: Math.max(...valores),
    quando: `${dia} ${hora}`,
    dia,
    codigo,
    ...trilhoDe(texto),
  };
}

const SOBRESCRITO = "⁰¹²³⁴⁵⁶⁷⁸⁹";

/**
 * "R$ 470²³" → "R$ 470,23". O Mercado Pago escreve os centavos em
 * sobrescrito, e a transcrição preserva — sem isto o valor não era lido e o
 * comprovante inteiro virava ilegível.
 */
function semSobrescrito(texto: string): string {
  return texto.replace(
    /(\d)\s?([⁰¹²³⁴⁵⁶⁷⁸⁹]{2})(?![⁰¹²³⁴⁵⁶⁷⁸⁹])/g,
    (_, d: string, c: string) => `${d},${[...c].map((x) => SOBRESCRITO.indexOf(x)).join("")}`,
  );
}

const TIPO_DE_IMAGEM: Record<string, "image/jpeg" | "image/png" | "image/webp" | "image/gif"> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};

/**
 * Baixa e lê um anexo, seja PDF ou print do app do banco.
 *
 * Arquivo que não abre não derruba a conferência: devolve `null` e o pedido
 * segue como se não houvesse comprovante. Falha de leitura virando casamento
 * seria pior que não ler.
 */
export async function lerAnexo(
  arquivo: string,
  url: string,
  referencia?: string,
): Promise<Comprovante | null> {
  const extensao = arquivo.split(".").pop()?.toLowerCase() ?? "";
  const imagem = TIPO_DE_IMAGEM[extensao];
  if (extensao !== "pdf" && !imagem) return null;

  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!r.ok) return null;
    return await lerArquivo(arquivo, Buffer.from(await r.arrayBuffer()), referencia);
  } catch {
    return null;
  }
}

/**
 * Lê um comprovante que já está em mãos — o que chega pelo WhatsApp não tem
 * URL, vem em bytes da Evolution. O tipo sai da extensão do nome.
 */
export async function lerArquivo(
  arquivo: string,
  bytes: Buffer,
  referencia?: string,
): Promise<Comprovante | null> {
  const extensao = arquivo.split(".").pop()?.toLowerCase() ?? "";
  const imagem = TIPO_DE_IMAGEM[extensao];
  if (extensao !== "pdf" && !imagem) return null;

  try {
    /*
     * PDF primeiro pelo texto, que é de graça; se não sair texto nenhum, o
     * PDF é uma foto embrulhada e vai para o modelo. Menos de 20 caracteres é
     * o mesmo que vazio: sobra de cabeçalho, não comprovante.
     */
    let texto = imagem ? await transcreverImagem(bytes, imagem) : await textoDePdf(bytes);
    if (!imagem && texto.replace(/\s+/g, "").length < 20) {
      texto = await transcreverPdf(bytes);
    }
    return lerComprovante(arquivo, texto, referencia);
  } catch {
    return null;
  }
}
