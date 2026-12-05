#!/usr/bin/env python3
"""Known answers for conduct mandate v2, computed with Python hashlib and json alone.

A v2 mandate is a v1 mandate with two more fields, the roots of its v2 allowlist trees. A v2 tree is the v1 tree over
wrapped leaves: each member's v1 leaf SHA-256("orynq:conduct:allowlist:leaf:v1|" || CBOR text) is wrapped as
SHA-256(pad32("orynq:conduct:allowlist-leaf:v2") || leaf); the wrapped leaves are sorted, deduplicated and paired under
SHA-256("orynq:conduct:allowlist:node:v1|" || left || right), an odd last node promoted unchanged; an empty list, and
the egress list under deny-all, has the zero root. The v2 commitment is
SHA-256("orynq:conduct:mandate:v2|" || v1 CBOR || counterparty root v2 || egress root v2).

The v1 CBOR is read from mandate-vectors.json. Run from the repository root:
python3 -I packages/conduct/tests/fixtures/mandate-v2-vectors.py > packages/conduct/tests/fixtures/mandate-v2-vectors.json
"""
import hashlib
import json
import pathlib
import sys

LEAF_V1 = b"orynq:conduct:allowlist:leaf:v1|"
NODE = b"orynq:conduct:allowlist:node:v1|"
WRAP = b"orynq:conduct:allowlist-leaf:v2"
DOMAIN = b"orynq:conduct:mandate:v2|"


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def cbor_text(text: str) -> bytes:
    raw = text.encode("utf-8")
    n = len(raw)
    head = bytes([0x60 + n]) if n < 24 else bytes([0x78, n]) if n < 256 else bytes([0x79]) + n.to_bytes(2, "big")
    return head + raw


def root_v2(members) -> bytes:
    level = sorted(set(sha256(WRAP + bytes(32 - len(WRAP)) + sha256(LEAF_V1 + cbor_text(m))) for m in members))
    if not level:
        return bytes(32)
    while len(level) > 1:
        nxt = [sha256(NODE + level[i] + level[i + 1]) for i in range(0, len(level) - 1, 2)]
        if len(level) % 2 == 1:
            nxt.append(level[-1])
        level = nxt
    return level[0]


vectors = json.loads((pathlib.Path(sys.argv[0]).parent / "mandate-vectors.json").read_text())
by_name = {v["name"]: v for v in vectors["valid"]}
CASES = [
    ("base allowlist-egress mandate", ["acme", "beta"], ["api1"]),
    ("deny-all egress with zero root", ["supplier"], []),
    ("field maxima + unicode committee id + cardano unit asset", ["商户-🚀", "acme", "beta", "cafe", "dove"], ["api1", "api2", "api3"]),
]
out = []
for name, counterparties, egress in CASES:
    cbor = bytes.fromhex(by_name[name]["cborHex"])
    cp, eg = root_v2(counterparties), root_v2(egress)
    out.append({"name": name, "cborHex": cbor.hex(), "counterparties": counterparties, "egress": egress,
                "counterpartyAllowlistRootV2": cp.hex(), "egressAllowlistRootV2": eg.hex(),
                "commitmentV2Hex": sha256(DOMAIN + cbor + cp + eg).hex()})

json.dump({
    "description": "conduct mandate v2 known answers: the v2 allowlist roots of chosen lists and the v2 commitment over a v1 "
                   "mandate vector's CBOR and those roots, computed by mandate-v2-vectors.py with Python hashlib and json, "
                   "not by the code under test.",
    "commitmentDomain": DOMAIN.decode(), "cases": out,
}, sys.stdout, indent=2, ensure_ascii=False)
sys.stdout.write("\n")
