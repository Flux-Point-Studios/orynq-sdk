import { blockfrostEndpoints, oneamEndpoints, type MidnightNetwork, type SourceEndpoints } from "@fluxpointstudios/orynq-sdk-anchors-midnight";

const WHY_HOSTED: Record<MidnightNetwork, string> = {
  mainnet: "Midnight's hosted mainnet endpoints were retired on 2026-09-30",
  preprod: "Midnight's hosted preprod node refuses JSON-RPC request bodies over about 7 KB, smaller than any deploy or anchor",
};

// Where a submitter reads and writes on `network`: Blockfrost, authenticated by the project id in
// an owner-only file, or 1AM, authenticated by a wallet session in an owner-only file.
export function networkEndpoints(network: MidnightNetwork, { blockfrostProjectIdFile, oneamSessionFile }: { blockfrostProjectIdFile?: string; oneamSessionFile?: string } = {}): SourceEndpoints {
  if (blockfrostProjectIdFile && oneamSessionFile) throw new Error("give a Blockfrost project id file or a 1AM session file, not both");
  if (oneamSessionFile) return oneamEndpoints(network, oneamSessionFile);
  if (!blockfrostProjectIdFile) throw new Error(`${network} needs a Blockfrost project id file or a 1AM session file: ${WHY_HOSTED[network]}`);
  return blockfrostEndpoints(network, blockfrostProjectIdFile);
}
