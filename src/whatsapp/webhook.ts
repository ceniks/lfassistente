import express, { type Request, type Response } from 'express';
import { config, ehDono } from '../config.js';
import { enviarTexto, enviarDocumento, estadoDaInstancia, baixarMidia, idsDoAssistente } from './evolution.js';
import {
  lerPedido,
  pendentesDeConfirmacao,
  tratarPedidoDeConfirmacao,
} from '../cobranca/confirmacao.js';
import { rotasDeRh } from '../rh/web.js';
import { ehDeRepasse, jidsDeRepasse, repassar, temRepasse, ultimosRepasses } from './repasse.js';
import { emAberto } from '../cobranca/pendencias.js';
import { pedidoDeConectarWms, pedidoDeRastreio, perguntaDeEstoqueNoSite } from './atalhos.js';
import { rastreioDoPedido, temWms } from '../data/wms.js';
import { leiturasRegistradas } from '../data/comprovantes.js';
import { pecasNoSite } from '../data/shopify.js';
import {
  concluirAutorizacao,
  estadoDoAcessoWms,
  linkDeAutorizacao,
  novoCodigoDeConexao,
  usarCodigoDeConexao,
} from '../data/wms-oauth.js';
import { ultimaCobranca } from '../cobranca/index.js';
import { lerAdiada } from '../cobranca/adiada.js';
import { lerBoletimAdiado } from '../digest/adiado.js';
import {
  descartarLote,
  enviarLote,
  loteDe,
  pendenciasDeConfiguracao,
  prepararLote,
  resumoDoLote,
} from '../rh/fluxo.js';
import { perguntar } from '../agent/runner.js';
import { gerarBoletim, pedidoDeBoletim } from '../relatorio/index.js';
import { ultimaTentativa } from '../digest/estado.js';

/**
 * Webhook da Evolution.
 *
 * Ele precisa ser público para a Evolution alcançar, então três camadas de
 * defesa, em ordem de custo: allowlist de JID (uma comparação de string),
 * verificação da apikey, e TLS por cima — no Railway o TLS já vem pronto.
 *
 * A allowlist é a que mais importa. Se a mensagem não vier de um dos números
 * autorizados, o agente nem é acordado, e ninguém consegue gastar token
 * mandando mensagem para o número do assistente.
 *
 * A resposta volta para quem perguntou, não para a lista inteira: duas pessoas
 * conversando com o assistente não precisam ler as perguntas uma da outra. O
 * que é broadcast — resumo das 8h, alerta do vigia — vai para todos.
 */

interface EventoEvolution {
  event?: string;
  instance?: string;
  data?: {
    key?: { remoteJid?: string; fromMe?: boolean; id?: string };
    message?: {
      conversation?: string;
      extendedTextMessage?: { text?: string };
      documentMessage?: { fileName?: string; mimetype?: string };
      documentWithCaptionMessage?: {
        message?: { documentMessage?: { fileName?: string; mimetype?: string } };
      };
    };
    pushName?: string;
  };
}

/** Ids já processados, para não responder duas vezes se a Evolution reenviar. */
const vistos = new Set<string>();
const MAX_VISTOS = 500;

export function criarApp() {
  const app = express();
  // 25 MB: o PDF de holerites sobe em base64 pelo corpo da requisição, e um
  // mês inteiro de folha passa fácil de 2 MB depois de codificado.
  app.use(express.json({ limit: '25mb' }));

  // A página de RH: sobe o PDF, confere, envia. Protegida por senha própria.
  app.use('/rh', rotasDeRh());

  // Estado de quem depende de coisa externa: a conexão do WhatsApp e a última
  // tentativa de resumo. Manhã sem boletim se explica aqui, sem abrir painel.
  app.get('/diag', async (_req, res) => {
    // Só sim/não: o que está configurado neste ambiente. Existe porque um bloco
    // sumido do boletim é indistinguível de fonte com credencial faltando, e
    // ler variável do painel do Railway é lento e fácil de errar.
    const c = config();
    const integracoes = {
      pagbank: Boolean(c.PAGBANK_TOKEN && c.PAGBANK_EMAIL),
      pagbankTokenAntigo: Boolean(c.PAGBANK_TOKEN_ANTIGO),
      mercadopago: Boolean(c.MERCADOPAGO_TOKEN),
      pagarme: Boolean(c.PAGARME_TOKEN),
      googleAds: Boolean(c.GOOGLE_ADS_REFRESH_TOKEN),
      gmail: Boolean(c.GMAIL_REFRESH_TOKEN),
      troque: Boolean(c.TROQUE_TOKEN),
      paginaDeRh: Boolean(c.RH_SENHA),
      openFinance: Boolean(c.MCP_AI_KEY),
      // Só sim/não: o WMS confere o "ao remetente" no rastreio dos Correios.
      wms: Boolean(c.WMS_MCP_URL),
      wmsAcesso: estadoDoAcessoWms(),
      // Só sim/não: sem isto, "por que não fui avisado?" não se distingue de
      // "a variável do e-mail nunca foi configurada".
      emailDeAlerta: Boolean(c.EMAIL_ALERTA && c.GMAIL_REFRESH_TOKEN),
      // Só sim/não: o JID do grupo não é segredo, mas saber se a cobrança
      // está ligada é o que separa "ninguém foi cobrado" de "não configurado".
      cobrancaNoGrupo: Boolean(c.GRUPO_ATENDIMENTO),
      // Só o host, nunca a chave: existe porque a URL da Evolution vive no
      // painel do Railway e descobri-la por captura de tela é lento e erra.
      evolutionHost: c.EVOLUTION_URL ? new URL(c.EVOLUTION_URL).host : null,
      // Repasse: destino, se há segredo e quantos JIDs. Sem isso, "o outro
      // sistema não recebeu" não se distingue de "a variável não está lá".
      repasse: c.WEBHOOK_REPASSE_URL
        ? {
            destino: new URL(c.WEBHOOK_REPASSE_URL).host,
            comSegredo: Boolean(c.WEBHOOK_REPASSE_TOKEN),
            jids: (c.WEBHOOK_REPASSE_JIDS ?? '').split(',').filter((j) => j.trim()).length,
          }
        : null,
    };
    res.json({
      integracoes,
      commit: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) ?? 'desconhecido',
      agora: new Date().toISOString(),
      fuso: config().TZ,
      cronDoResumo: config().DIGEST_CRON,
      whatsapp: await estadoDaInstancia(),
      ultimoResumo: ultimaTentativa(),
      // As últimas tentativas de repasse, em memória. Zera a cada deploy.
      ultimosRepasses: ultimosRepasses(),
      ultimoEvento: ultimoEventoRecebido(),
      // Silêncio no grupo tem três causas que de fora parecem a mesma: nada a
      // cobrar, conferência incompleta, ou envio que falhou. Aqui elas se
      // separam sem refazer a conferência do dia.
      ultimaCobranca: ultimaCobranca(),
      // O dia que ficou para depois, se houver, com quantas vezes já foi
      // retentado. Vazio aqui quer dizer que nenhum dia está pendurado.
      cobrancaAdiada: lerAdiada(),
      // O boletim que não saiu e está sendo retentado de hora em hora.
      boletimAdiado: lerBoletimAdiado(),
      // O que o atendimento ainda deve explicar, para conferir sem abrir o
      // grupo — e para saber que o livro não parou de ser atualizado.
      pendencias: emAberto().map((p) => ({
        pedido: p.pedido,
        valor: p.valor,
        tipo: p.tipo,
        desde: p.desde,
        cobranças: p.cobradaEm.length,
      })),
      // Os JIDs que o repasse reconhece. Não é segredo — é grupo — e sem ver a
      // lista um repasse vazio se confunde com JID escrito errado na variável.
      jidsDeRepasse: jidsDeRepasse(),
      // Comprovantes de formato novo: quantos o modelo leu no lugar das regras
      // e quantos nem ele leu. Só contagem — o texto tem nome de cliente.
      leiturasDeComprovante: (() => {
        const l = leiturasRegistradas();
        return {
          formatoNovo: l.length,
          lidasPeloModelo: l.filter((x) => x.resolvidaPeloModelo).length,
          naoLidas: l.filter((x) => !x.resolvidaPeloModelo).length,
          ultima: l.at(-1)?.em ?? null,
        };
      })(),
      // "Esse Pix caiu?" que ainda esperam o banco publicar. Vazio é o normal.
      confirmacoesAguardando: pendentesDeConfirmacao().map((p) => ({
        pedido: p.pedido,
        valor: p.comprovante.valor,
        desde: p.desde,
        tentativas: p.tentativas,
      })),
    });
  });

  /*
   * Autorização única do WMS. Um administrador do WMS abre /wms/conectar
   * (com a senha da página de RH), entra no WMS e autoriza; o WMS devolve em
   * /wms/callback e o assistente guarda o acesso no volume. Só se repete se a
   * autorização for revogada ou a conta deixar de ser administradora.
   */
  const urlDeVolta = (req: Request) =>
    `${req.header('x-forwarded-proto') ?? 'https'}://${req.header('host')}/wms/callback`;

  app.get('/wms/conectar', async (req, res) => {
    const senha = config().RH_SENHA;
    const porSenha = Boolean(senha) && req.query.senha === senha;
    if (!porSenha && !usarCodigoDeConexao(req.query.codigo as string | undefined)) {
      res
        .status(401)
        .send('Link vencido ou inválido. Mande "conectar wms" para o assistente no WhatsApp e use o link novo.');
      return;
    }
    try {
      res.redirect(await linkDeAutorizacao(urlDeVolta(req)));
    } catch (e) {
      res.status(502).send(`Não consegui iniciar a autorização do WMS: ${e instanceof Error ? e.message : e}`);
    }
  });

  app.get('/wms/callback', async (req, res) => {
    const { code, state, error } = req.query as Record<string, string | undefined>;
    if (error || !code || !state) {
      res.status(400).send(`Autorização não concluída${error ? `: ${error}` : ''}.`);
      return;
    }
    try {
      await concluirAutorizacao(code, state);
      res.send(
        '<meta charset="utf-8"><body style="font-family:sans-serif;padding:2em">' +
          '<h2>✅ WMS conectado ao assistente</h2><p>Pode fechar esta página.</p></body>',
      );
    } catch (e) {
      res.status(400).send(`Não consegui concluir: ${e instanceof Error ? e.message : e}`);
    }
  });

  // Devolve o commit que está no ar. Sem isso, "o deploy já subiu?" só se
  // responde pelo painel do Railway — e a resposta some quando a aba fecha.
  app.get('/health', (_req, res) =>
    res.json({
      ok: true,
      commit: process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 7) ?? 'desconhecido',
      subidoEm: process.env.RAILWAY_DEPLOYMENT_CREATED_AT ?? null,
    }),
  );

  app.post('/wa/webhook', async (req: Request, res: Response) => {
    // Responde imediatamente: a Evolution não deve esperar o agente pensar.
    res.status(200).json({ ok: true });

    try {
      await tratar(req);
    } catch (e) {
      console.error('[webhook] falhou:', e);
    }
  });

  return app;
}

/**
 * O último evento que chegou da Evolution, só em memória.
 *
 * Existe para separar duas falhas que de fora parecem a mesma: "a Evolution
 * não entregou nada" e "entregou, mas o filtro não reconheceu o JID". Sem
 * isso, um repasse vazio não diz qual dos dois é.
 */
let ultimoEvento: { em: string; evento: string | null; jid: string | null; destino: string } | null =
  null;

export function ultimoEventoRecebido() {
  return ultimoEvento;
}

async function tratar(req: Request): Promise<void> {
  const bruto = req.body as EventoEvolution;
  const anotarEvento = (destino: string) => {
    ultimoEvento = {
      em: new Date().toISOString(),
      evento: bruto?.event ?? null,
      jid: bruto?.data?.key?.remoteJid ?? null,
      destino,
    };
  };

  const apikey = req.header('apikey') ?? req.header('x-api-key');
  if (apikey !== config().EVOLUTION_API_KEY) {
    anotarEvento('apikey inválida');
    console.warn('[webhook] apikey inválida, ignorando');
    return;
  }

  const evento = req.body as EventoEvolution;

  /*
   * O repasse vem antes de qualquer filtro nosso.
   *
   * Mensagem do próprio bot (`fromMe`) e queda de conexão não interessam ao
   * assistente, mas são exatamente o que o outro sistema precisa para saber se
   * o boletim dele saiu e se o número está no ar. Filtrar antes de repassar
   * seria decidir por ele.
   */
  if (temRepasse()) {
    if (evento.event === 'connection.update') {
      anotarEvento('repasse');
      await repassar(req.body);
      return;
    }
    if (ehDeRepasse(evento.data?.key?.remoteJid)) {
      anotarEvento('repasse');
      await repassar(req.body);
      return;
    }
  }

  anotarEvento('tratamento local');

  if (evento.event !== 'messages.upsert') return;

  const key = evento.data?.key;
  if (!key?.remoteJid || key.fromMe) return;

  /*
   * O grupo do atendimento, antes da allowlist.
   *
   * Lá ninguém conversa com o assistente: a única coisa que ele responde é
   * "esse pagamento caiu?" com ele marcado. Qualquer outra mensagem do grupo
   * para aqui, sem acordar o agente — o que mantém a regra de não responder
   * a ninguém além dos donos para todo o resto.
   */
  const grupo = config().GRUPO_ATENDIMENTO;
  if (grupo && key.remoteJid === grupo) {
    if (key.id && vistos.has(key.id)) return;
    if (key.id) vistos.add(key.id);
    try {
      const ids = await idsDoAssistente(grupo);
      const pedido = lerPedido(evento.data as Record<string, unknown>, grupo, ids);
      if (pedido) {
        console.log(`[confirmacao] pergunta ${pedido.msg.id}: ${pedido.texto.slice(0, 80)}`);
        await tratarPedidoDeConfirmacao(pedido);
      }
    } catch (e) {
      console.error('[confirmacao] falhou:', e);
    }
    return;
  }

  // A allowlist: só quem está no OWNER_PHONE conversa com o assistente.
  if (!ehDono(key.remoteJid)) {
    console.warn(`[webhook] mensagem de ${key.remoteJid} ignorada (fora da allowlist)`);
    return;
  }

  // Responder para o JID recebido, e não para o número configurado, também
  // resolve o caso do nono dígito: devolvemos exatamente para onde a Evolution
  // disse que a mensagem veio.
  const quem = (key.remoteJid.split('@')[0] ?? '').split(':')[0] ?? '';

  if (key.id) {
    if (vistos.has(key.id)) return;
    vistos.add(key.id);
    if (vistos.size > MAX_VISTOS) {
      // Set mantém ordem de inserção: descarta os mais antigos.
      for (const id of [...vistos].slice(0, 100)) vistos.delete(id);
    }
  }

  const documento =
    evento.data?.message?.documentMessage ??
    evento.data?.message?.documentWithCaptionMessage?.message?.documentMessage;

  if (documento) {
    await tratarDocumento(quem, evento, documento);
    return;
  }

  const texto =
    evento.data?.message?.conversation ??
    evento.data?.message?.extendedTextMessage?.text ??
    '';

  if (!texto.trim()) return;

  // Confirmação de holerite antes de qualquer outra coisa: quem respondeu
  // "confirmo" está respondendo a uma pergunta, não abrindo assunto novo.
  if (loteDe(quem) && (await tratarConfirmacao(quem, texto))) return;

  console.log(`[webhook] pergunta: ${texto.slice(0, 120)}`);

  // Atalho antes do agente: "manda o boletim completo" chega toda semana e não
  // precisa de modelo para ser entendido. Reconhecer por regex custa zero token
  // e não erra; o que não casar aqui segue para a conversa normal.
  const pedido = pedidoDeBoletim(texto);
  if (pedido) {
    await enviarBoletim(quem, pedido.dia);
    return;
  }

  // "Conectar WMS": link de autorização única, com código que vale 15 minutos.
  if (pedidoDeConectarWms(texto)) {
    const host = process.env.RAILWAY_PUBLIC_DOMAIN ?? 'lfassistente-production.up.railway.app';
    await enviarTexto(
      quem,
      `Para conectar o WMS ao assistente, abra este link em até 15 minutos, entre com uma conta *administradora* do WMS e clique em "Autorizar consultas":\n\nhttps://${host}/wms/conectar?codigo=${novoCodigoDeConexao()}`,
    );
    return;
  }

  // "rastreio 146040": o que o WMS sabe do envio, sem passar pelo agente.
  const rastreio = pedidoDeRastreio(texto);
  if (rastreio && temWms()) {
    try {
      const r = await rastreioDoPedido(rastreio);
      const quando = r.quando
        ? new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(r.quando))
        : '';
      const destino: Record<string, string> = {
        devolvido: 'voltou ao remetente',
        em_devolucao: 'em devolução',
        entregue: 'entregue à cliente',
        em_andamento: 'em andamento',
        sem_rastreio: 'sem código de rastreio',
        nao_encontrado: 'não encontrado no WMS',
      };
      await enviarTexto(
        quem,
        `#${rastreio} — *${destino[r.destino]}*` +
          (r.codigo ? `\n${r.codigo}: ${r.descricao ?? ''}${quando ? ` (${quando})` : ''}` : ''),
      );
    } catch (e) {
      await enviarTexto(quem, `Não consegui consultar o WMS: ${e instanceof Error ? e.message : e}`);
    }
    return;
  }

  // "Quantas peças tem no site?" — um número, uma consulta, nenhum token.
  if (perguntaDeEstoqueNoSite(texto)) {
    try {
      const n = await pecasNoSite();
      const agora = new Intl.DateTimeFormat('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date());
      await enviarTexto(quem, `No site agora (${agora}): *${n.toLocaleString('pt-BR')} peças* em estoque.`);
    } catch (e) {
      await enviarTexto(
        quem,
        `Não consegui ler o estoque da Shopify agora: ${e instanceof Error ? e.message : e}`,
      );
    }
    return;
  }

  const resposta = await perguntar(texto);

  if (resposta.erro && !resposta.texto) {
    await enviarTexto(quem, `Não consegui responder agora: ${resposta.erro}`);
    return;
  }

  await enviarTexto(quem, resposta.texto);

  if (resposta.ferramentasUsadas.length) {
    console.log(`[webhook] usou: ${resposta.ferramentasUsadas.join(', ')}`);
  }
}

/**
 * PDF recebido: divide por funcionária e devolve a lista para conferência.
 *
 * Nada é enviado aqui. O lote fica esperando o "confirmo" — ver `src/rh/fluxo.ts`.
 */
async function tratarDocumento(
  quem: string,
  evento: EventoEvolution,
  documento: { fileName?: string; mimetype?: string },
): Promise<void> {
  const nome = documento.fileName ?? 'arquivo.pdf';

  if (!/pdf/i.test(documento.mimetype ?? '') && !/\.pdf$/i.test(nome)) {
    await enviarTexto(quem, 'Recebi o arquivo, mas só sei tratar PDF de holerite por enquanto.');
    return;
  }

  const falta = await pendenciasDeConfiguracao();
  if (falta.length) {
    await enviarTexto(quem, `Antes de mexer em holerite falta configurar ${falta.join(' e ')}.`);
    return;
  }

  await enviarTexto(quem, `📄 Recebi *${nome}*. Separando por funcionária…`);

  try {
    const lote = await prepararLote(quem, await baixarMidia(evento.data), nome);
    await enviarTexto(quem, resumoDoLote(lote));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[holerite] falhou:', e);
    await enviarTexto(quem, `Não consegui separar o PDF: ${msg.slice(0, 300)}`);
  }
}

/** Responde "confirmo" e "cancelar". Devolve false se o texto era outra coisa. */
async function tratarConfirmacao(quem: string, texto: string): Promise<boolean> {
  const t = texto
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim();

  if (/^(cancela|cancelar|deixa|esquece)/.test(t)) {
    descartarLote(quem);
    await enviarTexto(quem, 'Descartei o lote. Nada foi enviado.');
    return true;
  }

  if (!/^(confirmo|confirmar|pode enviar|envia|enviar|pode mandar)\b/.test(t)) return false;

  await enviarTexto(quem, 'Enviando…');
  try {
    const r = await enviarLote(quem);
    const linhas = [`✅ Enviados: ${r.enviados.length}`];
    if (r.falhas.length) {
      linhas.push(`⚠️ Falharam: ${r.falhas.length}`);
      for (const f of r.falhas) linhas.push(`• ${f.nome} (${f.email}): ${f.erro.slice(0, 120)}`);
    }
    await enviarTexto(quem, linhas.join('\n'));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await enviarTexto(quem, `Não consegui enviar: ${msg.slice(0, 300)}`);
  }
  return true;
}

/**
 * Gera e manda o PDF.
 *
 * O aviso antes de começar não é gentileza: são perto de dois minutos de
 * coleta, e sem ele o assistente fica mudo tempo demais para parecer vivo.
 */
async function enviarBoletim(numero: string, dia: string): Promise<void> {
  const dataBr = dia.split('-').reverse().join('/');

  await enviarTexto(numero, `📄 Montando o boletim completo de ${dataBr}. Leva cerca de um minuto.`);

  try {
    const b = await gerarBoletim(dia);
    await enviarDocumento(numero, { nome: b.nome, base64: b.pdf.toString('base64') }, b.legenda);
    console.log(`[webhook] boletim de ${dia} enviado (${Math.round(b.pdf.length / 1024)} KB)`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error('[webhook] boletim falhou:', e);
    await enviarTexto(numero, `Não consegui montar o boletim de ${dataBr}: ${msg.slice(0, 300)}`);
  }
}
