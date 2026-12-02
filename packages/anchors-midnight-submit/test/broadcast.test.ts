import { describe, expect, it } from "vitest";
import { midnightExtrinsic, midnightTransactionIn, type MidnightSource } from "@fluxpointstudios/orynq-sdk-anchors-midnight";
import { broadcast, nodeRefusal, validateOnNode } from "../src/broadcast.js";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

// A node that records each call and answers from `answer`.
function node(answer: (method: string, params: unknown[]) => unknown) {
  const calls: Array<{ method: string; params: unknown[] }> = [];
  const source = {
    operator: "test",
    node: {
      async call(method: string, params: unknown[] = []) {
        calls.push({ method, params });
        return answer(method, params);
      },
      async batch() {
        throw new Error("unused");
      },
    },
  } as unknown as MidnightSource;
  return { source, calls };
}

const tx = new Uint8Array([0x6d, 0x69, 0x64, 0x6e, 0x69, 0x67, 0x68, 0x74, 1, 2, 3]);

describe("broadcast", () => {
  it("submits exactly the bare Midnight.send_mn_transaction of the bytes, once", async () => {
    const { source, calls } = node(() => "0xextrinsichash");
    await broadcast(source, tx);
    expect(calls).toEqual([{ method: "author_submitExtrinsic", params: [`0x${hex(midnightExtrinsic(tx))}`] }]);
    expect(hex(midnightTransactionIn(Buffer.from((calls[0]!.params[0] as string).slice(2), "hex"))!)).toBe(hex(tx));
  });

  it("treats a node that already holds the transaction as delivered", async () => {
    const { source } = node(() => {
      throw new Error('test node: author_submitExtrinsic failed: {"code":1013,"message":"Transaction Already Imported"}');
    });
    await expect(broadcast(source, tx)).resolves.toBeUndefined();
  });

  it("takes only the node's own JSON-RPC answer as already imported, never a gateway body that mentions 1013", async () => {
    const { source } = node(() => {
      throw new Error('test node: HTTP 502: {"code":1013,"message":"upstream"}');
    });
    await expect(broadcast(source, tx)).rejects.toThrow(/HTTP 502/);
  });

  it("surfaces every other refusal", async () => {
    const { source } = node(() => {
      throw new Error('test node: author_submitExtrinsic failed: {"code":1010,"message":"Invalid Transaction","data":"Custom error: 110"}');
    });
    await expect(broadcast(source, tx)).rejects.toThrow(/1010.*Invalid Transaction/);
  });
});

describe("nodeRefusal", () => {
  it("reads the JSON-RPC code, message and data of the node's answer", () => {
    const error = new Error('midnight node: author_submitExtrinsic failed: {"code":1010,"message":"Invalid Transaction","data":"Custom error: 110"}');
    expect(nodeRefusal(error)).toEqual({ code: 1010, message: "Invalid Transaction", data: "Custom error: 110" });
  });

  it("is null for a failure that is not the node's answer, so it can never be counted as a refusal", () => {
    for (const message of [
      "midnight node: fetch failed",
      "midnight node: HTTP 502: Bad Gateway",
      'midnight node: HTTP 500: {"code":1010,"message":"Invalid Transaction"}',
      "midnight node: answered with something other than JSON: <html>",
      "midnight node: no answer to author_submitExtrinsic",
      'midnight node: chain_getBlock failed: {"code":1010,"message":"Invalid Transaction"}',
      "the operation was aborted due to timeout",
    ]) {
      expect(nodeRefusal(new Error(message)), message).toBeNull();
    }
    expect(nodeRefusal('midnight node: author_submitExtrinsic failed: {"code":1010,"message":"Invalid Transaction"}')).toBeNull();
  });
});

describe("validateOnNode: the node's own transaction-pool check, without submitting", () => {
  const best = `0x${"ab".repeat(32)}`;
  const answering = (result: string) => node((method) => (method === "chain_getBlockHash" ? best : result));

  it("asks the runtime to validate the exact extrinsic as an external transaction at the best block, and sends nothing", async () => {
    // Ok(ValidTransaction { priority: 5, requires: [], provides: [[0xaa, 0xbb]], longevity: 64, propagate: true })
    const { source, calls } = answering("0x00" + "0500000000000000" + "00" + "04" + "08aabb" + "4000000000000000" + "01");
    expect(await validateOnNode(source, tx)).toEqual({ valid: true, at: best.slice(2) });
    expect(calls).toEqual([
      { method: "chain_getBlockHash", params: [] },
      { method: "state_call", params: ["TaggedTransactionQueue_validate_transaction", `0x02${hex(midnightExtrinsic(tx))}${"ab".repeat(32)}`, best] },
    ]);
  });

  it("validates at a block the caller names, so two checks compare the same state", async () => {
    const at = "cd".repeat(32);
    const { source, calls } = answering("0x010007a6");
    expect(await validateOnNode(source, tx, at)).toEqual({ valid: false, at, refusal: "invalid", kind: 7, custom: 166 });
    expect(calls).toEqual([{ method: "state_call", params: ["TaggedTransactionQueue_validate_transaction", `0x02${hex(midnightExtrinsic(tx))}${at}`, `0x${at}`] }]);
    await expect(validateOnNode(source, tx, "0xcd")).rejects.toThrow("the block to validate at is not 32 bytes of lowercase hex");
  });

  it("reports the runtime's refusal: an invalid transaction with its kind and custom code, or an unknown validity", async () => {
    expect(await validateOnNode(answering("0x010007a6").source, tx)).toEqual({ valid: false, at: best.slice(2), refusal: "invalid", kind: 7, custom: 166 });
    expect(await validateOnNode(answering("0x010004").source, tx)).toEqual({ valid: false, at: best.slice(2), refusal: "invalid", kind: 4 });
    expect(await validateOnNode(answering("0x010101").source, tx)).toEqual({ valid: false, at: best.slice(2), refusal: "unknown", kind: 1 });
    expect(await validateOnNode(answering("0x010102c3").source, tx)).toEqual({ valid: false, at: best.slice(2), refusal: "unknown", kind: 2, custom: 195 });
  });

  it("refuses an answer it cannot read rather than calling it valid", async () => {
    const ok = "0x00" + "0500000000000000" + "00" + "04" + "08aabb" + "4000000000000000" + "01";
    const malformed = [
      "0x", "0x02", "0x0100", "0x0102", "0x01000d", "0x010103", "0x010007", "0x010004ff", "0x0101", "nothex", 7,
      "0x0000", "0x00ff", "0x00" + "00".repeat(8), `${ok}00`, ok.slice(0, -2), ok.slice(0, -2) + "02",
    ];
    for (const answer of malformed) {
      await expect(validateOnNode(node((method) => (method === "chain_getBlockHash" ? best : answer)).source, tx)).rejects.toThrow("the node's validity answer is malformed");
    }
    await expect(validateOnNode(node(() => "0x1234").source, tx)).rejects.toThrow("the node named no best block");
  });
});
