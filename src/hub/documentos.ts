/**
 * Banco do Focus-Scrap → documentos do contrato de cursos do Hub (SDK 0.3, ADR-0008).
 *
 * Tudo aqui é função pura sobre um `Database` aberto: nada de rede nem de
 * estado global, então dá para testar com um banco em memória. O que o app
 * enxerga é o contrato (`Course`, `Lesson`), nunca o formato interno do banco:
 * `livro` vira `book`, `texto` vira `text`, os ids ganham prefixo e a mídia é um
 * caminho relativo (`/hub/<curso>/media/<item>`) que o Gateway repassa pelo
 * servidor de mídia (hub/midia.ts).
 */
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { caminhoLegenda, mime } from "../arquivos.ts";

export type TipoAula = "video" | "pdf" | "book" | "text";

const TIPOS: Record<string, TipoAula> = { video: "video", pdf: "pdf", livro: "book", texto: "text" };

export interface AulaEntrada {
  lessonId: string; kind: TipoAula; title: string; durationSec?: number;
  available: boolean; seen?: boolean; positionSec?: number; updatedAt?: string;
}
export interface CursoDoc {
  schemaVersion: 1; courseId: string; version: number; title: string; subtitle?: string; resume?: string;
  disciplines: { id: string; title: string; modules: { id: string; title: string; lessons: AulaEntrada[] }[] }[];
}
export interface AulaDoc {
  schemaVersion: 1; courseId: string; lessonId: string; version: number; kind: TipoAula; title: string;
  subtitle?: string; available: boolean; reason?: string; durationSec?: number;
  media?: { path: string; mimeType: string; bytes?: number };
  tracks?: { id: string; label: string; language: string; origin: "official" | "transcribed"; path: string }[];
  related?: { lessonId: string; kind: TipoAula; title: string }[];
}
export interface CatalogoDoc {
  schemaVersion: 1; screenId: string; version: number;
  courses: { courseId: string; title: string; subtitle?: string; iconId?: string; lessonCount?: number; seenCount?: number; durationSec?: number }[];
}

/** Sem a versão: é o que o publicador compara para saber se algo mudou. */
export type SemVersao<T> = Omit<T, "version">;

/** Identificador de aula no contrato: `i317` (item 317 do banco do curso). */
export const idAula = (itemId: number): string => `i${itemId}`;
/** O inverso; `null` se não for um id nosso. */
export function itemDeAula(lessonId: string): number | null {
  const m = /^i(\d{1,12})$/.exec(lessonId);
  return m ? Number(m[1]) : null;
}
const chaveProgresso = (itemId: number): string => `i:${itemId}`;

export const caminhoMidia = (cursoId: string, itemId: number): string => `/hub/${cursoId}/media/${itemId}`;
export const caminhoLegendaHub = (cursoId: string, itemId: number): string => `/hub/${cursoId}/legenda/${itemId}`;

/** Corta no limite do contrato sem partir no meio de uma palavra à toa. */
const cortar = (t: string, max: number): string => {
  const s = t.replace(/\s+/g, " ").trim() || "(sem título)";
  return s.length <= max ? s : s.slice(0, max - 1).trimEnd() + "…";
};
/** Segundos inteiros; `undefined` quando o banco não sabe. */
const seg = (d: number | null | undefined): number | undefined =>
  d != null && Number.isFinite(d) && d > 0 ? Math.min(1_000_000, Math.round(d)) : undefined;
/** SQLite guarda `datetime('now')` em UTC sem fuso: vira ISO 8601. */
const iso = (t: string | null | undefined): string | undefined => {
  if (!t) return undefined;
  const d = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : t.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
};

interface Linha {
  disc_id: number; disc_nome: string; mod_id: number | null; mod_nome: string | null;
  item_id: number | null; kind: string; title: string; duration: number | null;
  download_status: string; rel_path: string | null;
  p_seconds: number | null; p_done: number | null; p_at: string | null;
}

function linhas(db: Database): Linha[] {
  return db.query<Linha, []>(`
    SELECT d.id AS disc_id, d.name AS disc_nome, m.id AS mod_id, m.name AS mod_nome,
           i.id AS item_id, i.kind, i.title, i.duration, i.download_status, i.rel_path,
           p.seconds AS p_seconds, p.done AS p_done, p.updated_at AS p_at
      FROM disciplines d
      LEFT JOIN modules m ON m.discipline_id = d.id
      LEFT JOIN items   i ON i.module_id = m.id
      LEFT JOIN progress p ON p.chave = 'i:' || i.id
     ORDER BY d.position, m.position, i.position
  `).all();
}

/** Mais recente entre os tempos de progresso: é o item que o app oferece em "continuar". */
function maisRecente(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && (b === undefined || a > b);
}

export interface Resumo { aulas: number; vistas: number; duracaoSec: number }

/** A árvore do curso com o progresso de quem assiste. Disciplina ou módulo sem aula também vão (a árvore é a do curso). */
export function montarCurso(db: Database, c: { id: string; nome: string }): { doc: SemVersao<CursoDoc>; resumo: Resumo } {
  const discs: CursoDoc["disciplines"] = [];
  const porDisc = new Map<number, CursoDoc["disciplines"][number]>();
  const porMod = new Map<number, CursoDoc["disciplines"][number]["modules"][number]>();
  let resume: string | undefined;
  let resumeEm: string | undefined;
  const resumo: Resumo = { aulas: 0, vistas: 0, duracaoSec: 0 };

  for (const r of linhas(db)) {
    let d = porDisc.get(r.disc_id);
    if (!d) {
      d = { id: `d${r.disc_id}`, title: cortar(r.disc_nome, 120), modules: [] };
      porDisc.set(r.disc_id, d);
      discs.push(d);
    }
    if (r.mod_id === null) continue;
    let m = porMod.get(r.mod_id);
    if (!m) {
      m = { id: `m${r.mod_id}`, title: cortar(r.mod_nome ?? "", 120), lessons: [] };
      porMod.set(r.mod_id, m);
      d.modules.push(m);
    }
    if (r.item_id === null) continue;
    const kind = TIPOS[r.kind];
    if (!kind) continue;
    if (m.lessons.length >= 200) continue; // teto do contrato por módulo
    const durationSec = seg(r.duration);
    const visto = r.p_done === 1;
    const pos = r.p_seconds != null && r.p_seconds > 0 ? Math.min(1_000_000, Math.round(r.p_seconds * 10) / 10) : undefined;
    const em = iso(r.p_at);
    const aula: AulaEntrada = {
      lessonId: idAula(r.item_id), kind, title: cortar(r.title, 160),
      available: r.download_status === "done" && !!r.rel_path,
      ...(durationSec !== undefined ? { durationSec } : {}),
      ...(r.p_done !== null ? { seen: visto } : {}),
      ...(pos !== undefined ? { positionSec: pos } : {}),
      ...(em !== undefined && r.p_done !== null ? { updatedAt: em } : {}),
    };
    m.lessons.push(aula);
    resumo.aulas++;
    if (visto) resumo.vistas++;
    resumo.duracaoSec += durationSec ?? 0;
    if (r.p_done !== null && aula.available && maisRecente(em, resumeEm)) { resume = aula.lessonId; resumeEm = em; }
  }

  // O contrato não admite módulo vazio de disciplina nem disciplina sem módulo: o que não tem conteúdo sai.
  const doc: SemVersao<CursoDoc> = {
    schemaVersion: 1, courseId: c.id, title: cortar(c.nome, 80),
    ...(resume ? { resume } : {}),
    disciplines: discs.map((d) => ({ ...d, modules: d.modules.filter((m) => m.lessons.length > 0) })).filter((d) => d.modules.length > 0).slice(0, 60),
  };
  return { doc, resumo };
}

interface ItemLinha {
  id: number; module_id: number; kind: string; title: string; duration: number | null; bytes: number;
  download_status: string; transcribe_status: string; subtitle_url: string | null; rel_path: string | null;
  mod_nome: string; disc_nome: string;
}

/** Uma aula. `null` quando o item não existe (ou é de um tipo que o contrato não conhece). */
export function montarAula(db: Database, c: { id: string; repositorio: string }, itemId: number, raiz: string): SemVersao<AulaDoc> | null {
  const r = db.query<ItemLinha, [number]>(`
    SELECT i.id, i.module_id, i.kind, i.title, i.duration, i.bytes, i.download_status, i.transcribe_status,
           i.subtitle_url, i.rel_path, m.name AS mod_nome, d.name AS disc_nome
      FROM items i JOIN modules m ON m.id = i.module_id JOIN disciplines d ON d.id = m.discipline_id
     WHERE i.id = ?`).get(itemId);
  if (!r) return null;
  const kind = TIPOS[r.kind];
  if (!kind) return null;

  const base = {
    schemaVersion: 1 as const, courseId: c.id, lessonId: idAula(r.id), kind, title: cortar(r.title, 160),
    subtitle: cortar(`${r.disc_nome} · ${r.mod_nome}`, 200),
  };
  const durationSec = seg(r.duration);
  const noDisco = r.download_status === "done" && !!r.rel_path && existsSync(join(raiz, r.rel_path));
  if (!noDisco) {
    return { ...base, available: false, reason: r.download_status === "error" ? "Falha ao capturar este arquivo." : "Ainda não capturada.", ...(durationSec !== undefined ? { durationSec } : {}) };
  }

  const tracks: NonNullable<AulaDoc["tracks"]> = [];
  if (kind === "video" && caminhoLegenda(raiz, r.rel_path!)) {
    const oficial = !!r.subtitle_url && r.transcribe_status !== "done";
    tracks.push({
      id: "pt", label: oficial ? "Português" : "Português (transcrita)", language: "pt-BR",
      origin: oficial ? "official" : "transcribed", path: caminhoLegendaHub(c.id, r.id),
    });
  }

  // Aulas ligadas: as outras do mesmo módulo, na ordem em que aparecem.
  const irmas = db.query<{ id: number; kind: string; title: string }, [number, number]>(
    `SELECT id, kind, title FROM items WHERE module_id = ? AND id <> ? ORDER BY position LIMIT 20`).all(r.module_id, r.id)
    .flatMap((o) => (TIPOS[o.kind] ? [{ lessonId: idAula(o.id), kind: TIPOS[o.kind]!, title: cortar(o.title, 160) }] : []));

  return {
    ...base, available: true,
    ...(durationSec !== undefined ? { durationSec } : {}),
    media: { path: caminhoMidia(c.id, r.id), mimeType: mime(r.rel_path!).split(";")[0]!, ...(r.bytes > 0 ? { bytes: r.bytes } : {}) },
    ...(tracks.length ? { tracks } : {}),
    ...(irmas.length ? { related: irmas } : {}),
  };
}

export const SCREEN_ID = "aulas";
export const ICONE_ID = "aulas";

/** O catálogo do plugin: um cartão por curso que já tem banco. */
export function montarCatalogo(cursos: { id: string; nome: string; plataforma: string; resumo: Resumo }[]): SemVersao<CatalogoDoc> {
  return {
    schemaVersion: 1, screenId: SCREEN_ID,
    courses: cursos.slice(0, 50).map((c) => ({
      courseId: c.id, title: cortar(c.nome, 80), subtitle: c.plataforma === "udemy" ? "Udemy" : "Faculdade Focus",
      iconId: ICONE_ID, lessonCount: c.resumo.aulas, seenCount: c.resumo.vistas, durationSec: Math.min(100_000_000, c.resumo.duracaoSec),
    })),
  };
}

/** Parâmetros de `course.progress` já conferidos; `null` se algo não bate. */
export function lerProgressoAcao(p: Record<string, unknown>): { courseId: string; itemId: number; positionSec: number; seen: boolean } | null {
  const itemId = typeof p.lessonId === "string" ? itemDeAula(p.lessonId) : null;
  if (typeof p.courseId !== "string" || itemId === null) return null;
  const pos = Number(p.positionSec);
  if (!Number.isFinite(pos) || pos < 0 || pos > 1_000_000 || typeof p.seen !== "boolean") return null;
  return { courseId: p.courseId, itemId, positionSec: Math.round(pos * 10) / 10, seen: p.seen };
}

export { chaveProgresso };
