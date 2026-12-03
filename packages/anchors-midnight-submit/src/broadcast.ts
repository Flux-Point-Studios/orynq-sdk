import { ScaleReader, midnightExtrinsic, nodeRefusal, type MidnightSource } from "@fluxpointstudios/orynq-sdk-anchors-midnight";
export { nodeRefusal, type NodeRefusal } from "@fluxpointstudios/orynq-sdk-anchors-midnight";

// Substrate's "Transaction Already Imported": the node already holds these exact bytes, so a
// second broadcast after a lost answer has nothing left to deliver.
const ALREADY_IMPORTED = 1013;

// Hands the exact final bytes to the node as the bare extrinsic Midnight.send_mn_transaction,
// over the source's JSON-RPC endpoint and its credential headers. Inclusion is learned from the
// indexer by transaction hash, never from this call.
export async function broadcast(source: MidnightSource, bytes: Uint8Array): Promise<void> {
  try {
    await source.node.call<string>("author_submitExtrinsic", [`0x${Buffer.from(midnightExtrinsic(bytes)).toString("hex")}`]);
  } catch (error) {
    if (nodeRefusal(error)?.code !== ALREADY_IMPORTED) throw error;
  }
}

export type NodeValidity =
  | { valid: true; at: string }
  | { valid: false; at: string; refusal: "invalid" | "unknown"; kind: number; custom?: number };

// Substrate's TransactionValidityError: Invalid(InvalidTransaction), whose kinds run to
// UnknownOrigin (12) with Custom (7) carrying the runtime's own code, or Unknown(UnknownTransaction),
// whose kinds run to Custom (2).
const REFUSALS = { 0: { refusal: "invalid", last: 12, custom: 7 }, 1: { refusal: "unknown", last: 2, custom: 2 } } as const;

// Reads TransactionValidity exactly: Ok(ValidTransaction { priority, requires, provides,
// longevity, propagate }) or Err(TransactionValidityError), with nothing left over.
function readValidity(answer: unknown, at: string): NodeValidity {
  if (typeof answer !== "string" || !/^0x(?:[0-9a-f]{2})+$/.test(answer)) throw new Error("the node's validity answer is malformed");
  try {
    const reader = new ScaleReader(Buffer.from(answer.slice(2), "hex"), "validity");
    const result = reader.u8();
    if (result === 0) {
      reader.u64();
      reader.vec((r) => r.vecBytes());
      reader.vec((r) => r.vecBytes());
      reader.u64();
      if (reader.u8() > 1) throw new Error("propagate is not a boolean");
      reader.end();
      return { valid: true, at };
    }
    const shape = REFUSALS[reader.u8() as 0 | 1];
    if (result !== 1 || !shape) throw new Error("not a validity error");
    const kind = reader.u8();
    if (kind > shape.last) throw new Error("unknown refusal kind");
    const custom = kind === shape.custom ? reader.u8() : undefined;
    reader.end();
    return { valid: false, at, refusal: shape.refusal, kind, ...(custom === undefined ? {} : { custom }) };
  } catch {
    throw new Error("the node's validity answer is malformed");
  }
}

// The node's transaction-pool verdict on the exact final bytes, as the runtime's
// TaggedTransactionQueue_validate_transaction gives it for an external transaction at block `at`
// (64 hex characters), or at the node's best block: the check a node runs, proofs included, before
// it admits bytes. Nothing is sent.
export async function validateOnNode(source: MidnightSource, bytes: Uint8Array, at?: string): Promise<NodeValidity> {
  if (at !== undefined && !/^[0-9a-f]{64}$/.test(at)) throw new Error("the block to validate at is not 32 bytes of lowercase hex");
  const best = at === undefined ? await source.node.call<unknown>("chain_getBlockHash", []) : `0x${at}`;
  if (typeof best !== "string" || !/^0x[0-9a-f]{64}$/.test(best)) throw new Error("the node named no best block");
  const block = best.slice(2);
  return readValidity(await source.node.call<unknown>("state_call", ["TaggedTransactionQueue_validate_transaction", `0x02${Buffer.from(midnightExtrinsic(bytes)).toString("hex")}${block}`, best]), block);
}
