/**
 * Curso da Udemy — login pela pessoa, catálogo e só o que vem sem proteção.
 *
 * Regras, sem exceção:
 *
 * - **A senha nunca passa por aqui.** `udemyLogin` abre o Google Chrome
 *   VISÍVEL, num perfil próprio (`state/udemy-perfil`), e espera a pessoa
 *   entrar sozinha. O programa não lê, não pede e não grava credencial: só o
 *   perfil do navegador guarda a sessão, como em qualquer Chrome.
 * - **DRM não se contorna.** Vídeo com licença Widevine/EME
 *   (`media_license_token` no asset) é registrado como protegido e fica de
 *   fora. Vídeo também não é baixado quando vem sem DRM: o caminho para
 *   assistir offline é o app oficial da Udemy.
 * - **Baixa-se só o que a plataforma já entrega como arquivo:** anexos
 *   (recursos da aula), artigos (texto) e legendas.
 *
 * As chamadas à API saem de dentro da página logada (`fetch` no contexto da
 * aba), com os cookies dela — a mesma coisa que o site faz ao abrir o player.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";

import { CURSO, REPOSITORY, STATE_DIR } from "./config.ts";

const PERFIL = join(STATE_DIR, "udemy-perfil");
const BASE = "https://www.udemy.com";

/** Slug do curso a partir da URL do cursos.json. */
function slug(): string {
  const m = (CURSO.url ?? "").match(/\/course\/([^/]+)/);
  if (!m) throw new Error(`curso ${CURSO.id} sem URL da Udemy no cursos.json`);
  return m[1]!;
}

async function abrir(): Promise<{ ctx: BrowserContext; page: Page }> {
  mkdirSync(PERFIL, { recursive: true });
  // Chrome de verdade, visível: é a pessoa quem entra, e o Cloudflare da Udemy
  // trata melhor um navegador comum do que o Chromium de teste.
  const ctx = await chromium.launchPersistentContext(PERFIL, {
    channel: "chrome",
    headless: false,
    viewport: null,
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  return { ctx, page };
}

/** Pergunta à própria Udemy se a sessão está de pé (sem olhar cookie nenhum). */
async function logado(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    try {
      const r = await fetch("/api-2.0/contexts/me/?header=true", { credentials: "include" });
      if (!r.ok) return false;
      const j = await r.json();
      return !!j?.header?.isLoggedIn;
    } catch { return false; }
  });
}

/** Abre o navegador e espera a pessoa entrar. Até 15 min. */
export async function udemyLogin(log: (m: string) => void = console.log): Promise<boolean> {
  const { ctx, page } = await abrir();
  try {
    await page.goto(`${BASE}/course/${slug()}/learn/`, { waitUntil: "domcontentloaded" });
    if (await logado(page)) { log("✓ já está logado na Udemy"); return true; }
    log("Navegador aberto. Entre na Udemy por lá — este programa não vê a senha.");
    const limite = Date.now() + 15 * 60_000;
    while (Date.now() < limite) {
      await page.waitForTimeout(3000);
      if (page.isClosed()) break;
      if (page.url().startsWith(BASE) && (await logado(page).catch(() => false))) {
        log("✓ sessão da Udemy ativa (fica no perfil do navegador em state/udemy-perfil)");
        return true;
      }
    }
    log("✗ não detectei login em 15 min");
    return false;
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

// --- catálogo ---------------------------------------------------------------

interface Asset {
  id: number;
  asset_type: string;
  title?: string;
  filename?: string;
  time_estimation?: number;
  body?: string;
  media_license_token?: string | null;
  media_sources?: { type: string }[];
  captions?: { locale_id: string; url: string; title?: string; source?: string }[];
}
interface ItemCurriculo {
  _class: "chapter" | "lecture" | "quiz" | "practice";
  id: number;
  title: string;
  object_index?: number;
  asset?: Asset;
  supplementary_assets?: Asset[];
}

export interface RelatorioUdemy {
  curso: string;
  aulas: number;
  videos: number;
  videosComDrm: number;
  videosSemDrm: number;
  arquivos: string[];
  pulados: string[];
}

const limpar = (s: string) => s.replace(/[\\/:*?"<>|]/g, "-").replace(/\s+/g, " ").trim().slice(0, 120);
const dd = (n: number) => String(n).padStart(2, "0");

async function api<T>(page: Page, caminho: string): Promise<T> {
  const r = await page.evaluate(async (url) => {
    const res = await fetch(url, { credentials: "include", headers: { Accept: "application/json" } });
    return { status: res.status, corpo: await res.text() };
  }, caminho);
  if (r.status !== 200) throw new Error(`${caminho} → HTTP ${r.status}: ${r.corpo.slice(0, 200)}`);
  return JSON.parse(r.corpo) as T;
}

/**
 * Baixa um arquivo que a Udemy entrega como link (CDN assinado) e grava no
 * acervo. Pelo `request` do contexto: leva os cookies da sessão e não esbarra
 * no CORS que um `fetch` da página teria com o domínio do CDN.
 */
async function baixar(page: Page, url: string, destino: string): Promise<number> {
  const r = await page.context().request.get(url.startsWith("/") ? BASE + url : url);
  if (!r.ok()) throw new Error(`HTTP ${r.status()}`);
  const dados = await r.body();
  mkdirSync(join(destino, ".."), { recursive: true });
  writeFileSync(destino, dados);
  return dados.length;
}

export async function udemyCatalogar(log: (m: string) => void = console.log): Promise<RelatorioUdemy> {
  const { ctx, page } = await abrir();
  const rel: RelatorioUdemy = { curso: "", aulas: 0, videos: 0, videosComDrm: 0, videosSemDrm: 0, arquivos: [], pulados: [] };
  try {
    await page.goto(`${BASE}/course/${slug()}/learn/`, { waitUntil: "domcontentloaded" });
    if (!(await logado(page))) throw new Error("sem sessão na Udemy — rode 'Entrar na Udemy' primeiro");

    const curso = await api<{ id: number; title: string }>(page,
      `/api-2.0/courses/${slug()}/?fields[course]=id,title`);
    rel.curso = curso.title;
    log(`curso: ${curso.title} (id ${curso.id})`);

    const campos = [
      "fields[chapter]=title,object_index",
      "fields[lecture]=title,object_index,asset,supplementary_assets",
      "fields[quiz]=title,object_index",
      "fields[practice]=title,object_index",
      "fields[asset]=asset_type,title,filename,time_estimation,body,captions,media_license_token,media_sources",
    ].join("&");
    const itens: ItemCurriculo[] = [];
    let prox: string | null =
      `/api-2.0/courses/${curso.id}/subscriber-curriculum-items/?page_size=200&${campos}`;
    while (prox) {
      const pag: { results: ItemCurriculo[]; next: string | null } = await api(page, prox);
      itens.push(...pag.results);
      prox = pag.next ? pag.next.replace(BASE, "") : null;
    }

    const raiz = join(REPOSITORY, CURSO.pasta);
    const indice: string[] = [`# ${curso.title}`, "", `Fonte: ${CURSO.url}`, ""];
    let secao = "00 - Introdução";
    for (const it of itens) {
      if (it._class === "chapter") {
        secao = `${dd(it.object_index ?? 0)} - ${limpar(it.title)}`;
        indice.push("", `## ${secao}`, "");
        continue;
      }
      if (it._class !== "lecture") { indice.push(`- (${it._class}) ${it.title}`); continue; }
      rel.aulas++;
      const nome = `${dd(it.object_index ?? 0)} - ${limpar(it.title)}`;
      const pasta = join(raiz, secao);
      const a = it.asset;
      const linha: string[] = [];

      if (a?.asset_type === "Video") {
        rel.videos++;
        // Token de licença = vídeo cifrado (Widevine/EME). Não há o que fazer
        // com ele além de registrar.
        const drm = !!a.media_license_token;
        if (drm) rel.videosComDrm++; else rel.videosSemDrm++;
        linha.push(drm ? "vídeo com DRM (só no app oficial)" : "vídeo (não baixado: use o app oficial)");
        for (const c of a.captions ?? []) {
          const arq = join(pasta, `${nome}.${c.locale_id}.vtt`);
          try { await baixar(page, c.url, arq); rel.arquivos.push(arq); linha.push(`legenda ${c.locale_id}`); }
          catch (e) { rel.pulados.push(`${nome}: legenda ${c.locale_id} — ${e}`); }
        }
      } else if (a?.asset_type === "Article" && a.body) {
        const arq = join(pasta, `${nome}.html`);
        mkdirSync(pasta, { recursive: true });
        writeFileSync(arq, `<!doctype html><meta charset="utf-8"><title>${it.title}</title>\n${a.body}`);
        rel.arquivos.push(arq); linha.push("artigo");
      } else if (a) {
        linha.push(a.asset_type);
      }

      for (const s of it.supplementary_assets ?? []) {
        if (s.asset_type !== "File" && s.asset_type !== "E-Book" && s.asset_type !== "Presentation") {
          linha.push(`recurso ${s.asset_type}: ${s.title ?? ""}`);
          continue;
        }
        try {
          const d = await api<{ download_urls?: Record<string, { file: string; label?: string }[]> }>(page,
            `/api-2.0/users/me/subscribed-courses/${curso.id}/lectures/${it.id}/supplementary-assets/${s.id}/?fields[asset]=download_urls`);
          const url = Object.values(d.download_urls ?? {}).flat()[0]?.file;
          if (!url) { rel.pulados.push(`${nome}: ${s.title} sem link de download`); continue; }
          const arq = join(pasta, "Recursos", limpar(s.filename ?? s.title ?? String(s.id)));
          await baixar(page, url, arq);
          rel.arquivos.push(arq); linha.push(`anexo: ${s.filename ?? s.title}`);
        } catch (e) { rel.pulados.push(`${nome}: ${s.title} — ${e}`); }
      }

      indice.push(`- ${nome}${linha.length ? " — " + linha.join(" · ") : ""}`);
      log(`  ${secao} / ${nome}: ${linha.join(" · ") || "—"}`);
    }

    mkdirSync(raiz, { recursive: true });
    const arqIndice = join(raiz, "00 - Índice do curso.md");
    writeFileSync(arqIndice, indice.join("\n") + "\n");
    rel.arquivos.push(arqIndice);
    return rel;
  } finally {
    await ctx.close().catch(() => undefined);
  }
}
