import * as L8 from "@midnightntwrk/ledger-v8";
import * as L9 from "@midnightntwrk/ledger-v9";
import {
  KNOWN_RUNTIME_SPEC_VERSIONS,
  MIDNIGHT_REGISTRIES,
  assertTransactionRuntime,
  contractStateOnNode,
  decodeTransaction,
  headerFromRpc,
  ledgerParametersIn,
  runtimeAfter,
  registryRuntimeAllows,
  registryState,
  type FinalTransaction,
  type MidnightNetwork,
  type MidnightSource,
  type RpcHeader,
} from "@fluxpointstudios/orynq-sdk-anchors-midnight";
import type { AnchorKey, ChainView, Journal, JournalRow, Submission } from "@fluxpointstudios/orynq-sdk-anchors-midnight/journal";

export type UnprovenTransaction = L8.UnprovenTransaction | L9.UnprovenTransaction;
export type UnboundTransaction = L8.Transaction<L8.SignatureEnabled, L8.Proof, L8.PreBinding> | L9.Transaction<L9.SignatureEnabled, L9.Proof, L9.PreBinding>;
export interface FeeWallet {
  readonly addresses: { unshielded: string; shielded: string; dust: string };
  payFee(tx: UnboundTransaction, ttl: Date): Promise<FinalTransaction>;
  submit(tx: FinalTransaction): Promise<void>;
  discard(tx: FinalTransaction): Promise<void>;
}
export interface Prover {
  prove(tx: UnprovenTransaction): Promise<UnboundTransaction>;
}

export const finalTransaction = (bytes: Uint8Array): FinalTransaction => decodeTransaction(bytes).tx;

// The runtimes this submitter builds transactions for: ledger 8's transaction[v9] under 1000300,
// ledger 9's transaction[v12] under 2001100.
export const SUBMITTER_RUNTIME_SPEC_VERSIONS = [1000300, 2001100] as const;
// The runtime a caller with only ledger 8 builders builds for.
export const LEDGER8_RUNTIMES = [1000300] as const;

// Whether a block at `height` running `specVersion` may carry a call to `registry`: within the
// pinned generation's runtime spans, or, for a registry no generation pins, a runtime the decoder
// knows.
export function runtimeAllowedAt(network: MidnightNetwork, registry: string, specVersion: number, height: number): { allowed: boolean; generation: number | null } {
  const generation = MIDNIGHT_REGISTRIES[network].find((info) => info.address === registry);
  if (generation) return { allowed: registryRuntimeAllows(generation, specVersion, height), generation: generation.generation };
  return { allowed: (KNOWN_RUNTIME_SPEC_VERSIONS as readonly number[]).includes(specVersion), generation: null };
}

// The runtime the node runs at block `at` (0x-prefixed hash), or at its best block.
export async function runtimeAt(source: MidnightSource, at?: string): Promise<number> {
  const runtime = await source.node.call<unknown>("state_getRuntimeVersion", at === undefined ? [] : [at]);
  const specVersion = runtime && typeof runtime === "object" ? (runtime as { specVersion?: unknown }).specVersion : undefined;
  if (typeof specVersion !== "number" || !Number.isSafeInteger(specVersion) || specVersion < 0) throw new Error("the node returned an invalid runtime version");
  return specVersion;
}

// The runtime of the block a transaction sent now can land in, the block after the node's best,
// refused outside `known`, the runtimes the caller has builders for: checked before every
// submission and at every send boundary, so a runtime upgrade stops the submitter instead of
// producing transactions the chain or a verifier cannot place. It is read from the code in the
// best block's own state (runtimeAfter), since the node's runtime version reports :code alone and
// so names the old runtime at a set_code block. With a pinned `registry`, the runtime must also be
// the one its generation runs at that next block.
export async function assertKnownRuntime(source: MidnightSource, network: MidnightNetwork, known: readonly number[], registry?: string): Promise<number> {
  if (!known?.length) throw new Error("the caller names no runtime it builds for, so it builds nothing");
  const best = headerFromRpc(await source.node.call<RpcHeader>("chain_getHeader"));
  const specVersion = await runtimeAfter(source.node, best);
  if (!known.includes(specVersion)) throw new Error(`the ${network} node runs runtime ${specVersion}, which is not one this submitter knows (${known.join(", ")})`);
  if (registry !== undefined && MIDNIGHT_REGISTRIES[network].some((info) => info.address === registry)) {
    const { allowed, generation } = runtimeAllowedAt(network, registry, specVersion, best.number + 1);
    if (!allowed) throw new Error(`the ${network} node runs runtime ${specVersion} at block ${best.number + 1}, which registry generation ${generation} does not run there`);
  }
  return specVersion;
}

// The chain's ledger 9 parameters, which a ledger 9 call is partitioned and its fee checked with,
// from a block of the node's chain that ran `specVersion`.
export async function ledger9Parameters(source: MidnightSource, network: MidnightNetwork, specVersion: number): Promise<L9.LedgerParameters> {
  const read = await source.indexer.ledgerParameters?.();
  const parameters = read && ledgerParametersIn(Buffer.from(read.parameters, "hex"));
  if (!read || !(parameters instanceof L9.LedgerParameters)) throw new Error(`the ${network} indexer serves no ledger 9 parameters, and a ledger 9 call is partitioned with the chain's ledger 9 parameters`);
  const attributed = read.hash.replace(/^0x/, "").toLowerCase();
  const hash = await source.node.call<string | null>("chain_getBlockHash", [read.height]);
  const held = typeof hash === "string" ? hash.replace(/^0x/, "").toLowerCase() : null;
  if (held !== attributed) throw new Error(`the ${network} indexer attributes its ledger parameters to block ${read.height} (${attributed}), which the node ${held ? `holds as ${held}` : "does not hold"}; nothing was prepared`);
  const ran = await runtimeAt(source, `0x${held}`);
  if (ran !== specVersion) throw new Error(`the ${network} indexer's ledger parameters come from block ${read.height} (${held}), which ran runtime ${ran}, not ${specVersion}; nothing was prepared`);
  return parameters;
}

// Refuses bytes of another ledger than the one `specVersion` executes: no node would include them.
export function assertBuiltFor(bytes: Uint8Array, specVersion: number): void {
  try {
    assertTransactionRuntime(bytes, specVersion);
  } catch (error) {
    throw new Error(`the prepared bytes cannot land: ${(error as Error).message}; nothing was sent; rerun to prepare new bytes`);
  }
}

// The registry's state as the node holds it at `address` in its best block, read with the ledger
// its tag names, or null when no contract is there. A contract there that is not the immutable
// registry is refused.
export async function registryStateOnNode(source: MidnightSource, address: string): Promise<L8.ContractState | L9.ContractState | null> {
  const raw = await contractStateOnNode(source, address);
  if (raw === null) return null;
  return registryState(Buffer.from(raw.replace(/^0x/, ""), "hex"));
}

// Ledger 9 refuses a transaction it would take longer to dismiss than its size allows. A fee paid
// with exactly one DUST spend adds about 3 KB and 2.7 ms, which can cross that line where zero or
// two spends stay inside it (midnight-ledger#838), and the node's size estimate before proving
// disagrees with the proven size. The check runs on the final bytes, with the chain's parameters.
export class TimeToDismissError extends Error {
  constructor(readonly dustSpends: number, detail: string) {
    super(`the final bytes exceed ledger 9's time to dismiss with ${dustSpends} DUST spend${dustSpends === 1 ? "" : "s"}: ${detail}; a fee paid with one DUST spend can exceed it where two pass (midnight-ledger#838); nothing was submitted`);
  }
}

export function assertDismissable(tx: FinalTransaction, parameters: L9.LedgerParameters): void {
  if (!(tx instanceof L9.Transaction)) return;
  try {
    tx.cost(parameters, true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("time to dismiss")) throw error;
    const spends = [...(tx.intents?.values() ?? [])].reduce((sum, intent) => sum + (intent.dustActions?.spends.length ?? 0), 0);
    throw new TimeToDismissError(spends, message);
  }
}

// Proves, pays the fee from DUST and binds; the final bytes leave only if `check` accepts them,
// and the DUST of bytes it refuses is released.
export async function finalizeChecked(wallet: FeeWallet, prover: Prover, tx: UnprovenTransaction, ttl: Date, check: (bytes: Uint8Array) => void, parameters?: L9.LedgerParameters) {
  const final = await wallet.payFee(await prover.prove(tx), ttl);
  const bytes = final.serialize();
  try {
    check(bytes);
    if (parameters) assertDismissable(final, parameters);
  } catch (error) {
    await wallet.discard(final);
    throw error;
  }
  return { final, bytes, ttl };
}

// The DUST the final bytes declare as their fee, all of which is burned.
export function declaredFee(tx: FinalTransaction): bigint {
  let fee = 0n;
  for (const intent of tx.intents?.values() ?? []) for (const spend of intent.dustActions?.spends ?? []) fee += spend.vFee;
  return fee;
}

interface Journalling {
  journal: Journal;
  // The runtime the node runs now, refused unless the caller builds for it.
  runtime: () => Promise<number>;
  chain: ChainView;
  wallet: FeeWallet;
  network: MidnightNetwork;
  pollMillis: number;
  settleTimeoutMillis?: number;
}

// Sends through the write-ahead journal, which records the wallet as the payer, and returns the
// key's live row as the journal answered, unsettled. A caller whose `prepare` returns bytes it
// holds already passes their `txHash`, so another attempt's row comes back unsent and the wallet
// never broadcasts bytes that caller did not prepare.
export function journalOnce(journalling: Journalling, key: AnchorKey, prepare: () => Promise<Submission>, txHash?: string): Promise<JournalRow> {
  const { journal, chain, wallet, runtime } = journalling;
  const payer = wallet.addresses.unshielded;
  return journal.submitOnce(key, {
    prepare: async () => ({ ...(await prepare()), payer }),
    broadcast: async bytes => {
      // Recheck at the last send boundary, after preparation/journal awaits. Host time and a
      // stale confirmation-time check cannot authorize expired or unknown-time bytes.
      const final = finalTransaction(bytes);
      const head = await chain.indexedThrough();
      if (!head) throw new Error("Finalized chain time is unknown; journalled bytes were retained and nothing was sent");
      const ttls = [...(final.intents?.values() ?? [])].map(intent => intent.ttl.getTime());
      if (!ttls.length || ttls.some(ttl => !Number.isFinite(ttl) || Math.max(Date.now(), head.time.getTime()) > ttl)) {
        throw new Error("Finalized chain time passed the transaction TTL; journalled bytes were retained and nothing was sent");
      }
      // Bytes journalled before a runtime upgrade are of the ledger they were built for, which
      // the node may no longer execute.
      const specVersion = await runtime();
      try {
        assertTransactionRuntime(bytes, specVersion);
      } catch (error) {
        throw new Error(`the journalled bytes cannot land: ${(error as Error).message}; the journalled bytes were retained and nothing was sent`);
      }
      await wallet.submit(final);
    },
    chain,
    ...(txHash === undefined ? {} : { txHash }),
  });
}

// Sends through the write-ahead journal (journalOnce) and returns the transaction once it landed
// (landedRow).
export async function submitJournalled(journalling: Journalling, key: AnchorKey, prepare: () => Promise<Submission>): Promise<JournalRow & { height: number; blockHash: string }> {
  return landedRow(journalling, key, await journalOnce(journalling, key, prepare));
}

// Final bytes as a human confirms them before they leave: their transaction hash, the TTL their
// intent carries, the DUST they declare as their fee, all of it burned, and the unshielded address
// of the wallet whose DUST paid it (none for journalled bytes whose journal did not record it).
// Bytes that come from the journal carry how it holds them, expired once chain time is past their
// TTL, after which no node includes them.
export interface PreparedBytes {
  network: MidnightNetwork;
  txHash: string;
  bytes: Uint8Array;
  ttl: Date;
  declaredFee: bigint;
  payer?: string;
  journal?: Pick<JournalRow, "state" | "broadcasts"> & { expired: boolean | null };
}

// Refuses bytes that do not hash to the transaction the human confirmed.
export function assertConfirmedHash(prepared: PreparedBytes): void {
  const txHash = finalTransaction(prepared.bytes).transactionHash();
  if (txHash !== prepared.txHash) throw new Error(`the bytes hash to ${txHash}, not the confirmed ${prepared.txHash}; nothing was sent`);
}

// Sends confirmed bytes through the write-ahead journal under `key`, at most once. `what` names
// them in errors ("deploy"), `holder` the attempt another set of bytes holds the key as ("a
// registry deploy"). The caller checks the bytes are the ones the human confirmed first.
export function confirmedSends(journalling: Journalling, key: AnchorKey, what: string, holder: string) {
  const { journal, chain, wallet, network } = journalling;
  // Whether chain time, as the journal reads it, is past `ttl`; null while the node lacks the
  // indexer's newest block, so that chain time is unknown.
  const pastTtl = async (ttl: Date) => {
    const head = await chain.indexedThrough();
    return head && head.time.getTime() > ttl.getTime();
  };
  // A row fails only once the chain has carried it past its TTL plus the margin unseen.
  const EXPIRED = `the journalled ${what} expired without landing; rerun to prepare new bytes`;
  const failure = (txHash: string) => {
    const row = journal.history(key).find(candidate => candidate.txHash === txHash && candidate.state === "failed");
    if (row?.orphaned) return `the journalled ${what} was orphaned from block ${row.orphaned.height} (${row.orphaned.hash}) and expired without landing again; rerun to prepare new bytes`;
    return row?.height === undefined ? EXPIRED : `the journalled ${what} failed in block ${row.height}${row.blockHash ? ` (${row.blockHash})` : ""}; rerun to prepare new bytes`;
  };
  const unknownTime = (which: string) => `the ${network} node does not hold the indexer's newest block, so chain time is unknown and the ${which} bytes may be past their TTL`;
  const retired = (txHash: string) => journal.history(key).some((row) => row.txHash === txHash && row.state === "failed");

  return {
    // The key's live attempt, with its exact bytes, once the journal is settled from the chain,
    // marked expired when chain time is past its TTL; null when none is live.
    reconcile: () => journal.reconcile(chain),
    async held({ reconcile = true }: { reconcile?: boolean } = {}): Promise<(JournalRow & { bytes: Uint8Array; expired: boolean | null }) | null> {
      if (reconcile) await journal.reconcile(chain);
      const row = journal.live(key);
      if (!row) return null;
      return { ...row, expired: row.state === "pending" ? await pastTtl(row.ttl) : false };
    },

    async submit(prepared: PreparedBytes): Promise<JournalRow & { height: number; blockHash: string }> {
      // Bytes the journal does not hold never leave, and their DUST is freed.
      const discarding = async (reason: string): Promise<never> => {
        await wallet.discard(finalTransaction(prepared.bytes));
        throw new Error(reason);
      };
      const refuse = (other: JournalRow) => discarding(`${holder} is already journalled on ${network}: ${other.txHash} (${other.state}); the prepared bytes were discarded`);
      // An attempt journalled earlier is settled from the chain first: one that the chain has
      // carried past its TTL unseen no longer holds the key, and is never sent again.
      await journal.reconcile(chain);
      if (retired(prepared.txHash)) throw new Error(failure(prepared.txHash));
      const live = journal.live(key);
      if (live && live.txHash !== prepared.txHash) await refuse(live);
      // New bytes leave only while chain time is known and short of their TTL, however long the
      // human took to confirm them.
      if (!live) {
        const late = await pastTtl(prepared.ttl);
        if (late === null) await discarding(`${unknownTime("prepared")}; they were discarded and nothing was sent`);
        if (late) await discarding(`chain time passed the prepared ${what}'s TTL ${prepared.ttl.toISOString()} while it awaited confirmation; its bytes were discarded and nothing was sent; rerun to prepare new bytes`);
      }
      // Journalled bytes the human confirmed as expired, or that chain time has carried past their
      // TTL, are not sent again, since no node includes them: the chain lands or retires them.
      // While chain time is unknown nothing is sent: bytes no send of which returned are refused.
      const past = live?.state === "pending" ? (prepared.journal?.expired === true ? true : await pastTtl(live.ttl)) : false;
      if (past === null && live?.broadcasts === 0) throw new Error(`${unknownTime("journalled")}; nothing was sent`);
      try {
        const journalled = live && past !== false ? live : await journalOnce(journalling, key, async () => ({ bytes: prepared.bytes, ttl: prepared.ttl }), prepared.txHash);
        // An attempt confirmed at the same moment wrote its row first, and the journal answered
        // with it, unsent.
        if (journalled.txHash !== prepared.txHash) await refuse(journalled);
        return await landedRow(journalling, key, journalled);
      } catch (error) {
        throw retired(prepared.txHash) ? new Error(failure(prepared.txHash)) : error;
      }
    },
  };
}

// Waits, by txHash, until the journal settles `row`, sending nothing, and returns it landed with
// its canonical finalized placement; an attempt retired after a proven absent TTL window is
// an error. The deadline retains bytes and never sends a replacement.
export async function landedRow({ journal, chain, network, pollMillis, settleTimeoutMillis = 120_000 }: Journalling, key: AnchorKey, row: JournalRow): Promise<JournalRow & { height: number; blockHash: string }> {
  if (!Number.isFinite(settleTimeoutMillis) || settleTimeoutMillis <= 0 || settleTimeoutMillis > 60 * 60_000) throw new Error("Invalid journal settlement deadline");
  const deadline = performance.now() + settleTimeoutMillis;
  const wait = async () => {
  while (row.state === "pending") {
    const left = deadline - performance.now();
    if (left <= 0) throw new Error(`Timed out waiting for transaction ${row.txHash} on ${network}; its journalled bytes and claim were retained`);
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMillis, left)));
    const settled = await journal.reconcile(chain);
    row = settled.find((r) => r.txHash === row.txHash) ?? journal.history(key).find((r) => r.txHash === row.txHash)!;
  }
  if (row.state !== "landed") throw new Error(`transaction ${row.txHash} failed on ${network} after its finalized TTL window${row.orphaned ? `; its cached block ${row.orphaned.height} (${row.orphaned.hash}) was orphaned and the finalized chain contains no replacement inclusion` : " without a canonical inclusion"}`);
  if (row.height !== undefined && row.blockHash !== undefined) return { ...row, height: row.height, blockHash: row.blockHash };
  // Landed on the node's word, which names no block: the indexer names it once it lists the transaction.
  const seen = await chain.lookup(row.txHash);
  if (seen && seen.status !== "SUCCESS" && seen.status !== "PARTIAL_SUCCESS") throw new Error(`transaction ${row.txHash} took effect on ${network} in another or unsupported indexed transaction; indexer reports a terminal non-success result`);
  if (!seen) throw new Error(`transaction ${row.txHash} took effect on ${network}, as the node's state shows, but the indexer does not list it yet`);
  return { ...row, height: seen.height, blockHash: seen.blockHash };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      wait(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out waiting for transaction ${row.txHash} on ${network}; its journalled bytes and claim were retained`)), settleTimeoutMillis); }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}
