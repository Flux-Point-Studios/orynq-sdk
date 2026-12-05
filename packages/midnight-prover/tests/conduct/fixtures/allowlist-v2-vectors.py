#!/usr/bin/env python3
"""Known answers for the conduct v2 allowlist tree, computed with Python hashlib and json alone.

A v2 tree is the v1 tree over wrapped leaves: each member's v1 leaf SHA-256("orynq:conduct:allowlist:leaf:v1|" || CBOR text)
is wrapped as SHA-256(pad32("orynq:conduct:allowlist-leaf:v2") || leaf); the wrapped leaves are sorted, deduplicated and
paired under SHA-256("orynq:conduct:allowlist:node:v1|" || left || right), an odd last node promoted unchanged. The empty
list has the zero root.

Run from the repository root:
python3 -I packages/midnight-prover/tests/conduct/fixtures/allowlist-v2-vectors.py > packages/midnight-prover/tests/conduct/fixtures/allowlist-v2-vectors.json
"""
import hashlib
import json
import sys

LEAF_V1 = b"orynq:conduct:allowlist:leaf:v1|"
NODE = b"orynq:conduct:allowlist:node:v1|"
WRAP = b"orynq:conduct:allowlist-leaf:v2"


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def cbor_text(text: str) -> bytes:
    raw = text.encode("utf-8")
    n = len(raw)
    if n < 24:
        head = bytes([0x60 + n])
    elif n < 256:
        head = bytes([0x78, n])
    else:
        head = bytes([0x79]) + n.to_bytes(2, "big")
    return head + raw


def leaf_v1(member: str) -> bytes:
    return sha256(LEAF_V1 + cbor_text(member))


def leaf_v2(member: str) -> bytes:
    return sha256(WRAP + bytes(32 - len(WRAP)) + leaf_v1(member))


def root_v2(members) -> bytes:
    level = sorted(set(leaf_v2(m) for m in members))
    if not level:
        return bytes(32)
    while len(level) > 1:
        nxt = [sha256(NODE + level[i] + level[i + 1]) for i in range(0, len(level) - 1, 2)]
        if len(level) % 2 == 1:
            nxt.append(level[-1])
        level = nxt
    return level[0]


LISTS = [
    [], ["supplier"], ["acme", "beta"], ["acme", "beta", "cafe"], ["api1", "api2", "api3"],
    ["acme", "beta", "cafe", "dove", "eagle"], ["商户-🚀", "acme", "acme"],
]

json.dump({
    "description": "conduct v2 allowlist known answers: each member's v1 leaf and v2 wrapped leaf, and the v2 root, "
                   "computed by allowlist-v2-vectors.py with Python hashlib alone, not by the code under test.",
    "cases": [{"members": m, "leaves": {x: {"v1": leaf_v1(x).hex(), "v2": leaf_v2(x).hex()} for x in m}, "root": root_v2(m).hex()} for m in LISTS],
}, sys.stdout, indent=2, ensure_ascii=False)
sys.stdout.write("\n")
