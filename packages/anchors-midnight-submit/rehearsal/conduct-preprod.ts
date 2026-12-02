// One PoAC rehearsal on Midnight preprod, through this package's write-ahead journal:
//   run      issues a synthetic mandate, enforces one guarded synthetic payment through MandateGuard and a process
//            trace, deploys the conduct replay checkpoint that pins the payment's rolling roots, and sends the
//            payment's ledger 9 step proof; every transaction is checked against the approved intent and by the
//            node's own validity check before it leaves, and lands through confirmedSends.
//   recover  in a fresh process, reopens the journal and returns the same receipts, each authenticated by
//            verifyFinalizedTransaction under the signed preprod checkpoint policy.
// The mandate, the action and their timestamps are synthetic: the replay profiles open one-digit timestamps only.
//   node --import tsx rehearsal/conduct-preprod.ts run --intent FILE --out DIR
//   node --import tsx rehearsal/conduct-preprod.ts recover --out DIR --policy FILE
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as L9 from "@midnightntwrk/ledger-v9";
import {
  contractStateOnNode, knownAuthors, midnightSource, readPrivateFile, verifyFinalizedTransaction, writePrivateFile,
  type FinalTransaction, type MidnightSource, type SignedKnownAuthors,
} from "@fluxpointstudios/orynq-sdk-anchors-midnight";
import { chainView, openJournal, type AnchorKey } from "@fluxpointstudios/orynq-sdk-anchors-midnight/journal";
import { encodeMandate, mandateCommitmentHex, type MandateV1 } from "@fluxpointstudios/orynq-sdk-conduct";
import { networkEndpoints } from "../src/endpoints.js";
import { validateOnNode, type NodeValidity } from "../src/broadcast.js";
import { recoverJournalledReceipt } from "../src/receipt-recovery.js";
import {
  assertKnownRuntime, confirmedSends, declaredFee, finalTransaction, finalizeChecked, ledger9Parameters, type PreparedBytes,
} from "../src/submission.js";
import { syncWithCheckpoints } from "../src/sync.js";
import { openWallet, type OperatorWallet } from "../src/wallet.js";
import { provingService } from "../src/zk.js";
import { actionOf, STEP_FIXTURE, stepOpeningOf, stepWorld, traceWorld, type StepOpening, type StepWorld } from "../../midnight-prover/tests/conduct/steps.js";
import { loadKeyedReplay, replayCall, replayDeploy, replayInitialState, replayLedger, type KeyedReplay } from "../../midnight-prover/tests/conduct/replay-ledger9.js";

const NETWORK = "preprod" as const;
const PREPROD_GENESIS = "df831b09a8baa92badf47762ce5ac439b7e47e3ed3d39600cfdd44fad552361b";
const LEDGER9_RUNTIME = 2001100;
const AUTHOR = "conduct-replay-v1";
const DEPLOY_KIND = 16, STEP_KIND = 17;
const SPECK_PER_DUST = 10n ** 15n;
const prover = resolve(import.meta.dirname, "../../midnight-prover");
const home = homedir();
const PATHS = {
  session: join(home, ".secrets/orynq-midnight-read-oneam-preprod/session.json"),
  zk: join(home, ".cache/orynq-midnight/zk"),
  state: join(home, ".local/state/orynq-midnight/poac-preprod"),
  keyed: join(prover, "conduct-managed/replay-keyed"),
  pinned: join(prover, "conduct-managed/replay"),
};

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const log = (event: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ event, ...fields }, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
const dust = (speck: bigint) => `${speck / SPECK_PER_DUST}.${(speck % SPECK_PER_DUST).toString().padStart(15, "0")}`;
const parseDust = (text: string) => {
  const match = /^(\d{1,6})(?:\.(\d{1,15}))?$/.exec(text);
  if (!match) throw new Error(`invalid DUST amount ${text}`);
  return BigInt(match[1]!) * SPECK_PER_DUST + BigInt((match[2] ?? "").padEnd(15, "0"));
};

// Tagged JSON for openings: bytes and bigints survive a restart exactly.
const encode = (value: unknown) => JSON.stringify(value, (_, v) => (v instanceof Uint8Array ? { $bytes: hex(v) } : typeof v === "bigint" ? { $n: v.toString() } : v));
const decode = <T>(text: string): T => JSON.parse(text, (_, v) => (v && typeof v === "object" && "$bytes" in v ? new Uint8Array(Buffer.from(v.$bytes, "hex")) : v && typeof v === "object" && "$n" in v ? BigInt(v.$n) : v));

interface Intent {
  network: "preprod";
  genesis: string;
  payer: string;
  maxFeeDustPerTransaction: string;
  transactions: ["conduct-replay-v1 deploy", "conduct-replay-v1 st_pa"];
  expiresAt: string;
}

function readIntent(file: string): { intent: Intent; sha256: string } {
  const text = readFileSync(file, "utf8");
  const intent = JSON.parse(text) as Intent;
  const fields = ["network", "genesis", "payer", "maxFeeDustPerTransaction", "transactions", "expiresAt"];
  if (Object.keys(intent).sort().join() !== [...fields].sort().join()) throw new Error("the intent names other fields than the approved ones");
  if (intent.network !== NETWORK || intent.genesis !== PREPROD_GENESIS) throw new Error("the intent does not target Midnight preprod");
  if (JSON.stringify(intent.transactions) !== JSON.stringify(["conduct-replay-v1 deploy", "conduct-replay-v1 st_pa"])) throw new Error("the intent names other transactions");
  if (!(Date.parse(intent.expiresAt) > Date.now())) throw new Error("the intent has expired");
  parseDust(intent.maxFeeDustPerTransaction);
  return { intent, sha256: sha256(Buffer.from(text)) };
}

async function assertPreprod(source: MidnightSource) {
  const [chain, genesis] = await Promise.all([source.node.call<string>("system_chain"), source.node.call<string>("chain_getBlockHash", [0])]);
  if (chain !== "Midnight Preprod" || genesis !== `0x${PREPROD_GENESIS}`) throw new Error(`the source is ${chain} with genesis ${genesis}, not Midnight preprod`);
  return { chain, genesis: genesis.slice(2) };
}

// The synthetic mandate (a fresh id over the replay profile's world) and its one guarded payment, kept in `dir` so a
// rerun opens exactly the same step.
async function mandateAndStep(dir: string): Promise<{ world: StepWorld; opening: StepOpening; record: Record<string, unknown> }> {
  const file = join(dir, "conduct-step.json");
  if (existsSync(file)) return decode(readPrivateFile(file));
  const base = stepWorld(STEP_FIXTURE.mandate);
  const mandate: MandateV1 = { ...base.mandate, mandateId: new Uint8Array(randomBytes(16)) };
  const world: StepWorld = { ...base, mandate };
  const step = STEP_FIXTURE.cases.find(c => c.name === "cumulative")!.steps[0]!;
  const [traced] = await traceWorld(world, [{ action: actionOf(step) }], 0);
  if (!traced!.decision.allowed) throw new Error("the guard refused the synthetic payment");
  const opening = stepOpeningOf(traced!, world);
  const cbor = encodeMandate(mandate);
  const record = {
    mandate: { mandateId: hex(mandate.mandateId), commitment: mandateCommitmentHex(mandate), cborSha256: sha256(cbor), cborHex: hex(cbor), principalDid: mandate.principalDid, agentDid: mandate.agentDid, spendCap: mandate.spendCap, validityWindow: mandate.validityWindow },
    action: traced!.action, decision: traced!.decision, verdict: traced!.verdict,
    guardEvent: { seq: traced!.guardEvent.seq, actionDigest: traced!.guardEvent.actionDigest, mandateCommitment: traced!.guardEvent.mandateCommitment },
    trace: { rollBefore: traced!.rollBefore, rollAfter: traced!.rollAfter },
    circuit: opening.circuit,
  };
  writePrivateFile(file, encode({ world, opening, record }));
  return { world, opening, record };
}

const keyOf = (kind: number, registry: string, commitment: string, attribute: string): AnchorKey => ({ network: NETWORK, registry, author: AUTHOR, kind, commitment, attribute });

// Refuses final bytes that carry anything but exactly one replay deploy of `state` or one call of `circuit` at `address`.
function assertExact(bytes: Uint8Array, expected: { deploy: L9.ContractState; address: string } | { call: string; address: string }) {
  const tx = finalTransaction(bytes);
  if (!(tx instanceof L9.Transaction)) throw new Error("the final bytes are not a ledger 9 transaction");
  const intents = [...(tx.intents?.values() ?? [])];
  const actions = intents.flatMap(intent => intent.actions);
  if (tx.rewards !== undefined || tx.guaranteedOffer !== undefined || (tx.fallibleOffer?.size ?? 0) !== 0 || actions.length !== 1 ||
    intents.some(intent => intent.guaranteedUnshieldedOffer !== undefined || intent.fallibleUnshieldedOffer !== undefined)) {
    throw new Error("the final bytes carry more than the one intended action; nothing was sent");
  }
  const [action] = actions;
  const exact = "deploy" in expected
    ? action instanceof L9.ContractDeploy && String(action.address) === expected.address && hex(action.initialState.serialize()) === hex(expected.deploy.serialize())
    : action instanceof L9.ContractCall && String(action.address) === expected.address && String(action.entryPoint) === expected.call;
  if (!exact) throw new Error("the final bytes do not carry exactly the intended action; nothing was sent");
}

// The node must accept the exact bytes, and refuse them with one bit of the call's proof flipped, before they leave.
async function nodeChecks(source: MidnightSource, final: FinalTransaction, bytes: Uint8Array): Promise<{ exact: NodeValidity; alteredProof?: NodeValidity }> {
  const exact = await validateOnNode(source, bytes);
  if (!exact.valid) throw new Error(`the node refuses the prepared bytes: ${JSON.stringify(exact)}; nothing was sent`);
  if (!(final instanceof L9.Transaction)) throw new Error("the final bytes are not a ledger 9 transaction");
  const [action] = [...(final.intents?.values() ?? [])].flatMap(intent => intent.actions);
  if (!(action instanceof L9.ContractCall)) return { exact };
  const tagged = Buffer.from(action.proof.serialize());
  const proof = tagged.subarray(tagged.indexOf(":", tagged.indexOf(":") + 1) + 1);
  const at = Buffer.from(bytes).indexOf(proof);
  if (at <= 0 || Buffer.from(bytes).indexOf(proof, at + 1) !== -1) throw new Error("the call's proof is not found once in the final bytes");
  const altered = Uint8Array.from(bytes);
  altered[at + proof.length - 1]! ^= 1;
  const alteredProof = await validateOnNode(source, altered);
  if (alteredProof.valid) throw new Error("the node accepts the bytes with an altered proof, so its acceptance says nothing of the proof; nothing was sent");
  return { exact, alteredProof };
}

async function run(intentFile: string, out: string) {
  const { intent, sha256: intentSha256 } = readIntent(intentFile);
  const cap = parseDust(intent.maxFeeDustPerTransaction);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  mkdirSync(PATHS.state, { recursive: true, mode: 0o700 });
  const endpoints = networkEndpoints(NETWORK, { oneamSessionFile: PATHS.session });
  const source = midnightSource(endpoints);
  log("chain", { ...(await assertPreprod(source)), runtime: await assertKnownRuntime(source, NETWORK, [LEDGER9_RUNTIME]), intentSha256 });
  const pins = JSON.parse(readFileSync(join(prover, "circuits/conduct/pins.json"), "utf8"));
  const replay: KeyedReplay = await loadKeyedReplay(PATHS.keyed, PATHS.pinned, pins);
  log("replay-build", { verifierKeys: Object.fromEntries([...replay.keys].map(([name, key]) => [name, sha256(key.verifierKey)])) });
  const { opening, record } = await mandateAndStep(out);
  log("mandate-and-guarded-action", record);

  const journalPath = join(PATHS.state, "conduct-journal.sqlite");
  const wallet: OperatorWallet = await openWallet({ network: NETWORK, mnemonicFile: join(home, ".secrets/orynq-midnight-preprod/wallet-a.mnemonic"), endpoints, source, zkDir: PATHS.zk, stateFile: join(PATHS.state, "walletA.state.json"), journals: [journalPath] });
  const journal = openJournal(journalPath);
  try {
    if (wallet.addresses.unshielded !== intent.payer) throw new Error(`the wallet is ${wallet.addresses.unshielded}, not the approved payer ${intent.payer}`);
    await syncWithCheckpoints(wallet, { timeoutMs: 3 * 3600_000, progressMs: 60_000, checkpointMs: 300_000, write: line => log("sync", { line }) });
    log("balances", { ...(await wallet.balances()) });
    const chain = chainView(source, NETWORK);
    const runtimeNow = () => assertKnownRuntime(source, NETWORK, [LEDGER9_RUNTIME]);
    const journalling = { journal, chain, wallet, network: NETWORK, runtime: runtimeNow, pollMillis: 6_000, settleTimeoutMillis: 30 * 60_000 };
    const prove = provingService(PATHS.zk, replay.keys);
    const atoms = opening.statement.atoms as Uint8Array, genesis = opening.statement.prevRollHex as Uint8Array, target = opening.statement.rollAfter as Uint8Array;
    const mandateCommitment = String(record.mandate && (record.mandate as { commitment: string }).commitment);

    // What a human confirms of the bytes before they leave, held against the approved intent.
    const confirm = async (what: string, prepared: PreparedBytes, extra: Record<string, unknown>) => {
      const summary = { what, network: NETWORK, genesis: PREPROD_GENESIS, payer: prepared.payer, txHash: prepared.txHash, ttl: prepared.ttl.toISOString(), feeDust: dust(prepared.declaredFee), capDust: intent.maxFeeDustPerTransaction, ...extra };
      log("intent-check", summary);
      if (prepared.payer !== intent.payer) throw new Error("the bytes are paid by another wallet than the approved payer");
      if (prepared.declaredFee > cap) throw new Error(`the fee ${dust(prepared.declaredFee)} DUST exceeds the approved cap ${intent.maxFeeDustPerTransaction}`);
      await assertPreprod(source);
    };
    // Bytes that fail a check before they leave are never sent, and their DUST is freed.
    const released = async (final: FinalTransaction, checks: () => Promise<void>) => {
      try { await checks(); } catch (error) { await wallet.discard(final); throw error; }
    };
    const prepare = async (tx: L9.UnprovenTransaction, ttl: Date, check: (bytes: Uint8Array) => void, parameters: L9.LedgerParameters): Promise<{ prepared: PreparedBytes; final: FinalTransaction }> => {
      const { final, bytes } = await finalizeChecked(wallet, prove, tx, ttl, check, parameters);
      return { final, prepared: { network: NETWORK, txHash: final.transactionHash(), bytes, ttl, declaredFee: declaredFee(final), payer: wallet.addresses.unshielded } };
    };

    // The deploy: its address is fixed when its bytes are first prepared, and kept beside the journal.
    const deployFile = join(out, "deploy.json");
    let deployment = existsSync(deployFile) ? (JSON.parse(readPrivateFile(deployFile)) as { address: string; stateHex: string }) : null;
    const specVersion = await runtimeNow();
    const parameters = await ledger9Parameters(source, NETWORK, specVersion);
    let deployed: { txHash: string; height: number; blockHash: string };
    if (deployment) {
      const sends = confirmedSends(journalling, keyOf(DEPLOY_KIND, deployment.address, mandateCommitment, hex(target)), "conduct deploy", "a conduct replay deploy");
      const held = await sends.held();
      if (!held) throw new Error(`${deployFile} names a deploy the journal does not hold live; move it aside to prepare a new one`);
      const landed = await sends.submit({ network: NETWORK, txHash: held.txHash, bytes: held.bytes, ttl: held.ttl, declaredFee: declaredFee(finalTransaction(held.bytes)), ...(held.payer ? { payer: held.payer } : {}), journal: { state: held.state, broadcasts: held.broadcasts, expired: held.expired } });
      deployed = { txHash: landed.txHash, height: landed.height, blockHash: landed.blockHash };
    } else {
      const state = replayInitialState(replay, { atoms, genesis, targets: [target] }, opening);
      const ttl = new Date(Date.now() + 15 * 60_000);
      const { tx, deploy } = replayDeploy(NETWORK, state, ttl);
      const address = String(deploy.address);
      const { prepared, final } = await prepare(tx, ttl, bytes => assertExact(bytes, { deploy: state, address }), parameters);
      deployment = { address, stateHex: hex(state.serialize()) };
      await released(final, async () => {
        await confirm("conduct-replay-v1 deploy", prepared, { address, checkpoint: { mandateAtoms: sha256(atoms), genesis: hex(genesis), target: hex(target), count: 1 }, verifierKeys: [...replay.keys.keys()] });
        log("node-validity", { what: "deploy", ...(await nodeChecks(source, final, prepared.bytes)) });
      });
      writePrivateFile(deployFile, JSON.stringify(deployment));
      writePrivateFile(join(out, "deploy.tx"), hex(prepared.bytes));
      writePrivateFile(join(out, "deploy-intent.json"), JSON.stringify({ key: keyOf(DEPLOY_KIND, address, mandateCommitment, hex(target)), transactionFile: join(out, "deploy.tx") }));
      const landed = await confirmedSends(journalling, keyOf(DEPLOY_KIND, address, mandateCommitment, hex(target)), "conduct deploy", "a conduct replay deploy").submit(prepared);
      deployed = { txHash: landed.txHash, height: landed.height, blockHash: landed.blockHash };
    }
    log("deployed", { address: deployment.address, ...deployed });

    // The guarded payment's step: its proof is real (k=17), and the node checks it before the bytes leave.
    const stepKey = keyOf(STEP_KIND, deployment.address, hex(target), mandateCommitment);
    const stepSends = confirmedSends(journalling, stepKey, "conduct step", "this conduct step");
    let stepped = await stepSends.held();
    let stepBytes: Uint8Array;
    if (stepped) {
      stepBytes = stepped.bytes;
      await stepSends.submit({ network: NETWORK, txHash: stepped.txHash, bytes: stepped.bytes, ttl: stepped.ttl, declaredFee: declaredFee(finalTransaction(stepped.bytes)), ...(stepped.payer ? { payer: stepped.payer } : {}), journal: { state: stepped.state, broadcasts: stepped.broadcasts, expired: stepped.expired } });
    } else {
      const raw = await contractStateOnNode(source, deployment.address);
      if (!raw) throw new Error(`the node holds no contract at ${deployment.address}`);
      const before = L9.ContractState.deserialize(Buffer.from(raw.replace(/^0x/, ""), "hex"));
      const ttl = new Date(Date.now() + 15 * 60_000);
      const stepParameters = await ledger9Parameters(source, NETWORK, await runtimeNow());
      const { tx } = replayCall(replay, NETWORK, deployment.address, before, opening, stepParameters, ttl);
      const started = Date.now();
      const { prepared, final } = await prepare(tx, ttl, bytes => assertExact(bytes, { call: opening.circuit, address: deployment!.address }), stepParameters);
      log("proved", { circuit: opening.circuit, seconds: Math.round((Date.now() - started) / 1000), bytes: prepared.bytes.length });
      await released(final, async () => {
        await confirm(`conduct-replay-v1 ${opening.circuit}`, prepared, { address: deployment!.address, statement: { rollAfter: hex(target), mandateCommitment } });
        log("node-validity", { what: opening.circuit, ...(await nodeChecks(source, final, prepared.bytes)) });
      });
      stepBytes = prepared.bytes;
      writePrivateFile(join(out, "step.tx"), hex(prepared.bytes));
      writePrivateFile(join(out, "step-intent.json"), JSON.stringify({ key: stepKey, transactionFile: join(out, "step.tx") }));
      await stepSends.submit(prepared);
    }
    stepped = await stepSends.held();
    if (!stepped || stepped.state !== "landed") throw new Error("the conduct step did not land");
    const raw = await contractStateOnNode(source, deployment.address);
    const after = replayLedger(replay, L9.ContractState.deserialize(Buffer.from(raw!.replace(/^0x/, ""), "hex")));
    if (after.nextSequence !== 1n || hex(after.latestRoot as Uint8Array) !== hex(target) || after.spent !== 4n || after.complete !== true) throw new Error("the replay's state on the node is not the checkpoint the step closes");
    log("stepped", { txHash: stepped.txHash, height: stepped.height, blockHash: stepped.blockHash, broadcasts: stepped.broadcasts, transactionSha256: sha256(stepBytes), replayState: { nextSequence: after.nextSequence, latestRoot: hex(after.latestRoot as Uint8Array), spent: after.spent, complete: after.complete } });
    log("balances", { ...(await wallet.balances()) });
  } finally {
    journal.close();
    log("closed", { save: await wallet.close() });
  }
}

async function recover(out: string, policyFile: string) {
  const documents = JSON.parse(readPrivateFile(policyFile)) as SignedKnownAuthors[];
  const policy = knownAuthors({ documents });
  const checkpoints = policy.checkpoints(NETWORK);
  if (!checkpoints.length) throw new Error("the signed policy holds no preprod checkpoint");
  const source = midnightSource(networkEndpoints(NETWORK, { oneamSessionFile: PATHS.session }));
  log("chain", await assertPreprod(source));
  const journal = openJournal(join(PATHS.state, "conduct-journal.sqlite"));
  try {
    for (const name of ["deploy", "step"]) {
      const { key, transactionFile } = JSON.parse(readPrivateFile(join(out, `${name}-intent.json`))) as { key: AnchorKey; transactionFile: string };
      const expectedBytes = new Uint8Array(Buffer.from(readPrivateFile(transactionFile), "hex"));
      const receipt = await recoverJournalledReceipt({ journal, chain: chainView(source, NETWORK), key, expectedBytes, verify: txHash => verifyFinalizedTransaction(txHash, { source, checkpoints }) });
      log("recovered", { name, policySerial: policy.serial, checkpoint: { setId: checkpoints.at(-1)!.setId, startsAfter: checkpoints.at(-1)!.startsAfter }, assurance: "consensus-verified", ...receipt });
    }
  } finally { journal.close(); }
}

const [command, ...args] = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  if (at < 0 || !args[at + 1]) throw new Error(`missing ${name}`);
  return resolve(args[at + 1]!);
};
if (command === "run") await run(option("--intent"), option("--out"));
else if (command === "recover") await recover(option("--out"), option("--policy"));
else throw new Error("usage: conduct-preprod.ts run --intent FILE --out DIR | recover --out DIR --policy FILE");
