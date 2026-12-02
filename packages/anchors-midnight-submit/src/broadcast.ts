import { midnightExtrinsic, nodeRefusal, type MidnightSource } from "@fluxpointstudios/orynq-sdk-anchors-midnight";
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

// Substrate's InvalidTransaction::Custom, which carries the runtime's own error code.
const CUSTOM = 7;

// The node's transaction-pool verdict on the exact final bytes, as the runtime's
// TaggedTransactionQueue_validate_transaction gives it for an external transaction at the node's
// best block: the check a node runs, proofs included, before it admits bytes. Nothing is sent.
export async function validateOnNode(source: MidnightSource, bytes: Uint8Array): Promise<NodeValidity> {
  const best = await source.node.call<unknown>("chain_getBlockHash", []);
  if (typeof best !== "string" || !/^0x[0-9a-f]{64}$/.test(best)) throw new Error("the node named no best block");
  const at = best.slice(2);
  const answer = await source.node.call<unknown>("state_call", ["TaggedTransactionQueue_validate_transaction", `0x02${Buffer.from(midnightExtrinsic(bytes)).toString("hex")}${at}`, best]);
  const result = typeof answer === "string" && /^0x(?:[0-9a-f]{2})+$/.test(answer) ? Buffer.from(answer.slice(2), "hex") : null;
  if (result?.[0] === 0 && result.length > 1) return { valid: true, at };
  if (result?.[0] === 1 && result.length >= 3 && result[1]! <= 1) {
    const refusal = result[1] === 0 ? "invalid" : "unknown";
    const kind = result[2]!;
    if (refusal === "invalid" && kind === CUSTOM) {
      if (result.length !== 4) throw new Error("the node's validity answer is malformed");
      return { valid: false, at, refusal, kind, custom: result[3]! };
    }
    return { valid: false, at, refusal, kind };
  }
  throw new Error("the node's validity answer is malformed");
}
