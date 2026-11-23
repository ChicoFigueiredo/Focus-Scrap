import { describe, expect, test } from "bun:test";
import { CURSOS, acharCurso } from "../src/cursos.ts";

describe("cursos", () => {
  test("Marketing digital é o primeiro do combo e aponta para o acervo de sempre", () => {
    expect(CURSOS[0]!.id).toBe("marketing");
    expect(CURSOS[0]!.nome).toBe("Marketing digital");
    expect(CURSOS[0]!.repositorio).toBe("/mnt/e/Marketing/Focus");
    expect(CURSOS[0]!.banco).toBe("focus.db");
  });

  test("cada curso tem banco e acervo próprios", () => {
    expect(new Set(CURSOS.map((c) => c.banco)).size).toBe(CURSOS.length);
    expect(new Set(CURSOS.map((c) => c.repositorio)).size).toBe(CURSOS.length);
  });

  test("piano vem da Udemy e mora em /mnt/e2/Musica/Curso-Piano-1", () => {
    const p = acharCurso("piano-1")!;
    expect(p.plataforma).toBe("udemy");
    expect(p.repositorio).toBe("/mnt/e2/Musica/Curso-Piano-1");
  });

  test("id desconhecido não acha curso", () => {
    expect(acharCurso("nada")).toBeUndefined();
  });
});
