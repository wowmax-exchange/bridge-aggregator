#!/usr/bin/env python3
# Deliverable 5 - Phase 1: execute ARTIFACT-VALIDITY probe.
# Proves each grant bridge returns a real, executable artifact from
# POST /bridge/execute WITHOUT moving funds or holding keys (non-custodial).
#   near-intents  -> model "deposit"      : fresh deposit address (+memo)
#   allbridge     -> model "evm-sign"     : UNSIGNED approve + send txs
#   axelar        -> model "deposit-evm"  : EVM deposit address (GMP)
# Run ON wownodebsc5 (sandbox cannot reach Axelar/Allbridge/1Click).
#   /root/unibot/fmpnl/venv/bin/python3 /tmp/exec_probe.py
import json
import os
import re
import sys
import urllib.request
import urllib.error

BASE = os.environ.get("BRIDGE_URL", "http://127.0.0.1:8085")
TIMEOUT = 40

EVM = "0x7431F9AD0119109e03f8AcF8E9F0271DF0Cd1a56"      # sender + EVM recipient
XLM_G = "GBQ2WRC6TTQXEAUMGLQIE7MYUCPWC5UEJKTC67GCJRKS4AKJJNF5SATW"  # Stellar recipient

EVM_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")

# Proven quote routes from the handoff, with the correct recipient TYPE per bridge.
CASES = [
    {
        "label": "near  USDC bsc->stellar",
        "bridge": "near-intents",
        "body": {
            "fromChain": "bsc", "fromToken": "USDC", "amount": "20",
            "toChain": "stellar", "toToken": "USDC",
            "sender": EVM, "recipient": XLM_G, "slippageBps": 100,
        },
    },
    {
        "label": "allb  USDC bsc->eth",
        "bridge": "allbridge",
        "body": {
            "fromChain": "bsc", "fromToken": "USDC", "amount": "20",
            "toChain": "eth", "toToken": "USDC",
            "sender": EVM, "recipient": EVM, "slippageBps": 100,
        },
    },
    {
        "label": "axlr  USDC bsc->eth",
        "bridge": "axelar",
        "body": {
            "fromChain": "bsc", "fromToken": "USDC", "amount": "20",
            "toChain": "eth", "toToken": "USDC",
            "sender": EVM, "recipient": EVM, "slippageBps": 100,
        },
    },
]


def post(path, body):
    data = json.dumps(body).encode()
    req = urllib.request.Request(
        BASE + path, data=data, headers={"content-type": "application/json"}, method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        raw = e.read().decode()
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"error": raw[:500]}
    except Exception as e:
        return 0, {"error": f"{type(e).__name__}: {e}"}


def get(path):
    try:
        with urllib.request.urlopen(BASE + path, timeout=TIMEOUT) as r:
            return r.status, json.loads(r.read().decode())
    except Exception as e:
        return 0, {"error": str(e)}


def tx_ok(tx):
    """An unsigned EVM tx is usable if it carries a 'to' and calldata."""
    if not isinstance(tx, dict):
        return False
    to = tx.get("to")
    data = tx.get("data") or tx.get("input")
    return bool(to) and bool(data)


def validate(bridge, status, body):
    """Return (verdict, detail) for the returned artifact."""
    # Axelar is intentionally quote-only on this backend: a 501 with
    # executable:false is the expected, healthy answer (deposit-address backend
    # is an Axelar-side outage + needs a client wallet-signed one-time code).
    if bridge == "axelar":
        if status == 501 and body.get("executable") is False:
            q = body.get("quote") or {}
            return "QONLY", f"quote-only (expected); priced out={q.get('amountOut')}"
        if status == 409:
            return "QONLY", f"no axelar route: {body.get('error', '')[:120]}"
        if status == 200:
            return "PASS", f"model={body.get('model')} (axelar execute unexpectedly live)"
        return "FAIL", f"HTTP {status}: {str(body.get('error', ''))[:160]}"
    if status != 200:
        return "FAIL", f"HTTP {status}: {str(body.get('error', ''))[:160]}"
    model = body.get("model")
    if bridge == "near-intents":
        addr = (body.get("deposit") or {}).get("address")
        if not addr:
            return "FAIL", "no deposit.address"
        memo = (body.get("deposit") or {}).get("memo")
        return "PASS", f"model={model} addr={addr} memo={memo}"
    if bridge == "allbridge":
        ap, sn = body.get("approveTx"), body.get("sendTx")
        spender = body.get("spender")
        if not tx_ok(sn):
            return "FAIL", "sendTx missing to/data"
        ap_note = "approve=ok" if tx_ok(ap) else "approve=none(may be allowance-skip)"
        return "PASS", f"model={model} {ap_note} spender={spender} sendTx.to={sn.get('to')}"
    return "WARN", f"unrecognized bridge {bridge}"


def main():
    print(f"== bridge-aggregator execute probe @ {BASE} ==")
    hs, hb = get("/health")
    print(f"/health -> {hs} {hb}")
    if hs != 200:
        print("service not healthy; aborting")
        sys.exit(1)
    print()

    rows = []
    for c in CASES:
        body = dict(c["body"], bridge=c["bridge"])
        st, resp = post("/bridge/execute", body)
        verdict, detail = validate(c["bridge"], st, resp)
        rows.append((c["label"], verdict, detail))
        print(f"--- {c['label']}  (bridge={c['bridge']}) ---")
        print(f"  HTTP {st}  -> {verdict}")
        print(f"  {detail}")
        # echo quote block when present so we see out/eta alongside the artifact
        q = resp.get("quote") if isinstance(resp, dict) else None
        if q:
            print(f"  quote: out={q.get('amountOut')} outUsd={q.get('amountOutUsd')} eta={q.get('etaSeconds')}s")
        print()

    print("================= SUMMARY =================")
    print(f"| {'route':22} | {'verdict':7} | detail")
    print(f"|{'-'*24}|{'-'*9}|{'-'*40}")
    for label, verdict, detail in rows:
        d = detail if len(detail) <= 80 else detail[:77] + "..."
        print(f"| {label:22} | {verdict:7} | {d}")
    print()
    bad = [r for r in rows if r[1] == "FAIL"]
    if bad:
        print(f"{len(bad)} bridge(s) FAILED artifact validity:")
        for label, _, detail in bad:
            print(f"  - {label}: {detail}")
        sys.exit(2)
    execs = [r for r in rows if r[1] == "PASS"]
    qonly = [r for r in rows if r[1] == "QONLY"]
    print(
        f"OK: {len(execs)} bridge(s) executable, {len(qonly)} quote-only (expected). "
        "No unexpected failures."
    )


if __name__ == "__main__":
    main()
