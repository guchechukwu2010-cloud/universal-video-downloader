import os, sys, time
"""Run: python tests/test_backend.py   (needs: pip install fastapi httpx PyJWT slowapi pydantic)"""
os.environ["JWT_SECRET"] = "test-secret"
os.environ["NEXAPAY_USDT_TRC20_ADDRESS"] = "TWALLET"
os.environ["PRO_TOKEN_TTL_HOURS"] = "24"
os.environ["NEXAPAY_WEBHOOK_SECRET"] = ""
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import jwt, hmac, hashlib, json
from fastapi.testclient import TestClient
import main

c = TestClient(main.app)
ok = lambda name, cond: print(("PASS " if cond else "FAIL ") + name) or (cond or sys.exit(1))

# --- /check-token
good = main.create_pro_token("ORDER1")
r = c.post("/check-token", json={"token": good}).json()
ok("valid token accepted", r["valid"] is True and isinstance(r["expires_at"], int))
ok("garbage rejected", c.post("/check-token", json={"token": "abc"}).json() == {"valid": False, "reason": "invalid"})
expired = jwt.encode({"sub": "x", "tier": "pro", "exp": int(time.time()) - 5}, "test-secret", algorithm="HS256")
ok("expired reported as expired", c.post("/check-token", json={"token": expired}).json() == {"valid": False, "reason": "expired"})
forged = jwt.encode({"sub": "x", "tier": "pro", "exp": int(time.time()) + 999}, "wrong-secret", algorithm="HS256")
ok("wrong-signature token rejected", c.post("/check-token", json={"token": forged}).json()["valid"] is False)
free = jwt.encode({"sub": "x", "tier": "free", "exp": int(time.time()) + 999}, "test-secret", algorithm="HS256")
ok("non-pro tier rejected", c.post("/check-token", json={"token": free}).json()["valid"] is False)
none_alg = jwt.encode({"sub": "x", "tier": "pro", "exp": int(time.time()) + 999}, None, algorithm="none")
ok("alg=none token rejected", c.post("/check-token", json={"token": none_alg}).json()["valid"] is False)

# --- token lifetime counts from payment time, re-verifying must not extend it
t0 = time.time() - 23 * 3600          # paid 23h ago
main._pending_payments.clear(); main._confirmed_payments.clear(); main._confirmed_at.clear()
main.mark_confirmed("OLD1"); main._confirmed_at["OLD1"] = t0
r = c.post("/verify-payment", json={"order_id": "OLD1"}).json()
ok("re-verify reports ~1h left, not 24h", 0.9 < r["expires_in_hours"] < 1.1)
exp = jwt.decode(r["token"], "test-secret", algorithms=["HS256"])["exp"]
ok("re-issued token expires at paid_at+24h", abs(exp - (t0 + 24 * 3600)) < 2)

main._confirmed_at["OLD2"] = time.time() - 25 * 3600; main._confirmed_payments.add("OLD2")
r = c.post("/verify-payment", json={"order_id": "OLD2"})
ok("order older than 24h cannot mint a new token", r.status_code == 410)

# --- webhook is off without a secret, and signature-checked with one
r = c.post("/nexapay-webhook", json={"order_id": "FREE1", "status": "completed"})
ok("webhook refuses when no secret configured", r.status_code == 503 and "FREE1" not in main._confirmed_payments)
main.NEXAPAY_WEBHOOK_SECRET = "whsec"
body = json.dumps({"order_id": "PAID1", "status": "completed"}).encode()
bad = c.post("/nexapay-webhook", content=body, headers={"x-nexapay-signature": "00"})
ok("webhook rejects bad signature", bad.status_code == 400 and "PAID1" not in main._confirmed_payments)
sig = hmac.new(b"whsec", body, hashlib.sha256).hexdigest()
good_r = c.post("/nexapay-webhook", content=body, headers={"x-nexapay-signature": sig})
ok("webhook accepts correct signature", good_r.status_code == 200 and "PAID1" in main._confirmed_payments)

# --- payment matching: one payment may unlock exactly one order
W, now = "TWALLET", time.time()
tx = lambda **k: {"to": W, "type": "Transfer", "value": "2990000", "block_timestamp": int(now * 1000), "transaction_id": "T1", **k}
ok("trc20 exact incoming match", main.match_trc20([tx()], W, 2990000, int((now - 60) * 1000), set()) == "T1")
ok("trc20 ignores outgoing transfer", main.match_trc20([tx(to="TOTHER")], W, 2990000, 0, set()) is None)
ok("trc20 ignores wrong amount (even larger)", main.match_trc20([tx(value="5000000")], W, 2990000, 0, set()) is None)
ok("trc20 ignores payment older than the order", main.match_trc20([tx(block_timestamp=1000)], W, 2990000, int(now * 1000), set()) is None)
ok("trc20 ignores already-used tx", main.match_trc20([tx()], W, 2990000, 0, {"T1"}) is None)
etx = lambda **k: {"to": "0xAbC", "value": "2990000", "timeStamp": str(int(now)), "hash": "H1", **k}
ok("erc20 match is case-insensitive on address", main.match_erc20([etx()], "0xabc", 2990000, int(now) - 60, set()) == "H1")
ok("erc20 rejects other recipient", main.match_erc20([etx(to="0xZZZ")], "0xabc", 2990000, 0, set()) is None)
ok("erc20 rejects used tx", main.match_erc20([etx()], "0xabc", 2990000, 0, {"H1"}) is None)
mint = "MINT"
stx = lambda post, pre=0, owner="SW", err=None, bt=None: {"blockTime": bt or int(now), "meta": {"err": err,
    "preTokenBalances": [{"accountIndex": 1, "mint": mint, "owner": owner, "uiTokenAmount": {"amount": str(pre)}}],
    "postTokenBalances": [{"accountIndex": 1, "mint": mint, "owner": owner, "uiTokenAmount": {"amount": str(post)}}]}}
ok("solana exact credit to wallet", main.match_solana(stx(5000000, pre=2010000), "SW", mint, 2990000, int(now) - 60))
ok("solana rejects credit to someone else", not main.match_solana(stx(2990000, owner="OTHER"), "SW", mint, 2990000, 0))
ok("solana rejects failed tx", not main.match_solana(stx(2990000, err={"x": 1}), "SW", mint, 2990000, 0))
ok("solana rejects old tx", not main.match_solana(stx(2990000, bt=5), "SW", mint, 2990000, int(now)))

# --- /pay gives every order its own amount; one chain payment unlocks only one order
main._pending_payments.clear(); main._confirmed_payments.clear(); main._confirmed_at.clear(); main._used_txs.clear()
main.limiter.enabled = False
a = c.post("/pay", json={"network": "trc20"}).json()
b = c.post("/pay", json={"network": "trc20"}).json()
ok("two orders get different amounts", a["pay_amount"] != b["pay_amount"])
ok("amount is price + 0.0001..0.0900", 2.9901 <= a["pay_amount"] <= 3.0800)

async def fake_verify(address, want_micro, since_ts):
    return "SAME_TX"
main.verify_trc20 = fake_verify
r1 = c.post("/verify-payment", json={"order_id": a["order_id"]}).json()
r2 = c.post("/verify-payment", json={"order_id": b["order_id"]}).json()
ok("first order is unlocked", r1["status"] == "paid" and r1["token"])
ok("same transaction cannot unlock a second order", r2["status"] == "pending" and "token" not in r2)
print("ALL BACKEND CHECKS PASSED")
