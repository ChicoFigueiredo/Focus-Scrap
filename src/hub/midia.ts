/**
 * Servidor de mídia do Hub. O Gateway repassa para cá os caminhos que uma aula
 * publicada nomeia (`/hub/<curso>/media/<item>` e `/hub/<curso>/legenda/<item>`),
 * com `Range`. Não há login: o que protege é o endereço (loopback, alcançado só
 * pelo túnel do Gateway) e a lista fechada — só sai o arquivo de um item que o
 * banco do curso tem como capturado, nunca um caminho que alguém digite.
 */
import { readFileSync } from "node:fs";
import { caminhoLegenda, servirArquivo } from "../arquivos.ts";
import { srtParaVtt } from "../legenda.ts";
import type { Bancos } from "./bancos.ts";

const ROTA = /^\/hub\/([a-z][a-z0-9-]{0,63})\/(media|legenda)\/(\d{1,12})$/;
const nao = (status: number, texto: string): Response => new Response(texto, { status });

export function criarManipuladorMidia(bancos: Bancos): (req: Request) => Response {
  return (req) => {
    if (req.method !== "GET" && req.method !== "HEAD") return nao(405, "método não permitido");
    const m = ROTA.exec(new URL(req.url).pathname);
    if (!m) return nao(404, "não encontrado");
    const [, cursoId, tipo, idTexto] = m as unknown as [string, string, "media" | "legenda", string];
    const b = bancos.abrir(cursoId);
    if (!b) return nao(404, "curso desconhecido");
    const r = b.db.query<{ rel_path: string | null; download_status: string }, [number]>(
      `SELECT rel_path, download_status FROM items WHERE id=?`).get(Number(idTexto));
    if (!r?.rel_path || r.download_status !== "done") return nao(404, "sem arquivo");
    // O caminho vem do banco, mas um "..": recusa mesmo assim.
    if (r.rel_path.split(/[\\/]/).includes("..")) return nao(404, "sem arquivo");

    if (tipo === "media") return servirArquivo(b.raiz, r.rel_path, req);

    const leg = caminhoLegenda(b.raiz, r.rel_path);
    if (!leg) return nao(404, "sem legenda");
    return new Response(srtParaVtt(readFileSync(leg, "utf-8")), {
      headers: { "Content-Type": "text/vtt; charset=utf-8" },
    });
  };
}

/** Sobe o servidor. Porta ocupada não derruba nada: devolve `null` e o chamador registra. */
export function iniciarMidia(
  bancos: Bancos, host: string, porta: number,
): { parar(): void; porta: number } | null {
  try {
    const s = Bun.serve({ hostname: host, port: porta, fetch: criarManipuladorMidia(bancos) });
    return { porta: s.port ?? porta, parar: () => void s.stop(true) };
  } catch {
    return null;
  }
}
