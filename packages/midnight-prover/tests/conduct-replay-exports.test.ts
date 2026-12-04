import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as conductReplay from "@fluxpointstudios/orynq-sdk-midnight-prover/conduct-replay";

const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8"));

describe("the ./conduct-replay entry", () => {
  it("is the module tsc emits from src/conduct-replay.ts", () => {
    expect(pkg.exports["./conduct-replay"]).toEqual({ types: "./dist/conduct-replay.d.ts", import: "./dist/conduct-replay.js" });
  });

  it("exposes the endorser, the keyed build check and the replay's deploy, call and step builders, and nothing else", () => {
    expect(Object.keys(conductReplay).sort()).toEqual([
      "checkKeyedBuild", "endorseReplayCheckpoint", "genesisCheckpoint", "keyedBuild", "loadKeyedReplay", "replayCall", "replayCursor",
      "replayDeploy", "replayDeployState", "replayLedger", "stepOpeningOf", "stepOpeningV2Of", "stepWitnessFunctions",
    ]);
    for (const value of Object.values(conductReplay)) expect(typeof value).toBe("function");
  });
});
