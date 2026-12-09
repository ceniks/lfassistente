/**
 * Acesso do assistente ao WMS: OAuth, autorizado uma vez por um administrador.
 *
 * O WMS não aceita token fixo — todo acesso representa um administrador, e é
 * isso que mantém os dados de clientes fechados. O desenho:
 *
 *  1. o assistente se registra uma vez como cliente OAuth (registro dinâmico)
 *     e guarda o `client_id`;
 *  2. um administrador abre `/wms/conectar` no assistente, entra no WMS e
 *     clica em "Autorizar consultas";
 *  3. o WMS volta para `/wms/callback` com um código, que o assistente troca
 *     por um acesso de 1 hora e um token de renovação;
 *  4. dali em diante o assistente renova sozinho.
 *
 * O token de renovação **muda a cada renovação**. Por isso ele vive em disco,
 * no volume do Railway (`dados/`), e não em variável: a variável seria o
 * token de ontem, e o primeiro reinício perderia o acesso. E por isso também
 * só existe uma renovação por vez — duas simultâneas gastariam o mesmo token,
 * e a segunda seria recusada.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const b64url = (b: Buffer) => b.toString("base64url");

const EMISSOR =
  process.env.WMS_OAUTH_EMISSOR ?? "https://ocqudxtpfsfrxkqyjvuv.supabase.co/auth/v1";
const ARQUIVO = process.env.WMS_OAUTH_ARQUIVO ?? "dados/wms-oauth.json";

interface Estado {
  clientId?: string;
  redirectUri?: string;
  refresh?: string;
  access?: string;
  /** Epoch ms em que o acesso vence (já com folga). */
  vence?: number;
  autorizadoEm?: string;
  renovadoEm?: string;
}

function ler(): Estado {
  try {
    return JSON.parse(readFileSync(ARQUIVO, "utf8")) as Estado;
  } catch {
    return {};
  }
}

/** Grava por cima de forma atômica: arquivo pela metade perderia o token. */
function gravar(e: Estado): void {
  mkdirSync(dirname(ARQUIVO), { recursive: true });
  const tmp = `${ARQUIVO}.tmp`;
  writeFileSync(tmp, JSON.stringify(e, null, 1));
  renameSync(tmp, ARQUIVO);
}

export function wmsAutorizado(): boolean {
  return Boolean(ler().refresh);
}

/** Para o /diag: nada de token, só datas. */
export function estadoDoAcessoWms() {
  const e = ler();
  return {
    clienteRegistrado: Boolean(e.clientId),
    autorizado: Boolean(e.refresh),
    autorizadoEm: e.autorizadoEm ?? null,
    renovadoEm: e.renovadoEm ?? null,
  };
}

/* ------------------------------------------------------------------ *
 * Link de conexão, entregue pelo WhatsApp
 * ------------------------------------------------------------------ *
 *
 * Quem pede "conectar wms" no WhatsApp — e só os donos passam da allowlist —
 * recebe um link com um código de uso único, que vale 15 minutos. Sem senha
 * para lembrar, e o link não serve para mais ninguém depois de usado.
 */
const codigos = new Map<string, number>();

export function novoCodigoDeConexao(): string {
  for (const [k, vence] of codigos) if (Date.now() > vence) codigos.delete(k);
  const c = b64url(randomBytes(18));
  codigos.set(c, Date.now() + 15 * 60_000);
  return c;
}

export function usarCodigoDeConexao(c: string | undefined): boolean {
  if (!c) return false;
  const vence = codigos.get(c);
  codigos.delete(c);
  return Boolean(vence && Date.now() < vence);
}

/* ------------------------------------------------------------------ *
 * Autorização (uma vez)
 * ------------------------------------------------------------------ */

async function registrarCliente(redirectUri: string): Promise<string> {
  const atual = ler();
  if (atual.clientId && atual.redirectUri === redirectUri) return atual.clientId;

  const r = await fetch(`${EMISSOR}/oauth/clients/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: "Assistente L&F (Railway)",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const j = (await r.json().catch(() => ({}))) as { client_id?: string; error?: string };
  if (!r.ok || !j.client_id) throw new Error(`WMS: registro do cliente recusado (${r.status} ${j.error ?? ""})`);
  gravar({ ...atual, clientId: j.client_id, redirectUri });
  return j.client_id;
}


/** Pedidos de autorização em andamento: `state` → verificador PKCE. */
const pendentes = new Map<string, { verificador: string; em: number }>();

export async function linkDeAutorizacao(redirectUri: string): Promise<string> {
  const clientId = await registrarCliente(redirectUri);
  const verificador = b64url(randomBytes(32));
  const desafio = b64url(createHash("sha256").update(verificador).digest());
  const state = b64url(randomBytes(16));
  // Dez minutos para o administrador entrar e autorizar.
  for (const [k, v] of pendentes) if (Date.now() - v.em > 10 * 60_000) pendentes.delete(k);
  pendentes.set(state, { verificador, em: Date.now() });

  const u = new URL(`${EMISSOR}/oauth/authorize`);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("code_challenge", desafio);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", state);
  return u.toString();
}

interface RespostaDeToken {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
}

async function pedirToken(corpo: URLSearchParams): Promise<RespostaDeToken & { status: number }> {
  const r = await fetch(`${EMISSOR}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: corpo,
    signal: AbortSignal.timeout(30_000),
  });
  const j = (await r.json().catch(() => ({}))) as RespostaDeToken;
  return { ...j, status: r.status };
}

export async function concluirAutorizacao(code: string, state: string): Promise<void> {
  const p = pendentes.get(state);
  if (!p) throw new Error("pedido de autorização desconhecido ou vencido — abra /wms/conectar de novo");
  pendentes.delete(state);
  const e = ler();
  if (!e.clientId || !e.redirectUri) throw new Error("cliente OAuth não registrado");

  const j = await pedirToken(
    new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: e.redirectUri,
      client_id: e.clientId,
      code_verifier: p.verificador,
    }),
  );
  if (!j.access_token || !j.refresh_token) {
    throw new Error(`WMS: troca do código recusada (${j.status} ${j.error ?? ""})`);
  }
  gravar({
    ...e,
    refresh: j.refresh_token,
    access: j.access_token,
    vence: Date.now() + ((j.expires_in ?? 3600) - 120) * 1000,
    autorizadoEm: new Date().toISOString(),
  });
}

/* ------------------------------------------------------------------ *
 * Renovação (sozinho)
 * ------------------------------------------------------------------ */

let renovando: Promise<string> | null = null;

async function renovar(): Promise<string> {
  const e = ler();
  if (!e.refresh || !e.clientId) {
    throw new Error("WMS não autorizado — um administrador precisa abrir /wms/conectar");
  }
  const j = await pedirToken(
    new URLSearchParams({ grant_type: "refresh_token", refresh_token: e.refresh, client_id: e.clientId }),
  );
  if (!j.access_token) {
    throw new Error(
      `WMS: renovação recusada (${j.status} ${j.error ?? ""}) — um administrador precisa autorizar de novo em /wms/conectar`,
    );
  }
  // O token novo é gravado antes de qualquer uso: se o processo cair agora,
  // o próximo reinício já parte dele.
  gravar({
    ...e,
    refresh: j.refresh_token ?? e.refresh,
    access: j.access_token,
    vence: Date.now() + ((j.expires_in ?? 3600) - 120) * 1000,
    renovadoEm: new Date().toISOString(),
  });
  return j.access_token;
}

/** O acesso atual, renovando se estiver para vencer. `forcar` depois de um 401. */
export async function acessoAoWms(forcar = false): Promise<string> {
  const e = ler();
  if (!forcar && e.access && e.vence && Date.now() < e.vence) return e.access;
  renovando ??= renovar().finally(() => {
    renovando = null;
  });
  return renovando;
}
