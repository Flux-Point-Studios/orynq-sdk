import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const repo = realpathSync(resolve(import.meta.dirname, "../../.."));
const proverTests = realpathSync(import.meta.dirname);
const TEST_DIRS = new Set(["test", "tests", "test-slow", "__tests__"]);
const SOURCE = /\.[cm]?[jt]sx?$/;
// Static imports and re-exports, side-effect imports, dynamic imports, require, and URLs resolved against the module.
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|\bnew\s+URL\s*\(\s*)(["'`])([^"'`\n]+)\1/g;

/** The module specifiers `text` names. */
const specifiers = (text: string): string[] => [...text.matchAll(SPECIFIER)].map(match => match[2]!);

/** Every source file the repository holds, tracked or untracked and not ignored, wherever it sits. */
function sources(): string[] {
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: repo, encoding: "utf8", maxBuffer: 1 << 28 });
  return listed.split("\0").filter(file => SOURCE.test(file)).map(file => join(repo, file)).filter(file => existsSync(file));
}

const isTestCode = (file: string) =>
  relative(repo, file).split(sep).some(segment => TEST_DIRS.has(segment)) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(basename(file));

/** `path` with every symbolic link in its longest existing prefix resolved. */
function real(path: string): string {
  const rest: string[] = [];
  let head = path;
  while (!existsSync(head)) {
    rest.unshift(basename(head));
    if (dirname(head) === head) return path;
    head = dirname(head);
  }
  return join(realpathSync(head), ...rest);
}

/** Where `specifier`, imported by `file`, points: a path, or undefined for a package entry or a non-file URL. */
function target(file: string, specifier: string): string | undefined {
  if (specifier.startsWith("file:")) return real(fileURLToPath(specifier));
  if (isAbsolute(specifier)) return real(specifier);
  if (specifier.startsWith(".")) return real(resolve(dirname(file), specifier));
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) return undefined;
  const parts = specifier.split("/");
  const nameLength = specifier.startsWith("@") ? 2 : 1;
  const subpath = parts.slice(nameLength);
  if (subpath.length === 0) return undefined;
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const installed = join(dir, "node_modules", ...parts.slice(0, nameLength));
    if (existsSync(installed)) return join(realpathSync(installed), ...subpath);
    if (dirname(dir) === dir) return undefined;
  }
}

/** The source file a target loads, as a TypeScript import of `x.js` loads `x.ts`. */
function moduleFile(path: string): string | undefined {
  const stem = path.replace(/\.([cm]?)jsx?$/, "");
  const candidates = [path, ...[".ts", ".mts", ".cts", ".tsx"].map(ext => stem + ext), ...["index.ts", "index.js", "index.mjs"].map(name => join(path, name))];
  return candidates.find(candidate => existsSync(candidate) && statSync(candidate).isFile());
}

const underProverTests = (path: string) => path.startsWith(proverTests + sep);

/**
 * The chain of imports by which `file` reaches a module under midnight-prover's tests/, following every relative,
 * absolute, file: URL and package subpath import through any file, a test file's included; undefined if none does.
 */
function chainToProverTests(file: string, seen = new Map<string, string[] | null>()): string[] | undefined {
  if (seen.has(file)) return seen.get(file) ?? undefined;
  seen.set(file, null);
  for (const specifier of specifiers(readFileSync(file, "utf8"))) {
    const path = target(file, specifier);
    if (path === undefined) continue;
    const step = `${relative(repo, file)}: ${specifier}`;
    if (underProverTests(path)) {
      seen.set(file, [step]);
      return [step];
    }
    const next = moduleFile(path);
    if (next === undefined || next.split(sep).includes("node_modules")) continue;
    const rest = chainToProverTests(next, seen);
    if (rest) {
      seen.set(file, [step, ...rest]);
      return [step, ...rest];
    }
  }
  return undefined;
}

describe("midnight-prover's tests/", () => {
  it("are reached by test code only, directly or through any chain of imports", () => {
    const seen = new Map<string, string[] | null>();
    const offenders = sources().filter(file => !isTestCode(file)).flatMap(file => chainToProverTests(file, seen)?.join(" -> ") ?? []);
    expect(offenders).toEqual([]);
  });
});

describe("the import guard", () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "test-imports-")));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(scratch, path)), { recursive: true });
    writeFileSync(join(scratch, path), text);
    return join(scratch, path);
  };
  const steps = join(proverTests, "conduct/steps.js");

  it("reads every form of import", () => {
    expect(specifiers([
      `import { a } from "./a.js";`, `import type { B } from './b.js';`, `export * from "./c.js";`, `import "./d.js";`,
      `const e = await import("./e.js");`, `const f = require("./f.js");`, `const g = new URL("./g.js", import.meta.url);`,
      `import {\n  h,\n} from "./h.js";`,
    ].join("\n"))).toEqual(["./a.js", "./b.js", "./c.js", "./d.js", "./e.js", "./f.js", "./g.js", "./h.js"]);
  });

  it("resolves relative, absolute, file: URL, node_modules and package subpath imports to where they land", () => {
    const rehearsal = join(repo, "packages/anchors-midnight-submit/rehearsal/x.ts");
    const src = join(repo, "packages/midnight-prover/src/x.ts");
    expect(underProverTests(target(src, "../tests/conduct/steps.js")!)).toBe(true);
    expect(underProverTests(target(src, "./conduct/step-opening.js")!)).toBe(false);
    expect(underProverTests(target(rehearsal, "../../midnight-prover/tests/conduct/replay.js")!)).toBe(true);
    expect(underProverTests(target(rehearsal, "../node_modules/@fluxpointstudios/orynq-sdk-midnight-prover/tests/conduct/steps.js")!)).toBe(true);
    expect(underProverTests(target(rehearsal, "@fluxpointstudios/orynq-sdk-midnight-prover/tests/conduct/steps.js")!)).toBe(true);
    expect(target(rehearsal, "@fluxpointstudios/orynq-sdk-midnight-prover")).toBeUndefined();
    expect(underProverTests(target(rehearsal, steps)!)).toBe(true);
    expect(underProverTests(target(rehearsal, pathToFileURL(steps).href)!)).toBe(true);
  });

  it("follows a re-export through a test directory inside source code", () => {
    const shim = write("src/feature/test/shim.ts", `export * from ${JSON.stringify(steps)};\n`);
    const entry = write("src/feature/entry.ts", `import { x } from "./test/shim.js";\n`);
    expect(chainToProverTests(entry)).toEqual([`${relative(repo, entry)}: ./test/shim.js`, `${relative(repo, shim)}: ${steps}`]);
    expect(chainToProverTests(write("src/feature/clean.ts", `import { y } from "./other.js";\n`))).toBeUndefined();
  });

  it("tells test code from source code by its directories and name", () => {
    expect(isTestCode(join(repo, "packages/anchors-midnight-submit/rehearsal/test/fixture.ts"))).toBe(true);
    expect(isTestCode(join(repo, "packages/anchors-midnight-submit/rehearsal/conduct-preprod.ts"))).toBe(false);
    expect(isTestCode(join(repo, "packages/x/src/y.test.ts"))).toBe(true);
  });
});
