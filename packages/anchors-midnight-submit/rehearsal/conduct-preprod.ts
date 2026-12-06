// One PoAC rehearsal on Midnight preprod, through this package's write-ahead journal:
//   run      issues a synthetic mandate and enforces three guarded synthetic payments through MandateGuard and one
//            process trace (two approved, the third denied over the cap). The approved intent names the run's
//            transactions: to height 0, the conduct replay checkpoint pinning the first payment's rolling root is
//            deployed and its st_pa step proof sent; to height 1, a second checkpoint is then deployed, following the
//            first from its end on the node, pinning the other two roots, and their st_pa and st_pd4 step proofs sent.
//            Every transaction is checked against the approved intent and by the node's own validity check before it
//            leaves, and lands through confirmedSends.
//   recover  in a fresh process, reopens the journal and returns the same receipts, each authenticated by
//            verifyFinalizedTransaction under the signed preprod checkpoint policy.
// The mandate, the payments and their timestamps are synthetic: the replay profiles open one-digit timestamps only.
//   node --import tsx rehearsal/conduct-preprod.ts run --intent FILE --out DIR
//   node --import tsx rehearsal/conduct-preprod.ts recover --out DIR --policy FILE
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import * as L9 from "@midnightntwrk/ledger-v9";
import {
  contractStateOnNode, knownAuthors, midnightSource, readPrivateFile, verifyFinalizedTransaction, writePrivateFile,
  type FinalTransaction, type MidnightSource, type SignedKnownAuthors,
} from "@fluxpointstudios/orynq-sdk-anchors-midnight";
import { chainView, openJournal, type AnchorKey } from "@fluxpointstudios/orynq-sdk-anchors-midnight/journal";
import {
  CONDUCT_GENESIS_CURSOR, conductVerifierKeysDigest, encodeMandate, mandateCommitmentHex, type ConductCheckpointV1,
} from "@fluxpointstudios/orynq-sdk-conduct";
import { networkEndpoints } from "../src/endpoints.js";
import { validateOnNode, type NodeValidity } from "../src/broadcast.js";
import { formatDust } from "../src/preflight.js";
import { recoverJournalledReceipt } from "../src/receipt-recovery.js";
import {
  assertKnownRuntime, confirmedSends, declaredFee, finalTransaction, finalizeChecked, ledger9Parameters, type PreparedBytes,
} from "../src/submission.js";
import { syncWithCheckpoints } from "../src/sync.js";
import { openWallet, type OperatorWallet } from "../src/wallet.js";
import { provingService } from "../src/zk.js";
import {
  genesisCheckpoint, keyedBuild, loadKeyedReplay, replayCall, replayCursor, replayDeploy, replayDeployState, replayLedger, type KeyedReplay,
  type ReplayCheckpoint, type StepOpening, type StepWorld,
} from "@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay";
import { followingCheckpoint, guardedPayments, rehearsalCheckpoint, syntheticWorld } from "./conduct-step.js";
import { bindIntent, PREPROD_GENESIS, readIntent, recordOnce, REHEARSAL_PLANS, runLock, type ApprovedIntent } from "./lock.js";

const NETWORK = "preprod" as const;
const LEDGER9_RUNTIME = 2001100;
const AUTHOR = "conduct-replay-v1";
const DEPLOY_KIND = 16, STEP_KIND = 17;
// The runtime's custom code for a contract call whose proof does not verify, as preprod's node gave it for the step's
// bytes with one proof bit flipped on 2026-12-02 (exact bytes valid at the same block).
const PROOF_REFUSAL = 115;
const prover = resolve(import.meta.dirname, "../../midnight-prover");
const home = homedir();
const PATHS = {
  session: join(home, ".secrets/orynq-midnight-read-oneam-preprod/session.json"),
  zk: join(home, ".cache/orynq-midnight/zk"),
  state: join(home, ".local/state/orynq-midnight/poac-preprod"),
  keyed: join(prover, "conduct-keyed/replay"),
};
// Each transaction's recovery files in `--out` are named after it, in the order of the approved plan's transactions.
const FILES = ["deploy", "step", "deploy-h1", "step-h1-pa", "step-h1-pd4"] as const;
// What each height's replay holds on the node once its steps land: the next guard sequence and the window's spend.
const COMPLETED = [{ nextSequence: 1n, spent: 4n }, { nextSequence: 3n, spent: 9n }] as const;

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const log = (event: string, fields: Record<string, unknown>) => console.log(JSON.stringify({ event, ...fields }, (_, v) => (typeof v === "bigint" ? v.toString() : v)));

// Tagged JSON for openings and checkpoints: bytes and bigints survive a restart exactly.
const encode = (value: unknown) => JSON.stringify(value, (_, v) => (v instanceof Uint8Array ? { $bytes: hex(v) } : typeof v === "bigint" ? { $n: v.toString() } : v));
const decode = <T>(text: string): T => JSON.parse(text, (_, v) => (v && typeof v === "object" && "$bytes" in v ? new Uint8Array(Buffer.from(v.$bytes, "hex")) : v && typeof v === "object" && "$n" in v ? BigInt(v.$n) : v));

async function assertPreprod(source: MidnightSource) {
  const [chain, genesis] = await Promise.all([source.node.call<string>("system_chain"), source.node.call<string>("chain_getBlockHash", [0])]);
  if (chain !== "Midnight Preprod" || genesis !== `0x${PREPROD_GENESIS}`) throw new Error(`the source is ${chain} with genesis ${genesis}, not Midnight preprod`);
  return { chain, genesis: genesis.slice(2) };
}

interface GuardedRun {
  readonly world: StepWorld;
  readonly guardRunId: string;
  readonly openings: readonly StepOpening[];
  readonly record: Record<string, unknown>;
}

// The synthetic mandate (a fresh id over the replay profile's world) and its guarded payments, kept in `dir` so a rerun
// opens exactly the same steps.
async function mandateAndSteps(dir: string): Promise<GuardedRun> {
  const file = join(dir, "conduct-step.json");
  if (existsSync(file)) {
    const kept = decode<Partial<GuardedRun>>(readPrivateFile(file));
    if (!Array.isArray(kept.openings) || kept.openings.length !== 3) throw new Error(`${file} was written by an earlier rehearsal; use a new --out`);
    return kept as GuardedRun;
  }
  const world = syntheticWorld(new Uint8Array(randomBytes(16)));
  const { mandate } = world;
  const { guardRunId, payments } = await guardedPayments(world);
  const cbor = encodeMandate(mandate);
  const record = {
    mandate: { mandateId: hex(mandate.mandateId), commitment: mandateCommitmentHex(mandate), cborSha256: sha256(cbor), cborHex: hex(cbor), principalDid: mandate.principalDid, agentDid: mandate.agentDid, spendCap: mandate.spendCap, validityWindow: mandate.validityWindow },
    guardRunId,
    payments: payments.map(({ action, decision, guardEvent, rollBefore, rollAfter, opening }) => ({
      action, decision, verdict: Number(opening.statement.verdict), circuit: opening.circuit,
      guardEvent: { seq: guardEvent.seq, actionDigest: guardEvent.actionDigest, mandateCommitment: guardEvent.mandateCommitment }, trace: { rollBefore, rollAfter },
    })),
  };
  const run: GuardedRun = { world, guardRunId, openings: payments.map(payment => payment.opening), record };
  writePrivateFile(file, encode(run));
  return run;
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
// The flipped bytes still decode as the same transaction, so the node's refusal is of the proof, which it states as
// the runtime's own custom code.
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
  const reread = finalTransaction(altered);
  if (!(reread instanceof L9.Transaction) || reread.intents?.size !== final.intents?.size) throw new Error("the bytes with one proof bit flipped no longer decode as the same transaction");
  const alteredProof = await validateOnNode(source, altered, exact.at);
  if (alteredProof.valid) throw new Error("the node accepts the bytes with an altered proof, so its acceptance says nothing of the proof; nothing was sent");
  if (alteredProof.refusal !== "invalid" || alteredProof.custom !== PROOF_REFUSAL) throw new Error(`the node refuses the altered proof other than as a proof that does not verify (Custom error ${PROOF_REFUSAL}): ${JSON.stringify(alteredProof)}; nothing was sent`);
  return { exact, alteredProof };
}

async function run(intentFile: string, given: string) {
  const approved = readIntent(intentFile);
  mkdirSync(given, { recursive: true, mode: 0o700 });
  const out = realpathSync(given);
  mkdirSync(PATHS.state, { recursive: true, mode: 0o700 });
  const unlock = runLock(PATHS.state);
  try { await runLocked(approved, out); } finally { unlock(); }
}

async function runLocked(approved: ApprovedIntent, out: string) {
  const { intent, identity, cap, expiresAt, height } = approved;
  const plan = REHEARSAL_PLANS[height]!;
  const endpoints = networkEndpoints(NETWORK, { oneamSessionFile: PATHS.session });
  const source = midnightSource(endpoints);
  log("chain", { ...(await assertPreprod(source)), runtime: await assertKnownRuntime(source, NETWORK, [LEDGER9_RUNTIME]), intentIdentity: identity, height });
  const replay: KeyedReplay = await loadKeyedReplay(PATHS.keyed);
  const build = keyedBuild(replay);
  const verifierKeys = Object.fromEntries([...replay.keys].map(([name, key]) => [name, sha256(key.verifierKey)]));
  const verifierKeysDigest = conductVerifierKeysDigest(build.verifierKeys);
  log("replay-build", { verifierKeys, verifierKeysDigest });
  if (JSON.stringify(Object.entries(verifierKeys).sort()) !== JSON.stringify(Object.entries(intent.verifierKeys).sort())) throw new Error("the keyed replay build's verifier keys are not the approved ones");
  const { guardRunId, openings, record } = await mandateAndSteps(out);
  log("mandate-and-guarded-actions", record);
  // One approved intent covers one mandate's transactions: a second output directory, and so a second mandate, under
  // the same intent is refused.
  bindIntent(join(PATHS.state, `intent-${identity}.json`), JSON.stringify({ out, mandateId: (record.mandate as { mandateId: string }).mandateId }));

  const journalPath = join(PATHS.state, "conduct-journal.sqlite");
  const wallet: OperatorWallet = await openWallet({ network: NETWORK, mnemonicFile: join(home, ".secrets/orynq-midnight-preprod/wallet-a.mnemonic"), endpoints, source, zkDir: PATHS.zk, stateFile: join(PATHS.state, "walletA-projections.state.json"), journals: [journalPath], dustSync: "projections" });
  const journal = openJournal(journalPath);
  try {
    if (wallet.addresses.unshielded !== intent.payer) throw new Error(`the wallet is ${wallet.addresses.unshielded}, not the approved payer ${intent.payer}`);
    await syncWithCheckpoints(wallet, { timeoutMs: 3 * 3600_000, progressMs: 60_000, checkpointMs: 300_000, write: line => log("sync", { line }) });
    log("balances", { ...(await wallet.balances()) });
    const chain = chainView(source, NETWORK);
    const runtimeNow = () => assertKnownRuntime(source, NETWORK, [LEDGER9_RUNTIME]);
    const parametersNow = async () => ledger9Parameters(source, NETWORK, await runtimeNow());
    const journalling = { journal, chain, wallet, network: NETWORK, runtime: runtimeNow, pollMillis: 6_000, settleTimeoutMillis: 30 * 60_000 };
    const prove = provingService(PATHS.zk, replay.keys);
    const atoms = openings[0]!.statement.atoms as Uint8Array;
    const roots = openings.map(opening => opening.statement.rollAfter as Uint8Array);
    if (Buffer.from(openings[0]!.statement.prevRollHex as Uint8Array).toString() !== CONDUCT_GENESIS_CURSOR.traceRoot) throw new Error("the first guarded payment does not open from the process-trace genesis root");
    const mandateCommitment = String(record.mandate && (record.mandate as { commitment: string }).commitment);

    // What a human confirms of the bytes before they leave, new or resumed from the journal, held against the approved
    // intent: its payer, fee cap and expiry, and Midnight preprod.
    const confirm = async (what: string, prepared: PreparedBytes, extra: Record<string, unknown>) => {
      const summary = { what, network: NETWORK, genesis: PREPROD_GENESIS, payer: prepared.payer, txHash: prepared.txHash, ttl: prepared.ttl.toISOString(), feeDust: formatDust(prepared.declaredFee), capDust: intent.maxFeeDustPerTransaction, ...(prepared.journal ? { journal: prepared.journal } : {}), ...extra };
      log("intent-check", summary);
      if (prepared.payer !== intent.payer) throw new Error("the bytes are paid by another wallet than the approved payer");
      if (prepared.declaredFee > cap) throw new Error(`the fee ${formatDust(prepared.declaredFee)} DUST exceeds the approved cap ${intent.maxFeeDustPerTransaction}`);
      if (Date.now() >= expiresAt || prepared.ttl.getTime() > expiresAt) throw new Error("the approved intent expires before these bytes could land");
      await assertPreprod(source);
    };
    const ttlNow = () => new Date(Math.min(Date.now() + 15 * 60_000, expiresAt));
    // The journal's live row for `sends`' key, as the bytes a human confirms again before they are resumed.
    const resumed = (held: NonNullable<Awaited<ReturnType<ReturnType<typeof confirmedSends>["held"]>>>): PreparedBytes => ({
      network: NETWORK, txHash: held.txHash, bytes: held.bytes, ttl: held.ttl, declaredFee: declaredFee(finalTransaction(held.bytes)),
      ...(held.payer ? { payer: held.payer } : {}), journal: { state: held.state, broadcasts: held.broadcasts, expired: held.expired },
    });
    // Recovery files a run writes for bytes it is about to send; ones left, by the transaction at `index` or a later
    // one, from bytes the journal never held are refused before new bytes are prepared, so no fee is paid for bytes
    // that cannot be recorded.
    const refuseStale = (index: number) => {
      const left = FILES.slice(index).flatMap(name => [`${name}.tx`, `${name}-intent.json`]).filter(file => existsSync(join(out, file)));
      if (left.length) throw new Error(`${left.join(", ")} in ${out} name bytes the journal does not hold; move them aside, then rerun`);
    };
    // Bytes that fail a check before they leave are never sent, and their DUST is freed.
    const released = async (final: FinalTransaction, checks: () => Promise<void>) => {
      try { await checks(); } catch (error) { await wallet.discard(final); throw error; }
    };
    const prepare = async (tx: L9.UnprovenTransaction, ttl: Date, check: (bytes: Uint8Array) => void, parameters: L9.LedgerParameters): Promise<{ prepared: PreparedBytes; final: FinalTransaction }> => {
      const { final, bytes } = await finalizeChecked(wallet, prove, tx, ttl, check, parameters);
      return { final, prepared: { network: NETWORK, txHash: final.transactionHash(), bytes, ttl, declaredFee: declaredFee(final), payer: wallet.addresses.unshielded } };
    };
    const recordFiles = (name: string, key: AnchorKey, bytes: Uint8Array) => {
      writePrivateFile(join(out, `${name}.tx`), hex(bytes));
      writePrivateFile(join(out, `${name}-intent.json`), JSON.stringify({ key, transactionFile: join(out, `${name}.tx`) }));
    };

    // The plan's transaction at `index` deploys `checkpoint`: its address is fixed when its bytes are first prepared,
    // and kept beside the journal with the state it deploys, which a resumed run must derive again exactly.
    const deployCheckpoint = async (index: number, checkpoint: ReplayCheckpoint): Promise<string> => {
      const name = FILES[index]!, what = plan[index]!;
      const deployFile = join(out, `${name}.json`);
      const state = replayDeployState(9, build, checkpoint);
      const deployKey = (address: string) => keyOf(DEPLOY_KIND, address, mandateCommitment, hex(checkpoint.targets.at(-1)!));
      const sends = (address: string) => confirmedSends(journalling, deployKey(address), "conduct deploy", "a conduct replay deploy");
      let landed;
      let address: string;
      if (existsSync(deployFile)) {
        const deployment = JSON.parse(readPrivateFile(deployFile)) as { address: string; stateHex: string };
        if (deployment.stateHex !== hex(state.serialize())) throw new Error(`${deployFile} names a deploy of another state than this checkpoint's`);
        address = deployment.address;
        const held = await sends(address).held();
        if (!held) throw new Error(`${deployFile} names a deploy the journal does not hold live; move ${name}.json, ${name}.tx and ${name}-intent.json aside to prepare a new one`);
        const prepared = resumed(held);
        await confirm(`${what} (resumed)`, prepared, { address });
        landed = await sends(address).submit(prepared);
      } else {
        refuseStale(index);
        const ttl = ttlNow();
        const { tx, deploy } = replayDeploy(NETWORK, state, ttl);
        address = String(deploy.address);
        const { prepared, final } = await prepare(tx, ttl, bytes => assertExact(bytes, { deploy: state, address }), await parametersNow());
        await released(final, async () => {
          const pinned = { mandateAtoms: sha256(checkpoint.atoms), height: checkpoint.height, predecessor: checkpoint.predecessor, start: checkpoint.start, targets: checkpoint.targets.map(hex) };
          await confirm(what, prepared, { address, checkpoint: pinned, verifierKeys });
          log("node-validity", { what, ...(await nodeChecks(source, final, prepared.bytes)) });
          writePrivateFile(deployFile, JSON.stringify({ address, stateHex: hex(state.serialize()) }));
          recordFiles(name, deployKey(address), prepared.bytes);
        });
        landed = await sends(address).submit(prepared);
      }
      log("deployed", { what, address, txHash: landed.txHash, height: landed.height, blockHash: landed.blockHash });
      return address;
    };

    // The plan's transaction at `index` calls `opening`'s step circuit at `address`: its proof is real (k=17), and the
    // node checks it before the bytes leave.
    const sendStep = async (index: number, address: string, opening: StepOpening) => {
      const name = FILES[index]!, what = plan[index]!;
      const target = opening.statement.rollAfter as Uint8Array;
      const stepKey = keyOf(STEP_KIND, address, hex(target), mandateCommitment);
      const sends = confirmedSends(journalling, stepKey, "conduct step", "this conduct step");
      const held = await sends.held();
      if (held) {
        const prepared = resumed(held);
        await confirm(`${what} (resumed)`, prepared, { address });
        await sends.submit(prepared);
      } else {
        refuseStale(index);
        const ttl = ttlNow();
        const parameters = await parametersNow();
        const { tx } = replayCall(replay, NETWORK, address, await replayOnNode(address), opening, parameters, ttl);
        const started = Date.now();
        const { prepared, final } = await prepare(tx, ttl, bytes => assertExact(bytes, { call: opening.circuit, address }), parameters);
        log("proved", { what, seconds: Math.round((Date.now() - started) / 1000), bytes: prepared.bytes.length });
        await released(final, async () => {
          await confirm(what, prepared, { address, statement: { rollAfter: hex(target), mandateCommitment, verdict: opening.statement.verdict } });
          log("node-validity", { what, ...(await nodeChecks(source, final, prepared.bytes)) });
          recordFiles(name, stepKey, prepared.bytes);
        });
        await sends.submit(prepared);
      }
      const landed = await sends.held();
      if (!landed || landed.state !== "landed") throw new Error(`${what} did not land`);
      log("stepped", { what, txHash: landed.txHash, height: landed.height, blockHash: landed.blockHash, broadcasts: landed.broadcasts, transactionSha256: sha256(landed.bytes) });
    };

    const replayOnNode = async (address: string) => {
      const raw = await contractStateOnNode(source, address);
      if (!raw) throw new Error(`the node holds no contract at ${address}`);
      return L9.ContractState.deserialize(Buffer.from(raw.replace(/^0x/, ""), "hex"));
    };
    // The checkpoint the replay at `address` completes on the node, held to what its height's steps leave, and recorded
    // once in `--out` as checkpoint-h<height>.json.
    const completed = async (address: string, checkpoint: ReplayCheckpoint): Promise<ConductCheckpointV1> => {
      const held = replayLedger(replay, await replayOnNode(address));
      const expected = COMPLETED[Number(checkpoint.height)]!;
      if (held.nextSequence !== expected.nextSequence || hex(held.latestRoot as Uint8Array) !== hex(checkpoint.targets.at(-1)!) || held.spent !== expected.spent || held.complete !== true) {
        throw new Error(`the replay's state on the node is not the height ${checkpoint.height} checkpoint its steps close`);
      }
      const body = rehearsalCheckpoint({
        contractAddress: address, guardRunId, mandateCommitment, height: checkpoint.height, predecessorRoot: checkpoint.predecessor, start: checkpoint.start,
        end: replayCursor(held), verifierKeysDigest,
      });
      const file = join(out, `checkpoint-h${checkpoint.height}.json`);
      if (!recordOnce(file, encode(body))) throw new Error(`${file} holds another checkpoint than the one on the node`);
      log("checkpoint", { file, ...body });
      return body;
    };

    const first = genesisCheckpoint(atoms, [roots[0]!]);
    const firstAddress = await deployCheckpoint(0, first);
    await sendStep(1, firstAddress, openings[0]!);
    const c0 = await completed(firstAddress, first);
    if (height === 1) {
      const second = followingCheckpoint(atoms, c0, roots.slice(1));
      const secondAddress = await deployCheckpoint(2, second);
      await sendStep(3, secondAddress, openings[1]!);
      await sendStep(4, secondAddress, openings[2]!);
      await completed(secondAddress, second);
    }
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
    const names = FILES.slice(0, REHEARSAL_PLANS[existsSync(join(out, `${FILES[2]}-intent.json`)) ? 1 : 0].length);
    for (const name of names) {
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
