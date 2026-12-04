import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const template = resolve(import.meta.dirname, "../scripts/conduct/template.mjs");

/** The declarations tsc writes for template.mjs from its JSDoc. */
function emitted(): string {
  const options: ts.CompilerOptions = {
    allowJs: true, declaration: true, emitDeclarationOnly: true, skipLibCheck: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const out = new Map<string, string>();
  const result = ts.createProgram([template], options).emit(undefined, (name, text) => out.set(name, text));
  expect(result.emitSkipped).toBe(false);
  expect([...out.keys()]).toEqual([template.replace(/\.mjs$/, ".d.mts")]);
  return [...out.values()][0]!;
}

describe("scripts/conduct/template.d.mts", () => {
  it("is what tsc declares for template.mjs, which src's step openings import", () => {
    expect(readFileSync(resolve(import.meta.dirname, "../scripts/conduct/template.d.mts"), "utf8")).toBe(emitted());
  });
});
