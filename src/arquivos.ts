/**
 * Arquivos do acervo servidos por HTTP: o painel (curso ativo) e o Hub (qualquer
 * curso, ver hub/midia.ts) usam as mesmas funções. A raiz do acervo entra como
 * parâmetro, e não como a constante do curso ativo, porque o Hub serve cursos
 * que não são o que o painel tem aberto.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

const TIPOS: Record<string, string> = {
  ".mp4": "video/mp4", ".webm": "video/webm", ".mkv": "video/x-matroska",
  ".pdf": "application/pdf", ".html": "text/html; charset=utf-8", ".srt": "text/plain; charset=utf-8",
  ".vtt": "text/vtt; charset=utf-8", ".txt": "text/plain; charset=utf-8",
};

export function mime(caminho: string): string {
  const p = caminho.lastIndexOf(".");
  return TIPOS[caminho.slice(p).toLowerCase()] ?? "application/octet-stream";
}

/** Serve um arquivo do acervo com suporte a Range (seek no player). */
export function servirArquivo(raiz: string, relPath: string, req: Request): Response {
  // Impede escapar da raiz do acervo por "..".
  const alvo = join(raiz, relPath);
  if (!alvo.startsWith(raiz) || !existsSync(alvo)) return new Response("não encontrado", { status: 404 });

  const tamanho = statSync(alvo).size;
  const tipo = mime(alvo);
  const range = req.headers.get("range");

  if (!range) {
    return new Response(Bun.file(alvo), {
      headers: {
        "Content-Type": tipo, "Content-Length": String(tamanho), "Accept-Ranges": "bytes",
        // HTML do acervo (artigos da Udemy) abre no iframe do painel: sem script.
        ...(tipo.startsWith("text/html") ? { "Content-Security-Policy": "script-src 'none'" } : {}),
      },
    });
  }

  const m = /bytes=(\d*)-(\d*)/.exec(range);
  const inicio = m?.[1] ? Number(m[1]) : 0;
  const fim = m?.[2] ? Number(m[2]) : tamanho - 1;
  if (inicio >= tamanho || fim >= tamanho || inicio > fim)
    return new Response("range inválido", { status: 416, headers: { "Content-Range": `bytes */${tamanho}` } });

  return new Response(Bun.file(alvo).slice(inicio, fim + 1), {
    status: 206,
    headers: {
      "Content-Type": tipo,
      "Content-Range": `bytes ${inicio}-${fim}/${tamanho}`,
      "Content-Length": String(fim - inicio + 1),
      "Accept-Ranges": "bytes",
    },
  });
}

/**
 * Acha a legenda de um vídeo no disco.
 *
 * O acervo guarda a legenda ao lado do vídeo, com o mesmo nome: `X.mp4` →
 * `X.srt`. Alguns itens antigos têm `.vtt`, e a transcrição por Whisper também
 * escreve `-Fala.Cronometrada.txt` — este último não serve de faixa (não tem
 * tempo de fim), mas serve de texto.
 */
export function caminhoLegenda(raiz: string, relPath: string): string | null {
  const semExt = relPath.replace(/\.[^./]+$/, "");
  for (const ext of [".srt", ".vtt"]) {
    const p = join(raiz, semExt + ext);
    if (existsSync(p)) return p;
  }
  return null;
}

