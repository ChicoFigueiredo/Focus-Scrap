/**
 * Configuração central do focus-scrap (lado TypeScript).
 *
 * O Bun carrega o `.env` da raiz automaticamente em `process.env` — não há
 * dependência de dotenv. O lado Python lê o MESMO arquivo (py/focus/config.py),
 * então toda variável nova deve entrar nos dois e no `.env.example`.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { cursoInicial, type Curso } from "./cursos.ts";

// --- Caminhos -----------------------------------------------------------
export const BASE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
export const STATE_DIR = join(BASE_DIR, "state");

// --- Curso ativo ----------------------------------------------------------
// Os três caminhos abaixo dependem do curso (ver src/cursos.ts). São `let` de
// propósito: módulos ES exportam ligações vivas, então quando o painel troca
// de curso com `ativarCurso`, quem importou `REPOSITORY` já enxerga o novo
// valor na próxima leitura — sem reiniciar o processo.
//
// Marketing digital (o padrão) continua com os mesmos valores de sempre:
// focus.db na raiz, acervo em /mnt/e/Marketing/Focus (o symlink `repository`
// aponta para lá) e a pasta abreviada à mão por quem organizou o disco —
// respeitar o que já existe importa mais do que gerar um nome novo, senão o
// acervo racha em duas pastas.
export let CURSO: Curso = cursoInicial();
export let DB_PATH = "";
export let REPOSITORY = "";
export let CURSO_PASTA = "";

/** Raiz do acervo de um curso (o Hub serve cursos que não são o ativo do painel). */
export function repositorioDe(c: Curso): string {
  return c.id === "marketing" ? join(BASE_DIR, "repository") : c.repositorio;
}

export function ativarCurso(c: Curso): void {
  CURSO = c;
  DB_PATH = join(BASE_DIR, c.banco);
  REPOSITORY = repositorioDe(c);
  CURSO_PASTA = c.id === "marketing" ? (process.env.FOCUS_CURSO_PASTA ?? c.pasta) : c.pasta;
}
ativarCurso(CURSO);

// --- Alvos --------------------------------------------------------------
// Dois sistemas distintos, sessões independentes, MESMAS credenciais:
//
//   portal  faculdadefocus.com.br      Next.js + JWT (POST api.grupofocus.com.br/sessions)
//           → É AQUI que o curso a capturar é acessado, em
//             /aluno/<slug>/meus-cursos/<enrollment>/aulas/<disciplina>.
//   ava     ava.faculdadefocus.edu.br  Moodle ("AVA - Pós-Graduação (2025)")
//           → Secundário. Link no menu do portal, mas NÃO é onde está o curso
//             desta matrícula. Mantido porque o login funciona e pode ter
//             material de outras turmas.
//
// (Existe ainda faculdadefocus.jacad.com.br — AVA da GRADUAÇÃO, sistema JACAD.
//  Fora de escopo: o curso matriculado nesta conta é de pós.)
//
// O mapa completo das rotas e do pipeline de mídia está em docs/reconhecimento.md.
export const PORTAL_URL = process.env.FOCUS_BASE_URL ?? "https://faculdadefocus.com.br";
export const AVA_URL = process.env.FOCUS_AVA_URL ?? "https://ava.faculdadefocus.edu.br";

export const USER = process.env.FOCUS_USER ?? "";
export const PASSWORD = process.env.FOCUS_PASSWORD ?? "";

/** Sessão salva por alvo — não compartilham cookie nem SSO. */
export const STORAGE_STATE = {
  portal: join(STATE_DIR, "portal_state.json"),
  ava: join(STATE_DIR, "ava_state.json"),
} as const;

export type Target = keyof typeof STORAGE_STATE;

// --- Agente (decisões não-determinísticas na página) --------------------
// FOCUS_AGENT_URL aponta o agente para o IA Hub (http://cerebro...:4000/v1, chave em
// FOCUS_AGENT_KEY e modelo nuvem-gpt-4o-mini). Vazio = OpenRouter direto, como antes.
export const AGENT_URL = (process.env.FOCUS_AGENT_URL ?? "https://openrouter.ai/api/v1").replace(/\/+$/, "");
export const OPENROUTER_API_KEY = process.env.FOCUS_AGENT_KEY || (process.env.OPENROUTER_API_KEY ?? "");
export const AGENT_MODEL = process.env.FOCUS_AGENT_MODEL ?? "openai/gpt-4o-mini";
/** DOM podado enviado ao modelo é truncado neste limite (custo por chamada). */
export const AGENT_MAX_DOM_CHARS = Number(process.env.FOCUS_AGENT_MAX_DOM ?? 12_000);

// --- Painel -------------------------------------------------------------
export const PANEL_HOST = process.env.FOCUS_PANEL_HOST ?? "127.0.0.1";
export const PANEL_PORT = Number(process.env.FOCUS_PANEL_PORT ?? 7788);

// --- Chico Hub ("Aulas do Chico") ---------------------------------------
// O plugin publica cursos, aulas e legendas no Gateway e recebe de volta o
// progresso de quem assiste no celular. Desligado por padrão: sem HUB_ATIVO=1
// o painel sobe exatamente como sempre. O segredo vem de arquivo (preferido) ou
// variável e nunca é guardado nem registrado em log.
export const HUB_ATIVO = process.env.HUB_ATIVO === "1";
export const HUB_URL = process.env.HUB_URL ?? "https://hub.chicofigueiredo.com.br";
export const HUB_PLUGIN_ID = process.env.HUB_PLUGIN_ID ?? "br.chico.aulas";
export const HUB_CLIENT_ID = process.env.HUB_CLIENT_ID;
export const HUB_CLIENT_SECRET = process.env.HUB_CLIENT_SECRET;
export const HUB_CLIENT_SECRET_FILE = process.env.HUB_CLIENT_SECRET_FILE;
/** De quanto em quanto tempo olhar o banco atrás do que mudou (captura nova, progresso feito no painel web). */
export const HUB_CICLO_S = Number(process.env.HUB_CICLO_S ?? 60);
/**
 * Servidor de mídia do Hub: o Gateway busca aqui os vídeos e legendas (com
 * Range). Escuta só em loopback por padrão e não tem login: quem chega até ele
 * pelo túnel já é o Gateway, e só se serve o que o banco lista como aula.
 */
export const HUB_MIDIA_HOST = process.env.HUB_MIDIA_HOST ?? "127.0.0.1";
export const HUB_MIDIA_PORT = Number(process.env.HUB_MIDIA_PORT ?? 7789);

export const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0 Safari/537.36";

/** Falha cedo e com mensagem útil quando falta credencial. */
export function requireCredentials(): { user: string; password: string } {
  if (!USER || !PASSWORD) {
    throw new Error(
      "FOCUS_USER e FOCUS_PASSWORD não estão no .env — copie de .env.example e preencha.",
    );
  }
  return { user: USER, password: PASSWORD };
}
