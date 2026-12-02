import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { createAuthorKeyFile } from "@fluxpointstudios/orynq-sdk-anchors-midnight";
import { chainView, openJournal, type AnchorKey } from "@fluxpointstudios/orynq-sdk-anchors-midnight/journal";
import { registryOperator } from "../src/operator.js";
import { recoverJournalledReceipt, type FinalizedReceipt } from "../src/receipt-recovery.js";
import { bytes32, chain, deployed, fresh, wallet } from "./fakes.js";
import { fixtureVerifier } from "./fixture-verifier.js";
import { prover } from "./prover.js";

// A transaction the journal landed in one process, the journal file the next process reopens, the key and bytes the
// intent names, and a verifier standing in for the authenticated finality check, answering what the chain holds.
async function landedThenRestarted() {
  const net = chain();
  const journalPath = fresh("journal.sqlite");
  const authorKeyFile = fresh("author.key");
  createAuthorKeyFile(authorKeyFile);
  const operator = registryOperator({
    bindingRoot: fresh("bindings"), verifyLanded: fixtureVerifier, network: "preprod", wallet: wallet(net, () => journalPath),
    source: net.source, prover, journalPath, authorKeyFile, registry: deployed.address, pollMillis: 1,
  });
  const entry = { rootHash: bytes32(), manifestHash: bytes32(), merkleRoot: bytes32() };
  const landed = await operator.anchor(entry);
  const key: AnchorKey = { network: "preprod", registry: deployed.address, author: landed.author, kind: 1, commitment: landed.commitment, attribute: landed.attribute };
  const bytes = new Uint8Array(openJournal(journalPath).live(key)!.bytes);
  operator.close();
  const chainOf = () => chainView(net.source, "preprod");
  const verify = async (txHash: string): Promise<FinalizedReceipt> => {
    const [located] = await net.source.indexer.transactions(txHash);
    return { bytes: Buffer.from(located!.raw, "hex"), block: { height: located!.block.height, hash: located!.block.hash } };
  };
  return { net, journalPath, key, bytes, landed, chainOf, verify };
}

describe("recoverJournalledReceipt: the same receipt from a reopened journal and an authenticated check", () => {
  it("returns the journalled transaction, its block and the sha256 of its exact bytes after a restart", async () => {
    const { journalPath, key, bytes, landed, chainOf, verify } = await landedThenRestarted();
    const journal = openJournal(journalPath);
    try {
      const receipt = await recoverJournalledReceipt({ journal, chain: chainOf(), key, expectedBytes: bytes, verify });
      expect(receipt).toEqual({
        txHash: landed.txHash,
        block: { height: landed.blockHeight, hash: landed.blockHash },
        broadcasts: 1,
        transactionSha256: createHash("sha256").update(bytes).digest("hex"),
      });
    } finally { journal.close(); }
  });

  it("refuses bytes other than the journalled ones, a key the journal does not hold and another network's chain", async () => {
    const { net, journalPath, key, bytes, chainOf, verify } = await landedThenRestarted();
    const journal = openJournal(journalPath);
    try {
      const altered = Uint8Array.from(bytes);
      altered[altered.length - 1]! ^= 1;
      await expect(recoverJournalledReceipt({ journal, chain: chainOf(), key, expectedBytes: altered, verify })).rejects.toThrow("the journal holds no live transaction with exactly the expected bytes for this key");
      await expect(recoverJournalledReceipt({ journal, chain: chainOf(), key: { ...key, commitment: "11".repeat(32) }, expectedBytes: bytes, verify })).rejects.toThrow("the journal holds no live transaction with exactly the expected bytes for this key");
      await expect(recoverJournalledReceipt({ journal, chain: chainView(net.source, "mainnet"), key, expectedBytes: bytes, verify })).rejects.toThrow("a mainnet chain view cannot recover a preprod receipt");
    } finally { journal.close(); }
  });

  it("refuses an authenticated answer naming other bytes, another block or another height than the journal", async () => {
    const { journalPath, key, bytes, chainOf, verify } = await landedThenRestarted();
    const journal = openJournal(journalPath);
    try {
      const flip = (hex: string) => `${hex.slice(0, -1)}${hex.endsWith("0") ? "1" : "0"}`;
      const cases: Array<(r: FinalizedReceipt) => FinalizedReceipt> = [
        r => ({ ...r, bytes: Uint8Array.from(r.bytes, (b, i) => (i === 0 ? b ^ 1 : b)) }),
        r => ({ ...r, block: { ...r.block, hash: flip(r.block.hash) } }),
        r => ({ ...r, block: { ...r.block, height: r.block.height + 1 } }),
      ];
      for (const change of cases) {
        await expect(recoverJournalledReceipt({ journal, chain: chainOf(), key, expectedBytes: bytes, verify: async (h) => change(await verify(h)) })).rejects.toThrow("the authenticated receipt differs from the journal");
      }
    } finally { journal.close(); }
  });

  it("refuses a journalled transaction the chain has not landed", async () => {
    const { net, journalPath, key, bytes, landed, chainOf, verify } = await landedThenRestarted();
    net.reorg(landed.txHash);
    const journal = openJournal(journalPath);
    try {
      await expect(recoverJournalledReceipt({ journal, chain: chainOf(), key, expectedBytes: bytes, verify })).rejects.toThrow(`transaction ${landed.txHash} has no landed placement in the finalized chain`);
    } finally { journal.close(); }
  });
});
