/**
 * Cliente do Gateway do Chico Hub: só `fetch`, nenhuma dependência.
 *
 * O SDK oficial (`@chicofigueiredo/hub-server`) é privado e ainda não foi
 * publicado; o contrato aqui é o dele, rota a rota (SDK 0.3, ADR-0008), e
 * trocar quando o pacote sair é mecânico. Mesmas regras do cliente do IA
 * Monitor: o token vive só na memória, toda chamada tem prazo, e só se repete o
 * que é seguro repetir (502/503/504 e falha de rede). 429 nunca se repete aqui.
 */

export type Escopo = "screens.publish" | "actions.consume";
export const ESCOPOS: readonly Escopo[] = ["screens.publish", "actions.consume"];
/** O long-poll do Gateway vai até 30 s. */
export const ESPERA_MAXIMA_ACAO_MS = 30_000;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface OpcoesCliente {
  url: string;
  pluginId: string;
  clientId: string;
  /** Lido a cada pedido de token, nunca guardado. */
  segredo: () => string | Promise<string>;
  fetch?: Fetch;
  esperar?: (ms: number) => Promise<void>;
  agora?: () => number;
  prazoMs?: number;
  tentativas?: number;
}

/** Erro do Gateway ou do caminho até ele. Só informação pública. */
export class HubErro extends Error {
  constructor(
    mensagem: string,
    readonly detalhe: { status?: number; codigo?: string; requestId?: string; tentativas?: number; esperarS?: number } = {},
  ) {
    super(mensagem);
    this.name = "HubErro";
  }
  get status(): number | undefined { return this.detalhe.status; }
  get codigo(): string | undefined { return this.detalhe.codigo; }
  /** Quanto o Gateway (ou a borda) pediu para esperar, em segundos, num 429. */
  get esperarS(): number | undefined { return this.detalhe.esperarS; }
}

export interface AcaoHub {
  actionRequestId: string;
  pluginId: string;
  screenId: string;
  actionId: string;
  params: Record<string, string | number | boolean | null>;
  state: string;
  createdAt: string;
  expiresAt: string;
}

export interface ResultadoAcao { ok: boolean; message?: string }

/** `obsoleta`: o Gateway já tem versão igual ou mais nova; para o nosso fim é "já publicado". */
export type RespostaPublicacao = { estado: "publicada" } | { estado: "obsoleta" };

export interface ClienteHub {
  readonly pluginId: string;
  publicarCatalogo(doc: { version: number }): Promise<RespostaPublicacao>;
  publicarCurso(doc: { courseId: string; version: number }): Promise<RespostaPublicacao>;
  publicarAula(doc: { courseId: string; lessonId: string; version: number }): Promise<RespostaPublicacao>;
  publicarIcone(doc: { iconId: string; version: number }): Promise<RespostaPublicacao>;
  /** Long-poll de saída: `null` quando nada chegou no prazo. */
  proximaAcao(esperaMs: number, sinal?: AbortSignal): Promise<AcaoHub | null>;
  responderAcao(actionRequestId: string, resultado: ResultadoAcao): Promise<"ok" | "expirada">;
}

// 429 não entra: repetir na hora só piora (o limite da borda é por IP e é dividido com outros plugins).
// Quem chama decide esperar; aqui só se devolve o Retry-After.
const RETENTAVEL = new Set([502, 503, 504]);
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** Retry-After em segundos (número ou data), entre 5 s e 15 min; sem o cabeçalho, 60 s. */
export function esperaPedida(h: string | null): number {
  const n = Number(h);
  let s = 60;
  if (h && Number.isFinite(n) && n > 0) s = n;
  else if (h) { const t = Date.parse(h); if (!Number.isNaN(t)) s = Math.ceil((t - Date.now()) / 1000); }
  return Math.min(900, Math.max(5, s));
}
const curto = (t: unknown, max = 200): string | undefined =>
  typeof t === "string" ? t.replace(/[\r\n\t]+/g, " ").slice(0, max) : undefined;

export function criarClienteHub(o: OpcoesCliente): ClienteHub {
  let base: URL;
  try { base = new URL(o.url); } catch { throw new HubErro("HUB_URL não é um endereço válido."); }
  if (base.protocol !== "https:" && !(base.protocol === "http:" && LOOPBACK.has(base.hostname))) {
    throw new HubErro("HUB_URL precisa ser HTTPS (http só vale para 127.0.0.1/localhost).");
  }
  if (base.username || base.password) throw new HubErro("HUB_URL não pode conter credenciais.");

  const f: Fetch = o.fetch ?? ((url, init) => fetch(url, init));
  const esperar = o.esperar ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const agora = o.agora ?? Date.now;
  const prazoMs = o.prazoMs ?? 10_000;
  const maxTentativas = Math.max(1, o.tentativas ?? 3);
  const raiz = base.origin;
  const plugin = encodeURIComponent(o.pluginId);

  let token: { valor: string; expira: number } | null = null;
  let emVoo: Promise<string> | null = null;

  const basic = (id: string, segredo: string): string =>
    "Basic " + Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(segredo)}`, "utf8").toString("base64");

  async function pedirToken(): Promise<{ valor: string; expira: number }> {
    let segredo: string;
    try { segredo = await o.segredo(); } catch { throw new HubErro("Não consegui ler o segredo do Hub."); }
    if (!segredo) throw new HubErro("O segredo do Hub está vazio.");
    let r: Response;
    try {
      r = await f(`${raiz}/v1/oauth/token`, {
        method: "POST",
        headers: { authorization: basic(o.clientId, segredo), "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ grant_type: "client_credentials", scope: ESCOPOS.join(" ") }).toString(),
        signal: AbortSignal.timeout(prazoMs),
      });
    } catch { throw new HubErro("Gateway inacessível ao pedir o token."); }
    if (r.status === 401 || r.status === 400) throw new HubErro("O Gateway recusou a credencial.", { status: r.status });
    if (!r.ok) throw new HubErro(`O endpoint de token respondeu ${r.status}.`, { status: r.status });
    const corpo = (await r.json().catch(() => null)) as { access_token?: unknown; expires_in?: unknown } | null;
    if (!corpo || typeof corpo.access_token !== "string" || typeof corpo.expires_in !== "number") throw new HubErro("Resposta de token inválida.");
    return { valor: corpo.access_token, expira: agora() + corpo.expires_in * 1000 };
  }

  /** Renovação em voo única: vinte chamadas juntas pedem um token só. */
  async function obterToken(): Promise<string> {
    if (token && token.expira - 30_000 > agora()) return token.valor;
    emVoo ??= pedirToken().then((t) => { token = t; return t.valor; }).finally(() => { emVoo = null; });
    return emVoo;
  }

  interface Pedido {
    metodo: "GET" | "POST" | "PUT";
    caminho: string;
    corpo?: unknown;
    idempotencia?: string;
    prazoMs?: number;
    sinal?: AbortSignal;
  }

  async function chamar(p: Pedido): Promise<{ status: number; corpo: unknown }> {
    let ultimo: HubErro | null = null;
    let renovou = false;
    for (let tentativa = 1; tentativa <= maxTentativas; tentativa++) {
      let r: Response;
      try {
        const sinais = [AbortSignal.timeout(p.prazoMs ?? prazoMs)];
        if (p.sinal) sinais.push(p.sinal);
        r = await f(`${raiz}${p.caminho}`, {
          method: p.metodo,
          headers: {
            authorization: `Bearer ${await obterToken()}`,
            accept: "application/json",
            ...(p.corpo !== undefined ? { "content-type": "application/json" } : {}),
            ...(p.idempotencia ? { "idempotency-key": p.idempotencia } : {}),
          },
          ...(p.corpo !== undefined ? { body: JSON.stringify(p.corpo) } : {}),
          signal: AbortSignal.any(sinais),
        });
      } catch (e) {
        if (p.sinal?.aborted) throw new HubErro("Chamada cancelada.");
        if (e instanceof HubErro) throw e;
        ultimo = new HubErro("Gateway inacessível.", { tentativas: tentativa });
        if (tentativa < maxTentativas) await esperar(200 * 2 ** (tentativa - 1));
        continue;
      }
      if (r.status === 401 && !renovou) {
        // O Gateway de staging esquece os tokens ao reiniciar: pede outro e repete uma vez.
        renovou = true; token = null; tentativa--;
        continue;
      }
      if (r.status === 204) return { status: 204, corpo: null };
      const texto = await r.text().catch(() => "");
      let corpo: unknown = null;
      try { corpo = texto ? JSON.parse(texto) : null; } catch { corpo = null; }
      if (r.ok) return { status: r.status, corpo };
      const e = (corpo ?? {}) as { code?: unknown; message?: unknown; requestId?: unknown };
      const erro = new HubErro(curto(e.message) ?? `O Gateway respondeu ${r.status}.`, {
        status: r.status,
        ...(curto(e.code, 60) ? { codigo: curto(e.code, 60) as string } : {}),
        ...(curto(e.requestId, 80) ? { requestId: curto(e.requestId, 80) as string } : {}),
        tentativas: tentativa,
        ...(r.status === 429 ? { esperarS: esperaPedida(r.headers.get("retry-after")) } : {}),
      });
      if (!RETENTAVEL.has(r.status) || tentativa >= maxTentativas) throw erro;
      ultimo = erro;
      const pedida = Number(r.headers.get("retry-after"));
      await esperar(Math.min(5000, Number.isFinite(pedida) && pedida > 0 ? pedida * 1000 : 200 * 2 ** (tentativa - 1)));
    }
    throw ultimo ?? new HubErro("Falha ao falar com o Gateway.");
  }

  async function publicar(caminho: string, corpo: unknown, idempotencia: string): Promise<RespostaPublicacao> {
    try {
      await chamar({ metodo: "PUT", caminho: `/v1/plugins/${plugin}${caminho}`, corpo, idempotencia });
      return { estado: "publicada" };
    } catch (e) {
      if (e instanceof HubErro && e.codigo === "STALE_VERSION") return { estado: "obsoleta" };
      throw e;
    }
  }
  const seg = encodeURIComponent;

  return {
    pluginId: o.pluginId,
    publicarCatalogo: (d) => publicar("/course-catalog", d, `course-catalog:${d.version}`),
    publicarCurso: (d) => publicar(`/courses/${seg(d.courseId)}`, d, `course:${d.courseId}:${d.version}`),
    publicarAula: (d) => publicar(`/courses/${seg(d.courseId)}/lessons/${seg(d.lessonId)}`, d, `lesson:${d.courseId}:${d.lessonId}:${d.version}`),
    publicarIcone: (d) => publicar(`/icons/${seg(d.iconId)}`, d, `icon:${d.iconId}:${d.version}`),

    async proximaAcao(esperaMs, sinal) {
      const espera = Math.min(ESPERA_MAXIMA_ACAO_MS, Math.max(0, Math.floor(esperaMs)));
      const { status, corpo } = await chamar({
        metodo: "GET",
        caminho: `/v1/plugins/${plugin}/actions/next?waitMs=${espera}`,
        prazoMs: espera + 5000,
        ...(sinal ? { sinal } : {}),
      });
      if (status === 204 || !corpo) return null;
      const a = (corpo as { action?: AcaoHub }).action;
      if (!a || typeof a.actionRequestId !== "string" || typeof a.actionId !== "string") throw new HubErro("Resposta de ação inválida.");
      return { ...a, params: a.params ?? {} };
    },

    async responderAcao(actionRequestId, resultado) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(actionRequestId)) throw new HubErro("actionRequestId inválido.");
      try {
        await chamar({
          metodo: "POST",
          caminho: `/v1/plugins/${plugin}/actions/${actionRequestId}/result`,
          corpo: { ok: resultado.ok, ...(resultado.message ? { message: resultado.message.slice(0, 200) } : {}) },
          idempotencia: `action:${actionRequestId}`,
        });
        return "ok";
      } catch (e) {
        if (e instanceof HubErro && e.codigo === "ACTION_EXPIRED") return "expirada";
        throw e;
      }
    },
  };
}
