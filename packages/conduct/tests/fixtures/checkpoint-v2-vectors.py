#!/usr/bin/env python3
"""Known answers for conduct checkpoint v2 (generation orynq:conduct-replay:v2), computed with Python hashlib and json alone.

A v2 cursor is [trace root, next guard sequence, next trace sequence, state commitment]. Each digest is SHA-256 of the
canonical CBOR (shortest heads; text, byte string, uint and array only) of an array that opens with its v2 domain:
  root      = [orynq:conduct:checkpoint-root:v2, C2, height, predecessor root, start cursor, end cursor]
  body      = [orynq:conduct:checkpoint-body:v2, network, contract address, provider, guard run id, C2, height,
               predecessor root, root, verifier keys digest, measurement digest]
  digest    = the body array under orynq:conduct:checkpoint:v2, then the threshold and the sorted raw roster keys.
Run from the repository root:
python3 -I packages/conduct/tests/fixtures/checkpoint-v2-vectors.py > packages/conduct/tests/fixtures/checkpoint-v2-vectors.json
"""
import hashlib
import json
import sys


def head(major: int, n: int) -> bytes:
    if n < 24:
        return bytes([major << 5 | n])
    for width, extra in ((1, 24), (2, 25), (4, 26), (8, 27)):
        if n < 1 << (8 * width):
            return bytes([major << 5 | extra]) + n.to_bytes(width, "big")
    raise ValueError(n)


def cbor(value) -> bytes:
    if isinstance(value, bool):
        raise TypeError("no booleans here")
    if isinstance(value, int):
        return head(0, value)
    if isinstance(value, bytes):
        return head(2, len(value)) + value
    if isinstance(value, str):
        raw = value.encode("utf-8")
        return head(3, len(raw)) + raw
    if isinstance(value, list):
        return head(4, len(value)) + b"".join(cbor(item) for item in value)
    raise TypeError(type(value))


def sha256_hex(value) -> str:
    return hashlib.sha256(cbor(value)).hexdigest()


GENESIS_TRACE_ROOT = "0a39030ff99fb578718bf7a15460aa1f2c1300c612e4813246a33970854712a4"


def cursor(c):
    return [bytes.fromhex(c["traceRoot"]), int(c["nextGuardSequence"]), int(c["nextTraceSequence"]), bytes.fromhex(c["state"])]


def root(cp) -> str:
    return sha256_hex(["orynq:conduct:checkpoint-root:v2", bytes.fromhex(cp["mandateCommitment"]), int(cp["height"]),
                       bytes.fromhex(cp["predecessorRoot"]), cursor(cp["start"]), cursor(cp["end"])])


def body(cp):
    return [cp["network"], cp["contractAddress"], cp["provider"], cp["guardRunId"], bytes.fromhex(cp["mandateCommitment"]), int(cp["height"]),
            bytes.fromhex(cp["predecessorRoot"]), bytes.fromhex(root(cp)), bytes.fromhex(cp["verifierKeysDigest"]), bytes.fromhex(cp["measurementDigest"])]


genesis = {
    "generation": "orynq:conduct-replay:v2", "network": "preprod", "contractAddress": "11" * 32, "provider": "vm-test", "guardRunId": "run-1",
    "mandateCommitment": "22" * 32, "height": "0", "predecessorRoot": "00" * 32,
    "start": {"traceRoot": GENESIS_TRACE_ROOT, "nextGuardSequence": "0", "nextTraceSequence": "0", "state": "33" * 32},
    "end": {"traceRoot": "44" * 32, "nextGuardSequence": "1", "nextTraceSequence": "4", "state": "77" * 32},
    "verifierKeysDigest": "55" * 32, "measurementDigest": "66" * 32,
}
second = dict(genesis, contractAddress="12" * 32, height="1", predecessorRoot=root(genesis), start=genesis["end"],
              end={"traceRoot": "45" * 32, "nextGuardSequence": "18446744073709551615", "nextTraceSequence": "5", "state": "78" * 32})
roster = ["8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c", "8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394"]
threshold = 2

cases = []
for name, cp in (("genesis", genesis), ("second", second)):
    cases.append({
        "name": name, "checkpoint": cp, "root": root(cp),
        "bodyDigest": sha256_hex(["orynq:conduct:checkpoint-body:v2", *body(cp)]),
        "digest": sha256_hex(["orynq:conduct:checkpoint:v2", *body(cp), threshold, [bytes.fromhex(k) for k in sorted(roster)]]),
    })

json.dump({
    "description": "conduct checkpoint v2 known answers: root, body digest and endorsement digest of two chained v2 checkpoints, "
                   "computed by checkpoint-v2-vectors.py with Python hashlib and json, not by the code under test.",
    "trust": {"publicKeys": roster, "threshold": threshold}, "cases": cases,
}, sys.stdout, indent=2)
sys.stdout.write("\n")
