import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SINGLETONS, VISIBILITY, checkLayouts, npmFailure, packedSpecs, platformMismatch, singletonCopies, targetPlatforms } from "./post-publish-check.mjs";

const scratchDirs: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "post-publish-test-"));
  scratchDirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

// Packs `files` (package.json included) the way npm does: everything under package/.
function tarball(files: Record<string, string>): Buffer {
  const dir = scratch();
  mkdirSync(join(dir, "package"));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, "package", name), body);
  execFileSync("tar", ["-czf", join(dir, "out.tgz"), "-C", dir, "package"]);
  return readFileSync(join(dir, "out.tgz"));
}

const manifest = (name: string, version: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ name, version, type: "module", ...extra });

describe("npm install failure diagnostics", () => {
  it.each(["error", "ERR!"])("keeps resolver diagnostics before the generic npm %s log footer", (prefix) => {
    const stderr = [
      `npm ${prefix} code ERESOLVE`,
      `npm ${prefix} ERESOLVE unable to resolve dependency tree`,
      `npm ${prefix} While resolving: private-project@1.0.0`,
      `npm ${prefix} Found: secret-package@1.0.0`,
      `npm ${prefix} A complete log of this run can be found in: /private/npm/_logs/debug.log`,
    ].join("\n");
    expect(npmFailure({ code: 1, stderr })).toBe(
      "npm install failed (exit=1, npm=ERESOLVE): dependency resolution conflict",
    );
  });

  it("retains bounded network fields while removing credential URLs, paths and arbitrary registry text", () => {
    const stderr = [
      "npm error code ENOTFOUND",
      "npm error syscall getaddrinfo",
      "npm error errno ENOTFOUND",
      "npm error network request to https://user:SECRET@registry.example/private failed: hostile text",
      `npm error ${"x".repeat(100_000)}`,
      "npm error A complete log of this run can be found in: /private/npm/_logs/debug.log",
    ].join("\n");
    expect(npmFailure({ code: 1, stderr })).toBe(
      "npm install failed (exit=1, npm=ENOTFOUND, errno=ENOTFOUND, syscall=getaddrinfo): registry hostname lookup failed",
    );
  });

  it("retains an HTTP failure status without copying the request URL", () => {
    expect(npmFailure({ code: 1, stderr: "npm error code E503\nnpm error 503 Service Unavailable - GET https://SECRET@example.invalid/private\n" })).toBe(
      "npm install failed (exit=1, npm=E503, http=503)",
    );
  });

  it("does not treat unrecognized or malformed text as a structured diagnostic", () => {
    expect(npmFailure({ code: "SECRET", stderr: "npm error code E404 SECRET\nnpm error syscall getaddrinfo SECRET\nnpm error errno ENOTFOUND SECRET" })).toBe(
      "npm install failed (exit=unavailable, npm=unavailable)",
    );
    expect(npmFailure({})).toBe("npm install failed (exit=unavailable, npm=unavailable)");
  });
});

describe("platformMismatch", () => {
  const linux = { os: "linux", cpu: "x64", libc: "glibc" };
  const win = { os: "win32", cpu: "x64", libc: null };

  it("names the field that excludes a platform, with npm's allow-list and !-block semantics", () => {
    expect(platformMismatch({ os: ["win32"] }, linux)).toBe("os win32");
    expect(platformMismatch({ os: ["win32", "linux"] }, linux)).toBeNull();
    expect(platformMismatch({ os: ["!linux"] }, linux)).toBe("os !linux");
    expect(platformMismatch({ os: ["!win32"] }, linux)).toBeNull();
    expect(platformMismatch({ cpu: ["arm64"] }, linux)).toBe("cpu arm64");
    expect(platformMismatch({ os: ["linux"], cpu: ["x64", "arm64"] }, linux)).toBeNull();
    expect(platformMismatch({}, linux)).toBeNull();
  });

  it("reads a string as a one-value list and accepts a lone \"any\", as npm does", () => {
    expect(platformMismatch({ os: "win32" }, linux)).toBe("os win32");
    expect(platformMismatch({ os: "linux" }, linux)).toBeNull();
    expect(platformMismatch({ os: ["any"], cpu: ["any"] }, linux)).toBeNull();
  });

  it("checks libc, and refuses a libc requirement on a platform without one", () => {
    expect(platformMismatch({ libc: ["musl"] }, linux)).toBe("libc musl");
    expect(platformMismatch({ libc: ["glibc"] }, linux)).toBeNull();
    expect(platformMismatch({ libc: ["glibc"] }, win)).toBe("libc glibc");
  });

  it("quotes a value that is not a plain word, so registry text cannot write its own log line", () => {
    expect(platformMismatch({ os: ["aix\npost-publish-check: ok"] }, linux)).toBe('os "aix\\npost-publish-check: ok"');
  });
});

describe("targetPlatforms", () => {
  const runner = { os: "linux", cpu: "x64", libc: "glibc" };

  it("keeps each runner value a package allows and takes every listed value of a field that excludes it", () => {
    expect(targetPlatforms({ os: ["win32"] }, runner)).toEqual([{ os: "win32", cpu: "x64", libc: null }]);
    expect(targetPlatforms({ cpu: ["arm64", "x64"] }, runner)).toEqual([runner]);
    expect(targetPlatforms({ cpu: ["arm64"] }, runner)).toEqual([{ os: "linux", cpu: "arm64", libc: "glibc" }]);
    expect(targetPlatforms({ libc: ["musl"] }, runner)).toEqual([{ os: "linux", cpu: "x64", libc: "musl" }]);
    expect(targetPlatforms({ os: ["darwin", "win32"], cpu: ["arm64"] }, runner)).toEqual([
      { os: "darwin", cpu: "arm64", libc: null },
      { os: "win32", cpu: "arm64", libc: null },
    ]);
  });

  it("has no target when a field only blocks values and blocks the runner's", () => {
    expect(targetPlatforms({ os: ["!linux"] }, runner)).toBeNull();
  });
});

describe("packedSpecs", () => {
  it("reads name@version from every tarball the pack step left, ignoring other files", () => {
    const dir = scratch();
    writeFileSync(join(dir, "b.tgz"), tarball({ "package.json": manifest("@f/b", "0.2.0") }));
    writeFileSync(join(dir, "a.tgz"), tarball({ "package.json": manifest("@f/a", "1.0.0") }));
    writeFileSync(join(dir, "notes.txt"), "not a tarball");
    expect(packedSpecs(dir)).toEqual(["@f/a@1.0.0", "@f/b@0.2.0"]);
  });
});

describe("singletonCopies", () => {
  function install(tree: Record<string, string>): string {
    const dir = scratch();
    for (const [path, version] of Object.entries(tree)) {
      mkdirSync(join(dir, path), { recursive: true });
      writeFileSync(join(dir, path, "package.json"), JSON.stringify({ name: path.split("node_modules/").pop(), version }));
    }
    return dir;
  }

  it("counts every physical copy, nested ones included", () => {
    const dir = install({
      "node_modules/@midnight-ntwrk/onchain-runtime-v3": "3.1.2",
      "node_modules/@midnight-ntwrk/compact-runtime": "0.16.0",
      "node_modules/@midnight-ntwrk/compact-runtime/node_modules/@midnight-ntwrk/onchain-runtime-v3": "3.0.0",
    });
    expect(singletonCopies(dir, ["@midnight-ntwrk/onchain-runtime-v3", "@midnight-ntwrk/compact-runtime"])).toEqual({
      "@midnight-ntwrk/onchain-runtime-v3": ["3.0.0", "3.1.2"],
      "@midnight-ntwrk/compact-runtime": ["0.16.0"],
    });
  });

  it("counts a symlinked package once, at its real path", () => {
    const dir = install({ "store/@midnightntwrk/ledger-v8": "8.1.3" });
    mkdirSync(join(dir, "node_modules/@midnightntwrk"), { recursive: true });
    symlinkSync(join(dir, "store/@midnightntwrk/ledger-v8"), join(dir, "node_modules/@midnightntwrk/ledger-v8"));
    mkdirSync(join(dir, "node_modules/x/node_modules/@midnightntwrk"), { recursive: true });
    symlinkSync(join(dir, "store/@midnightntwrk/ledger-v8"), join(dir, "node_modules/x/node_modules/@midnightntwrk/ledger-v8"));
    expect(singletonCopies(dir, ["@midnightntwrk/ledger-v8"])).toEqual({ "@midnightntwrk/ledger-v8": ["8.1.3"] });
  });

  it("guards every Midnight package the anchors package depends on, in either npm scope", () => {
    const { dependencies } = JSON.parse(readFileSync(new URL("../../packages/anchors-midnight/package.json", import.meta.url), "utf8"));
    const midnight = Object.keys(dependencies).filter((name) => /^@midnight-?ntwrk\//.test(name));
    expect(midnight).toContain("@midnightntwrk/ledger-v9");
    for (const name of midnight) expect(SINGLETONS).toContain(name);
  });
});

// A registry with real packuments and tarballs, so npm installs exactly as from npmjs.
describe("checkLayouts against a registry", () => {
  const packages: Record<string, Record<string, Buffer>> = {};
  let hidden = new Map<string, number>();
  let refuseInstall = false;
  let staleInstallMetadata = 0;
  let server: Server;
  let url = "";
  const foreignOs = process.platform === "win32" ? "linux" : "win32";

  const publish = (name: string, version: string, files: Record<string, string>) => {
    (packages[name] ??= {})[version] = tarball(files);
  };

  beforeAll(async () => {
    publish("@midnightntwrk/ledger-v8", "8.1.3", { "package.json": manifest("@midnightntwrk/ledger-v8", "8.1.3", { exports: "./i.js" }), "i.js": "" });
    publish("@midnightntwrk/ledger-v8", "8.1.0", { "package.json": manifest("@midnightntwrk/ledger-v8", "8.1.0", { exports: "./i.js" }), "i.js": "" });
    publish("@f/good", "1.0.0", {
      "package.json": manifest("@f/good", "1.0.0", { exports: "./i.js", dependencies: { "@midnightntwrk/ledger-v8": "^8.1.0" } }),
      "i.js": 'import "@midnightntwrk/ledger-v8";',
    });
    publish("@f/pinned-old", "1.0.0", {
      "package.json": manifest("@f/pinned-old", "1.0.0", { exports: "./i.js", dependencies: { "@midnightntwrk/ledger-v8": "8.1.0" } }),
      "i.js": "",
    });
    publish("@f/broken", "1.0.0", { "package.json": manifest("@f/broken", "1.0.0", { exports: "./i.js" }), "i.js": 'throw new Error("boom");' });
    publish("@f/cli-only", "1.0.0", { "package.json": manifest("@f/cli-only", "1.0.0", { bin: { x: "./x.js" } }), "x.js": "" });
    for (const version of ["0.9.0", "1.0.0"]) publish("@f/eventually-visible", version, { "package.json": manifest("@f/eventually-visible", version, { exports: "./i.js" }), "i.js": "" });
    publish("@f/serve-on-import", "1.0.0", {
      "package.json": manifest("@f/serve-on-import", "1.0.0", { exports: "./i.js" }),
      "i.js": "setInterval(() => {}, 1000);",
    });

    publish("@f/elsewhere", "1.0.0", {
      "package.json": manifest("@f/elsewhere", "1.0.0", { exports: "./i.js", os: [foreignOs], dependencies: { "@midnightntwrk/ledger-v8": "^8.1.0" } }),
      "i.js": 'import "@midnightntwrk/ledger-v8";',
    });
    publish("@f/third-only", "1.0.0", { "package.json": manifest("@f/third-only", "1.0.0", { exports: "./i.js", os: ["aix"] }), "i.js": "" });
    publish("@f/elsewhere-needs-third", "1.0.0", {
      "package.json": manifest("@f/elsewhere-needs-third", "1.0.0", { exports: "./i.js", os: [foreignOs], dependencies: { "@f/third-only": "1.0.0" } }),
      "i.js": "",
    });
    publish("@f/elsewhere-optional-third", "1.0.0", {
      "package.json": manifest("@f/elsewhere-optional-third", "1.0.0", { exports: "./i.js", os: [foreignOs], optionalDependencies: { "@f/third-only": "1.0.0" } }),
      "i.js": "",
    });
    publish("@f/two-os-needs-third", "1.0.0", {
      "package.json": manifest("@f/two-os-needs-third", "1.0.0", { exports: "./i.js", os: ["aix", foreignOs], dependencies: { "@f/third-only": "1.0.0" } }),
      "i.js": "",
    });
    publish("@f/elsewhere-forged", "1.0.0", {
      "package.json": manifest("@f/elsewhere-forged", "1.0.0", { exports: "./i.js", os: ["x\npost-publish-check: ok"], dependencies: { "@f/third-only": "1.0.0" } }),
      "i.js": "",
    });
    // 1.0.0 fits only this runner. Alone, the foreign package's caret range takes 1.1.0; together, the
    // optional exact pin, resolved first because npm places root dependencies in name order, makes npm
    // share 1.0.0, which the foreign package then requires.
    publish("@f/runner-or-later", "1.0.0", { "package.json": manifest("@f/runner-or-later", "1.0.0", { exports: "./i.js", os: [process.platform] }), "i.js": "" });
    publish("@f/runner-or-later", "1.1.0", { "package.json": manifest("@f/runner-or-later", "1.1.0", { exports: "./i.js" }), "i.js": "" });
    publish("@f/elsewhere-caret", "1.0.0", {
      "package.json": manifest("@f/elsewhere-caret", "1.0.0", { exports: "./i.js", os: [foreignOs], dependencies: { "@f/runner-or-later": "^1.0.0" } }),
      "i.js": "",
    });
    publish("@f/early-pin", "1.0.0", {
      "package.json": manifest("@f/early-pin", "1.0.0", { exports: "./i.js", optionalDependencies: { "@f/runner-or-later": "1.0.0" } }),
      "i.js": "",
    });
    publish("@f/elsewhere-peer", "1.0.0", {
      "package.json": manifest("@f/elsewhere-peer", "1.0.0", { exports: "./i.js", os: [foreignOs], peerDependencies: { "@midnightntwrk/ledger-v8": "8.1.0" } }),
      "i.js": "",
    });
    publish("@f/peer-latest", "1.0.0", {
      "package.json": manifest("@f/peer-latest", "1.0.0", { exports: "./i.js", peerDependencies: { "@midnightntwrk/ledger-v8": "8.1.3" } }),
      "i.js": "",
    });

    server = createServer((req, res) => {
      const path = decodeURIComponent((req.url ?? "/").slice(1));
      const tgz = /^(.+)\/-\/[^/]+-(\d+\.\d+\.\d+)\.tgz$/.exec(path);
      if (tgz) return res.end(packages[tgz[1]!]![tgz[2]!]);
      const versioned = /^(@[^/]+\/[^/]+|[^@/][^/]*)\/(\d+\.\d+\.\d+)$/.exec(path);
      const name = versioned ? versioned[1]! : path;
      if (refuseInstall && !versioned && name === "@f/good" && /\bnpm\//.test(req.headers["user-agent"] ?? "")) return res.writeHead(404).end();
      const remaining = hidden.get(name) ?? 0;
      if (remaining > 0) {
        hidden.set(name, remaining - 1);
        return res.writeHead(404).end();
      }
      const versions = packages[name];
      if (!versions || (versioned && !versions[versioned[2]!])) return res.writeHead(404).end();
      const meta = (v: string) => ({
        ...JSON.parse(execFileSync("tar", ["-xzOf", "-", "package/package.json"], { input: versions[v] }).toString()),
        dist: {
          tarball: `${url}/${name}/-/${name.split("/").pop()}-${v}.tgz`,
          integrity: `sha512-${createHash("sha512").update(versions[v]!).digest("base64")}`,
        },
      });
      res.writeHead(200, { "content-type": "application/json" });
      if (versioned) return res.end(JSON.stringify(meta(versioned[2]!)));
      const all = Object.keys(versions).filter(version => name !== "@f/eventually-visible" || !staleInstallMetadata || version !== "1.0.0");
      if (name === "@f/eventually-visible" && staleInstallMetadata) staleInstallMetadata--;
      res.end(JSON.stringify({ name, "dist-tags": { latest: all.sort().at(-1) }, versions: Object.fromEntries(all.map((v) => [v, meta(v)])) }));
    });
    // Node closes an idle keep-alive socket after 5 s by default. A test that waits on npm for longer leaves fetch a socket the
    // server is closing, so the next registry read resets and spends one of the counted visibility attempts.
    server.keepAliveTimeout = 0;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  const options = () => ({ registry: url, singletons: ["@midnightntwrk/ledger-v8"], visibility: { attempts: 3, delayMs: 10 } });

  it.each(["ECONNRESET", "UND_ERR_SOCKET"])("retries a transient %s registry read within the visibility budget", async (code) => {
    const original = globalThis.fetch;
    const failure = new TypeError("fetch failed", { cause: { code } });
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(original).mockRejectedValueOnce(failure);
    try {
      expect((await checkLayouts(["@f/good@1.0.0"], options())).problems).toEqual([]);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      fetch.mockRestore();
    }
  });

  it("rethrows the final transient failure and never retries a configuration error", async () => {
    for (const [code, attempts] of [["ECONNRESET", 3], ["ERR_INVALID_URL", 1]] as const) {
      const failure = new TypeError("fetch failed", { cause: { code } });
      const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(failure);
      try {
        await expect(checkLayouts(["@f/good@1.0.0"], options())).rejects.toBe(failure);
        expect(fetch).toHaveBeenCalledTimes(attempts);
      } finally {
        fetch.mockRestore();
      }
    }
  });

  it("passes a package that installs, imports and resolves one copy of each singleton", async () => {
    expect(await checkLayouts(["@f/good@1.0.0"], options())).toEqual({
      problems: [],
      layouts: [{ specs: ["@f/good@1.0.0"], copies: { "@midnightntwrk/ledger-v8": ["8.1.3"] } }],
    });
  });

  it("waits for resolver metadata even when the exact version endpoint is already visible", async () => {
    expect((await fetch(`${url}/@f/eventually-visible/1.0.0`)).status).toBe(200);
    staleInstallMetadata = 2;
    try {
      const result = await checkLayouts(["@f/eventually-visible@1.0.0"], options());
      expect(result.problems).toEqual([]); expect(result.layouts).toHaveLength(1);
      expect(staleInstallMetadata).toBe(0);
    } finally { staleInstallMetadata = 0; }
  });

  it("reports the npm error code without echoing registry URLs or debug-log paths", async () => {
    refuseInstall = true;
    try {
      expect((await checkLayouts(["@f/good@1.0.0"], options())).problems).toEqual([
        "@f/good@1.0.0: npm install failed (exit=1, npm=E404, http=404): registry resource unavailable",
      ]);
    } finally { refuseInstall = false; }
  });

  it("flags two copies of a singleton when published packages are installed together", async () => {
    const { problems } = await checkLayouts(["@f/good@1.0.0", "@f/pinned-old@1.0.0"], options());
    expect(problems).toEqual(["@f/good@1.0.0 + @f/pinned-old@1.0.0: @midnightntwrk/ledger-v8 has 2 copies (8.1.0, 8.1.3)"]);
  });

  it("flags a package whose import throws", async () => {
    const { problems } = await checkLayouts(["@f/broken@1.0.0"], options());
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^@f\/broken@1.0.0: import failed: .*boom/);
  });

  it("checks a bin-only package by its bin files, and an import that keeps the event loop alive still returns", async () => {
    const { problems, layouts } = await checkLayouts(["@f/cli-only@1.0.0", "@f/serve-on-import@1.0.0"], options());
    expect(problems).toEqual([]);
    expect(layouts.map((l) => l.specs)).toEqual([
      ["@f/cli-only@1.0.0"],
      ["@f/serve-on-import@1.0.0"],
      ["@f/cli-only@1.0.0", "@f/serve-on-import@1.0.0"],
    ]);
  });

  it("installs a package built for another platform with --force, imports it, and keeps it in the combined layout", async () => {
    expect(await checkLayouts(["@f/elsewhere@1.0.0", "@f/good@1.0.0"], options())).toEqual({
      problems: [],
      layouts: [
        {
          specs: ["@f/elsewhere@1.0.0"],
          copies: { "@midnightntwrk/ledger-v8": ["8.1.3"] },
          forced: [`@f/elsewhere@1.0.0 (os ${foreignOs})`],
          platforms: [`${foreignOs}/${process.arch}`],
        },
        { specs: ["@f/good@1.0.0"], copies: { "@midnightntwrk/ledger-v8": ["8.1.3"] } },
        {
          specs: ["@f/elsewhere@1.0.0", "@f/good@1.0.0"],
          copies: { "@midnightntwrk/ledger-v8": ["8.1.3"] },
          forced: [`@f/elsewhere@1.0.0 (os ${foreignOs})`],
          platforms: [`${foreignOs}/${process.arch}`],
        },
      ],
    });
  });

  it("still refuses a peer conflict that --force let npm install", async () => {
    // Root-level peers of different exact versions cannot both be met; each package alone installs cleanly.
    const { problems } = await checkLayouts(["@f/elsewhere-peer@1.0.0", "@f/peer-latest@1.0.0"], options());
    expect(problems).toEqual(["@f/elsewhere-peer@1.0.0 + @f/peer-latest@1.0.0: npm ls failed (exit=1, npm=ELSPROBLEMS)"]);
  });

  it("refuses a package for another platform whose required dependency cannot install on that platform", async () => {
    // --force turns off npm's platform check for the whole tree, and npm ls does not check platforms.
    const { problems } = await checkLayouts(["@f/elsewhere-needs-third@1.0.0"], options());
    expect(problems).toEqual([`@f/elsewhere-needs-third@1.0.0: @f/third-only@1.0.0 cannot install on ${foreignOs}/${process.arch}: os aix`]);
  });

  it("checks every platform a package names, not only the first", async () => {
    const { problems } = await checkLayouts(["@f/two-os-needs-third@1.0.0"], options());
    expect(problems).toEqual([`@f/two-os-needs-third@1.0.0: @f/third-only@1.0.0 cannot install on ${foreignOs}/${process.arch}: os aix`]);
  });

  it("checks the combined layout on the foreign platform, where packages that each fit alone can share a dependency that does not", async () => {
    const { problems } = await checkLayouts(["@f/elsewhere-caret@1.0.0", "@f/early-pin@1.0.0"], options());
    expect(problems).toEqual([
      `@f/elsewhere-caret@1.0.0 + @f/early-pin@1.0.0: @f/runner-or-later@1.0.0 cannot install on ${foreignOs}/${process.arch}: os ${process.platform}`,
    ]);
  });

  it("quotes a platform name taken from the registry in its report", async () => {
    const { problems } = await checkLayouts(["@f/elsewhere-forged@1.0.0"], options());
    expect(problems).toEqual([`@f/elsewhere-forged@1.0.0: @f/third-only@1.0.0 cannot install on "x\\npost-publish-check: ok"/${process.arch}: os aix`]);
  });

  it("accepts the same dependency as optional, which npm skips on a platform it does not fit", async () => {
    expect((await checkLayouts(["@f/elsewhere-optional-third@1.0.0"], options())).problems).toEqual([]);
  });

  it("removes every probe project it installed", async () => {
    // Any directory under tmpdir() holding the probe manifest; other users' entries may be unreadable.
    const probes = () =>
      readdirSync(tmpdir()).filter((d) => {
        try {
          return readFileSync(join(tmpdir(), d, "package.json"), "utf8").includes('"name":"post-publish-probe"');
        } catch (e) {
          if (["ENOENT", "ENOTDIR", "EACCES"].includes((e as NodeJS.ErrnoException).code ?? "")) return false;
          throw e;
        }
      });
    const before = probes();
    const { layouts } = await checkLayouts(["@f/good@1.0.0", "@f/cli-only@1.0.0"], options());
    expect(layouts).toHaveLength(3);
    expect(probes()).toEqual(before);
  });

  it("waits for a version the registry does not serve yet, and gives up after the last attempt", async () => {
    // The waits are counted, not timed: the attempt count must not depend on wall time.
    const waits: number[] = [];
    const counted = () => ({ ...options(), visibility: { attempts: 3, delayMs: 60_000, sleep: async (ms: number) => void waits.push(ms) } });
    hidden = new Map([["@f/good", 2]]);
    expect((await checkLayouts(["@f/good@1.0.0"], counted())).problems).toEqual([]);
    expect(hidden.get("@f/good")).toBe(0);
    expect(waits).toEqual([60_000, 60_000]);
    waits.length = 0;
    hidden = new Map([["@f/good", 5]]);
    expect(await checkLayouts(["@f/good@1.0.0"], counted())).toEqual({
      problems: ["@f/good@1.0.0: not served by the registry after 3 attempts"],
      layouts: [],
    });
    // No wait follows the last attempt.
    expect(waits).toEqual([60_000, 60_000]);
    expect(hidden.get("@f/good")).toBe(2);
  });
});

describe("registry visibility budget", () => {
  // npm has taken about 24 minutes to serve a package's first version (2026-10-28) and more
  // than the old five-minute budget on 2026-11-12, so a correct first publish must not read as missing.
  it("waits at least 30 minutes for a newly published version to be served", () => {
    expect(VISIBILITY.attempts * VISIBILITY.delayMs).toBeGreaterThanOrEqual(30 * 60_000);
  });
});
