import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { connect, upsertDiscipline, upsertItem, upsertModule, definirCaminho, marcarBaixado, aplicarSync } from "../src/db.ts";
import { criarBancos } from "../src/hub/bancos.ts";
import { HubErro, criarClienteHub, esperaPedida, type AcaoHub, type ClienteHub } from "../src/hub/cliente.ts";
import { itemDeAula, lerProgressoAcao, montarAula, montarCatalogo, montarCurso } from "../src/hub/documentos.ts";
import { criarManipuladorMidia } from "../src/hub/midia.ts";
import { criarServicoHub, type Publicados } from "../src/hub/servico.ts";

const pastas: string[] = [];
afterEach(() => { for (const p of pastas.splice(0)) rmSync(p, { recursive: true, force: true }); });

const SRT = "1\n00:00:01,000 --> 00:00:03,500\nOlá, turma.\n\n2\n00:00:04,000 --> 00:00:06,000\nVamos começar.\n";

/** Um curso com 1 disciplina, 1 módulo, um vídeo capturado com legenda, um PDF capturado e um vídeo pendente. */
function cenario() {
  const raiz = mkdtempSync(join(tmpdir(), "hub-"));
  pastas.push(raiz);
  mkdirSync(join(raiz, "d1"), { recursive: true });
  writeFileSync(join(raiz, "d1", "v1.mp4"), Buffer.from("0123456789".repeat(10)));
  writeFileSync(join(raiz, "d1", "v1.srt"), SRT);
  writeFileSync(join(raiz, "d1", "s1.pdf"), "%PDF-1.4");
  const db = connect(":memory:");
  upsertDiscipline(db, { id: 7, enrollment_id: 1, position: 1, name: "Fundamentos de Marketing", folder: "d1" });
  const mod = upsertModule(db, { discipline_id: 7, position: 1, name: "Unidade 1", folder: "d1" });
  const novo = (kind: "video" | "pdf", position: number, title: string): number => {
    upsertItem(db, { module_id: mod, kind, position, title, source_url: "https://x", subtitle_url: kind === "video" ? "https://x.vtt" : null });
    return db.query<{ id: number }, [number, string, number]>(`SELECT id FROM items WHERE module_id=? AND kind=? AND position=?`).get(mod, kind, position)!.id;
  };
  const v1 = novo("video", 1, "Aula 01");
  const s1 = novo("pdf", 2, "Slides");
  const v2 = novo("video", 3, "Aula 02");
  definirCaminho(db, v1, "d1/v1.mp4"); marcarBaixado(db, v1, 100);
  definirCaminho(db, s1, "d1/s1.pdf"); marcarBaixado(db, s1, 8);
  db.run(`UPDATE items SET duration=600 WHERE id=?`, [v1]);
  return { raiz, db, v1, s1, v2 };
}
const curso = { id: "marketing", nome: "Marketing digital", plataforma: "focus", repositorio: "" };

describe("documentos", () => {
  test("a árvore traduz tipos, ids e disponibilidade", () => {
    const { db, v1, s1, v2 } = cenario();
    const { doc, resumo } = montarCurso(db, curso);
    expect(doc.courseId).toBe("marketing");
    const aulas = doc.disciplines[0]!.modules[0]!.lessons;
    expect(aulas.map((a) => [a.lessonId, a.kind, a.available])).toEqual([
      [`i${v1}`, "video", true], [`i${s1}`, "pdf", true], [`i${v2}`, "video", false],
    ]);
    expect(resumo).toEqual({ aulas: 3, vistas: 0, duracaoSec: 600 });
    expect(doc.resume).toBeUndefined();
  });

  test("progresso do banco vira seen/positionSec e define o 'continuar'", () => {
    const { db, v1, s1 } = cenario();
    aplicarSync(db, [{ t: "progresso", chave: `i:${v1}`, segundos: 120, visto: false }]);
    db.run(`UPDATE progress SET updated_at='2026-11-30 10:00:00' WHERE chave=?`, [`i:${v1}`]);
    aplicarSync(db, [{ t: "progresso", chave: `i:${s1}`, segundos: 0, visto: true }]);
    db.run(`UPDATE progress SET updated_at='2026-11-30 11:00:00' WHERE chave=?`, [`i:${s1}`]);
    const { doc, resumo } = montarCurso(db, curso);
    const [a, b] = doc.disciplines[0]!.modules[0]!.lessons;
    expect(a).toMatchObject({ seen: false, positionSec: 120, updatedAt: "2026-11-30T10:00:00.000Z" });
    expect(b).toMatchObject({ seen: true });
    expect(doc.resume).toBe(`i${s1}`);
    expect(resumo.vistas).toBe(1);
  });

  test("aula de vídeo: mídia relativa por curso, legenda oficial e aulas ligadas", () => {
    const { db, raiz, v1, s1 } = cenario();
    const aula = montarAula(db, curso, v1, raiz)!;
    expect(aula.media).toEqual({ path: `/hub/marketing/media/${v1}`, mimeType: "video/mp4", bytes: 100 });
    expect(aula.tracks).toEqual([{ id: "pt", label: "Português", language: "pt-BR", origin: "official", path: `/hub/marketing/legenda/${v1}` }]);
    expect(aula.related?.map((r) => r.lessonId)).toContain(`i${s1}`);
    expect(aula.related?.map((r) => r.lessonId)).not.toContain(`i${v1}`);
  });

  test("legenda transcrita quando o Whisper a gerou", () => {
    const { db, raiz, v1 } = cenario();
    db.run(`UPDATE items SET transcribe_status='done' WHERE id=?`, [v1]);
    expect(montarAula(db, curso, v1, raiz)!.tracks![0]!.origin).toBe("transcribed");
  });

  test("aula pendente: indisponível, com o motivo e sem mídia", () => {
    const { db, raiz, v2 } = cenario();
    const aula = montarAula(db, curso, v2, raiz)!;
    expect(aula).toMatchObject({ available: false, reason: "Ainda não capturada." });
    expect(aula.media).toBeUndefined();
    expect(montarAula(db, curso, 999, raiz)).toBeNull();
  });

  test("arquivo sumiu do disco: a aula deixa de estar disponível", () => {
    const { db, raiz, v1 } = cenario();
    rmSync(join(raiz, "d1", "v1.mp4"));
    expect(montarAula(db, curso, v1, raiz)!.available).toBe(false);
  });

  test("catálogo e ids", () => {
    const { db } = cenario();
    const { resumo } = montarCurso(db, curso);
    const cat = montarCatalogo([{ id: "marketing", nome: "Marketing digital", plataforma: "focus", resumo }]);
    expect(cat).toMatchObject({ screenId: "aulas", courses: [{ courseId: "marketing", lessonCount: 3, seenCount: 0, iconId: "aulas" }] });
    expect(itemDeAula("i317")).toBe(317);
    expect(itemDeAula("x317")).toBeNull();
    expect(itemDeAula("i3/../")).toBeNull();
  });

  test("parâmetros de progresso mal formados são recusados", () => {
    const ok = { courseId: "marketing", lessonId: "i5", positionSec: 12.34, seen: true };
    expect(lerProgressoAcao(ok)).toEqual({ courseId: "marketing", itemId: 5, positionSec: 12.3, seen: true });
    expect(lerProgressoAcao({ ...ok, lessonId: "5" })).toBeNull();
    expect(lerProgressoAcao({ ...ok, positionSec: -1 })).toBeNull();
    expect(lerProgressoAcao({ ...ok, seen: "yes" })).toBeNull();
  });
});

function bancosDe(db: Database, raiz: string) {
  return criarBancos({ cursos: [curso], abrir: () => db, raiz: () => raiz });
}

describe("servidor de mídia", () => {
  const get = (h: (r: Request) => Response, caminho: string, headers: Record<string, string> = {}) =>
    h(new Request(`http://x${caminho}`, { headers }));

  test("serve o vídeo com Range e a legenda como WebVTT", async () => {
    const { db, raiz, v1 } = cenario();
    const h = criarManipuladorMidia(bancosDe(db, raiz));
    const todo = get(h, `/hub/marketing/media/${v1}`);
    expect(todo.status).toBe(200);
    expect(todo.headers.get("accept-ranges")).toBe("bytes");
    const parte = get(h, `/hub/marketing/media/${v1}`, { range: "bytes=10-19" });
    expect(parte.status).toBe(206);
    expect(parte.headers.get("content-range")).toBe("bytes 10-19/100");
    expect(await parte.text()).toBe("0123456789");
    expect(get(h, `/hub/marketing/media/${v1}`, { range: "bytes=500-600" }).status).toBe(416);
    const leg = get(h, `/hub/marketing/legenda/${v1}`);
    expect(leg.headers.get("content-type")).toContain("text/vtt");
    expect(await leg.text()).toStartWith("WEBVTT");
  });

  test("só entrega o que o banco lista como capturado", () => {
    const { db, raiz, v2, s1 } = cenario();
    const h = criarManipuladorMidia(bancosDe(db, raiz));
    expect(get(h, `/hub/marketing/media/${v2}`).status).toBe(404); // pendente
    expect(get(h, `/hub/marketing/media/99999`).status).toBe(404);
    expect(get(h, `/hub/outro/media/${s1}`).status).toBe(404); // curso desconhecido
    expect(get(h, `/hub/marketing/legenda/${s1}`).status).toBe(404); // PDF sem legenda
    expect(get(h, `/hub/marketing/media/..%2F..%2Fetc%2Fpasswd`).status).toBe(404);
    expect(get(h, `/hub/marketing/media/${s1}?x=1`).status).toBe(200);
    expect(h(new Request("http://x/hub/marketing/media/1", { method: "POST" })).status).toBe(405);
    expect(get(h, "/").status).toBe(404);
  });
});

/** Gateway de mentira: guarda o que foi publicado e entrega ações programadas. */
function hubFalso() {
  const pub: { tipo: string; doc: { version: number; courseId?: string; lessonId?: string } }[] = [];
  const acoes: AcaoHub[] = [];
  const respostas: { id: string; ok: boolean }[] = [];
  let derrubado = false;
  const guarda = (tipo: string) => async (doc: never) => {
    if (derrubado) throw new HubErro("Gateway inacessível.");
    pub.push({ tipo, doc }); return { estado: "publicada" as const };
  };
  const hub: ClienteHub = {
    pluginId: "br.chico.aulas",
    publicarCatalogo: guarda("catalogo"), publicarCurso: guarda("curso"), publicarAula: guarda("aula"), publicarIcone: guarda("icone"),
    // Como o long-poll de verdade: sem ação, espera um pouco (e deixa os timers rodarem).
    proximaAcao: async () => acoes.shift() ?? (await new Promise((r) => setTimeout(r, 5)), null),
    responderAcao: async (id, r) => { respostas.push({ id, ok: r.ok }); return "ok"; },
  };
  return { hub, pub, acoes, respostas, derrubar: (v: boolean) => { derrubado = v; } };
}
const acao = (params: Record<string, string | number | boolean | null>, actionId = "course.progress", screenId = "aulas"): AcaoHub => ({
  actionRequestId: "ac_1", pluginId: "br.chico.aulas", screenId, actionId, params, state: "delivered",
  createdAt: "2026-11-30T10:00:00Z", expiresAt: "2026-11-30T10:02:00Z",
});

function servicoDe(hub: ClienteHub, db: Database, raiz: string, t = { v: 1_800_000_000_000 }) {
  let salvo: Publicados = {};
  const logs: string[] = [];
  const esperas: number[] = [];
  const gravacoes: number[] = [];
  const s = criarServicoHub(hub, {
    bancos: bancosDe(db, raiz),
    armazem: { ler: () => salvo, gravar: (p) => { salvo = JSON.parse(JSON.stringify(p)); gravacoes.push(Object.keys(salvo).length); } },
    icone: () => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>`,
    cicloS: 60, log: (l) => logs.push(l), agora: () => t.v,
    // O relógio de teste só anda quando o serviço espera: assim o ritmo fica observável.
    esperar: async (ms) => { esperas.push(ms); t.v += ms; },
  });
  return { s, logs, t, esperas, gravacoes, salvo: () => salvo };
}

describe("serviço", () => {
  test("publica tudo uma vez e depois só o que mudou", async () => {
    const { db, raiz, v1 } = cenario();
    const f = hubFalso();
    const { s, t } = servicoDe(f.hub, db, raiz);
    const r1 = await s.publicar();
    expect(r1.falhas).toBe(0);
    // ícone + 3 aulas + curso + catálogo
    expect(f.pub.map((p) => p.tipo).sort()).toEqual(["aula", "aula", "aula", "catalogo", "curso", "icone"]);
    expect((await s.publicar()).enviados).toBe(0);

    t.v += 5000;
    aplicarSync(db, [{ t: "progresso", chave: `i:${v1}`, segundos: 90, visto: false }]);
    f.pub.length = 0;
    await s.publicar();
    // Mudou o progresso: a árvore e o catálogo (contagem de vistas pode ser a mesma, então basta a árvore).
    expect(f.pub.map((p) => p.tipo)).toContain("curso");
    expect(f.pub.some((p) => p.tipo === "aula")).toBe(false);
  });

  test("publica um pedido por vez, com pelo menos 250 ms entre eles", async () => {
    const { db, raiz } = cenario();
    const f = hubFalso();
    const { s, esperas } = servicoDe(f.hub, db, raiz);
    await s.publicar();
    expect(f.pub.length).toBe(6);
    // 6 pedidos: o primeiro pode sair na hora (o relógio de teste já está adiante), os outros esperam o intervalo.
    expect(esperas.filter((ms) => ms >= 200).length).toBeGreaterThanOrEqual(5);
    expect(Math.max(...esperas)).toBeLessThanOrEqual(250);
  });

  test("429 interrompe o ciclo, respeita o Retry-After e retoma depois", async () => {
    const { db, raiz } = cenario();
    const f = hubFalso();
    let negar = true;
    const original = f.hub.publicarAula;
    f.hub.publicarAula = async (d) => {
      if (negar) throw new HubErro("Too many requests", { status: 429, esperarS: 120 });
      return original(d);
    };
    const t = { v: 1_800_000_000_000 };
    const { s, logs } = servicoDe(f.hub, db, raiz, t);
    const r1 = await s.publicar();
    expect(f.pub.map((p) => p.tipo)).toEqual(["icone"]); // parou no primeiro 429, sem insistir
    expect(r1.falhas).toBe(1);
    expect(logs.join("\n")).toContain("pauso a publicação por 120 s");
    negar = false;
    f.pub.length = 0;
    t.v += 60_000; // ainda dentro da pausa: nada sai
    expect((await s.publicar()).enviados).toBe(0);
    expect(f.pub).toHaveLength(0);
    t.v += 70_000; // passou os 120 s
    expect((await s.publicar()).enviados).toBeGreaterThan(0);
    expect(f.pub.map((p) => p.tipo)).toContain("catalogo");
  });

  test("Gateway fora do ar: três falhas seguidas encerram o ciclo", async () => {
    const { db, raiz } = cenario();
    const f = hubFalso();
    f.derrubar(true);
    let tentativas = 0;
    for (const k of ["publicarIcone", "publicarAula", "publicarCurso", "publicarCatalogo"] as const) {
      const orig = f.hub[k] as (d: never) => Promise<unknown>;
      (f.hub as unknown as Record<string, unknown>)[k] = async (d: never) => { tentativas++; return orig(d); };
    }
    const { s } = servicoDe(f.hub, db, raiz);
    const r = await s.publicar();
    expect(tentativas).toBe(3);
    expect(r.falhas).toBe(3);
  });

  test("salva o estado durante o ciclo, e não só no fim", async () => {
    const { db, raiz, } = cenario();
    // 30 aulas a mais: passam de 10 envios.
    const mod = db.query<{ id: number }, []>(`SELECT id FROM modules LIMIT 1`).get()!.id;
    for (let i = 10; i < 40; i++) upsertItem(db, { module_id: mod, kind: "pdf", position: i, title: `Slide ${i}`, source_url: "u" });
    const f = hubFalso();
    const { s, gravacoes } = servicoDe(f.hub, db, raiz);
    await s.publicar();
    expect(gravacoes.length).toBeGreaterThanOrEqual(4);
    expect(gravacoes[0]).toBeLessThan(gravacoes.at(-1)!);
  });

  test("a versão sempre sobe, mesmo com o relógio parado", async () => {
    const { db, raiz, v1 } = cenario();
    const f = hubFalso();
    const { s } = servicoDe(f.hub, db, raiz);
    await s.publicar();
    const v0 = f.pub.find((p) => p.tipo === "curso")!.doc.version;
    aplicarSync(db, [{ t: "progresso", chave: `i:${v1}`, segundos: 30, visto: false }]);
    await s.publicar();
    const versoes = f.pub.filter((p) => p.tipo === "curso").map((p) => p.doc.version);
    expect(versoes[1]).toBeGreaterThan(v0);
  });

  test("Gateway fora do ar: conta falha, não grava o resumo e tenta de novo depois", async () => {
    const { db, raiz } = cenario();
    const f = hubFalso();
    const t = { v: 1_800_000_000_000 };
    const { s, logs, salvo } = servicoDe(f.hub, db, raiz, t);
    f.derrubar(true);
    const r = await s.publicar();
    expect(r.enviados).toBe(0);
    expect(r.falhas).toBeGreaterThan(0);
    expect(Object.keys(salvo())).toHaveLength(0);
    expect(logs[0]).toContain("não consegui publicar");
    f.derrubar(false);
    expect((await s.publicar()).enviados).toBe(0); // ainda na pausa de 30 s
    t.v += 31_000;
    expect((await s.publicar()).enviados).toBeGreaterThan(0);
  });

  test("course.progress grava no banco e pede republicação", () => {
    const { db, raiz, v1 } = cenario();
    const f = hubFalso();
    const { s } = servicoDe(f.hub, db, raiz);
    const r = s.tratar(acao({ courseId: "marketing", lessonId: `i${v1}`, positionSec: 321.5, seen: true }));
    expect(r).toEqual({ ok: true });
    const l = db.query<{ seconds: number; done: number }, [string]>(`SELECT seconds, done FROM progress WHERE chave=?`).get(`i:${v1}`);
    expect(l).toEqual({ seconds: 321.5, done: 1 });
    s.parar();
  });

  test("ação desconhecida, curso ou aula inexistente são recusados sem tocar no banco", () => {
    const { db, raiz, v1 } = cenario();
    const { s } = servicoDe(hubFalso().hub, db, raiz);
    const p = { courseId: "marketing", lessonId: `i${v1}`, positionSec: 1, seen: false };
    expect(s.tratar(acao(p, "outra.coisa")).ok).toBe(false);
    expect(s.tratar(acao(p, "course.progress", "outra-tela")).ok).toBe(false);
    expect(s.tratar(acao({ ...p, courseId: "nao-existe" })).message).toBe("Curso desconhecido.");
    expect(s.tratar(acao({ ...p, lessonId: "i99999" })).message).toBe("Aula desconhecida.");
    expect(s.tratar(acao({ ...p, lessonId: "../x" })).message).toBe("Parâmetros inválidos.");
    expect(db.query(`SELECT * FROM progress`).all()).toHaveLength(0);
  });

  test("o laço de ações responde cada ação ao Gateway", async () => {
    const { db, raiz, v1 } = cenario();
    const f = hubFalso();
    f.acoes.push(acao({ courseId: "marketing", lessonId: `i${v1}`, positionSec: 10, seen: false }));
    const { s } = servicoDe(f.hub, db, raiz);
    s.iniciar();
    for (let i = 0; i < 50 && f.respostas.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    s.parar();
    expect(f.respostas).toEqual([{ id: "ac_1", ok: true }]);
  });
});

describe("cliente do Gateway", () => {
  const resp = (status: number, corpo?: unknown, headers: Record<string, string> = {}) =>
    new Response(corpo === undefined ? null : JSON.stringify(corpo), { status, headers });
  function montar(roteiro: (url: string, init: RequestInit) => Response) {
    const chamadas: { url: string; init: RequestInit }[] = [];
    const hub = criarClienteHub({
      url: "https://hub.example", pluginId: "br.chico.aulas", clientId: "cli_1", segredo: () => "s3gredo",
      fetch: async (url, init) => { chamadas.push({ url, init }); return roteiro(url, init); },
      esperar: async () => {}, agora: () => 0,
    });
    return { hub, chamadas };
  }
  const token = () => resp(200, { access_token: "tok", expires_in: 300 });

  test("exige HTTPS (loopback à parte) e recusa credenciais na URL", () => {
    const base = { pluginId: "p", clientId: "c", segredo: () => "x" };
    expect(() => criarClienteHub({ ...base, url: "http://hub.example" })).toThrow();
    expect(() => criarClienteHub({ ...base, url: "https://u:p@hub.example" })).toThrow();
    expect(() => criarClienteHub({ ...base, url: "http://127.0.0.1:8080" })).not.toThrow();
  });

  test("429 não é repetido e devolve o Retry-After", async () => {
    let n = 0;
    const { hub } = montar((url) => {
      if (url.endsWith("/oauth/token")) return token();
      n++;
      return resp(429, { code: "RATE_LIMITED" }, { "retry-after": "90" });
    });
    const e = (await hub.publicarCatalogo({ version: 1 }).catch((x) => x)) as HubErro;
    expect(n).toBe(1);
    expect(e.status).toBe(429);
    expect(e.esperarS).toBe(90);
    expect(esperaPedida(null)).toBe(60);
    expect(esperaPedida("1")).toBe(5);
    expect(esperaPedida("99999")).toBe(900);
  });

  test("pede token uma vez, reaproveita, e publica com Idempotency-Key", async () => {
    const { hub, chamadas } = montar((url) => (url.endsWith("/oauth/token") ? token() : resp(200, { version: 5 })));
    await hub.publicarCurso({ courseId: "marketing", version: 5 });
    await hub.publicarAula({ courseId: "marketing", lessonId: "i1", version: 5 });
    expect(chamadas.filter((c) => c.url.endsWith("/oauth/token"))).toHaveLength(1);
    const put = chamadas[1]!;
    expect(put.url).toBe("https://hub.example/v1/plugins/br.chico.aulas/courses/marketing");
    expect((put.init.headers as Record<string, string>)["idempotency-key"]).toBe("course:marketing:5");
    expect((put.init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(chamadas[2]!.url).toContain("/courses/marketing/lessons/i1");
  });

  test("409 STALE_VERSION vira 'obsoleta' e 503 é repetido", async () => {
    let n = 0;
    const { hub } = montar((url) => {
      if (url.endsWith("/oauth/token")) return token();
      if (url.endsWith("/course-catalog")) return resp(409, { code: "STALE_VERSION", message: "Version must be greater than 9." });
      return ++n < 3 ? resp(503, { code: "INTERNAL_ERROR" }) : resp(200, {});
    });
    expect(await hub.publicarCatalogo({ version: 1 })).toEqual({ estado: "obsoleta" });
    expect(await hub.publicarCurso({ courseId: "a", version: 1 })).toEqual({ estado: "publicada" });
    expect(n).toBe(3);
  });

  test("401 renova o token e repete uma vez", async () => {
    let tokens = 0; let puts = 0;
    const { hub } = montar((url) => {
      if (url.endsWith("/oauth/token")) { tokens++; return token(); }
      return ++puts === 1 ? resp(401, { code: "UNAUTHORIZED" }) : resp(200, {});
    });
    await hub.publicarCatalogo({ version: 1 });
    expect(tokens).toBe(2);
    expect(puts).toBe(2);
  });

  test("ação: 204 é 'nada', ação vem validada e expirada vira 'expirada'", async () => {
    let vez = 0;
    const { hub, chamadas } = montar((url) => {
      if (url.endsWith("/oauth/token")) return token();
      if (url.includes("/actions/next")) return ++vez === 1 ? resp(204) : resp(200, { action: acao({ a: 1 }) });
      return resp(409, { code: "ACTION_EXPIRED", message: "expirou" });
    });
    expect(await hub.proximaAcao(1000)).toBeNull();
    expect((await hub.proximaAcao(99_999))!.actionRequestId).toBe("ac_1");
    expect(chamadas.at(-1)!.url).toContain("waitMs=30000");
    expect(await hub.responderAcao("ac_1", { ok: true })).toBe("expirada");
    await expect(hub.responderAcao("../x", { ok: true })).rejects.toThrow();
  });

  test("erro de credencial não vaza o segredo", async () => {
    const { hub } = montar(() => resp(401, { error: "invalid_client" }));
    const e = await hub.publicarCatalogo({ version: 1 }).catch((x) => x as Error);
    expect(e).toBeInstanceOf(HubErro);
    expect(String((e as Error).message)).not.toContain("s3gredo");
  });
});
