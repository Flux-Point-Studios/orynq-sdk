import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { allowlistLeaf } from "@fluxpointstudios/orynq-sdk-conduct";
import { describe, expect, it } from "vitest";
import { allowlistLeafV2, allowlistPathV2, allowlistRootV2 } from "../../scripts/conduct/template.mjs";
import type { PathStep } from "../../src/conduct/step-opening.js";
import { loadUnit } from "./harness.js";
import { checkOutcome, STEP_FIXTURE, stepOutcome, stepWorld } from "./steps.js";
import { honestV2, nonLeafClaims, STEPS2_UNIT, traceWorldV2 } from "./steps2.js";

// The known answers come from fixtures/allowlist-v2-vectors.py: Python hashlib and json alone, not the code under test.
interface TreeCase { readonly members: readonly string[]; readonly leaves: Record<string, { v1: string; v2: string }>; readonly root: string }
const { cases: TREES }: { cases: TreeCase[] } = JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures/allowlist-v2-vectors.json"), "utf8"));
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const bytes = (text: string) => new Uint8Array(Buffer.from(text, "hex"));
const NOT_A_MEMBER = /^failed assert: non-membership not provable$/;
const ZK_REFUSED = /Failed direct assertion/;

describe("the v2 allowlist tree matches the Python known answers", () => {
  it.each(TREES.map(t => [JSON.stringify(t.members), t] as const))("%s: wrapped leaves and root", (_label, t) => {
    expect(hex(allowlistRootV2(t.members))).toBe(t.root);
    for (const [member, { v1, v2 }] of Object.entries(t.leaves)) {
      expect(hex(allowlistLeaf(member)), member).toBe(v1);
      expect(hex(allowlistLeafV2(allowlistLeaf(member))), member).toBe(v2);
    }
  });

  it.each(TREES.filter(t => t.members.length > 0 && new Set(t.members).size <= 4).map(t => [JSON.stringify(t.members), t] as const))(
    "%s: every member's v2 path, walked by the steps2 unit's own path gadget from its wrapped leaf, reaches the known root", async (_label, t) => {
      const { pureCircuits } = await loadUnit(STEPS2_UNIT);
      const walk = pureCircuits.allowlist_root_d2 as unknown as (leaf: Uint8Array, path: readonly PathStep[]) => Uint8Array;
      for (const member of t.members) {
        const { path, root } = allowlistPathV2(t.members, member, 2);
        expect(hex(root), member).toBe(t.root);
        expect(hex(walk(bytes(t.leaves[member]!.v2), path)), member).toBe(t.root);
      }
    });
});

describe("v2 membership holds only for a wrapped member leaf", () => {
  it("control: the guard records the off-list decision for an empty list, 5 for a payment and 7 for an egress", async () => {
    const empty = stepWorld({ ...STEP_FIXTURE.mandate, counterparties: [], egress: [] });
    const steps = await traceWorldV2(empty, [
      { action: { kind: "payment", asset: "USD", amount: 1n, counterparty: "acme", timestamp: 3n } },
      { action: { kind: "egress", destination: "api1", timestamp: 3n } },
    ]);
    expect(steps.map(s => s.verdict)).toEqual([5, 7]);
  });

  it("control: the honest allowed payment and egress are accepted, at JS and at ZKIR", async () => {
    for (const o of [await honestV2("cap-exact"), await honestV2("egress allowed")]) {
      expect(await stepOutcome(o, STEPS2_UNIT)).toBe("accepted");
      expect(await checkOutcome(o, STEPS2_UNIT)).toBe("accepted");
    }
  }, 600_000);

  it("every claim that a value which is not a wrapped member leaf is a member is refused as non-membership, at JS and at ZKIR", async () => {
    const accepted: string[] = [];
    for (const [label, forged] of await nonLeafClaims()) {
      const js = await stepOutcome(forged, STEPS2_UNIT);
      const zk = await checkOutcome(forged, STEPS2_UNIT);
      if (!NOT_A_MEMBER.test(js) || !ZK_REFUSED.test(zk)) accepted.push(`${label}: JS ${js}; ZKIR ${zk}`);
    }
    expect(accepted, "non-leaf accepted as a member").toEqual([]);
  }, 600_000);
});

