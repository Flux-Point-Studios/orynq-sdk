#!/usr/bin/env python3
"""Known answers for conduct mandate v2, computed with Python hashlib and json alone.

A v2 mandate is a v1 mandate with two more fields, the roots of its v2 allowlist trees. A v2 tree is the v1 tree over
wrapped leaves: each member's v1 leaf SHA-256("orynq:conduct:allowlist:leaf:v1|" || CBOR text) is wrapped as
SHA-256(pad32("orynq:conduct:allowlist-leaf:v2") || leaf); the wrapped leaves are sorted, deduplicated and paired under
SHA-256("orynq:conduct:allowlist:node:v1|" || left || right), an odd last node promoted unchanged; an empty list, and
the egress list under deny-all, has the zero root. The v2 commitment is
SHA-256("orynq:conduct:mandate:v2|" || v1 CBOR || counterparty root v2 || egress root v2).

Each case's v1 CBOR is a mandate-vectors.json vector with its two v1 allowlist roots replaced by the v1 roots of the case's
lists (the v1 tree over the unwrapped leaves; zero for an empty list), so the vector models an honest mandate. K2, the v2
atoms commitment, is SHA-256(pad32("orynq:conduct:mandate-atoms:v2") || C || u64le notBefore || u64le notAfter ||
asset digest v2 || u64le cap || u64le window || egress mode byte || counterparty root v2 || egress root v2), where C is
SHA-256("orynq:conduct:mandate:v1|" || v1 CBOR) and the asset digest v2 is SHA-256("orynq:conduct:asset:v1|" || CBOR
text of the asset). Run from the repository root:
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
DOMAIN_V1 = b"orynq:conduct:mandate:v1|"
ATOMS_V2 = b"orynq:conduct:mandate-atoms:v2"
ASSET = b"orynq:conduct:asset:v1|"


def sha256(data: bytes) -> bytes:
    return hashlib.sha256(data).digest()


def cbor_text(text: str) -> bytes:
    raw = text.encode("utf-8")
    n = len(raw)
    head = bytes([0x60 + n]) if n < 24 else bytes([0x78, n]) if n < 256 else bytes([0x79]) + n.to_bytes(2, "big")
    return head + raw


def pad32(text: bytes) -> bytes:
    return text + bytes(32 - len(text))


def u64le(value: int) -> bytes:
    return value.to_bytes(8, "little")


def root_over(leaves) -> bytes:
    level = sorted(set(leaves))
    if not level:
        return bytes(32)
    while len(level) > 1:
        nxt = [sha256(NODE + level[i] + level[i + 1]) for i in range(0, len(level) - 1, 2)]
        if len(level) % 2 == 1:
            nxt.append(level[-1])
        level = nxt
    return level[0]


def leaf_v1(member: str) -> bytes:
    return sha256(LEAF_V1 + cbor_text(member))


def root_v1(members) -> bytes:
    return root_over(leaf_v1(m) for m in members)


def root_v2(members) -> bytes:
    return root_over(sha256(pad32(WRAP) + leaf_v1(m)) for m in members)


def with_root(cbor: bytes, head: bytes, old: bytes, new: bytes) -> bytes:
    assert cbor.count(head + old) == 1
    return cbor.replace(head + old, head + new)


def atoms_v2(fields, commitment: bytes, cp: bytes, eg: bytes) -> bytes:
    window, cap = fields["validityWindow"], fields["spendCap"]
    return sha256(pad32(ATOMS_V2) + commitment + u64le(int(window["notBefore"])) + u64le(int(window["notAfter"]))
                  + sha256(ASSET + cbor_text(cap["asset"])) + u64le(int(cap["amount"])) + u64le(int(cap["windowSeconds"]))
                  + bytes([int(fields["egressPolicy"]["mode"])]) + cp + eg)


vectors = json.loads((pathlib.Path(sys.argv[0]).parent / "mandate-vectors.json").read_text())
by_name = {v["name"]: v for v in vectors["valid"]}
CASES = [
    ("base allowlist-egress mandate", ["acme", "beta"], ["api1"]),
    ("deny-all egress with zero root", ["supplier"], []),
    ("field maxima + unicode committee id + cardano unit asset", ["商户-🚀", "acme", "beta", "cafe", "dove"], ["api1", "api2", "api3"]),
]
out = []
for name, counterparties, egress in CASES:
    fields = by_name[name]["mandate"]
    cbor = bytes.fromhex(by_name[name]["cborHex"])
    cbor = with_root(cbor, bytes([0x06, 0x58, 0x20]), bytes.fromhex(fields["counterpartyAllowlistRoot"]), root_v1(counterparties))
    cbor = with_root(cbor, bytes([0x01, 0x58, 0x20]), bytes.fromhex(fields["egressPolicy"]["allowlistRoot"]), root_v1(egress))
    cp, eg = root_v2(counterparties), root_v2(egress)
    commitment = sha256(DOMAIN_V1 + cbor)
    out.append({"name": name, "cborHex": cbor.hex(), "counterparties": counterparties, "egress": egress,
                "counterpartyAllowlistRootV2": cp.hex(), "egressAllowlistRootV2": eg.hex(),
                "commitmentV2Hex": sha256(DOMAIN + cbor + cp + eg).hex(), "atomsV2Hex": atoms_v2(fields, commitment, cp, eg).hex()})

json.dump({
    "description": "conduct mandate v2 known answers: the v2 allowlist roots of chosen lists, and the v2 commitment C2 and "
                   "v2 atoms commitment K2 of a v1 mandate vector whose v1 roots are those lists' roots, computed by "
                   "mandate-v2-vectors.py with Python hashlib and json, not by the code under test.",
    "commitmentDomain": DOMAIN.decode(), "atomsDomain": ATOMS_V2.decode(), "cases": out,
}, sys.stdout, indent=2, ensure_ascii=False)
sys.stdout.write("\n")
