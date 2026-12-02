/**
 * O extrato das contas, via Open Finance.
 *
 * Existe por causa de uma fatia que nenhum gateway enxerga: o Pix que a cliente
 * manda direto para a conta da L&F. Até aqui esse dinheiro só existia porque
 * alguém marcou o pedido como pago na Shopify — sem contrapartida em lugar
 * nenhum. Com o extrato, ele passa a ser conferível como qualquer venda de
 * cartão.
 *
 * O acesso é de leitura e vem do MCP.AI, que guarda o consentimento do Open
 * Finance. Uma chave, um POST por consulta. Se a chave não estiver configurada,
 * tudo aqui devolve vazio e o bloco simplesmente não aparece no boletim.
 */
import { config } from "../config.js";

const BASE = "https://api.mcp.ai/api/openfinance";

export function temOpenFinance(): boolean {
  return Boolean(config().MCP_AI_KEY);
}

/**
 * Uma chamada, com paciência.
 *
 * O caminho até o banco passa por proxy e por provedor de Open Finance, e os
 * dois devolvem 502 com página HTML de vez em quando — vimos isso no meio de um
 * teste, não em laboratório. Três tentativas com respiro crescente cobrem o
 * soluço; o que passar disso é falha de verdade e sobe como erro.
 */
async function chamar<T>(rota: string, corpo: unknown): Promise<T> {
  let ultimo: unknown;
  for (let tentativa = 1; tentativa <= 3; tentativa++) {
    try {
      return await tentar<T>(rota, corpo);
    } catch (e) {
      ultimo = e;
      const msg = e instanceof Error ? e.message : String(e);
      /*
       * Erro de credencial ou de rota não melhora esperando — mas 429 sim:
       * é limite de chamadas, e é exatamente o que acontece quando duas
       * conferências rodam perto uma da outra. Tratá-lo como erro final
       * apagava o extrato de um dia inteiro por causa de pressa.
       */
      if (/\b429\b/.test(msg)) {
        await new Promise((ok) => setTimeout(ok, 5000 * tentativa));
        continue;
      }
      if (/40[0-4]/.test(msg)) throw e;
      if (tentativa < 3) await new Promise((ok) => setTimeout(ok, 2000 * tentativa));
    }
  }
  throw ultimo;
}

async function tentar<T>(rota: string, corpo: unknown): Promise<T> {
  const r = await fetch(`${BASE}/${rota}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config().MCP_AI_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(corpo),
    signal: AbortSignal.timeout(60_000),
  });

  // A resposta nem sempre é JSON: proxy no meio do caminho devolve HTML de erro,
  // e `r.json()` estourava com "Unexpected token <", que não diz nada a ninguém.
  const bruto = await r.text();
  let j: { ok?: boolean; result?: T; error?: { message?: string } };
  try {
    j = JSON.parse(bruto);
  } catch {
    throw new Error(
      `Open Finance ${r.status} em ${rota}: resposta não-JSON — ${bruto.slice(0, 120).replace(/\s+/g, " ")}`,
    );
  }
  if (!r.ok || j.error) {
    throw new Error(`Open Finance ${r.status} em ${rota}: ${j.error?.message ?? "falhou"}`);
  }
  return j.result as T;
}

export interface ContaBancaria {
  id: string;
  banco: string;
  tipo: string;
  numero: string;
  saldo: number;
}

export async function contas(): Promise<ContaBancaria[]> {
  const r = await chamar<{ results: Array<Record<string, unknown>> }>("accounts/list", {});
  return (r.results ?? []).map((a) => ({
    id: String(a.account_id ?? a.id ?? ""),
    banco: String(a.bank ?? ""),
    tipo: `${a.type ?? ""} ${a.subtype ?? ""}`.trim(),
    numero: String(a.number ?? ""),
    saldo: Number(a.balance ?? 0),
  }));
}

/**
 * A conta corrente que recebe as vendas.
 *
 * Por padrão a do PagBank, que é onde cai o Pix da loja. `OPENFINANCE_CONTA`
 * troca por qualquer outra sem mexer em código — o id vem de `contas()`.
 */
async function contaDasVendas(): Promise<ContaBancaria | null> {
  const escolhida = config().OPENFINANCE_CONTA;
  const todas = await contas();
  if (escolhida) return todas.find((c) => c.id === escolhida) ?? null;
  return (
    todas.find((c) => /pagbank/i.test(c.banco) && c.tipo.startsWith("BANK")) ??
    todas.find((c) => c.tipo.startsWith("BANK")) ??
    null
  );
}

export interface EntradaPix {
  id: string;
  /** Data e hora em São Paulo. */
  quando: string;
  dia: string;
  valor: number;
  /** Quem mandou, como o banco descreve. */
  quem: string;
}

/**
 * As entradas por Pix da conta de vendas, no intervalo.
 *
 * Só crédito e só Pix: boleto, TED e tarifa ficam de fora. O intervalo é
 * pedido com folga de um dia para cada lado porque o Pix da cliente e o
 * registro do pedido nem sempre caem no mesmo dia — na prática já vimos Pix
 * chegando na véspera do pedido ser lançado.
 */
export async function entradasPix(de: string, ate: string): Promise<EntradaPix[]> {
  const conta = await contaDasVendas();
  if (!conta) return [];

  /*
   * Lista vazia merece uma segunda chance.
   *
   * Rodando três conferências seguidas, uma delas voltou com zero lançamento
   * num dia que tinha nove — e zero, aqui, não é "não houve Pix": é o bloco
   * inteiro acusando falta de contrapartida em pagamento que existe. Duas
   * tentativas com respiro no meio resolveram; o que sobrar de vazio é tratado
   * como extrato indisponível por quem chama, não como ausência de dinheiro.
   */
  /*
   * 200 por página, não 500 — e isso foi a causa de metade dos "extrato não
   * veio".
   *
   * Pedindo 500 o provedor simplesmente não responde: estoura o teto de 60s
   * da chamada e sobe como erro, que o bloco do Pix lê como extrato
   * indisponível. Medido na mesma janela de 15 a 17/11, que tem 48
   * lançamentos: com 500 dá timeout; com 200 responde em 4,7s, com 100 em
   * 2,8s. Não era o banco fora do ar, era o tamanho do pedido.
   */
  const POR_PAGINA = 200;
  const linhas: Array<Record<string, unknown>> = [];

  for (let pagina = 1; pagina <= 50; pagina++) {
    const r = await chamar<{ results?: Array<Record<string, unknown>>; total?: number }>(
      "transactions/list",
      { account_id: conta.id, from: de, to: ate, page: pagina, page_size: POR_PAGINA },
    );
    const lote = r.results ?? [];
    linhas.push(...lote);
    if (lote.length < POR_PAGINA) break;
    if (typeof r.total === "number" && linhas.length >= r.total) break;
  }

  return linhas
    .filter((t) => String(t.operationType ?? "") === "PIX" && Number(t.amount) > 0)
    .map((t) => {
      /*
       * A data vai como o banco manda, sem converter fuso. Converter de UTC
       * jogava o Pix da madrugada para o dia anterior e mostrava horário três
       * horas antes do que aparece no app do banco — e é pelo app que alguém
       * vai conferir. A janela de três dias absorve a diferença de fuso.
       */
      const quando = String(t.date).replace("T", " ").slice(0, 19);
      return {
        id: String(t.id ?? ""),
        quando,
        dia: quando.slice(0, 10),
        valor: Number(t.amount),
        quem: String(t.description ?? "").trim(),
      };
    });
}

export interface ConexaoBancaria {
  banco: string;
  /** `UPDATED` é o único estado em que os dados são de confiança. */
  status: string;
  /** `SUCCESS`, ou o motivo pelo qual a última visita ao banco falhou. */
  execucao: string;
  /** Quando o provedor visitou o banco pela última vez (ISO, UTC). */
  coletadoEm: string | null;
  /** Só preenchido quando a conexão precisa de nova autenticação. */
  reconectar: string | null;
}

/**
 * Quando o provedor esteve no banco pela última vez.
 *
 * Isto não se deduz dos lançamentos. Um extrato sem nenhum Pix hoje pode ser
 * um domingo sem venda ou uma conexão que caiu na sexta — e as duas coisas
 * exigem respostas opostas do financeiro. Só o provedor sabe qual é, e diz
 * aqui, em `lastUpdatedAt` e `executionStatus`.
 */
export async function estadoDasConexoes(): Promise<ConexaoBancaria[]> {
  const r = await chamar<{
    items?: {
      status?: string;
      executionStatus?: string;
      lastUpdatedAt?: string;
      updatedAt?: string;
      connector?: { name?: string };
      reconnect_url?: string;
    }[];
  }>("connections/status", {});

  return (r.items ?? []).map((i) => ({
    banco: i.connector?.name ?? "conta",
    status: String(i.status ?? "?"),
    execucao: String(i.executionStatus ?? "?"),
    coletadoEm: i.lastUpdatedAt ?? i.updatedAt ?? null,
    reconectar:
      String(i.status ?? "") === "UPDATED" ? null : (i.reconnect_url ?? null),
  }));
}

/**
 * Pede ao provedor que atualize as conexões agora.
 *
 * Não roda no boletim de propósito: a sincronização é cara, pode pedir nova
 * autenticação em banco com MFA e não é instantânea. Serve para quando o
 * extrato estiver visivelmente atrasado — ver o CLI `extrato`.
 */
export async function sincronizar(bancos?: string[]): Promise<number> {
  const r = await chamar<{
    results?: Array<{ synced?: boolean }>;
    errors?: Array<{ id?: string; message?: string }>;
  }>("connections/sync", bancos ? { items: bancos } : {});
  /*
   * Erro aqui vem dentro de uma resposta 200, em `errors`. Até 02/12 isso era
   * ignorado e a sincronização era registrada como feita em 12s — quando na
   * verdade o provedor tinha recusado (409: no máximo uma atualização por hora
   * por conexão). Recusa agora sobe como erro.
   */
  for (const e of r.errors ?? []) {
    console.error(`[openfinance] ${e.id ?? "conexão"} não sincronizou: ${(e.message ?? "").slice(0, 200)}`);
  }
  const feitas = (r.results ?? []).filter((x) => x.synced !== false).length;
  if (!feitas && r.errors?.length) {
    throw new Error(`nenhuma conexão sincronizou: ${(r.errors[0]?.message ?? "").slice(0, 160)}`);
  }
  return feitas;
}

/**
 * O provedor (Pluggy) aceita no máximo uma atualização pedida por hora em cada
 * conexão. Pedir antes disso volta 409 e não atualiza nada.
 */
export const INTERVALO_MINIMO_SINC_MS = 60 * 60_000;

/**
 * Atualiza a conta de vendas se o provedor já deixar; se não, diz quando deixa.
 *
 * É o que dá ritmo à conferência do grupo: o Pix só aparece depois de uma
 * visita ao banco, e visita só pode haver uma por hora.
 */
export async function sincronizarContaDeVendas(): Promise<{
  feito: boolean;
  coletadoEm: string | null;
  liberaEm: string | null;
}> {
  const conexao = (await estadoDasConexoes()).find((c) => /pagbank/i.test(c.banco));
  if (!conexao) return { feito: false, coletadoEm: null, liberaEm: null };

  const ultima = conexao.coletadoEm ? new Date(conexao.coletadoEm).getTime() : 0;
  const libera = ultima + INTERVALO_MINIMO_SINC_MS + 30_000;
  if (conexao.status === "UPDATING" || Date.now() < libera) {
    return {
      feito: false,
      coletadoEm: conexao.coletadoEm,
      liberaEm: new Date(Math.max(libera, Date.now())).toISOString(),
    };
  }
  try {
    await sincronizar([conexao.banco]);
    const depois = (await estadoDasConexoes()).find((c) => c.banco === conexao.banco);
    return { feito: true, coletadoEm: depois?.coletadoEm ?? null, liberaEm: null };
  } catch (e) {
    console.error("[openfinance] sincronização da conta de vendas falhou:", e);
    return { feito: false, coletadoEm: conexao.coletadoEm, liberaEm: null };
  }
}

/**
 * Pede a atualização antes de ler, sem deixar o boletim refém dela.
 *
 * O Open Finance não é tempo real: o provedor visita o banco algumas vezes por
 * dia e guarda o resultado. Às 8h da manhã, o extrato de ontem costuma estar
 * parado na última visita — foi o que aconteceu no dia 23, com um único Pix
 * registrado contra oito ou nove dos dias anteriores.
 *
 * Então o boletim pede a visita e espera um pouco. Se vier a tempo, a
 * conferência do Pix sai completa; se não vier, segue com o que havia e o
 * relatório diz até quando o banco publicou. O que não pode é a montagem
 * inteira ficar pendurada esperando banco.
 */
export async function sincronizarComTeto(
  ms = config().OPENFINANCE_TETO_SINC_MS,
): Promise<boolean> {
  const t0 = Date.now();
  try {
    await Promise.race([
      sincronizar(),
      new Promise((_, falhar) => setTimeout(() => falhar(new Error("teto")), ms)),
    ]);
    console.error(`[openfinance] sincronizado em ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return true;
  } catch (e) {
    const motivo = e instanceof Error ? e.message : String(e);
    console.error(
      `[openfinance] sincronização não concluiu em ${((Date.now() - t0) / 1000).toFixed(1)}s ` +
        `(${motivo.slice(0, 80)}) — seguindo com o que o provedor já tem`,
    );
    return false;
  }
}
