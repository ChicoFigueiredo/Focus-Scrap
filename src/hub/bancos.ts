/**
 * Os bancos dos cursos que o plugin serve. O painel só tem um curso ativo por
 * vez, mas o Hub oferece todos os que já têm banco no disco: cada um abre
 * sob demanda e fica aberto (SQLite em WAL aguenta o painel escrevendo ao lado).
 */
import type { Database } from "bun:sqlite";

export interface CursoHub { id: string; nome: string; plataforma: string; repositorio: string }

export interface BancoCurso { curso: CursoHub; db: Database; raiz: string }

export interface Bancos {
  /** Cursos que têm banco, na ordem de `cursos.json`. */
  listar(): BancoCurso[];
  abrir(cursoId: string): BancoCurso | null;
  fechar(): void;
}

export interface FonteBancos {
  cursos: readonly CursoHub[];
  /** `null` quando o curso ainda não tem banco (nunca foi capturado). */
  abrir: (c: CursoHub) => Database | null;
  raiz: (c: CursoHub) => string;
}

export function criarBancos(f: FonteBancos): Bancos {
  const abertos = new Map<string, BancoCurso>();
  const abrir = (id: string): BancoCurso | null => {
    const feito = abertos.get(id);
    if (feito) return feito;
    const curso = f.cursos.find((c) => c.id === id);
    if (!curso) return null;
    const db = f.abrir(curso);
    if (!db) return null;
    const b = { curso, db, raiz: f.raiz(curso) };
    abertos.set(id, b);
    return b;
  };
  return {
    abrir,
    listar: () => f.cursos.flatMap((c) => { const b = abrir(c.id); return b ? [b] : []; }),
    fechar() { for (const b of abertos.values()) b.db.close(); abertos.clear(); },
  };
}
