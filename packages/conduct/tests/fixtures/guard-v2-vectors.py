#!/usr/bin/env python3
"""Known answers for orynq.conduct.guard.v2 guard events, computed with Python hashlib and json alone.

Run from the repository root: python3 -I packages/conduct/tests/fixtures/guard-v2-vectors.py > packages/conduct/tests/fixtures/guard-v2-vectors.json
"""
import hashlib
import json
import sys

ASSET_DOMAIN = b"orynq:conduct:asset:v1|"
LEAF_DOMAIN = b"orynq:conduct:allowlist:leaf:v1|"
ACTION_DOMAIN = b"orynq:conduct:guard:action:v2"
EVENT_DOMAIN = "poi-trace:event:v1|"
ROLL_DOMAIN = "poi-trace:roll:v1|"
GENESIS = "0a39030ff99fb578718bf7a15460aa1f2c1300c612e4813246a33970854712a4"
CONTEXT = {"id": "550e8400-e29b-41d4-a716-000000000000", "seq": 0, "timestamp": "2026-10-27T00:00:00.000Z", "visibility": "private"}
MANDATE = "5a" * 32
RULES = {
    "SPEND_CAP_EXCEEDED": "payment exceeds the remaining window spend cap",
    "EGRESS_NOT_ALLOWED": "destination is not in the egress allowlist",
}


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


def u64le(value: int) -> bytes:
    return value.to_bytes(8, "little")


def dec20(value: int) -> str:
    text = str(value)
    return "0" * (20 - len(text)) + text


def asset_digest(asset: str) -> bytes:
    return sha256(ASSET_DOMAIN + cbor_text(asset))


def party_digest(member: str) -> bytes:
    return sha256(LEAF_DOMAIN + cbor_text(member))


def action_digest(action: dict) -> bytes:
    domain = ACTION_DOMAIN + bytes(32 - len(ACTION_DOMAIN))
    if action["kind"] == "payment":
        body = b"\x00" + asset_digest(action["asset"]) + u64le(action["amount"]) + party_digest(action["counterparty"]) + u64le(action["timestamp"])
    else:
        body = b"\x01" + bytes(32) + u64le(0) + party_digest(action["destination"]) + u64le(action["timestamp"])
    return sha256(domain + body)


def case(name, action, seq, enforced_at, reason=None):
    if action["kind"] == "payment":
        data_action = {"amount": dec20(action["amount"]), "asset": asset_digest(action["asset"]).hex(),
                       "counterparty": party_digest(action["counterparty"]).hex(), "kind": "payment", "timestamp": dec20(action["timestamp"])}
    else:
        data_action = {"destination": party_digest(action["destination"]).hex(), "kind": "egress", "timestamp": dec20(action["timestamp"])}
    data = {
        "action": data_action, "actionDigest": action_digest(action).hex(), "actionKind": action["kind"], "enforcedAt": dec20(enforced_at),
        "mandateCommitment": MANDATE, "seq": dec20(seq), "timestamp": dec20(action["timestamp"]),
        "type": "orynq.conduct.guard.denial.v2" if reason else "orynq.conduct.guard.action.v2",
    }
    if reason:
        data["reason"] = reason
        data["rule"] = RULES[reason]
    event = {**CONTEXT, "kind": "custom", "eventType": "orynq.conduct.guard.v2", "data": data}
    canonical = json.dumps(event, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    event_hash = hashlib.sha256((EVENT_DOMAIN + canonical).encode("utf-8")).hexdigest()
    roll_after = hashlib.sha256((ROLL_DOMAIN + GENESIS + "|" + event_hash).encode("utf-8")).hexdigest()
    plain = {k: (str(v) if isinstance(v, int) else v) for k, v in action.items()}
    return {
        "name": name, "action": plain, "seq": str(seq), "enforcedAt": str(enforced_at), **({"reason": reason, "rule": RULES[reason]} if reason else {}),
        "actionDigest": data["actionDigest"], "canonical": canonical, "preimageBytes": len((EVENT_DOMAIN + canonical).encode("utf-8")),
        "eventHash": event_hash, "rollAfter": roll_after,
    }


MAX = 2**64 - 1
CASES = [
    case("payment action", {"kind": "payment", "asset": "lovelace", "amount": 6, "counterparty": "supplier", "timestamp": 7200}, 0, 7200),
    case("payment denial", {"kind": "payment", "asset": "lovelace", "amount": 11, "counterparty": "supplier", "timestamp": 7201}, 1, 7202, "SPEND_CAP_EXCEEDED"),
    case("egress action", {"kind": "egress", "destination": "api.example.com", "timestamp": 3}, 2, 3),
    case("egress denial", {"kind": "egress", "destination": "elsewhere.example", "timestamp": 3}, 3, 4, "EGRESS_NOT_ALLOWED"),
    case("uint64 maxima and long identifiers", {"kind": "payment", "asset": "é" * 64, "amount": MAX, "counterparty": "x" * 256, "timestamp": MAX}, MAX, MAX),
    case("smallest values", {"kind": "payment", "asset": "A", "amount": 1, "counterparty": "b", "timestamp": 0}, 0, 0),
]

json.dump({
    "description": "orynq.conduct.guard.v2 known answers: digests, canonical process-trace event, event hash and one rolling step from genesis, "
                   "computed by guard-v2-vectors.py with Python hashlib and json, not by the code under test.",
    "context": CONTEXT, "mandateCommitment": MANDATE, "genesis": GENESIS, "cases": CASES,
}, sys.stdout, indent=2, ensure_ascii=False)
sys.stdout.write("\n")
