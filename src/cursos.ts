/**
 * Cursos que o focus-scrap acompanha — a lista fica em `cursos.json` na raiz,
 * lida pelos dois lados (TS e Python), para nunca saírem de sincronia.
 *
 * Cada curso tem o seu acervo (`repositorio`), a sua pasta dentro dele e o seu
 * banco. "Marketing digital" é o primeiro e o padrão: é o curso original deste
 * projeto, e com ele ativo tudo funciona exatamente como antes (mesmo
 * `focus.db`, mesmo acervo).
 *
 * Qual curso está ativo, em ordem: `FOCUS_CURSO` no ambiente (é assim que o
 * painel passa o curso para as tarefas que dispara), depois `state/curso_ativo`
 * (a última escolha no combo do painel), depois o `padrao` do json.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RAIZ = dirname(dirname(fileURLToPath(import.meta.url)));
const ARQ_ATIVO = join(RAIZ, "state", "curso_ativo");

export type Plataforma = "focus" | "udemy";

export interface Curso {
  id: string;
  nome: string;
  plataforma: Plataforma;
  /** Raiz do acervo deste curso no disco de estudo. */
  repositorio: string;
  /** Pasta do curso dentro do acervo ("." = a própria raiz). */
  pasta: string;
  /** Nome do arquivo SQLite, na raiz do projeto. */
  banco: string;
  url?: string;
}

const DADOS = JSON.parse(readFileSync(join(RAIZ, "cursos.json"), "utf-8")) as {
  padrao: string;
  cursos: Curso[];
};

export const CURSOS: readonly Curso[] = DADOS.cursos;

export function acharCurso(id: string | null | undefined): Curso | undefined {
  return CURSOS.find((c) => c.id === id);
}

function lerAtivoSalvo(): string | null {
  try { return existsSync(ARQ_ATIVO) ? readFileSync(ARQ_ATIVO, "utf-8").trim() : null; }
  catch { return null; }
}

/** Resolve o curso ativo deste processo. Id desconhecido cai no padrão. */
export function cursoInicial(): Curso {
  return acharCurso(process.env.FOCUS_CURSO)
    ?? acharCurso(lerAtivoSalvo())
    ?? acharCurso(DADOS.padrao)
    ?? CURSOS[0]!;
}

/** Grava a escolha do combo para o próximo processo que abrir sem `FOCUS_CURSO`. */
export function salvarAtivo(id: string): void {
  mkdirSync(dirname(ARQ_ATIVO), { recursive: true });
  writeFileSync(ARQ_ATIVO, id + "\n");
}
