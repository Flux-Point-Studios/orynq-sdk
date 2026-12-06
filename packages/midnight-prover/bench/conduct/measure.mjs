// Real keys, real proofs and native verification for conduct circuits whose k has installed, pinned parameters.
//   node bench/conduct/measure.mjs --out <dir outside the repository> --circuits a,b [--reps 3] --native <verifier> [--dry-run]
// For each circuit: a one-circuit contract written by the unit's own generator is keyed twice (its ZKIR must equal the
// unit's pin and the two verifier keys and prover keys must agree), proved --reps times, and each proof is judged by the native
// verifier, as are four bit flips of the proof and a zeroed proof. Evidence is written under --out only. Timings are
// evidence of this host on this run, never pins. It refuses, with exit 2 and before it starts any tool: a circuit
// whose k has no installed pinned parameters, any k above 18, an --out inside the repository, and a parameter source
// that could download; and, once it has read the compiler's version, a parameter file that differs from its pin. It
// needs the workspace built (pnpm build) for the runtime packages it loads.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, release, type as osType } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const repo = resolve(pkg, "../..");
const FAIL_CLOSED = "http://127.0.0.1:9/";
const MAX_K = 18;
const usage = "usage: measure.mjs --out <dir outside the repository> --circuits a,b [--reps 1-9] --native <orynq-midnight-verifier> [--dry-run]";

function refuse(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

const options = { reps: "3" };
for (const args = process.argv.slice(2); args.length > 0;) {
  const arg = args.shift();
  if (arg === "--dry-run" && options.dryRun === undefined) options.dryRun = true;
  else if (["--out", "--circuits", "--reps", "--native"].includes(arg) && args.length > 0 && !Object.hasOwn(options, `given${arg}`)) {
    options[arg.slice(2)] = args.shift();
    options[`given${arg}`] = true;
  } else refuse(usage);
}
if (options.out === undefined || options.circuits === undefined || (!options.dryRun && options.native === undefined)) refuse(usage);
if (!/^[1-9]$/.test(options.reps)) refuse("--reps must be a whole number from 1 to 9");
const reps = Number(options.reps);

// A missing parameter file must fail closed: the tools fetch from this source, and nothing listens there.
if (process.env.MIDNIGHT_PARAM_SOURCE !== FAIL_CLOSED) refuse(`MIDNIGHT_PARAM_SOURCE must be ${FAIL_CLOSED}, so that a missing parameter file fails closed instead of downloading`);

// The deepest existing ancestor decides where a new directory would really be.
function realPath(path) {
  let existing = resolve(path);
  const rest = [];
  while (!existsSync(existing)) {
    rest.unshift(existing.slice(dirname(existing).length + 1));
    existing = dirname(existing);
  }
  return join(realpathSync(existing), ...rest);
}
const out = realPath(options.out);
const inside = (path, dir) => path === dir || path.startsWith(dir + sep);
// The checkout, and where this checkout is a linked worktree, the main checkout that holds the repository: read from
// the worktree's .git file and its commondir, so that no tool is started before a refusal. A repository whose main
// checkout lies elsewhere than beside its .git directory is not followed.
function repositoryRoots() {
  const roots = [realpathSync(repo)];
  const link = join(repo, ".git");
  if (existsSync(link) && statSync(link).isFile()) {
    const gitDir = /^gitdir: (.+)$/m.exec(readFileSync(link, "utf8"))?.[1];
    const pointer = gitDir === undefined ? undefined : join(resolve(repo, gitDir), "commondir");
    if (pointer !== undefined && existsSync(pointer)) roots.push(realpathSync(dirname(resolve(dirname(pointer), readFileSync(pointer, "utf8").trim()))));
  }
  return roots;
}
if (repositoryRoots().some(dir => inside(out, dir))) refuse("evidence must be written outside the repository");

const readJson = path => JSON.parse(readFileSync(path, "utf8"));
const conductPins = readJson(join(pkg, "circuits/conduct/pins.json"));
const benchPins = readJson(join(pkg, "bench/conduct/pins.json"));
const benchSpec = readJson(join(pkg, "bench/conduct/bench.json"));
/** Every pinned provable circuit: its unit or bench group, and its pin. */
const pinned = new Map();
for (const [unit, { circuits }] of Object.entries(conductPins.units)) {
  // The v1 replay uses a deployed predecessor and its own integration rehearsal.
  if (unit === "replay") continue;
  // The v2 replay's step classes share their names with the steps2 classes, so its circuits are selected as replay2/<name>.
  for (const [id, pin] of Object.entries(circuits)) pinned.set(unit === "replay2" ? `replay2/${id}` : id, { unit, pin });
}
for (const [group, { circuits }] of Object.entries(benchPins.groups)) for (const [id, pin] of Object.entries(circuits)) pinned.set(id, { unit: "bench", group, pin });

// The parameter files the installer pins, by k.
const paramPins = Object.fromEntries([...readFileSync(join(repo, "tools/compactc/compactc.sha256"), "utf8").matchAll(/^([0-9a-f]{64}) {2}bls_midnight_2p(\d+)$/gm)].map(([, hash, k]) => [k, hash]));
const paramsDir = process.env.MIDNIGHT_PP;
if (paramsDir === undefined) refuse("MIDNIGHT_PP must name the directory of the installed proving parameters");

const selected = [...new Set(options.circuits.split(","))];
for (const id of selected) if (!pinned.has(id)) refuse(`unknown conduct circuit: ${id}`);
for (const id of selected) {
  const { k } = pinned.get(id).pin;
  const present = existsSync(join(paramsDir, `bls_midnight_2p${k}`));
  if (!present) refuse(`params 2p${k} absent; refusing download`);
  if (k > MAX_K) refuse(`${id} is pinned at k=${k}; keys and proofs above k=${MAX_K} are out of scope`);
  if (!Object.hasOwn(paramPins, String(k))) refuse(`params 2p${k} are not pinned by the installer; refusing to use them`);
}

const plan = selected.map(id => ({ id, unit: pinned.get(id).unit, k: pinned.get(id).pin.k, params: `bls_midnight_2p${pinned.get(id).pin.k}` }));
// Every other pinned circuit, with the reason this run has no key or proof of it: the one that holds.
function reason({ pin }) {
  const causes = [
    ...(pin.k > MAX_K ? [`k=${pin.k} is above this tool's limit of k=${MAX_K}`] : []),
    ...(Object.hasOwn(paramPins, String(pin.k)) ? [] : [`the installer pins no 2p${pin.k} params`]),
  ];
  return causes.length === 0 ? "not selected in this run" : `UNMEASURED: ${causes.join(", and ")}`;
}
const unmeasured = [...pinned].filter(([id]) => !selected.includes(id)).map(([id, entry]) => ({ id, unit: entry.unit, ...(entry.group === undefined ? {} : { group: entry.group }), k: entry.pin.k, rows: entry.pin.rows, ops: entry.pin.ops, status: reason(entry) }));
if (options.dryRun) {
  process.stdout.write(`${JSON.stringify({ dryRun: true, reps, paramSource: FAIL_CLOSED, circuits: plan, unmeasured: unmeasured.map(({ id, k, status }) => ({ id, k, status })) }, null, 2)}\n`);
  process.exit(0);
}

// ---- Everything below starts tools and loads the runtime. ----
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const native = resolve(options.native);
if (!existsSync(native)) refuse(`native verifier not found: ${native}`);
const compiler = process.env.COMPACTC ?? "compactc";
const version = spawnSync(compiler, ["--version"], { encoding: "utf8" }).stdout?.trim();
if (version !== "0.31.1") refuse("Compact compiler 0.31.1 is required");
// Every selected circuit's parameter file is held to its pin, and the refusal names each that differs.
const differing = [...new Set(plan.map(({ k }) => k))].filter(k => sha256(readFileSync(join(paramsDir, `bls_midnight_2p${k}`))) !== paramPins[k]);
if (differing.length > 0) refuse(`params ${differing.map(k => `2p${k}`).join(", ")} differ from the installer's pin`);

const { emitBench, benchInput, mandateInput, oneCircuitSource, sampleEventInput, BENCH_INCLUDES } = await import(pathToFileURL(join(pkg, "scripts/conduct/bench.mjs")).href);
const {
  allowlistPath, allowlistPathV2, CLASSES, mandateCircuitV2Name, mandateOpeningV2, mandateSegments, stepActionDigest, stepActionDigestV2, stepOpening, stepOpeningV2,
  stepVerdict, targetChainV2, valueSpecs,
} = await import(pathToFileURL(join(pkg, "scripts/conduct/template.mjs")).href);
const runtime = await import("@midnight-ntwrk/compact-runtime");
const ledger = await import("@midnightntwrk/ledger-v8");
const { provingProvider } = await import("@midnightntwrk/zkir-v2");
const circuitsDir = join(pkg, "circuits/conduct");

const text = command => {
  const result = spawnSync(command[0], command.slice(1), { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
};
const thermal = () => {
  const zones = text(["sh", "-c", "cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null"]);
  return zones ? zones.split("\n").map(Number) : null;
};
const host = () => ({ loadavg: readFileSync("/proc/loadavg", "utf8").trim(), thermalMilliC: thermal(), at: new Date().toISOString() });

// A child's wall time and its peak resident set, from /usr/bin/time where it exists and Python's rusage otherwise.
function timed(command, env, cwd) {
  const started = process.hrtime.bigint();
  let result;
  let maxRssKb = null;
  let rssSource = "unmeasured: neither /usr/bin/time nor python3 is available";
  if (existsSync("/usr/bin/time")) {
    result = spawnSync("/usr/bin/time", ["-v", ...command], { encoding: "utf8", env, cwd, maxBuffer: 1 << 24 });
    const peak = /Maximum resident set size \(kbytes\): (\d+)/.exec(result.stderr ?? "");
    if (peak) [maxRssKb, rssSource] = [Number(peak[1]), "/usr/bin/time -v"];
  } else if (text(["python3", "-c", "print(1)"]) === "1") {
    const script = "import resource,subprocess,sys\nr=subprocess.run(sys.argv[1:])\nsys.stderr.write('\\nMAXRSS_KB %d\\n' % resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss)\nsys.exit(r.returncode)";
    result = spawnSync("python3", ["-c", script, ...command], { encoding: "utf8", env, cwd, maxBuffer: 1 << 24 });
    const peak = /MAXRSS_KB (\d+)/.exec(result.stderr ?? "");
    if (peak) [maxRssKb, rssSource] = [Number(peak[1]), "python3 resource.getrusage(RUSAGE_CHILDREN)"];
  } else result = spawnSync(command[0], command.slice(1), { encoding: "utf8", env, cwd, maxBuffer: 1 << 24 });
  const wallMs = Number(process.hrtime.bigint() - started) / 1e6;
  if (result.status !== 0) throw new Error(`${command[0]} failed: ${(result.stderr ?? "").slice(-2000)}`);
  return { wallMs, maxRssKb, rssSource };
}

// A selected circuit's own name: a replay2 circuit's without its unit.
const circuitOf = selection => selection.slice(selection.indexOf("/") + 1);

// The one-circuit contract of a pinned circuit, as its unit's generator writes it, with the sources it includes.
function writeSource(selection, dir) {
  const { unit, group } = pinned.get(selection);
  const id = circuitOf(selection);
  mkdirSync(dir, { recursive: true });
  const copy = name => writeFileSync(join(dir, name), readFileSync(join(circuitsDir, name)));
  if (unit === "predicate") {
    for (const name of ["predicate.compact", "verdict_core.compact"]) copy(name);
    return "predicate.compact";
  }
  for (const name of BENCH_INCLUDES) copy(name);
  if (unit === "replay2") writeFileSync(join(dir, "state2.compact"), readFileSync(join(pkg, "onchain/conduct-v2/state.compact")));
  const source = unit === "bench"
    ? emitBench(group, { kind: benchSpec.groups[group].kind, circuits: { [id]: benchSpec.groups[group].circuits[id] } })
    : oneCircuitSource(unit, id);
  writeFileSync(join(dir, `${id}.compact`), source);
  return `${id}.compact`;
}

// The mandate the step classes weld to, as tests/conduct/steps.ts builds it from its step fixture: the m_step opening
// class, with the lists its roots commit. Under deny-all it has egress mode 0 and a zero egress root.
async function stepWorld(denyAll = false) {
  const conduct = await import("@fluxpointstudios/orynq-sdk-conduct");
  const lists = { counterparties: ["acme", "beta", "cafe"], egress: ["api1", "api2", "api3"] };
  const mandate = {
    schemaVersion: 1n, mandateId: new Uint8Array(16).fill(0x5a), principalDid: "did:key:z6MkhaXgB", agentDid: "did:key:z6MkjchhF", didFormatVersion: 0n,
    spendCap: { asset: "USD", amount: 9n, windowSeconds: 4n }, counterpartyAllowlistRoot: conduct.buildAllowlistRoot(lists.counterparties),
    egressPolicy: denyAll ? { mode: 0n, allowlistRoot: new Uint8Array(32) } : { mode: 1n, allowlistRoot: conduct.buildAllowlistRoot(lists.egress) },
    approvedMeasurementSetRoot: new Uint8Array(32), validityWindow: { notBefore: 2n, notAfter: 8n }, disclosurePolicy: { committeeId: "c", threshold: 1n, committeeSize: 1n },
  };
  return { conduct, mandate, lists };
}

// A synthetic guard event of a step class under the step mandate, whose recorded decision is the class's: before the
// validity window for a denial 1, at its end for 2, another asset for 3, a stated prior spend that leaves less than
// the amount for 4, and a deny-all mandate for 6. The circuit's own run in JS, before any proof, refuses a wrong one.
async function stepInput(id) {
  const { kind, depth } = CLASSES.steps[id];
  const verdict = stepVerdict(kind);
  const payment = kind.startsWith("payment");
  const { conduct, mandate, lists } = await stepWorld(verdict === 6);
  const at = verdict === 1 ? "1" : verdict === 2 ? "8" : "3";
  const text = {
    amount: "5", asset: verdict === 3 ? "EUR" : "USD", counterparty: "acme", destination: "api1", ts: at, enforcedAt: at, mandateCommitment: conduct.mandateCommitmentHex(mandate),
    dataSeq: "0", id: "550e8400-e29b-41d4-a716-446655440000", traceSeq: "2", iso: "2026-10-27T00:00:00.000Z", vis: "private",
  };
  const opened = Object.fromEntries([...valueSpecs(kind).keys()].filter(name => name !== "actionDigest").map(name => [name, Uint8Array.from(Buffer.from(text[name]))]));
  const segments = { ...opened, actionDigest: stepActionDigest(id, opened) };
  const atoms = {
    notBefore: mandate.validityWindow.notBefore, notAfter: mandate.validityWindow.notAfter, assetDigest: Uint8Array.from(createHash("sha256").update(mandate.spendCap.asset).digest()),
    capAmount: mandate.spendCap.amount, windowSeconds: mandate.spendCap.windowSeconds, egressMode: mandate.egressPolicy.mode,
    counterpartyRoot: mandate.counterpartyAllowlistRoot, egressRoot: mandate.egressPolicy.allowlistRoot,
  };
  const path = depth === undefined ? {} : { path: allowlistPath(payment ? lists.counterparties : lists.egress, payment ? text.counterparty : text.destination, depth).path };
  const { witnesses, statement } = stepOpening(id, segments, sha256(Buffer.from("conduct bench chain")), { atoms, ...path, priorSpent: verdict === 4 ? 5n : 0n });
  return { witnesses, args: [statement], source: `synthetic in-class ${kind} event under the step mandate of tests/conduct, built by bench/conduct/measure.mjs` };
}

// The same event as a v2 step class's: 20-digit decimals, the asset as its v2 digest, the party as its allowlist leaf, and
// the run's opened state, which holds the spend a denial 4 reads.
async function step2Input(id) {
  const { kind, depth } = CLASSES.steps2[id];
  const verdict = stepVerdict(kind);
  const payment = kind.startsWith("payment");
  const { conduct, mandate, lists } = await stepWorld(verdict === 6);
  const issued = conduct.issueMandateV2(mandate, { counterparties: lists.counterparties, ...(verdict === 6 ? {} : { egress: lists.egress }) });
  const at = verdict === 1 ? 1n : verdict === 2 ? 8n : 3n;
  const utf8 = value => Uint8Array.from(Buffer.from(value));
  const dec20 = value => utf8(value.toString().padStart(20, "0"));
  const text = {
    amount: dec20(5n), asset: utf8(conduct.assetDigestHex(verdict === 3 ? "EUR" : "USD")), counterparty: utf8(Buffer.from(conduct.allowlistLeaf("acme")).toString("hex")),
    destination: utf8(Buffer.from(conduct.allowlistLeaf("api1")).toString("hex")), ts: dec20(at), enforcedAt: dec20(at), mandateCommitment: utf8(conduct.mandateCommitmentHex(mandate)),
    dataSeq: dec20(0n), id: utf8("550e8400-e29b-41d4-a716-446655440000"), traceSeq: utf8("2"), iso: utf8("2026-10-27T00:00:00.000Z"), vis: utf8("private"),
  };
  // A v2 kind has the value names of its v1 kind; only their widths differ.
  const opened = Object.fromEntries([...valueSpecs(kind).keys()].filter(name => name !== "actionDigest").map(name => [name, text[name]]));
  const segments = { ...opened, actionDigest: stepActionDigestV2(id, opened) };
  const atoms = {
    notBefore: mandate.validityWindow.notBefore, notAfter: mandate.validityWindow.notAfter, assetDigest: Uint8Array.from(Buffer.from(conduct.assetDigestHex(mandate.spendCap.asset), "hex")),
    capAmount: mandate.spendCap.amount, windowSeconds: mandate.spendCap.windowSeconds, egressMode: mandate.egressPolicy.mode,
    counterpartyRoot: issued.counterpartyAllowlistRootV2, egressRoot: issued.egressAllowlistRootV2,
  };
  const path = depth === undefined ? {} : { path: allowlistPathV2(payment ? lists.counterparties : lists.egress, payment ? "acme" : "api1", depth).path };
  const state = { salt: Uint8Array.from(createHash("sha256").update("conduct bench salt").digest()), windowIndex: 0n, spent: verdict === 4 ? 5n : 0n, lastTimestamp: 0n, lastGuardClock: 0n };
  const { witnesses, statement } = stepOpeningV2(id, segments, sha256(Buffer.from("conduct bench chain")), { atoms, ...path, state });
  return { witnesses, args: [statement], source: `synthetic in-class ${kind} v2 event under the step mandate of tests/conduct, built by bench/conduct/measure.mjs` };
}

// A v2 replay class's input: the replay at height 1 (so a step may open a non-zero state), sealed under its mandate's
// C2 with the step's own root as its one target, its state value made by the compiled replay2 unit's constructor and,
// for a step, the v2 mandate opening that seals K2, as the replay holds them before the call. The step is the steps2
// class's synthetic event, its guard clock its own bound.
async function replay2Input(id) {
  const full = await import(pathToFileURL(join(pkg, "conduct-managed/replay2/contract/index.js")).href);
  // The whole unit declares every class's witnesses; a run serves only the ones given and refuses a read of any other.
  const served = witnesses => new Proxy(witnessFunctions(witnesses), { get: (own, name) => own[name] ?? (() => { throw new Error(`witness ${String(name)} is not served`); }) });
  const isStep = Object.hasOwn(CLASSES.steps2, id);
  const verdict = isStep ? stepVerdict(CLASSES.steps2[id].kind) : 0;
  const { conduct, mandate, lists } = await stepWorld(verdict === 6);
  const issued = conduct.issueMandateV2(mandate, { counterparties: lists.counterparties, ...(verdict === 6 ? {} : { egress: lists.egress }) });
  const roots = { counterpartyRootV2: issued.counterpartyAllowlistRootV2, egressRootV2: issued.egressAllowlistRootV2 };
  const mandateClassId = "m_step";
  if (!isStep && id !== mandateCircuitV2Name(mandateClassId)) throw new Error(`${id} has no honest input builder`);
  const opened = mandateOpeningV2(mandateClassId, mandateSegments(conduct.encodeMandate(mandate)).segments, roots);
  const openWitnesses = Object.fromEntries(Object.entries(opened.witnesses).map(([name, value]) => [name.replace(`${mandateClassId}_`, `${mandateCircuitV2Name(mandateClassId)}_`), value]));
  const step = isStep ? await step2Input(id) : undefined;
  const statement = step?.args[0];
  const target = statement?.rollAfter ?? new Uint8Array(32).fill(1);
  const start = {
    traceRoot: Uint8Array.from(Buffer.from(Buffer.from(statement?.prevRollHex ?? new Uint8Array(64).fill(48)).toString("latin1"), "hex")),
    nextGuardSequence: statement?.dataSeq ?? 0n, nextTraceSequence: 0n, state: statement?.stateIn ?? new Uint8Array(32),
  };
  // The replay's ledger as its constructor (and, before a step, the mandate opening) leaves it, with no operation: the
  // run sets the measured circuit's alone.
  const initial = coinKey => {
    const constructed = new full.Contract(served({})).initialState(runtime.createConstructorContext(undefined, coinKey), opened.statement.commitment, 1n,
      new Uint8Array(32).fill(0xee), start, targetChainV2([target]).head).currentContractState;
    const state = new runtime.ContractState();
    state.data = constructed.data;
    if (!isStep) return state;
    const context = runtime.createCircuitContext(runtime.dummyContractAddress(), coinKey, constructed, undefined);
    const run = new full.Contract(served(openWitnesses)).circuits[mandateCircuitV2Name(mandateClassId)](context, opened.statement);
    state.data = run.context.currentQueryContext.state;
    return state;
  };
  if (!isStep) return { witnesses: openWitnesses, args: [opened.statement], initial, source: "the v2 opening of the step mandate of tests/conduct in a replay sealed under its C2, built by bench/conduct/measure.mjs" };
  const clock = BigInt(Buffer.from(step.witnesses[`${id}_enforcedAt`]).toString("latin1"));
  return { witnesses: step.witnesses, args: [statement, { rest: new Uint8Array(32), clockBound: clock }], initial, source: `${step.source}, replayed as the one target of a replay at height 1 after its mandate's v2 opening` };
}

// The first known answer of the predicate ABI, an allowed payment, with the guard clock at the action's own time.
function predicateInput() {
  const [vector] = readJson(join(repo, "packages/conduct/tests/fixtures/predicate-vectors.json")).cases;
  const [step] = vector.steps;
  if (step.verdict !== "ALLOW") throw new Error("the first predicate vector is not an allowed action");
  const args = step.args.map(arg => (typeof arg === "boolean" ? arg : BigInt(arg)));
  return { witnesses: {}, args: [BigInt(step.action.timestamp), ...args, 0n], source: `predicate vector "${vector.name}" of packages/conduct/tests/fixtures/predicate-vectors.json, with the guard clock at the action time` };
}

// An honest in-class input of a pinned circuit.
async function inputOf(id) {
  const { unit, group } = pinned.get(id);
  if (unit === "predicate") return predicateInput();
  if (unit === "steps") return stepInput(id);
  if (unit === "steps2") return step2Input(id);
  if (unit === "replay2") return replay2Input(circuitOf(id));
  if (id === "m_step") {
    const { conduct, mandate } = await stepWorld();
    const input = mandateInput(conduct.encodeMandate(mandate));
    if (input.circuit !== id) throw new Error(`the step mandate opens in ${input.circuit}`);
    return { witnesses: input.witnesses, args: input.args, source: "the step mandate of tests/conduct, built by bench/conduct/measure.mjs" };
  }
  if (unit === "bench") {
    const input = benchInput(benchSpec.groups[group].kind, id, benchSpec.groups[group].circuits[id]);
    if (input === undefined) throw new Error(`${id} has no honest input builder: it has rows and k only`);
    return { ...input, source: "synthetic in-class input from scripts/conduct/bench.mjs" };
  }
  if (unit === "openings" && id.startsWith("ev_")) return { ...sampleEventInput(id), source: "synthetic in-class event from scripts/conduct/bench.mjs" };
  if (unit === "openings") {
    const vectors = readJson(join(repo, "packages/conduct/tests/fixtures/mandate-vectors.json")).valid;
    for (const vector of vectors) {
      const input = mandateInput(Uint8Array.from(Buffer.from(vector.cborHex, "hex")));
      if (input.circuit === id) return { witnesses: input.witnesses, args: input.args, source: `mandate vector "${vector.name}" of packages/conduct/tests/fixtures/mandate-vectors.json` };
    }
  }
  throw new Error(`${id} has no honest input builder`);
}

const witnessFunctions = witnesses => Object.fromEntries(Object.entries(witnesses).map(([name, value]) =>
  [name, context => [context.privateState, value instanceof Uint8Array ? Array.from(value, BigInt) : value]]));
const toolEnv = { ...process.env, MIDNIGHT_PP: paramsDir, MIDNIGHT_PARAM_SOURCE: FAIL_CLOSED };
const stats = values => {
  const sorted = [...values].sort((a, b) => a - b);
  return { min: sorted[0], median: sorted[Math.floor(sorted.length / 2)], max: sorted.at(-1) };
};

// Where the proof's own bytes start in its serialized body: after a tag byte and their length as a SCALE compact
// integer. A body that is not laid out so is not guessed at.
function payloadOffset(body) {
  for (const [width, mode] of [[1, 0], [2, 1], [4, 2]]) {
    const encoded = body.readUIntLE(1, width);
    if ((encoded & 3) === mode && encoded >>> 2 === body.length - 1 - width) return 1 + width;
  }
  throw new Error("the proof body is not a tag byte, a compact length and the proof bytes");
}

function nativeVerdict(registry, circuitId, transaction, state) {
  const request = { circuitId, transactionBase64: Buffer.from(transaction).toString("base64"), referenceStateBase64: Buffer.from(state).toString("base64") };
  const result = spawnSync(native, ["--registry", registry], { input: JSON.stringify(request), encoding: "utf8" });
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { valid: false, code: `unparsed: ${(result.stdout ?? "").slice(0, 200)}` };
  }
}

async function measure(selection) {
  const { unit, group, pin } = pinned.get(selection);
  const id = circuitOf(selection);
  const work = join(out, "work", selection);
  rmSync(work, { recursive: true, force: true });
  const before = host();
  const entry = writeSource(selection, join(work, "source"));
  // The generated contract imports the Compact runtime, which it resolves through the package's own dependencies.
  symlinkSync(join(pkg, "node_modules"), join(work, "node_modules"), "dir");
  // Keygen twice, each a full compile from the same source.
  const builds = [];
  for (const run of ["a", "b"]) {
    const dir = join(work, `build-${run}`);
    const cost = timed([compiler, entry, dir], toolEnv, join(work, "source"));
    builds.push({ dir, ...cost });
  }
  const artifact = (dir, name) => readFileSync(join(dir, name));
  const [first, second] = builds;
  const verifierKey = artifact(first.dir, `keys/${id}.verifier`);
  const proverKey = artifact(first.dir, `keys/${id}.prover`);
  const keygen = {
    wallMs: builds.map(b => b.wallMs), maxRssKb: builds.map(b => b.maxRssKb), rssSource: first.rssSource,
    proverKeyBytes: proverKey.length, verifierKeyBytes: verifierKey.length, proverKeySha256: sha256(proverKey), verifierKeySha256: sha256(verifierKey),
    vkReproducible: verifierKey.equals(artifact(second.dir, `keys/${id}.verifier`)),
    pkReproducible: proverKey.equals(artifact(second.dir, `keys/${id}.prover`)),
    zkirSha256: sha256(artifact(first.dir, `zkir/${id}.zkir`)),
    zkirMatchesUnit: sha256(artifact(first.dir, `zkir/${id}.zkir`)) === pin.zkirSha256,
  };

  // The trusted registry of this circuit: its verifier key in the operation of its initial contract state.
  const module = await import(pathToFileURL(join(first.dir, "contract/index.js")).href);
  const input = inputs.get(selection);
  const contract = new module.Contract(witnessFunctions(input.witnesses));
  const coinKey = ledger.sampleCoinPublicKey();
  const initialState = input.initial === undefined ? contract.initialState(runtime.createConstructorContext(undefined, coinKey)).currentContractState : input.initial(coinKey);
  const template = ledger.ContractState.deserialize(initialState.serialize());
  const operation = new ledger.ContractOperation();
  operation.verifierKey = verifierKey;
  template.setOperation(id, operation);
  writeFileSync(join(first.dir, "initial-state.bin"), template.serialize());
  const circuitId = `conduct-${id}`;
  const registry = join(first.dir, "registry.json");
  writeFileSync(registry, `${JSON.stringify({ version: 1, circuits: { [circuitId]: { entryPoint: id, verifierKeyPath: `keys/${id}.verifier`, initialContractStatePath: "initial-state.bin" } } }, null, 2)}\n`);

  const provider = provingProvider({
    lookupKey: async name => (name === id ? { proverKey: new Uint8Array(proverKey), verifierKey: new Uint8Array(verifierKey), ir: new Uint8Array(artifact(first.dir, `zkir/${id}.bzkir`)) } : undefined),
    getParams: async k => {
      if (!Object.hasOwn(paramPins, String(k))) throw new Error("Unpinned proving parameters");
      const bytes = readFileSync(join(paramsDir, `bls_midnight_2p${k}`));
      if (sha256(bytes) !== paramPins[k]) throw new Error("Proving parameters differ from their pin");
      return new Uint8Array(bytes);
    },
  });
  const deploy = new ledger.ContractDeploy(template);
  const reference = ledger.LedgerState.blank("undeployed");
  const now = new Date();
  const seconds = BigInt(Math.floor(now.getTime() / 1000));
  const block = { secondsSinceEpoch: seconds, secondsSinceEpochErr: 0, parentBlockHash: "0".repeat(64), lastBlockTime: seconds - 1n };
  const ttl = new Date(now.getTime() + 3_000_000);
  const strictness = new ledger.WellFormedStrictness();
  strictness.enforceBalancing = false;
  const deployment = ledger.Transaction.fromParts("undeployed", undefined, undefined, ledger.Intent.new(ttl).addDeploy(deploy));
  const finalizedDeploy = (await deployment.prove(provider, ledger.CostModel.initialCostModel())).bind();
  const [state, applied] = reference.apply(finalizedDeploy.wellFormed(reference, strictness, now), new ledger.TransactionContext(reference, block));
  if (applied.type !== "success") throw new Error("the reference ledger state could not be initialized");
  const stateBytes = state.serialize();

  const proofs = [];
  let evidence;
  for (let rep = 0; rep < reps; rep++) {
    const run = new module.Contract(witnessFunctions(input.witnesses));
    // One block time for the run and the partition, which re-runs the transcript's queries (a block-time comparison among them).
    const context = runtime.createCircuitContext(deploy.address, coinKey, initialState, undefined, undefined, undefined, Number(seconds));
    const query = new ledger.QueryContext(template.data, deploy.address);
    query.block = { ...query.block, secondsSinceEpoch: seconds };
    const data = run.circuits[id](context, ...input.args).proofData;
    const call = new ledger.PrePartitionContractCall(deploy.address, id, template.operation(id),
      new ledger.PreTranscript(query, data.publicTranscript),
      data.privateTranscriptOutputs, data.input, data.output, ledger.communicationCommitmentRandomness(), id);
    const transaction = ledger.Transaction.fromParts("undeployed").addCalls({ tag: "first" }, [call], ledger.LedgerParameters.initialParameters(), ttl);
    const started = process.hrtime.bigint();
    const proven = (await transaction.prove(provider, ledger.CostModel.initialCostModel())).bind();
    const wallMs = Number(process.hrtime.bigint() - started) / 1e6;
    const bytes = Buffer.from(proven.serialize());
    const [action] = [...proven.intents.values()].flatMap(intent => intent.actions);
    const tagged = Buffer.from(action.proof.serialize());
    const body = tagged.subarray(tagged.indexOf(":", tagged.indexOf(":") + 1) + 1);
    const at = bytes.indexOf(body);
    if (at <= 0 || bytes.indexOf(body, at + 1) !== -1) throw new Error("the proof bytes were not located in the transaction");
    const honest = nativeVerdict(registry, circuitId, bytes, stateBytes);
    const header = payloadOffset(body);
    const payload = body.length - header;
    proofs.push({ wallMs, proofBytes: payload, serializedProofBytes: body.length, taggedProofBytes: tagged.length, transactionBytes: bytes.length, native: honest });
    if (rep === 0) {
      // Four bit flips across the proof's own bytes and those bytes zeroed, each judged by the native verifier. The
      // serialized header (tag and length) is left intact, so the transaction still decodes and the proof is what fails.
      const flips = [0, Math.floor(payload / 3), Math.floor((2 * payload) / 3), payload - 1].map(offset => {
        const forged = Buffer.from(bytes);
        forged[at + header + offset] ^= 1;
        return { offset, ...nativeVerdict(registry, circuitId, forged, stateBytes) };
      });
      const zeroedBytes = Buffer.from(bytes);
      zeroedBytes.fill(0, at + header, at + body.length);
      const zeroed = nativeVerdict(registry, circuitId, zeroedBytes, stateBytes);
      // With its header zeroed too the transaction no longer decodes, which the verifier reports as such.
      const headerless = Buffer.from(bytes);
      headerless.fill(0, at, at + body.length);
      const zeroedWithHeader = nativeVerdict(registry, circuitId, headerless, stateBytes);
      // Which statement and witness bytes the serialized transaction carries in the clear.
      const present = value => (value instanceof Uint8Array && value.length >= 16 ? bytes.includes(Buffer.from(value)) : undefined);
      const statement = input.args[0] ?? {};
      const visible = {
        statementFields: Object.fromEntries(Object.entries(statement).filter(([, v]) => v instanceof Uint8Array && v.length >= 16).map(([name, v]) => [name, present(v)])),
        witnesses: Object.fromEntries(Object.entries(input.witnesses).filter(([, v]) => v instanceof Uint8Array && v.length >= 16).map(([name, v]) => [name, present(v)])),
      };
      evidence = { honest, flips, zeroed, zeroedWithHeader, visible };
    }
  }
  const processMaxRssKb = process.resourceUsage().maxRSS;
  rmSync(join(work, "build-b"), { recursive: true, force: true });
  return {
    id, unit, ...(group === undefined ? {} : { group }), k: pin.k, rows: pin.rows, input: input.source,
    keygen,
    proofs: { reps, wallMs: stats(proofs.map(p => p.wallMs)), proofBytes: proofs[0].proofBytes, serializedProofBytes: proofs[0].serializedProofBytes, taggedProofBytes: proofs[0].taggedProofBytes, transactionBytes: stats(proofs.map(p => p.transactionBytes)), runs: proofs, processMaxRssKbAfter: processMaxRssKb, processMaxRssNote: "peak of this node process across every circuit proved so far, not of one proof" },
    native: { honest: evidence.honest, allHonest: proofs.every(p => p.native.code === "verified"), flips: evidence.flips, zeroed: evidence.zeroed, zeroedWithHeader: evidence.zeroedWithHeader },
    transactionVisibility: evidence.visible,
    host: { before, after: host() },
  };
}

// Every honest input is built before any key is generated, so a circuit with no input builder, or a workspace
// package that is not built, fails here and not after minutes of key generation.
const inputs = new Map();
for (const id of selected) inputs.set(id, await inputOf(id));

mkdirSync(out, { recursive: true });
const environment = {
  uname: text(["uname", "-a"]) ?? `${osType()} ${release()}`, nproc: availableParallelism(), node: process.version, rustc: text(["rustc", "-V"]), cargo: text(["cargo", "--version"]),
  compactc: version, zkir: text([process.env.ZKIR ?? join(dirname(compiler), "zkir"), "--version"]),
  nativeVerifier: { path: native, sha256: sha256(readFileSync(native)) },
  params: Object.fromEntries(Object.entries(paramPins).map(([k, hash]) => [`bls_midnight_2p${k}`, hash])),
  repositoryHead: text(["git", "-C", repo, "rev-parse", "HEAD"]), repositoryDirty: (text(["git", "-C", repo, "status", "--porcelain"]) ?? "") !== "",
  startedAt: new Date().toISOString(),
};
writeFileSync(join(out, "environment.json"), `${JSON.stringify(environment, null, 2)}\n`);

const summary = [];
let failed = false;
for (const id of selected) {
  process.stderr.write(`measuring ${id}\n`);
  const entry = await measure(id);
  writeFileSync(join(out, `${id.replace("/", "-")}.json`), `${JSON.stringify(entry, null, 2)}\n`);
  const sound = entry.native.allHonest && entry.native.flips.length === 4 && entry.native.flips.every(f => f.code === "invalid-proof") && entry.native.zeroed.code === "invalid-proof"
    && entry.keygen.vkReproducible && entry.keygen.pkReproducible && entry.keygen.zkirMatchesUnit;
  if (!sound) failed = true;
  summary.push(entry);
  writeFileSync(join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
}

writeFileSync(join(out, "unmeasured.json"), `${JSON.stringify(unmeasured, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ measured: summary.map(e => e.id), unmeasured: unmeasured.length, out, sound: !failed })}\n`);
process.exit(failed ? 1 : 0);
