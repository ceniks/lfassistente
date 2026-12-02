import { config, donos, exigir } from '../config.js';

/**
 * Cliente da Evolution API.
 *
 * Só o que o assistente precisa: mandar texto e mandar documento. O resto da
 * API existe mas não nos interessa — quanto menos superfície, menos coisa para
 * quebrar quando a Evolution mudar de versão.
 */

async function post<T>(rota: string, corpo: unknown): Promise<T> {
  const res = await fetch(`${exigir('EVOLUTION_URL')}${rota}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: exigir('EVOLUTION_API_KEY'),
    },
    body: JSON.stringify(corpo),
    // Sem teto, um envio pendurado segura o resumo inteiro.
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    throw new Error(`Evolution ${res.status} em ${rota}: ${await res.text()}`);
  }

  return (await res.json()) as T;
}

/** WhatsApp corta mensagem muito longa. O resumo cabe, mas resposta de conversa nem sempre. */
const LIMITE = 4000;

/** A mensagem a que a resposta se refere, para sair como "respondendo a". */
export interface Citacao {
  id: string;
  remoteJid: string;
  participant?: string;
}

export async function enviarTexto(
  numero: string,
  texto: string,
  citar?: Citacao,
): Promise<void> {
  const instancia = exigir('EVOLUTION_INSTANCE');

  for (const [i, parte] of fatiar(texto, LIMITE).entries()) {
    await post(`/message/sendText/${instancia}`, {
      number: numero,
      text: parte,
      linkPreview: false,
      // Só a primeira parte cita: é ela que diz a quem se responde.
      ...(citar && i === 0
        ? { quoted: { key: { ...citar, fromMe: false } } }
        : {}),
    });
  }
}

async function get<T>(rota: string): Promise<T> {
  const res = await fetch(`${exigir('EVOLUTION_URL')}${rota}`, {
    headers: { apikey: exigir('EVOLUTION_API_KEY') },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Evolution ${res.status} em ${rota}: ${await res.text()}`);
  return (await res.json()) as T;
}

let idsEmCache: { grupo: string; ids: Set<string> } | null = null;

/**
 * Todos os jeitos de o assistente aparecer numa marcação dentro do grupo.
 *
 * Grupo novo do WhatsApp marca por LID, não por telefone: quem toca no nome
 * do assistente manda `42752876245001@lid`, e o número 5511991846835 nem
 * aparece. O LID não está em lugar nenhum da configuração — sai da lista de
 * participantes, casando o telefone da instância. Fica em memória: muda só
 * se o número mudar.
 */
export async function idsDoAssistente(grupo: string): Promise<Set<string>> {
  if (idsEmCache?.grupo === grupo) return idsEmCache.ids;
  const instancia = exigir('EVOLUTION_INSTANCE');

  const lista = await get<Array<{ ownerJid?: string }> | { ownerJid?: string }>(
    `/instance/fetchInstances?instanceName=${instancia}`,
  );
  const dono = (Array.isArray(lista) ? lista[0] : lista)?.ownerJid;
  if (!dono) throw new Error('a Evolution não disse qual é o número da instância');

  const ids = new Set<string>([dono]);
  const r = await get<
    { participants?: Array<{ id: string; phoneNumber?: string }> } | Array<{ id: string; phoneNumber?: string }>
  >(`/group/participants/${instancia}?groupJid=${encodeURIComponent(grupo)}`);
  const participantes = Array.isArray(r) ? r : (r.participants ?? []);
  for (const p of participantes) if (p.phoneNumber === dono || p.id === dono) ids.add(p.id);

  idsEmCache = { grupo, ids };
  return ids;
}

export async function enviarDocumento(
  numero: string,
  arquivo: { nome: string; base64: string; mimetype?: string },
  legenda?: string,
): Promise<void> {
  await post(`/message/sendMedia/${exigir('EVOLUTION_INSTANCE')}`, {
    number: numero,
    mediatype: 'document',
    mimetype: arquivo.mimetype ?? 'application/pdf',
    media: arquivo.base64,
    fileName: arquivo.nome,
    caption: legenda,
  });
}

/**
 * Baixa o arquivo de uma mensagem recebida.
 *
 * A Evolution não entrega o conteúdo no webhook: o evento traz só a chave da
 * mensagem, e o arquivo vem desta chamada, em base64. Vale para PDF, imagem e
 * áudio — aqui só o PDF interessa.
 */
export async function baixarMidia(mensagem: unknown): Promise<Buffer> {
  const r = await post<{ base64?: string }>(
    `/chat/getBase64FromMediaMessage/${exigir('EVOLUTION_INSTANCE')}`,
    { message: mensagem, convertToMp4: false },
  );
  if (!r.base64) throw new Error('a Evolution não devolveu o arquivo');
  return Buffer.from(r.base64, 'base64');
}

/**
 * Manda para todos os números autorizados.
 *
 * Em série e sem parar no primeiro erro: se um dos telefones estiver fora do ar,
 * o outro ainda recebe o resumo. O erro vai para o log, não derruba o envio.
 */
export async function enviarTextoAosDonos(texto: string): Promise<number> {
  let entregues = 0;
  for (const numero of donos()) {
    try {
      await enviarTexto(numero, texto);
      entregues++;
    } catch (e) {
      console.error(`[evolution] não consegui enviar para ${numero}:`, e);
    }
  }
  // Zero entregas é falha, não sucesso silencioso: era assim que uma manhã
  // inteira passava sem boletim e sem ninguém saber por quê.
  if (entregues === 0) console.error('[evolution] nenhum dono recebeu a mensagem');
  return entregues;
}

export async function enviarDocumentoAosDonos(
  arquivo: { nome: string; base64: string; mimetype?: string },
  legenda?: string,
): Promise<number> {
  let entregues = 0;
  for (const numero of donos()) {
    try {
      await enviarDocumento(numero, arquivo, legenda);
      entregues++;
    } catch (e) {
      console.error(`[evolution] não consegui enviar ${arquivo.nome} para ${numero}:`, e);
    }
  }
  // Mesma regra do texto: zero entregas é falha, não sucesso silencioso.
  if (entregues === 0) console.error(`[evolution] ninguém recebeu ${arquivo.nome}`);
  return entregues;
}

/**
 * Quebra em pedaços respeitando parágrafo, para não cortar no meio de uma linha
 * de número. Uma mensagem partida no meio de "R$ 16.7" é pior que duas
 * mensagens.
 */
function fatiar(texto: string, limite: number): string[] {
  if (texto.length <= limite) return [texto];

  const partes: string[] = [];
  let atual = '';

  for (const paragrafo of texto.split('\n\n')) {
    if (atual.length + paragrafo.length + 2 > limite) {
      if (atual) partes.push(atual.trim());
      atual = paragrafo;
    } else {
      atual = atual ? `${atual}\n\n${paragrafo}` : paragrafo;
    }
  }

  if (atual) partes.push(atual.trim());
  return partes;
}

/** Como a Evolution vê a conexão do WhatsApp agora. */
export async function estadoDaInstancia(): Promise<{ estado: string; detalhe?: string }> {
  const instancia = exigir('EVOLUTION_INSTANCE');
  try {
    const res = await fetch(`${exigir('EVOLUTION_URL')}/instance/connectionState/${instancia}`, {
      headers: { apikey: exigir('EVOLUTION_API_KEY') },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return { estado: 'erro', detalhe: `${res.status}` };
    const json = (await res.json()) as { instance?: { state?: string } };
    return { estado: json.instance?.state ?? 'desconhecido' };
  } catch (e) {
    return { estado: 'inalcançável', detalhe: e instanceof Error ? e.message : String(e) };
  }
}
