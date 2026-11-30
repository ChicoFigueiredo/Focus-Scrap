/**
 * Liga o plugin ao ambiente real: `config.ts`, o segredo em arquivo, os bancos
 * dos cursos e o servidor de mídia. Separado do serviço para o serviço ser
 * testável sem nada disso.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  BASE_DIR, HUB_ATIVO, HUB_CICLO_S, HUB_CLIENT_ID, HUB_CLIENT_SECRET, HUB_CLIENT_SECRET_FILE, HUB_MIDIA_HOST,
  HUB_MIDIA_PORT, HUB_PLUGIN_ID, HUB_URL, STATE_DIR, repositorioDe,
} from "../config.ts";
import { connect } from "../db.ts";
import { CURSOS } from "../cursos.ts";
import { criarBancos } from "./bancos.ts";
import { criarClienteHub } from "./cliente.ts";
import { iniciarMidia } from "./midia.ts";
import { criarServicoHub, type Armazem, type Publicados } from "./servico.ts";

const ARQ_PUBLICADOS = join(STATE_DIR, "hub-publicado.json");

/** O segredo é lido a cada pedido de token e nunca fica guardado. */
export function lerSegredoDoAmbiente(): string {
  if (HUB_CLIENT_SECRET_FILE) return readFileSync(HUB_CLIENT_SECRET_FILE, "utf8").trim();
  return HUB_CLIENT_SECRET ?? "";
}

function armazemEmArquivo(caminho: string): Armazem {
  return {
    ler(): Publicados {
      try { return JSON.parse(readFileSync(caminho, "utf8")) as Publicados; } catch { return {}; }
    },
    gravar(p) {
      mkdirSync(STATE_DIR, { recursive: true });
      const tmp = `${caminho}.tmp`;
      writeFileSync(tmp, JSON.stringify(p));
      renameSync(tmp, caminho);
    },
  };
}

export interface HubIniciado { parar(): void }

/**
 * Liga o Hub se `HUB_ATIVO=1` e a configuração estiver completa. Configuração
 * faltando desliga só o Hub, com uma linha clara: o painel sobe do mesmo jeito.
 */
export function iniciarHub(log: (l: string) => void = console.log): HubIniciado | null {
  if (!HUB_ATIVO) return null;
  if (!HUB_CLIENT_ID || (!HUB_CLIENT_SECRET_FILE && !HUB_CLIENT_SECRET)) {
    log("  hub: HUB_ATIVO=1, mas faltam HUB_CLIENT_ID e o segredo (HUB_CLIENT_SECRET_FILE). Hub desligado.");
    return null;
  }
  if (HUB_CLIENT_SECRET_FILE) {
    const modo = existsSync(HUB_CLIENT_SECRET_FILE) ? statSync(HUB_CLIENT_SECRET_FILE).mode & 0o077 : 0;
    if (modo !== 0) log(`  hub: aviso: ${HUB_CLIENT_SECRET_FILE} é legível por outros usuários (use chmod 600).`);
  }
  let hub;
  try {
    hub = criarClienteHub({ url: HUB_URL, pluginId: HUB_PLUGIN_ID, clientId: HUB_CLIENT_ID, segredo: lerSegredoDoAmbiente });
  } catch (e) {
    log(`  hub: configuração inválida (${e instanceof Error ? e.message : String(e)}). Hub desligado.`);
    return null;
  }

  const bancos = criarBancos({
    cursos: CURSOS,
    raiz: (c) => repositorioDe(CURSOS.find((x) => x.id === c.id)!),
    abrir: (c) => {
      const caminho = join(BASE_DIR, CURSOS.find((x) => x.id === c.id)!.banco);
      return existsSync(caminho) ? (connect(caminho) as Database) : null;
    },
  });
  const midia = iniciarMidia(bancos, HUB_MIDIA_HOST, HUB_MIDIA_PORT);
  if (midia) log(`  hub: mídia em http://${HUB_MIDIA_HOST}:${midia.porta} (o Gateway busca aqui, pelo túnel)`);
  else log(`  hub: porta ${HUB_MIDIA_PORT} ocupada; as aulas aparecem, mas o vídeo não abre.`);

  const servico = criarServicoHub(hub, {
    bancos, armazem: armazemEmArquivo(ARQ_PUBLICADOS), cicloS: HUB_CICLO_S, log,
    icone: () => readFileSync(join(BASE_DIR, "pwa", "icone.svg"), "utf8"),
  });
  servico.iniciar();
  log(`  hub: plugin ${HUB_PLUGIN_ID} publicando em ${HUB_URL}`);
  return { parar() { servico.parar(); midia?.parar(); bancos.fechar(); } };
}
