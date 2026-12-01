/**
 * O plugin "Aulas do Chico" dentro do Focus-Scrap.
 *
 * Duas tarefas, ambas em segundo plano e sem lançar:
 *  - **publicar**: a cada ciclo, monta os documentos de cada curso (catálogo,
 *    árvore, aulas) e manda ao Gateway só o que mudou desde a última vez;
 *  - **ações**: busca no Gateway (long-poll de saída, sem porta aberta) o
 *    `course.progress` que o app grava e aplica no banco do curso. O Focus-Scrap
 *    é o único dono do progresso (ADR-0008, item 7): o app só pede.
 *
 * Regra de ouro: o Hub nunca atrapalha a captura nem o painel. Gateway fora do
 * ar vira uma linha de log e nova tentativa no próximo ciclo.
 */
import { createHash } from "node:crypto";
import { aplicarSync } from "../db.ts";
import type { Bancos } from "./bancos.ts";
import { HubErro, type AcaoHub, type ClienteHub, type ResultadoAcao } from "./cliente.ts";
import {
  ICONE_ID, SCREEN_ID, chaveProgresso, idAula, lerProgressoAcao, montarAula, montarCatalogo, montarCurso,
  type Resumo,
} from "./documentos.ts";

/** Último documento publicado de cada tipo: compara por resumo e guarda a versão usada. */
export type Publicados = Record<string, { digest: string; version: number }>;

export interface Armazem { ler(): Publicados; gravar(p: Publicados): void }

export interface OpcoesServico {
  bancos: Bancos;
  armazem: Armazem;
  /** SVG do ícone do plugin (arquivo do repositório). */
  icone: () => string;
  cicloS: number;
  log: (linha: string) => void;
  agora?: () => number;
  esperar?: (ms: number) => Promise<void>;
}

export interface ServicoHub {
  /** Publica agora o que mudou e devolve quando acabar. */
  publicar(): Promise<{ enviados: number; falhas: number }>;
  /** Aplica uma ação do app. Exposta para teste; o loop de ações a chama. */
  tratar(acao: AcaoHub): ResultadoAcao;
  iniciar(): void;
  parar(): void;
}

const ESPERA_ACAO_MS = 25_000;
/**
 * Intervalo mínimo entre dois pedidos ao Gateway. A borda (Caddy) limita por IP
 * e o limite é dividido com o IA Monitor e com o painel: a primeira publicação
 * (centenas de aulas) com 4 pedidos simultâneos estourou 60 pedidos em 3 s e a
 * VPS baniu o IP de casa. Um pedido por vez, no máximo ~4 por segundo.
 */
export const INTERVALO_MS = 250;
/** Falhas seguidas que encerram o ciclo (Gateway fora do ar: não adianta insistir). */
const FALHAS_SEGUIDAS_MAX = 3;
/** O estado em disco é salvo a cada tantos envios, para um ciclo interrompido não recomeçar do zero. */
const SALVAR_A_CADA = 10;
/** Depois de uma ação de progresso, republica a árvore logo (e não só no próximo ciclo). */
const DEBOUNCE_MS = 4000;

const resumirDoc = (doc: unknown): string => createHash("sha1").update(JSON.stringify(doc)).digest("hex");

export function criarServicoHub(hub: ClienteHub, o: OpcoesServico): ServicoHub {
  const agora = o.agora ?? Date.now;
  const esperar = o.esperar ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let publicados: Publicados | null = null;
  let emCurso: Promise<{ enviados: number; falhas: number }> | null = null;
  let parada: AbortController | null = null;
  let ciclo: ReturnType<typeof setInterval> | null = null;
  let adiado: ReturnType<typeof setTimeout> | null = null;

  const estado = (): Publicados => (publicados ??= o.armazem.ler());

  /** Versões só sobem; o relógio garante isso mesmo se o arquivo de estado se perder. */
  const proximaVersao = (anterior: number | undefined): number => Math.max((anterior ?? 0) + 1, Math.floor(agora() / 1000));

  let pausaAte = 0;
  let ultimoPedido = 0;
  let desdeSalvar = 0;

  /** Marca o ciclo como interrompido: o 429 pede espera, e falha em sequência para de insistir. */
  class Interrompido extends Error {}

  async function ritmo(): Promise<void> {
    const falta = ultimoPedido + INTERVALO_MS - agora();
    if (falta > 0) await esperar(falta);
    ultimoPedido = agora();
  }

  function salvar(forcar: boolean): void {
    if (desdeSalvar === 0 || (!forcar && desdeSalvar < SALVAR_A_CADA)) return;
    o.armazem.gravar(estado());
    desdeSalvar = 0;
  }

  async function enviar<T extends { version: number }>(
    chave: string, doc: Omit<T, "version">, publicar: (d: T) => Promise<unknown>, contagem: Contagem,
  ): Promise<void> {
    const digest = resumirDoc(doc);
    const antes = estado()[chave];
    if (antes?.digest === digest) return;
    const version = proximaVersao(antes?.version);
    await ritmo();
    try {
      await publicar({ ...doc, version } as T);
    } catch (e) {
      contagem.falhas++;
      contagem.seguidas++;
      if (e instanceof HubErro && e.status === 429) {
        const s = e.esperarS ?? 60;
        pausaAte = agora() + s * 1000;
        o.log(`  hub: o Gateway pediu calma (429); pauso a publicação por ${s} s.`);
        throw new Interrompido();
      }
      if (contagem.falhas === 1) o.log(`  hub: não consegui publicar ${chave}: ${e instanceof HubErro ? e.message : String(e)}`);
      if (contagem.seguidas >= FALHAS_SEGUIDAS_MAX) {
        pausaAte = agora() + 30_000;
        o.log(`  hub: ${FALHAS_SEGUIDAS_MAX} falhas seguidas; encerro este ciclo e tento de novo em 30 s.`);
        throw new Interrompido();
      }
      return;
    }
    contagem.seguidas = 0;
    estado()[chave] = { digest, version };
    contagem.enviados++;
    desdeSalvar++;
    salvar(false);
  }

  interface Contagem { enviados: number; falhas: number; seguidas: number }

  async function publicarTudo(so?: string): Promise<{ enviados: number; falhas: number }> {
    if (agora() < pausaAte) return { enviados: 0, falhas: 0 };
    const c: Contagem = { enviados: 0, falhas: 0, seguidas: 0 };
    const resumos: { id: string; nome: string; plataforma: string; resumo: Resumo }[] = [];
    try {
      const banco = o.bancos.listar();
      await enviar<{ schemaVersion: 1; iconId: string; version: number; format: "svg"; data: string }>(
        "icon", { schemaVersion: 1, iconId: ICONE_ID, format: "svg", data: o.icone() }, (d) => hub.publicarIcone(d), c);

      for (const b of banco) {
        const { doc, resumo } = montarCurso(b.db, b.curso);
        resumos.push({ id: b.curso.id, nome: b.curso.nome, plataforma: b.curso.plataforma, resumo });
        if (so && so !== b.curso.id) continue;
        const ids = b.db.query<{ id: number }, []>(`SELECT id FROM items`).all().map((r) => r.id);
        // Aulas antes da árvore: quando o app abre uma aula da árvore ela já existe. Uma por vez, no ritmo.
        for (const id of ids) {
          const aula = montarAula(b.db, b.curso, id, b.raiz);
          if (aula) await enviar(`lesson:${b.curso.id}:${idAula(id)}`, aula, (d: { courseId: string; lessonId: string; version: number }) => hub.publicarAula(d), c);
        }
        await enviar(`course:${b.curso.id}`, doc, (d: { courseId: string; version: number }) => hub.publicarCurso(d), c);
      }
      await enviar("catalog", montarCatalogo(resumos), (d: { version: number }) => hub.publicarCatalogo(d), c);
    } catch (e) {
      if (!(e instanceof Interrompido)) throw e;
    } finally {
      salvar(true);
    }
    return { enviados: c.enviados, falhas: c.falhas };
  }

  /** Uma publicação por vez: ciclo e ação não se atropelam. */
  function publicar(so?: string): Promise<{ enviados: number; falhas: number }> {
    emCurso = (emCurso ?? Promise.resolve({ enviados: 0, falhas: 0 }))
      .catch(() => ({ enviados: 0, falhas: 0 }))
      .then(() => publicarTudo(so))
      .catch((e) => { o.log(`  hub: falha ao publicar: ${String(e)}`); return { enviados: 0, falhas: 1 }; });
    return emCurso;
  }

  function tratar(acao: AcaoHub): ResultadoAcao {
    if (acao.actionId !== "course.progress" || acao.screenId !== SCREEN_ID) return { ok: false, message: "Ação desconhecida." };
    const p = lerProgressoAcao(acao.params);
    if (!p) return { ok: false, message: "Parâmetros inválidos." };
    const b = o.bancos.abrir(p.courseId);
    if (!b) return { ok: false, message: "Curso desconhecido." };
    const existe = b.db.query<{ id: number }, [number]>(`SELECT id FROM items WHERE id=?`).get(p.itemId);
    if (!existe) return { ok: false, message: "Aula desconhecida." };
    const r = aplicarSync(b.db, [{ t: "progresso", chave: chaveProgresso(p.itemId), segundos: p.positionSec, visto: p.seen }]);
    if (r.aplicadas !== 1) return { ok: false, message: "Não consegui gravar." };
    if (adiado) clearTimeout(adiado);
    adiado = setTimeout(() => { adiado = null; void publicar(p.courseId); }, DEBOUNCE_MS);
    return { ok: true };
  }

  async function lacoDeAcoes(sinal: AbortSignal): Promise<void> {
    let falhas = 0;
    while (!sinal.aborted) {
      let acao: AcaoHub | null;
      try {
        acao = await hub.proximaAcao(ESPERA_ACAO_MS, sinal);
        falhas = 0;
      } catch (e) {
        if (sinal.aborted) return;
        if (falhas === 0) o.log(`  hub: sem acesso às ações do app (${e instanceof HubErro ? e.message : String(e)}); tento de novo.`);
        falhas++;
        await esperar(Math.min(30_000, 1000 * 2 ** Math.min(falhas, 5)));
        continue;
      }
      if (!acao) continue;
      let resultado: ResultadoAcao;
      try { resultado = tratar(acao); } catch { resultado = { ok: false, message: "Falha ao aplicar." }; }
      try {
        const r = await hub.responderAcao(acao.actionRequestId, resultado);
        // Expirada: o app guarda na fila dele e reenvia; o que já gravamos fica.
        if (r === "expirada") o.log("  hub: ação expirou antes da resposta (o app reenvia).");
      } catch (e) {
        o.log(`  hub: não consegui responder uma ação (${e instanceof HubErro ? e.message : String(e)}).`);
      }
    }
  }

  return {
    publicar: () => publicar(),
    tratar,
    iniciar() {
      if (parada) return;
      parada = new AbortController();
      void publicar();
      ciclo = setInterval(() => void publicar(), Math.max(15, o.cicloS) * 1000);
      void lacoDeAcoes(parada.signal);
    },
    parar() {
      parada?.abort(); parada = null;
      if (ciclo) clearInterval(ciclo);
      if (adiado) clearTimeout(adiado);
      ciclo = adiado = null;
    },
  };
}
