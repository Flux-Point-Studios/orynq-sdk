import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

const repo = resolve(import.meta.dirname, "../../..");
const proverTests = resolve(import.meta.dirname);
const SKIPPED_DIRS = new Set(["node_modules", "dist", "target", "conduct-managed", "conduct-keyed"]);
const TEST_DIRS = new Set(["test", "tests", "test-slow", "__tests__"]);
const SOURCE = /\.[cm]?[jt]sx?$/;
// Static, side-effect and dynamic imports, re-exports and require.
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'`])([^"'`\n]+)\1/g;

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) yield* sources(path);
    } else if (SOURCE.test(entry.name)) yield path;
  }
}

const isTestCode = (file: string) =>
  relative(repo, file).split(sep).some(segment => TEST_DIRS.has(segment)) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(basename(file));

const PACKAGE = "@fluxpointstudios/orynq-sdk-midnight-prover/";

/** Whether `specifier`, imported by `file`, names a module under midnight-prover's tests/. */
function importsProverTests(file: string, specifier: string): boolean {
  if (specifier.startsWith(PACKAGE)) return specifier.slice(PACKAGE.length).startsWith("tests/");
  if (!specifier.startsWith(".")) return false;
  return resolve(dirname(file), specifier).startsWith(proverTests + sep);
}

describe("midnight-prover's tests/", () => {
  it("are imported by test code only", () => {
    const offenders: string[] = [];
    for (const file of sources(repo)) {
      if (isTestCode(file)) continue;
      for (const [, , specifier] of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
        if (importsProverTests(file, specifier!)) offenders.push(`${relative(repo, file)}: ${specifier}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("is told apart by where an import resolves, not how it is spelled", () => {
    const src = resolve(proverTests, "../src/conduct-replay.ts");
    expect(importsProverTests(src, "../tests/conduct/steps.js")).toBe(true);
    expect(importsProverTests(src, "./conduct/steps.js")).toBe(false);
    expect(importsProverTests(resolve(repo, "packages/anchors-midnight-submit/rehearsal/x.ts"), "../../midnight-prover/tests/conduct/replay.js")).toBe(true);
    expect(importsProverTests(resolve(repo, "packages/x/src/y.ts"), "@fluxpointstudios/orynq-sdk-midnight-prover/tests/conduct/steps.js")).toBe(true);
    expect(importsProverTests(resolve(repo, "packages/x/src/y.ts"), "@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay")).toBe(false);
    expect(isTestCode(resolve(repo, "packages/anchors-midnight-submit/rehearsal/test/fixture.ts"))).toBe(true);
    expect(isTestCode(resolve(repo, "packages/anchors-midnight-submit/rehearsal/conduct-preprod.ts"))).toBe(false);
  });
});
