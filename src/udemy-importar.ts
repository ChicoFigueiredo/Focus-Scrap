/**
 * Importa para o banco um curso da Udemy que já está no disco.
 *
 * A captura da Udemy não passa pelo scrape: o Cloudflare barra o navegador
 * automatizado, então o catálogo vem do Chrome da própria pessoa (extensão
 * Claude in Chrome), num JSON com o currículo e os anexos. Este módulo lê esse
 * JSON (`state/udemy-<curso>.json`, com cópia no acervo como
 * `catalogo-udemy.json`) e o que existe no acervo, e monta o mesmo esquema da
 * Focus — daí o painel, a transcrição e os Materiais Escritos funcionam sem
 * nenhum caso especial:
 *
 *   seção da Udemy  → disciplina (a "matéria" do combo)
 *   seção           → um único módulo com o mesmo nome
 *   aula em vídeo   → item `video`  (transcrição pendente até haver .srt)
 *   anexo PDF       → item `pdf`
 *   aula em texto   → item `texto`  (o HTML do artigo)
 *
 * Idempotente: rodar de novo só atualiza status e tamanho.
 */
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { CURSO, REPOSITORY, STATE_DIR } from "./config.ts";
import { log, upsertItem, type Kind } from "./db.ts";

interface Catalogo {
  curso: { id: number; title: string };
  arqs: { p: string }[];
  indice: ({ secao: string } & Partial<{ nome: string; tipo: string; min: number; anexos: string[]; outro: string }>)[];
}

export interface ResumoImportacao { secoes: number; videos: number; pdfs: number; textos: number; noDisco: number; faltando: string[]; transcritos: number }

function lerCatalogo(): Catalogo {
  for (const p of [join(STATE_DIR, `udemy-${CURSO.id}.json`), join(REPOSITORY, CURSO.pasta, "catalogo-udemy.json")])
    if (existsSync(p)) return JSON.parse(readFileSync(p, "utf-8"));
  throw new Error(`catálogo da Udemy não encontrado (state/udemy-${CURSO.id}.json)`);
}

const semPrefixo = (s: string) => s.replace(/^\d+\s*-\s*/, "");

/** Duração pelo ffprobe — o painel mostra e soma nas métricas. */
function duracao(arq: string): number | null {
  const r = Bun.spawnSync(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", arq]);
  const n = Number(r.stdout.toString().trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function importarUdemy(db: Database): ResumoImportacao {
  const cat = lerCatalogo();
  const r: ResumoImportacao = { secoes: 0, videos: 0, pdfs: 0, textos: 0, noDisco: 0, faltando: [], transcritos: 0 };
  const anexos = cat.arqs.map((a) => a.p);
  let proxAnexo = 0;
  const posPorModulo = new Map<number, number>();

  const garantirSecao = (secao: string): number => {
    const num = Number(secao.split(" - ")[0]);
    db.run(
      `INSERT INTO disciplines (id, enrollment_id, position, name, folder, scraped_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, folder=excluded.folder, scraped_at=excluded.scraped_at`,
      [num, cat.curso.id, num, semPrefixo(secao), secao]);
    db.run(
      `INSERT INTO modules (discipline_id, position, name, folder) VALUES (?, 1, ?, ?)
       ON CONFLICT(discipline_id, position) DO UPDATE SET name=excluded.name, folder=excluded.folder`,
      [num, semPrefixo(secao), secao]);
    return db.query<{ id: number }, [number]>(`SELECT id FROM modules WHERE discipline_id=? AND position=1`).get(num)!.id;
  };

  const registrar = (modId: number, kind: Kind, titulo: string, rel: string, origem: string) => {
    const pos = (posPorModulo.get(modId) ?? 0) + 1;
    posPorModulo.set(modId, pos);
    upsertItem(db, { module_id: modId, kind, position: pos, title: titulo, source_url: origem, rel_path: rel });
    const id = db.query<{ id: number }, [number, string, number]>(
      `SELECT id FROM items WHERE module_id=? AND kind=? AND position=?`).get(modId, kind, pos)!.id;
    const abs = join(REPOSITORY, rel);
    if (existsSync(abs)) {
      r.noDisco++;
      const legenda = kind === "video" && existsSync(abs.replace(/\.mp4$/i, ".srt"));
      if (legenda) r.transcritos++;
      db.run(
        `UPDATE items SET download_status='done', download_error=NULL, bytes=?,
                duration=COALESCE(duration, ?),
                transcribe_status=CASE WHEN ?='video' THEN (CASE WHEN ? THEN 'done'
                                       WHEN transcribe_status='done' THEN 'pending' ELSE transcribe_status END)
                                  ELSE 'skipped' END,
                updated_at=datetime('now') WHERE id=?`,
        [statSync(abs).size, kind === "video" ? duracao(abs) : null, kind, legenda ? 1 : 0, id]);
    } else {
      r.faltando.push(rel);
      db.run(`UPDATE items SET download_status='error', download_error='não está no disco — baixe pelo Chrome', transcribe_status=CASE WHEN ?='video' THEN transcribe_status ELSE 'skipped' END WHERE id=?`, [kind, id]);
    }
  };

  const tx = db.transaction(() => {
    const vistas = new Set<string>();
    for (const e of cat.indice) {
      if (!e.nome) continue;            // cabeçalho de seção ou quiz
      if (!vistas.has(e.secao)) { vistas.add(e.secao); r.secoes++; }
      const modId = garantirSecao(e.secao);
      const titulo = semPrefixo(e.nome);
      if (e.tipo === "Video") { r.videos++; registrar(modId, "video", titulo, `${e.secao}/${e.nome}.mp4`, "udemy:video"); }
      else { r.textos++; registrar(modId, "texto", titulo, `${e.secao}/${e.nome}.html`, "udemy:artigo"); }
      // O nome do arquivo vem mutilado pela Udemy ("Lista-das-li-es-e-descri-o"):
      // o título do item é o da aula a que o PDF pertence.
      const pdfs = (e.anexos ?? []).filter((a) => a.startsWith("anexo: "));
      pdfs.forEach((_, k) => {
        const rel = anexos[proxAnexo++];
        if (!rel) return;
        r.pdfs++;
        registrar(modId, "pdf", `${titulo} — PDF${pdfs.length > 1 ? ` ${k + 1}` : ""}`, rel, "udemy:anexo");
      });
    }
  });
  tx();
  log(db, "info", "udemy", `importou ${r.videos} vídeos, ${r.pdfs} PDFs e ${r.textos} textos em ${r.secoes} seções`);
  return r;
}
