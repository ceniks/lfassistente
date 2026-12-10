/**
 * A cobrança diária no grupo do atendimento.
 *
 * O que entra: pedido pago sem contrapartida nenhuma, e pedido pago em parte.
 * Os dois têm dono e ação clara — anexar comprovante, cobrar o resto, ou
 * desfazer a marcação de pago. O que fica de fora é de propósito: estorno sem
 * reversa e reversa sem estorno são conversa de financeiro, não de
 * atendimento, e misturar os dois públicos é o começo do ruído.
 *
 * Uma trava importante: a cobrança só sai de uma conferência **completa**. Se
 * o extrato não veio inteiro, metade das pendências pode ser falsa, e acusar
 * o atendimento de um buraco que é do banco gasta a credibilidade que faz a
 * mensagem ser lida. Em dia assim o boletim sai e a cobrança não.
 */
import { config } from "../config.js";
import { enviarTexto } from "../whatsapp/evolution.js";
import type { DadosRelatorio } from "../relatorio/dados.js";
import { montarCobranca } from "./mensagem.js";
import { conciliar, emAberto, marcarCobradas, type Pendencia } from "./pendencias.js";
import { adiar, lerAdiada, limparAdiada, MAX_TENTATIVAS } from "./adiada.js";
import { responsaveisDePedidos } from "../data/shopify.js";
import { conferirDescontos, type DescontosDoDia } from "./descontos.js";

export interface UltimaCobranca {
  dia: string;
  em: string;
  enviada: boolean;
  abertas: number;
  resolvidas: number;
  motivo?: string;
}

/**
 * O resultado da última cobrança, em memória.
 *
 * Existe porque "nenhuma mensagem chegou no grupo" tem três causas que de
 * fora parecem a mesma: não havia o que cobrar, a conferência veio
 * incompleta, ou o envio falhou. Sem isto, responder "está correto?" exige
 * refazer a conferência de cada dia à mão — foi o que custou esta resposta
 * uma vez.
 */
let ultima: UltimaCobranca | null = null;

export function ultimaCobranca(): UltimaCobranca | null {
  return ultima;
}

/** Depois disto, Pix que não apareceu no extrato é cobrado. */
export const HORA_LIMITE_PIX = 17;

export function horaEmSaoPaulo(agora = new Date()): number {
  return Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "America/Sao_Paulo",
      hour: "2-digit",
      hour12: false,
    }).format(agora),
  );
}

/** Pedidos que a atendente declarou como pagos por Pix. */
export function pixDeclarados(d: ConferenciaParaCobranca): Set<string> {
  return new Set(
    (d.manual?.vendas ?? [])
      .filter((v) => v.situacao === "pix-direto" || /pix/i.test(v.metodo))
      .map((v) => v.pedido),
  );
}

export function temGrupoDeAtendimento(): boolean {
  return Boolean(config().GRUPO_ATENDIMENTO);
}

type Nova = Omit<Pendencia, "desde" | "cobradaEm">;

/**
 * O que a cobrança lê do relatório — e só isso.
 *
 * Declarado à parte para que o reteste de hora em hora possa montar esses
 * quatro blocos sozinho, sem o boletim inteiro atrás.
 */
export type ConferenciaParaCobranca = Pick<
  DadosRelatorio,
  "contrapartida" | "manual" | "pix" | "comprovantes"
> &
  Partial<Pick<DadosRelatorio, "descontosPersonalizados">>;

/** O que a conferência de hoje considera em aberto, já no formato do livro. */
export function pendenciasDoDia(d: ConferenciaParaCobranca): Nova[] {
  const fora: Nova[] = [];

  for (const x of d.contrapartida.divergencias) {
    fora.push({
      pedido: x.pedido,
      tipo: "sem-contrapartida",
      valor: x.valor,
      motivo: x.motivo,
    });
  }

  /*
   * Parciais vêm do bloco de pagos à mão, e só os que ainda devem algo. O
   * frete que ficou fora do link é a causa mais comum — a nota do próprio
   * pedido já diz isso, e repetir aqui poupa a ida ao boletim.
   *
   * Mas "parcial" é o veredito da Pagar.me **antes** do extrato e dos
   * comprovantes. O #146356 de 18/11 é o caso: R$ 1.250 no link e R$ 210,25
   * por Pix, declarado "pagar.me + pix". A busca por cobrança achou só os
   * R$ 1.250 e o marcou parcial; o extrato achou o Pix e o comprovante
   * fechou o pedido. Cobrar por essa sobra seria acusar alguém de um buraco
   * que a própria conferência já tinha tapado duas etapas depois.
   */
  const cobertos = new Set<string>([
    ...(d.pix?.casados ?? []).map((l) => l.pedido),
    ...(d.comprovantes?.pedidos ?? []).filter((p) => p.fecha).map((p) => p.pedido),
  ]);

  const jaListados = new Set(fora.map((x) => x.pedido));
  for (const v of d.manual?.vendas ?? []) {
    if (v.situacao !== "parcial" || v.semRastro <= 0.01) continue;
    if (jaListados.has(v.pedido) || cobertos.has(v.pedido)) continue;
    fora.push({
      pedido: v.pedido,
      tipo: "parcial",
      valor: v.semRastro,
      motivo: v.nota ?? `pago em parte: falta este valor de ${v.metodo}`,
    });
  }

  return fora;
}

/**
 * Junta à cobrança de pagamento a de desconto personalizado sem motivo.
 *
 * E tira da cobrança de pagamento o pedido com as peças 100% de desconto: o
 * que ficou "pago à mão" nele é o frete do reenvio ou do brinde, que ninguém
 * pagou e ninguém devia pagar. A pergunta certa ali não é "cadê o
 * comprovante", é "por que esse reenvio" — e essa é a do desconto. Era por
 * isso que #149826, #150545 e #152027 voltavam todo dia cobrando R$ 14 a
 * R$ 65 de comprovante que não existe.
 */
export function comDescontos(pagamentos: Nova[], desc: DescontosDoDia | null): Nova[] {
  if (!desc) return pagamentos;
  const fora = pagamentos.filter((p) => !desc.cemPorCento.has(p.pedido));
  const ja = new Set(fora.map((p) => p.pedido));
  for (const d of desc.semMotivo) {
    if (ja.has(d.pedido)) continue;
    // A observação costuma repetir o título com mais detalhe; uma das duas basta.
    const texto = (d.observacao || d.titulos[0] || "").replace(/\s+/g, " ").slice(0, 80);
    fora.push({
      pedido: d.pedido,
      tipo: "desconto",
      valor: d.valor,
      motivo: `desconto personalizado${texto ? ` “${texto}”` : ""} — ${d.nota ?? "qual o motivo?"}`,
    });
  }
  return fora;
}

/**
 * Concilia, cobra e devolve o que foi feito — para o log e para o `/diag`.
 * Nunca lança: cobrança é acessório do boletim, não pode derrubá-lo.
 */
export async function cobrarNoGrupo(
  dia: string,
  d: ConferenciaParaCobranca,
): Promise<{ enviada: boolean; abertas: number; resolvidas: number; motivo?: string }> {
  const anotar = (r: { enviada: boolean; abertas: number; resolvidas: number; motivo?: string }) => {
    ultima = { dia, em: new Date().toISOString(), ...r };
    return r;
  };

  const grupo = config().GRUPO_ATENDIMENTO;
  if (!grupo) return anotar({ enviada: false, abertas: 0, resolvidas: 0, motivo: "sem grupo configurado" });

  if (d.contrapartida.extratoIncompleto) {
    adiar(dia, "conferência incompleta");
    return anotar({
      enviada: false,
      abertas: 0,
      resolvidas: 0,
      motivo: "conferência incompleta nesta leitura — cobrança adiada",
    });
  }

  /*
   * Marco zero: o que é de antes não se cobra.
   *
   * A conferência é por dia e só enxerga os pedidos daquele dia, então o
   * passado não entra sozinho. Esta trava existe para o caso de alguém rodar
   * o boletim de um dia antigo à mão — aí a cobrança sairia com pedidos que
   * já foram resolvidos por fora, cobrando gente por coisa velha.
   */
  const desde = config().COBRANCA_DESDE;
  if (desde && dia < desde) {
    return anotar({ enviada: false, abertas: 0, resolvidas: 0, motivo: `dia anterior ao marco (${desde})` });
  }

  try {
    // O boletim já conferiu os descontos do dia: reaproveita em vez de
    // consultar Shopify e WMS de novo.
    const pendentes = comDescontos(
      pendenciasDoDia(d),
      d.descontosPersonalizados ??
        (await conferirDescontos(dia).catch((e) => {
          console.error("[cobranca] descontos do dia falharam:", e);
          return null;
        })),
    );
    const pix = pixDeclarados(d);

    /*
     * As pendências dos dias anteriores são conferidas de novo.
     *
     * A conferência de cada dia só enxerga os pedidos daquele dia. Até aqui o
     * livro tratava "não apareceu na conferência de hoje" como resolvido —
     * e pendência de ontem nunca aparece na conferência de hoje. Resultado:
     * todo pedido era cobrado uma vez e no dia seguinte saía como
     * "✅ Resolvido" no grupo, pago ou não. Agora cada dia com pendência em
     * aberto tem a sua conferência refeita, e só sai do livro o que de fato
     * passou a ter contrapartida.
     */
    const abertos = emAberto().filter((p) => p.desde !== dia);
    const diasAntigos = [...new Set(abertos.map((p) => p.desde))];
    const { conferenciaParaCobranca } = await import("./conferencia.js");

    for (const antigo of diasAntigos) {
      const desseDia = abertos.filter((p) => p.desde === antigo);
      const dd = await conferenciaParaCobranca(antigo).catch(() => null);

      if (!dd || dd.contrapartida.extratoIncompleto) {
        // Sem como conferir de novo: continua em aberto como estava. Dar
        // por resolvido por falta de leitura é o erro que isto corrige.
        pendentes.push(...desseDia.map(({ desde: _d, cobradaEm: _c, ...resto }) => resto));
        continue;
      }

      const aindaAbertos = new Set(desseDia.map((p) => p.pedido));
      const desc = await conferirDescontos(antigo).catch(() => null);
      // Desconto sem motivo entra mesmo sem estar no livro: o dia já foi
      // cobrado antes de a regra do desconto existir (08/12).
      const refeitas = comDescontos(pendenciasDoDia(dd), desc).filter(
        (p) => aindaAbertos.has(p.pedido) || p.tipo === "desconto",
      );
      pendentes.push(...refeitas);
      // Sem conseguir ler os descontos, o que era de desconto continua aberto.
      if (!desc) {
        const ja = new Set(refeitas.map((p) => p.pedido));
        pendentes.push(
          ...desseDia
            .filter((p) => p.tipo === "desconto" && !ja.has(p.pedido))
            .map(({ desde: _d, cobradaEm: _c, ...resto }) => resto),
        );
      }
      for (const pedido of pixDeclarados(dd)) pix.add(pedido);
    }

    /*
     * Pix declarado espera o extrato até o fim da tarde.
     *
     * O Open Finance publica o Pix com atraso de horas. O #149913 (R$ 405,74)
     * entrou às 12:29 de 01/12 e só apareceu no extrato à tarde de 02/12; a
     * cobrança das 10h o acusou de não ter rastro com o comprovante anexado e
     * o dinheiro na conta. O #149877 foi igual. Ausência num extrato atrasado
     * não é prova de ausência: enquanto houver Pix declarado sem casar, a
     * cobrança é adiada e refeita de hora em hora — e só sai depois das 17h
     * com o que continuar sem contrapartida.
     */
    const aguardandoPix = pendentes.filter((p) => pix.has(p.pedido));
    if (aguardandoPix.length && horaEmSaoPaulo() < HORA_LIMITE_PIX) {
      adiar(dia, `aguardando o extrato confirmar ${aguardandoPix.length} Pix declarado(s)`);
      return anotar({
        enviada: false,
        abertas: 0,
        resolvidas: 0,
        motivo: `${aguardandoPix.length} Pix declarado(s) ainda não apareceram no extrato — nova tentativa em 1h`,
      });
    }

    // Uma consulta só, e apenas para quem vai ser cobrado.
    const responsaveis = await responsaveisDePedidos(pendentes.map((p) => p.pedido)).catch(
      () => new Map<string, string>(),
    );
    for (const p of pendentes) {
      const quem = responsaveis.get(p.pedido);
      if (quem) p.responsavel = quem;
    }

    const m = conciliar(dia, pendentes);
    const texto = montarCobranca(dia, m);
    const abertas = m.novas.length + m.antigas.length;

    if (!texto) {
      limparAdiada();
      return anotar({ enviada: false, abertas: 0, resolvidas: 0, motivo: "nada a cobrar" });
    }

    /*
     * Ensaio: monta tudo, mostra no log e não manda. Existe para conferir uma
     * mudança na regra contra os dados reais antes de ela falar no grupo —
     * mensagem errada no grupo do atendimento não tem como ser desfeita.
     */
    if (process.env.COBRANCA_ENSAIO) {
      console.log(`[cobranca] ENSAIO — não enviado:\n${texto}`);
      return anotar({ enviada: false, abertas, resolvidas: m.resolvidas.length, motivo: "ensaio" });
    }

    await enviarTexto(grupo, texto);
    marcarCobradas(dia, [...m.novas, ...m.antigas].map((p) => p.pedido));
    limparAdiada();
    return anotar({ enviada: true, abertas, resolvidas: m.resolvidas.length });
  } catch (e) {
    const motivo = e instanceof Error ? e.message : String(e);
    console.error("[cobranca] falhou:", motivo);
    // Envio que estourou também fica para depois: "não consegui mandar" e
    // "não havia o que mandar" produzem o mesmo silêncio no grupo, e só um
    // dos dois merece uma segunda tentativa.
    adiar(dia, motivo);
    return anotar({ enviada: false, abertas: 0, resolvidas: 0, motivo });
  }
}

/**
 * O reteste de hora em hora.
 *
 * Só age quando há dia adiado, e para sozinho de três maneiras: o extrato
 * responde e a cobrança sai; o dia vira e o boletim das 8h assume; ou as
 * tentativas se esgotam, e aí o problema é do provedor, não de insistência.
 *
 * Devolve o que fez, para o log e para o `/diag`.
 */
export async function retomarCobrancaAdiada(
  diaCorrente: string,
): Promise<{ tentou: boolean; dia?: string; motivo?: string }> {
  const a = lerAdiada();
  if (!a) return { tentou: false };

  /*
   * `diaCorrente` é o dia que o boletim de hoje cobre — ontem, portanto. Se o
   * adiado não é mais esse, o ciclo virou: o boletim da manhã seguinte já
   * conferiu um dia novo, e insistir no velho só geraria cobrança atrasada
   * sobre pedido que o atendimento já nem lembra.
   */
  if (a.dia !== diaCorrente) {
    limparAdiada();
    return { tentou: false, dia: a.dia, motivo: "dia já passou, descartado" };
  }

  if (a.tentativas >= MAX_TENTATIVAS) {
    return { tentou: false, dia: a.dia, motivo: `desistiu após ${a.tentativas} tentativas` };
  }

  const { conferenciaParaCobranca } = await import("./conferencia.js");
  const d = await conferenciaParaCobranca(a.dia).catch((e) => {
    console.error("[cobranca] reteste falhou ao conferir:", e instanceof Error ? e.message : e);
    return null;
  });
  if (!d) {
    adiar(a.dia, "conferência falhou no reteste");
    return { tentou: true, dia: a.dia, motivo: "conferência falhou" };
  }

  const r = await cobrarNoGrupo(a.dia, d);
  return { tentou: true, dia: a.dia, motivo: r.enviada ? "enviada" : r.motivo };
}
