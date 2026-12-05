import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import * as unit from "../../src/conduct/step-opening.js";
import { STEP_FIXTURE, worldOf } from "./steps.js";
import { v2World } from "./steps2.js";

// One-edit mutants of the v2 step-opening source, each written to conduct-managed/src-mutants/<id>/ with its template
// import made absolute, loaded beside the unit, and killed by a judgment the unit makes and the mutant does not.
const pkg = resolve(import.meta.dirname, "../..");
const SOURCE = "src/conduct/step-opening.ts";
const CHECK = "  checkMandateV2Lists(mandate, { counterparties, ...(egress === undefined ? {} : { egress }) });\n";
const ROOTS = "    counterpartyRoot: mandate.counterpartyAllowlistRootV2, egressRoot: mandate.egressAllowlistRootV2,";
const SRC_MUTANTS: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  // The atoms' roots taken from the caller's lists again, unchecked against the mandate.
  atoms2_roots_from_world: [[CHECK, ""], [ROOTS, "    counterpartyRoot: allowlistPathV2(counterparties, counterparties[0]!, 8).root, egressRoot: mandate.egressAllowlistRootV2,"]],
  // The roots still the mandate's, but a world whose lists differ is no longer refused.
  atoms2_list_check_skipped: [[CHECK, ""]],
};

async function loadMutant(id: string): Promise<typeof unit> {
  let text = readFileSync(join(pkg, SOURCE), "utf8");
  for (const [find, replace] of SRC_MUTANTS[id]!) {
    expect(text.split(find).length, `${id} applies once`).toBe(2);
    text = text.replace(find, () => replace);
  }
  text = text.replace('"../../scripts/conduct/template.mjs"', JSON.stringify(join(pkg, "scripts/conduct/template.mjs")));
  const dir = join(pkg, "conduct-managed/src-mutants", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "step-opening.ts"), text);
  return import(pathToFileURL(join(dir, "step-opening.ts")).href);
}

const world = v2World(worldOf(STEP_FIXTURE.cases.find(c => c.name === "cap-exact")!));
const extended = { ...world, counterparties: [...world.counterparties, "evil"] };
// The roots atomsV2Of gives for a world with a member the mandate does not commit, or its refusal.
const judged = (module: typeof unit) => {
  try {
    const atoms = module.atomsV2Of(extended);
    return Buffer.from(atoms.counterpartyRoot).toString("hex");
  } catch (error) {
    return (error as Error).message;
  }
};

describe("the v2 step-opening source mutants are killed, with the source as the control", () => {
  it("control: the honest world's atoms carry the mandate's roots, and the extended world is refused", () => {
    expect(unit.atomsV2Of(world).counterpartyRoot).toEqual(world.mandate.counterpartyAllowlistRootV2);
    expect(judged(unit)).toMatch(/^SCHEMA_BAD_ROOT: /);
  });

  it.each(Object.keys(SRC_MUTANTS))("%s: builds atoms for the extended world the source refuses", async id => {
    const mutant = await loadMutant(id);
    expect(mutant.atomsV2Of(world).counterpartyRoot, `${id} still builds the honest atoms`).toEqual(world.mandate.counterpartyAllowlistRootV2);
    expect(judged(mutant), `mutant ${id} survived`).not.toMatch(/^SCHEMA_BAD_ROOT: /);
  });
});
