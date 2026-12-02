import { createHash } from "node:crypto";
import type { AnchorKey, ChainView, Journal } from "@fluxpointstudios/orynq-sdk-anchors-midnight/journal";

// What an authenticated finality check (verifyFinalizedTransaction) returns of a transaction: its
// exact bytes and the finalized block that carries them.
export interface FinalizedReceipt {
  bytes: Uint8Array;
  block: { height: number; hash: string };
}

export interface RecoveredReceipt {
  txHash: string;
  block: { height: number; hash: string };
  broadcasts: number;
  transactionSha256: string;
}

// The receipt of a journalled transaction after a restart: the journal's live row for `key` must
// hold exactly `expectedBytes`, settled from `chain` and placed in the finalized chain, and `verify`
// must authenticate the same bytes in the same block at the same height. Nothing is sent.
export async function recoverJournalledReceipt({ journal, chain, key, expectedBytes, verify }: {
  journal: Journal; chain: ChainView; key: AnchorKey; expectedBytes: Uint8Array; verify: (txHash: string) => Promise<FinalizedReceipt>;
}): Promise<RecoveredReceipt> {
  if (key.network !== chain.network) throw new Error(`a ${chain.network} chain view cannot recover a ${key.network} receipt`);
  const recorded = journal.live(key);
  if (!recorded || !Buffer.from(recorded.bytes).equals(expectedBytes)) throw new Error("the journal holds no live transaction with exactly the expected bytes for this key");
  await journal.reconcile(chain);
  const landed = await journal.relocate(recorded.txHash, chain);
  if (landed.state !== "landed" || landed.height === undefined || !landed.blockHash) throw new Error(`transaction ${recorded.txHash} has no landed placement in the finalized chain`);
  const receipt = await verify(landed.txHash);
  if (!Buffer.from(receipt.bytes).equals(expectedBytes) || receipt.block.height !== landed.height || receipt.block.hash !== landed.blockHash) {
    throw new Error("the authenticated receipt differs from the journal");
  }
  return {
    txHash: landed.txHash,
    block: { height: landed.height, hash: landed.blockHash },
    broadcasts: landed.broadcasts,
    transactionSha256: createHash("sha256").update(expectedBytes).digest("hex"),
  };
}
