/**
 * "Esse Pix caiu?" — a pergunta do atendimento, respondida no próprio grupo.
 *
 * Até aqui a conferência era assim: a atendente postava o print no grupo,
 * marcava o Luis, e ele abria o app do banco para responder "caiu". Em 02/12
 * a Aline marcou às 12h e a resposta veio às 15h. Agora quem é marcado é o
 * assistente, e a resposta sai em segundos — ou, quando o banco ainda não
 * publicou, sai sozinha assim que publicar.
 *
 * Três jeitos de perguntar, todos com o assistente marcado:
 *
 *  - print ou PDF do comprovante com a marcação na legenda;
 *  - respondendo à mensagem que tem o comprovante;
 *  - só o número do pedido ("@assistente 149913 caiu?"), quando o comprovante
 *    já está anexado na linha do tempo do pedido na Shopify.
 *
 * A regra é a mesma da conferência diária: **o comprovante nunca confirma
 * nada**. Ele só diz valor, data e para onde o dinheiro foi; quem confirma é o
 * extrato ou o gateway. E um pagamento confirmado aqui fica registrado — o
 * mesmo Pix apresentado de novo para outro pedido é apontado, não aceito.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { anexosDePedidos, situacaoDoPedido } from "../data/shopify.js";
import { motivoDoTexto, registrarExplicacao } from "./descontos.js";
import { emAberto } from "./pendencias.js";
import { lerAnexo, lerArquivo, type Comprovante } from "../data/comprovantes.js";
import { procurar, quandoBr } from "../data/conferencia-comprovantes.js";
import { sincronizarContaDeVendas, temOpenFinance } from "../data/openfinance.js";
import { baixarMidia, enviarTexto, type Citacao } from "../whatsapp/evolution.js";

const ARQUIVO = process.env.CONFIRMACOES ?? "dados/confirmacoes-grupo.json";

/**
 * Quem perguntou tem resposta em no máximo uma hora. Se o Pix não apareceu
 * até lá, a resposta é "não apareceu" — mas a conferência continua calada por
 * mais 48h, porque o Open Finance já levou um dia para mostrar Pix que
 * existia (#149913). Se aparecer depois, sai um ✅ de correção.
 */
export const PRAZO_RESPOSTA_MIN = 60;
export const PRAZO_PIX_HORAS = 48;
/** Teto de perguntas por dia — cada print lido é uma chamada ao modelo. */
const MAX_POR_DIA = 60;
/** Olhar o estado da conexão a cada rodada basta; não a cada pergunta. */
const INTERVALO_SINC_MS = 4 * 60_000;

/* ------------------------------------------------------------------ *
 * Ler a pergunta
 * ------------------------------------------------------------------ */

export interface PedidoDeConfirmacao {
  /** A mensagem a responder: a da pergunta. */
  msg: Citacao;
  texto: string;
  /** Número do pedido citado no texto, sem "#". */
  pedido: string | null;
  /** O comprovante: na própria mensagem ou na mensagem respondida. */
  midia: { arquivo: string; mensagem: unknown } | null;
}

type Obj = Record<string, any>;

const EXTENSAO: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "application/pdf": "pdf",
};

/** Imagem ou documento dentro de um `message` do WhatsApp, com o nome que vai ter. */
function midiaDe(m: Obj | undefined, id: string): { arquivo: string } | null {
  if (!m) return null;
  const img = m.imageMessage;
  if (img) return { arquivo: `whatsapp-${id}.${EXTENSAO[img.mimetype] ?? "jpg"}` };
  const doc = m.documentMessage ?? m.documentWithCaptionMessage?.message?.documentMessage;
  if (doc) {
    const nome = String(doc.fileName ?? "");
    if (/\.(pdf|jpe?g|png|webp)$/i.test(nome)) return { arquivo: nome };
    return { arquivo: `whatsapp-${id}.${EXTENSAO[doc.mimetype] ?? "pdf"}` };
  }
  return null;
}

function contextoDe(data: Obj): Obj[] {
  const m: Obj = data.message ?? {};
  return [
    data.contextInfo,
    m.extendedTextMessage?.contextInfo,
    m.imageMessage?.contextInfo,
    m.documentMessage?.contextInfo,
    m.documentWithCaptionMessage?.message?.documentMessage?.contextInfo,
  ].filter(Boolean);
}

export function textoDe(data: Obj): string {
  const m: Obj = data.message ?? {};
  return String(
    m.conversation ??
      m.extendedTextMessage?.text ??
      m.imageMessage?.caption ??
      m.documentMessage?.caption ??
      m.documentWithCaptionMessage?.message?.documentMessage?.caption ??
      "",
  );
}

/**
 * A mensagem é uma pergunta para o assistente? Devolve `null` se não for.
 *
 * Só conta marcação: comprovante postado sem marcar ninguém é conversa entre
 * as atendentes, e responder a tudo que tem imagem no grupo seria ruído.
 */
export function lerPedido(
  data: Obj,
  grupo: string,
  idsDoAssistente: Set<string>,
): PedidoDeConfirmacao | null {
  const key: Obj = data.key ?? {};
  if (key.remoteJid !== grupo || key.fromMe || !key.id) return null;

  const contextos = contextoDe(data);
  const texto = textoDe(data);
  const marcados = contextos.flatMap((c) => (c.mentionedJid ?? []) as string[]);
  const numeros = [...idsDoAssistente].map((j) => j.split("@")[0]);
  const marcou =
    marcados.some((j) => idsDoAssistente.has(j)) ||
    numeros.some((n) => n && texto.includes(`@${n}`));
  if (!marcou) return null;

  const msg: Citacao = { id: key.id, remoteJid: grupo, participant: key.participant };

  let midia: PedidoDeConfirmacao["midia"] = null;
  const propria = midiaDe(data.message, key.id);
  if (propria) {
    midia = { arquivo: propria.arquivo, mensagem: { key, message: data.message } };
  } else {
    const ctx = contextos.find((c) => c.quotedMessage && c.stanzaId);
    const citada = ctx && midiaDe(ctx.quotedMessage, ctx.stanzaId);
    if (ctx && citada) {
      midia = {
        arquivo: citada.arquivo,
        mensagem: {
          key: { id: ctx.stanzaId, remoteJid: grupo, participant: ctx.participant, fromMe: false },
          message: ctx.quotedMessage,
        },
      };
    }
  }

  // Os números do pedido têm seis dígitos; os da marcação têm catorze ou mais
  // e não casam com \b…\b de seis.
  const pedido = texto.match(/\b(1\d{5})\b/)?.[1] ?? null;

  return { msg, texto, pedido, midia };
}

/* ------------------------------------------------------------------ *
 * Registro em disco
 * ------------------------------------------------------------------ */

interface Confirmado {
  lancamento: string;
  pedido: string | null;
  em: string;
  descricao: string;
}

export interface Pendente {
  msg: Citacao;
  pedido: string | null;
  comprovante: Comprovante;
  desde: string;
  tentativas: number;
  /** Quando a resposta de "não apareceu em 1 hora" saiu. */
  avisadoEm?: string;
}

interface Registro {
  confirmados: Confirmado[];
  pendentes: Pendente[];
}

function ler(): Registro {
  try {
    const r = JSON.parse(readFileSync(ARQUIVO, "utf8")) as Registro;
    return { confirmados: r.confirmados ?? [], pendentes: r.pendentes ?? [] };
  } catch {
    return { confirmados: [], pendentes: [] };
  }
}

function gravar(r: Registro): void {
  mkdirSync(dirname(ARQUIVO), { recursive: true });
  // Os 500 últimos bastam: é a memória contra o mesmo Pix em dois pedidos.
  r.confirmados = r.confirmados.slice(-500);
  writeFileSync(ARQUIVO, JSON.stringify(r, null, 1));
}

export function pendentesDeConfirmacao(): Pendente[] {
  return ler().pendentes;
}

/* ------------------------------------------------------------------ *
 * Conferir
 * ------------------------------------------------------------------ */

export type Resultado =
  | { estado: "caiu"; descricao: string; lancamento: string }
  | { estado: "repetido"; descricao: string; antes: Confirmado; outroPedido: boolean }
  | { estado: "aguardando" }
  | { estado: "nao-encontrado"; nota: string }
  | { estado: "sem-destino" };

let ultimaSinc = 0;

async function sincronizarSeFazTempo(): Promise<void> {
  if (Date.now() - ultimaSinc < INTERVALO_SINC_MS) return;
  ultimaSinc = Date.now();
  // Só sincroniza se já passou 1 hora da última visita ao banco — o provedor
  // recusa antes disso. A rodada de 5 em 5 minutos pega a janela assim que abre.
  const r = await sincronizarContaDeVendas().catch(() => null);
  if (r?.feito) console.log(`[confirmacao] extrato atualizado (coletado em ${r.coletadoEm})`);
}

/** Pix direto na conta só aparece pelo Open Finance, que publica com atraso. */
const podeAtrasar = (c: Comprovante) => c.trilho === "pagbank" && temOpenFinance();

export async function conferir(
  c: Comprovante,
  pedido: string | null,
  confirmados: Confirmado[],
): Promise<Resultado> {
  if (c.trilho === "desconhecido" || (c.trilho === "link" && !c.codigo)) {
    return { estado: "sem-destino" };
  }
  if (podeAtrasar(c)) await sincronizarSeFazTempo();

  const usados = new Set(confirmados.map((x) => x.lancamento));
  const b = await procurar(c, usados);
  if (b.casou && b.lancamento) {
    return { estado: "caiu", descricao: b.descricao ?? "", lancamento: b.lancamento };
  }

  // Não achou livre — mas talvez ache um que já foi confirmado aqui antes.
  if (usados.size) {
    const de_novo = await procurar(c, new Set());
    const antes = de_novo.lancamento
      ? confirmados.find((x) => x.lancamento === de_novo.lancamento)
      : undefined;
    if (de_novo.casou && antes) {
      return {
        estado: "repetido",
        descricao: de_novo.descricao ?? antes.descricao,
        antes,
        outroPedido: Boolean(pedido && antes.pedido && pedido !== antes.pedido),
      };
    }
  }

  if (podeAtrasar(c)) return { estado: "aguardando" };
  return { estado: "nao-encontrado", nota: b.nota ?? "não há lançamento desse valor" };
}

/* ------------------------------------------------------------------ *
 * Responder
 * ------------------------------------------------------------------ */

const reais = (v: number) =>
  v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

/** Instante ISO (UTC) → "02/12 às 11:00" no horário de São Paulo. */
function quandoSp(iso: string): string {
  const p = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(iso));
  const v = (t: string) => p.find((x) => x.type === t)?.value ?? "";
  return `${v("day")}/${v("month")} às ${v("hour")}:${v("minute")}`;
}

/** Uma linha por comprovante. Pura, para teste. */
export function linhaDoResultado(c: Comprovante, r: Resultado): string {
  const valor = reais(c.valor);
  switch (r.estado) {
    case "caiu":
      return `✅ *Caiu.* ${valor} (comprovante de ${quandoBr(c.quando)}) — ${r.descricao}.`;
    case "repetido":
      return r.outroPedido
        ? `⚠️ *Atenção:* ${valor} — esse pagamento (${r.descricao}) já foi confirmado aqui em ` +
            `${quandoSp(r.antes.em)} para o pedido #${r.antes.pedido}. Um pagamento só vale para um pedido.`
        : `✅ *Caiu.* ${valor} (comprovante de ${quandoBr(c.quando)}) — ${r.descricao}. Já tinha confirmado aqui antes.`;
    case "aguardando":
      return (
        `⏳ ${valor} (comprovante de ${quandoBr(c.quando)}) ainda não aparece na conta. ` +
        `Confiro de novo a cada atualização do banco e respondo aqui em até 1 hora.`
      );
    case "nao-encontrado":
      return `❌ *Não encontrei* ${valor} de ${quandoBr(c.quando)}: ${r.nota}. Vale conferir com a cliente.`;
    case "sem-destino":
      return (
        `❓ Li ${valor} em ${quandoBr(c.quando)}, mas o comprovante não mostra para qual banco o dinheiro foi, ` +
        `então não sei onde procurar. Manda um print que mostre quem recebeu.`
      );
  }
}

/** A resposta de quando a hora passou sem o Pix. Pura, para teste. */
export function avisoDeUmaHora(pedido: string | null, c: Comprovante): string {
  return (
    (pedido ? `Pedido #${pedido}: ` : "") +
    `❌ *Não apareceu na conta em 1 hora.* ${reais(c.valor)} (comprovante de ${quandoBr(c.quando)}). ` +
    `Pode ser atraso do banco: confira no app antes de liberar. Se entrar depois, eu aviso aqui.`
  );
}

export const mensagemDeCancelado = (pedido: string) =>
  `✅ O pedido #${pedido} foi cancelado e não foi enviado — não há pagamento a conferir. Está tudo certo.`;

export const ILEGIVEL =
  "❓ Não consegui ler valor e data nesse comprovante. Manda o PDF ou um print que mostre valor, data e quem recebeu.";

export const COMO_PERGUNTAR =
  "Para eu conferir, me marque junto do comprovante (print ou PDF), respondendo à mensagem que tem o comprovante, " +
  "ou com o número do pedido que tem o comprovante anexado na Shopify.";

let contagem = { dia: "", n: 0 };

const hojeSp = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());

/** Envia, ou só mostra no log quando é ensaio. */
async function responder(p: { msg: Citacao }, texto: string): Promise<void> {
  if (process.env.CONFIRMACAO_ENSAIO) {
    console.log(`[confirmacao] (ensaio) resposta para ${p.msg.id}:\n${texto}`);
    return;
  }
  try {
    await enviarTexto(p.msg.remoteJid, texto, p.msg);
  } catch (e) {
    // Citar depende de a Evolution ainda ter a mensagem original guardada.
    // Se não tiver, a resposta sai solta — melhor que não sair.
    console.error("[confirmacao] envio citando falhou, mandando sem citar:", e);
    await enviarTexto(p.msg.remoteJid, texto);
  }
}

export async function tratarPedidoDeConfirmacao(p: PedidoDeConfirmacao): Promise<void> {
  const hoje = hojeSp();
  if (contagem.dia !== hoje) contagem = { dia: hoje, n: 0 };
  if (++contagem.n > MAX_POR_DIA) {
    if (contagem.n === MAX_POR_DIA + 1) {
      await responder(p, "Cheguei ao limite de conferências de hoje. Amanhã sigo respondendo.");
    }
    return;
  }

  // 0. Pedido cancelado sem envio não tem pagamento a conferir.
  if (p.pedido) {
    const sit = await situacaoDoPedido(p.pedido).catch(() => null);
    if (sit?.cancelado && !sit.enviado) {
      await responder(p, mensagemDeCancelado(p.pedido));
      return;
    }
  }

  /*
   * 0b. Motivo de desconto personalizado. Sem comprovante, com número de
   * pedido e texto depois dele: é resposta à cobrança de desconto — se o
   * pedido estiver nela, ou se a mensagem disser "motivo".
   */
  if (!p.midia && p.pedido) {
    const motivo = motivoDoTexto(p.texto, p.pedido);
    const cobrado = emAberto().some((x) => x.pedido === `#${p.pedido}` && x.tipo === "desconto");
    // "esse pix caiu?" é pergunta de pagamento, não motivo de desconto.
    const ehPerguntaDePagamento = /caiu|\bpix\b|pagamento|comprovante|\bpago\b/i.test(p.texto);
    if (motivo && (/motivo/i.test(p.texto) || (cobrado && !ehPerguntaDePagamento))) {
      if (!process.env.CONFIRMACAO_ENSAIO) registrarExplicacao(`#${p.pedido}`, motivo);
      await responder(
        p,
        `📝 Anotado: #${p.pedido} — “${motivo}”. Sai da cobrança de desconto na próxima conferência.`,
      );
      return;
    }
  }

  // 1. Os comprovantes: o que veio na mensagem, ou os da linha do tempo.
  const lidos: Array<Comprovante | null> = [];
  if (p.midia) {
    const bytes = await baixarMidia(p.midia.mensagem);
    lidos.push(await lerArquivo(p.midia.arquivo, bytes, hoje));
  } else if (p.pedido) {
    const anexos = (await anexosDePedidos([`#${p.pedido}`])).get(`#${p.pedido}`) ?? [];
    if (!anexos.length) {
      await responder(
        p,
        `O pedido #${p.pedido} não tem comprovante anexado na Shopify. Me manda o print ou o PDF marcando aqui.`,
      );
      return;
    }
    for (const a of anexos) lidos.push(await lerAnexo(a.arquivo, a.url, hoje));
  } else {
    await responder(p, COMO_PERGUNTAR);
    return;
  }

  // 2. Cada comprovante no trilho que ele declara.
  const registro = ler();
  const linhas: string[] = [];
  for (const c of lidos) {
    if (!c) {
      linhas.push(ILEGIVEL);
      continue;
    }
    const r = await conferir(c, p.pedido, registro.confirmados);
    linhas.push(linhaDoResultado(c, r));

    if (r.estado === "caiu") {
      registro.confirmados.push({
        lancamento: r.lancamento,
        pedido: p.pedido,
        em: new Date().toISOString(),
        descricao: r.descricao,
      });
    }
    if (r.estado === "aguardando") {
      registro.pendentes.push({
        msg: p.msg,
        pedido: p.pedido,
        comprovante: c,
        desde: new Date().toISOString(),
        tentativas: 0,
      });
    }
  }

  // Comprovante repetido na linha do tempo vira linha repetida; uma basta.
  const unicas = [...new Set(linhas)];
  const cabeca = p.pedido && unicas.length > 1 ? `*Pedido #${p.pedido}*\n` : "";
  await responder(p, cabeca + unicas.join("\n"));
  if (!process.env.CONFIRMACAO_ENSAIO) gravar(registro);
}

/**
 * De hora em hora: o Pix que estava "aguardando" já apareceu?
 *
 * Responde na mesma conversa, citando a pergunta original — quem perguntou
 * recebe a notificação de resposta, e o grupo vê a pergunta e a resposta
 * juntas. Em uma hora sem o Pix, a resposta é "não apareceu"; depois disso a
 * conferência segue calada e só fala de novo se o Pix aparecer.
 */
export async function reconferirPendentes(agora = new Date()): Promise<number> {
  const registro = ler();
  if (!registro.pendentes.length) return 0;

  const ficam: Pendente[] = [];
  let respondidos = 0;
  for (const p of registro.pendentes) {
    const c = p.comprovante;
    let r: Resultado;
    try {
      r = await conferir(c, p.pedido, registro.confirmados);
    } catch (e) {
      console.error("[confirmacao] reconferência falhou:", e);
      ficam.push(p);
      continue;
    }

    const prefixo =
      (p.avisadoEm ? "Atualização — apareceu na conta: " : "") +
      (p.pedido ? `Pedido #${p.pedido}: ` : "");
    if (r.estado === "caiu" || r.estado === "repetido") {
      await responder(p, prefixo + linhaDoResultado(c, r));
      if (r.estado === "caiu") {
        registro.confirmados.push({
          lancamento: r.lancamento,
          pedido: p.pedido,
          em: agora.toISOString(),
          descricao: r.descricao,
        });
      }
      respondidos++;
      continue;
    }

    const minutos = (agora.getTime() - new Date(p.desde).getTime()) / 60_000;
    if (minutos >= PRAZO_PIX_HORAS * 60) continue; // já respondido; desiste calado
    if (minutos >= PRAZO_RESPOSTA_MIN && !p.avisadoEm) {
      await responder(p, avisoDeUmaHora(p.pedido, c));
      respondidos++;
      ficam.push({ ...p, tentativas: p.tentativas + 1, avisadoEm: agora.toISOString() });
      continue;
    }
    ficam.push({ ...p, tentativas: p.tentativas + 1 });
  }

  registro.pendentes = ficam;
  if (!process.env.CONFIRMACAO_ENSAIO) gravar(registro);
  return respondidos;
}
