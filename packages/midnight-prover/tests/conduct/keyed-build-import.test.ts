import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadKeyedReplay } from "../../src/conduct/keyed-replay.js";

// Every read of the keyed build goes through this hook, which can rewrite a file on disk right after it was read.
const hook = vi.hoisted(() => ({ afterRead: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = async (...args: Parameters<typeof fs.readFile>) => {
    const bytes = await fs.readFile(...args);
    hook.afterRead?.(String(args[0]));
    return bytes;
  };
  return { ...fs, readFile, default: { ...fs, readFile } };
});

const pkg = resolve(import.meta.dirname, "../..");
const pinnedBuild = join(pkg, "conduct-managed/replay");
const scratch = mkdtempSync(join(tmpdir(), "conduct-keyed-import-test-"));
symlinkSync(join(pkg, "node_modules"), join(scratch, "node_modules"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("loadKeyedReplay", () => {
  it("runs the contract code it verified, not what the build's path holds by the time it is imported", async () => {
    const dir = mkdtempSync(join(scratch, "keyed-"));
    for (const part of ["compiler", "contract", "zkir"]) cpSync(join(pinnedBuild, part), join(dir, part), { recursive: true });
    mkdirSync(join(dir, "keys"));
    for (const name of ["st_ea", "st_pa", "st_pd4"]) for (const role of ["prover", "verifier"]) writeFileSync(join(dir, `keys/${name}.${role}`), Uint8Array.of(1));
    const contract = join(dir, "contract/index.js");
    const swapped = `${readFileSync(contract, "utf8")}\nexport const swapped = true;\n`;
    hook.afterRead = path => { if (resolve(path) === contract) writeFileSync(contract, swapped); };
    try {
      const { module } = await loadKeyedReplay(dir);
      expect(readFileSync(contract, "utf8")).toBe(swapped);
      expect(Object.keys(module)).not.toContain("swapped");
      expect(typeof module.Contract).toBe("function");
    } finally {
      hook.afterRead = undefined;
    }
  });
});
