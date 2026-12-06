import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as conductReplay from "@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay";

const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8"));

describe("the ./conduct-replay entry", () => {
  it("is the module tsc emits from src/conduct-replay.ts", () => {
    expect(pkg.exports["./conduct-replay"]).toEqual({ types: "./dist/conduct-replay.d.ts", import: "./dist/conduct-replay.js" });
  });

  it("exposes the endorser, the keyed build check, the v1 and v2 replays' deploy, call and step builders and the v2 typed outcomes, and nothing else", () => {
    expect(Object.keys(conductReplay).sort()).toEqual([
      "checkKeyedBuild", "endorseReplayCheckpoint", "genesisCheckpoint", "genesisCheckpointV2", "genesisCursorV2", "keyedBuild", "loadKeyedReplay",
      "mandateOpeningV2Of", "newReplaySalt", "replayCall", "replayCircuitCall", "replayCursor", "replayCursorV2", "replayDeploy", "replayDeployState",
      "replayDeployStateV2", "replayLedger", "replayLinksV2", "replayStepV2", "stepOpeningOf", "stepOpeningV2Of", "stepOutcomeV2", "stepWitnessFunctions",
      "zeroStateV2",
    ]);
    for (const value of Object.values(conductReplay)) expect(typeof value).toBe("function");
  });
});
