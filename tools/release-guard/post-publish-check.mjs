// After publish: installs what the pack step packed from the registry, each package alone
// and all of them together, imports each one, and requires one physical copy of every
// WASM-carrying singleton in every layout. Two copies of a WASM module hold two heaps, so
// an object made by one is rejected by the other at runtime. A package whose os, cpu or libc
// field excludes this runner installs with --force. --force also turns off the platform check
// for its dependencies, and npm ls does not check platforms, so the check redoes npm's own:
// `npm ls` must accept the tree, and every non-optional package in the forced package's lockfile
// must fit that package's own platform.
//   node tools/release-guard/post-publish-check.mjs PACKED_DIR [REGISTRY]
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const SINGLETONS = [
  "@midnightntwrk/ledger-v8",
  "@midnight-ntwrk/onchain-runtime-v3",
  "@midnight-ntwrk/compact-runtime",
  "@midnightntwrk/zkir-v2",
  "@midnightntwrk/ledger-v9",
];

export function packedSpecs(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".tgz"))
    .map((f) => {
      const { name, version } = JSON.parse(execFileSync("tar", ["-xzOf", join(dir, f), "package/package.json"], { encoding: "utf8" }));
      return `${name}@${version}`;
    })
    .sort();
}

// Every physical copy under node_modules, followed through symlinks and counted once per real path.
export function singletonCopies(projectDir, singletons) {
  const found = Object.fromEntries(singletons.map((s) => [s, new Map()]));
  const seen = new Set();
  const visit = (nodeModules) => {
    if (!existsSync(nodeModules)) return;
    for (const entry of readdirSync(nodeModules)) {
      if (entry.startsWith(".")) continue;
      const names = entry.startsWith("@") ? readdirSync(join(nodeModules, entry)).map((n) => `${entry}/${n}`) : [entry];
      for (const name of names) {
        const real = realpathSync(join(nodeModules, name));
        if (seen.has(real)) continue;
        seen.add(real);
        if (found[name]) found[name].set(real, JSON.parse(readFileSync(join(real, "package.json"), "utf8")).version);
        visit(join(real, "node_modules"));
      }
    }
  };
  visit(join(projectDir, "node_modules"));
  return Object.fromEntries(Object.entries(found).map(([name, copies]) => [name, [...copies.values()].sort()]));
}

const nameOf = (spec) => spec.slice(0, spec.lastIndexOf("@"));
const wallSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PLATFORM_FIELDS = ["os", "cpu", "libc"];
const asList = (value) => (typeof value === "string" ? [value] : value);

// npm-install-checks' checkList: a string is a one-value list, a lone "any" allows everything,
// "!value" blocks that value, and any plain value present makes the list an allow-list.
function fitsList(value, list) {
  list = asList(list);
  if (list.length === 1 && list[0] === "any") return true;
  const allowed = list.filter((v) => !v.startsWith("!"));
  if (list.some((v) => v.startsWith("!") && v.slice(1) === value)) return false;
  return !allowed.length || allowed.includes(value);
}

// npm-install-checks' checkPlatform for `platform` ({os, cpu, libc}; libc is null off linux).
export function platformMismatch(manifest, platform) {
  for (const field of PLATFORM_FIELDS) {
    const list = manifest[field];
    if (list === undefined || list === null) continue;
    if ((field === "libc" && !platform.libc) || !fitsList(platform[field], list)) return `${field} ${asList(list).join(",")}`;
  }
  return null;
}

// The platform a package is built for: the runner's value where the package allows it, else its
// first listed value. Null when a field only blocks values and blocks the runner's.
export function targetPlatform(manifest, runner) {
  const target = {};
  for (const field of PLATFORM_FIELDS) {
    const list = manifest[field];
    if (list === undefined || list === null || (runner[field] && fitsList(runner[field], list))) target[field] = runner[field];
    else target[field] = asList(list).find((v) => !v.startsWith("!") && v !== "any") ?? null;
    if (target[field] === null && field !== "libc") return null;
  }
  if (target.os !== "linux") target.libc = null;
  else if (!target.libc) return null;
  return target;
}

const runnerPlatform = () => ({
  os: process.platform,
  cpu: process.arch,
  libc: process.platform === "linux" ? (process.report.getReport().header.glibcVersionRuntime ? "glibc" : "musl") : null,
});

// The lockfile records os, cpu and libc and marks optional packages, which npm skips where they do not fit.
function lockfileMisfits(dir, target) {
  const { packages } = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
  const misfits = [];
  for (const [path, entry] of Object.entries(packages)) {
    if (!path || entry.optional || entry.devOptional) continue;
    const mismatch = platformMismatch(entry, target);
    if (mismatch) misfits.push(`${path.slice(path.lastIndexOf("node_modules/") + 13)}@${entry.version} cannot install on ${target.os}/${target.cpu}${target.libc ? `/${target.libc}` : ""}: ${mismatch}`);
  }
  return misfits;
}

// Resolves to the version's install metadata once the registry serves it, or null.
// `sleep` is injectable so a test can count the waits instead of timing them.
async function served(spec, registry, { attempts, delayMs, sleep = wallSleep }) {
  const name = nameOf(spec), version = spec.slice(spec.lastIndexOf("@") + 1);
  const url = `${registry.replace(/\/$/, "")}/${name.replace("/", "%2f")}`;
  for (let i = 1; i <= attempts; i++) {
    let res, metadata;
    try {
      res = await fetch(url, { headers: { accept: "application/vnd.npm.install-v1+json", "cache-control": "no-cache" } });
      if (res.ok) {
        const body = await res.text();
        try { metadata = JSON.parse(body); } catch { throw new Error(`${spec}: unreadable registry install metadata`); }
      } else await res.body?.cancel();
    } catch (error) {
      const code = error?.cause?.code ?? error?.code;
      if (!["ECONNRESET", "UND_ERR_SOCKET"].includes(code) || i === attempts) throw error;
      await sleep(delayMs);
      continue;
    }
    if (res.ok) {
      if (metadata?.name !== name || !metadata.versions || typeof metadata.versions !== "object" || Array.isArray(metadata.versions)) throw new Error(`${spec}: invalid registry install metadata`);
      const target = metadata.versions[version];
      if (target?.name === name && target.version === version) return target;
      if (target !== undefined) throw new Error(`${spec}: inconsistent registry version metadata`);
    } else if (res.status !== 404) throw new Error(`${spec}: registry answered HTTP ${res.status}`);
    if (i < attempts) await sleep(delayMs);
  }
  return null;
}

const lastLine = (text) => String(text).trim().split("\n").filter(Boolean).at(-1) ?? "";
const errorLine = (text) => String(text).split("\n").find((l) => /\b\w*Error\b/.test(l))?.trim() ?? lastLine(text);

// npm ends failures with a debug-log path, hiding the useful earlier lines. Keep only
// structured codes and fixed descriptions: free-form npm text may contain credentials,
// registry URLs, filesystem paths, or text supplied by a registry.
export function npmFailure(error, command = "install") {
  const stderr = String(error.stderr ?? "");
  const field = (name, pattern) => new RegExp(`^npm (?:error|ERR!) ${name} (${pattern})\\s*$`, "m").exec(stderr)?.[1];
  const npmCode = field("code", "[A-Z][A-Z0-9_]{0,63}") ?? "unavailable";
  const errno = field("errno", "EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE");
  const syscall = field("syscall", "getaddrinfo|connect|read|write");
  const http = /^E([45][0-9]{2})$/.exec(npmCode)?.[1] ?? /^npm (?:error|ERR!) ([45][0-9]{2})(?:\s|$)/m.exec(stderr)?.[1];
  const details = [
    `exit=${Number.isSafeInteger(error.code) ? error.code : "unavailable"}`,
    `npm=${npmCode}`,
    ...(errno ? [`errno=${errno}`] : []),
    ...(syscall ? [`syscall=${syscall}`] : []),
    ...(http ? [`http=${http}`] : []),
  ];
  const reason = {
    ERESOLVE: "dependency resolution conflict",
    ETARGET: "requested package version unavailable",
    E404: "registry resource unavailable",
    ENOTFOUND: "registry hostname lookup failed",
    EAI_AGAIN: "temporary hostname lookup failure",
    ECONNRESET: "connection reset",
    ECONNREFUSED: "connection refused",
    ETIMEDOUT: "connection timed out",
    E401: "registry authentication required",
    E403: "registry access refused",
  }[npmCode];
  return `npm ${command} failed (${details.join(", ")})${reason ? `: ${reason}` : ""}`;
}

async function importProblem(dir, spec) {
  const manifest = JSON.parse(readFileSync(join(dir, "node_modules", nameOf(spec), "package.json"), "utf8"));
  if (!manifest.exports && !manifest.main) {
    const bins = typeof manifest.bin === "string" ? [manifest.bin] : Object.values(manifest.bin ?? {});
    const missing = bins.filter((b) => !existsSync(join(dir, "node_modules", nameOf(spec), b)));
    if (!bins.length) return `${spec}: neither importable nor a bin`;
    return missing.length ? `${spec}: bin files missing: ${missing.join(", ")}` : null;
  }
  // A package may start a server on import; exiting right after evaluation keeps that from hanging the check.
  const script = `await import(${JSON.stringify(nameOf(spec))}); process.exit(0);`;
  try {
    await exec("node", ["--input-type=module", "-e", script], { cwd: dir, timeout: 60_000 });
    return null;
  } catch (e) {
    return `${spec}: import failed: ${errorLine(e.stderr) || e.message}`;
  }
}

async function checkLayout(specs, { registry, singletons }, importsToCheck, forced) {
  const dir = mkdtempSync(join(tmpdir(), "post-publish-probe-"));
  const label = specs.join(" + ");
  const npm = (args) => exec("npm", [...args, "--loglevel=error", `--registry=${registry}`], { cwd: dir, maxBuffer: 64 << 20 });
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "post-publish-probe", private: true, type: "module" }));
    try {
      await npm(["i", "--ignore-scripts", "--prefer-online", "--no-audit", "--no-fund", ...(forced.length ? ["--force"] : []), ...specs]);
    } catch (e) {
      return { problems: [`${label}: ${npmFailure(e)}`], layout: null };
    }
    if (forced.length) {
      try {
        await npm(["ls", "--all"]);
      } catch (e) {
        return { problems: [`${label}: ${npmFailure(e, "ls")}`], layout: null };
      }
      if (specs.length === 1) {
        const misfits = lockfileMisfits(dir, forced[0].target);
        if (misfits.length) return { problems: misfits.map((m) => `${label}: ${m}`), layout: null };
      }
    }
    const problems = [];
    for (const spec of importsToCheck) {
      const problem = await importProblem(dir, spec);
      if (problem) problems.push(problem);
    }
    const copies = singletonCopies(dir, singletons);
    for (const [name, versions] of Object.entries(copies)) {
      if (versions.length > 1) problems.push(`${label}: ${name} has ${versions.length} copies (${versions.join(", ")})`);
    }
    const layout = { specs, copies: Object.fromEntries(Object.entries(copies).filter(([, v]) => v.length)) };
    return { problems, layout: forced.length ? { ...layout, forced: forced.map((f) => f.note) } : layout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// npm can take tens of minutes to serve a package's first version; the budget waits 30.
export const VISIBILITY = Object.freeze({ attempts: 180, delayMs: 10_000 });

export async function checkLayouts(specs, { registry, singletons = SINGLETONS, visibility = VISIBILITY }) {
  const problems = [];
  const visible = [];
  const elsewhere = new Map();
  const runner = runnerPlatform();
  for (const spec of specs) {
    const metadata = await served(spec, registry, visibility);
    if (!metadata) {
      problems.push(`${spec}: not served by the registry after ${visibility.attempts} attempts`);
      continue;
    }
    const mismatch = platformMismatch(metadata, runner);
    if (!mismatch) {
      visible.push(spec);
      continue;
    }
    const target = targetPlatform(metadata, runner);
    if (!target) {
      problems.push(`${spec}: ${mismatch} names no platform to check it for`);
      continue;
    }
    visible.push(spec);
    elsewhere.set(spec, { note: `${spec} (${mismatch})`, target });
  }
  const layouts = [];
  const plans = visible.map((spec) => [[spec], [spec]]);
  if (visible.length > 1) plans.push([visible, []]);
  for (const [layoutSpecs, imports] of plans) {
    const forced = layoutSpecs.filter((s) => elsewhere.has(s)).map((s) => elsewhere.get(s));
    const result = await checkLayout(layoutSpecs, { registry, singletons }, imports, forced);
    problems.push(...result.problems);
    if (result.layout) layouts.push(result.layout);
  }
  return { problems, layouts };
}

async function main(dir, registry) {
  const specs = packedSpecs(dir);
  if (!specs.length) {
    console.log(`post-publish-check: nothing was packed in ${dir}`);
    return 0;
  }
  const { problems, layouts } = await checkLayouts(specs, { registry });
  for (const p of problems) console.error(`post-publish-check: ${p}`);
  if (problems.length) return 1;
  const forced = [...new Set(layouts.flatMap((l) => l.forced ?? []))];
  const override = forced.length ? `; ${forced.join(", ")} installed with --force on ${process.platform}/${process.arch}, accepted by npm ls, every required dependency fitting the package's own platform` : "";
  console.log(`post-publish-check: ${specs.join(" ")} installed from ${registry} in ${layouts.length} layouts, imported, one copy of each singleton${override}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, registry = "https://registry.npmjs.org"] = process.argv.slice(2);
  if (!dir) {
    console.error("usage: node tools/release-guard/post-publish-check.mjs PACKED_DIR [REGISTRY]");
    process.exit(2);
  }
  main(dir, registry).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`post-publish-check: ${error.message}`);
      process.exit(1);
    },
  );
}
