"""
Universal Video Downloader - FastAPI Backend
Production-ready with streaming downloads, Pro access tokens, and NexaPay crypto payments.

NexaPay (nexapay.one) Integration Model:
  - NexaPay does not expose a public server-side invoice-creation API.
  - Their hosted model: you create a payment link in the dashboard, customers pay
    via Visa/Mastercard/Apple Pay/Google Pay and you receive USDT/USDC.
  - For dynamic per-order tracking, we use direct crypto wallet + trustless
    on-chain verification (no API key required):
      1. Merchant pre-configures their USDT/USDC wallet addresses in env vars
      2. Backend generates a unique order ID per request
      3. Customer sends stablecoin to your wallet (include order ID in memo where possible)
      4. Backend verifies via public blockchain APIs (Trongrid / Etherscan / Solana RPC)
      5. On confirmation → issue JWT Pro token
  - Optionally: use NexaPay's hosted payment link (NEXAPAY_PAYMENT_LINK env var)
    for the fixed price, then verify on-chain after redirect.
  - Webhook endpoint included for when NexaPay adds webhook support.
"""

import asyncio
import hashlib
import hmac as hmac_lib
import json
import logging
import os
import time
import secrets
import uuid
from typing import Optional

import httpx
import jwt
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse, JSONResponse
from pydantic import BaseModel
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.util import get_remote_address
from slowapi.errors import RateLimitExceeded

# ─── Logging ────────────────────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("uvd")

# ─── Config ─────────────────────────────────────────────────────────────────
JWT_SECRET = os.getenv("JWT_SECRET", "change-me-in-production-please")
JWT_ALGORITHM = "HS256"
PRO_TOKEN_TTL_HOURS = int(os.getenv("PRO_TOKEN_TTL_HOURS", "24"))

# ── NexaPay / Direct Crypto Wallet Addresses ──
# Set these in Render dashboard → Environment variables
NEXAPAY_USDT_TRC20_ADDRESS = os.getenv("NEXAPAY_USDT_TRC20_ADDRESS", "")   # TRON USDT
NEXAPAY_USDT_ERC20_ADDRESS = os.getenv("NEXAPAY_USDT_ERC20_ADDRESS", "")   # Ethereum USDT
NEXAPAY_USDC_SOL_ADDRESS   = os.getenv("NEXAPAY_USDC_SOL_ADDRESS", "")     # Solana USDC

# Optional: hosted NexaPay payment link URL for fixed-price checkout
NEXAPAY_PAYMENT_LINK = os.getenv("NEXAPAY_PAYMENT_LINK", "")

# Optional: webhook HMAC secret (set in NexaPay dashboard when available)
NEXAPAY_WEBHOOK_SECRET = os.getenv("NEXAPAY_WEBHOOK_SECRET", "")

# Optional: Trongrid API key for higher rate limits on TRC20 verification
TRONGRID_API_KEY = os.getenv("TRONGRID_API_KEY", "")

# Optional: Etherscan API key for higher rate limits on ERC20 verification
ETHERSCAN_API_KEY = os.getenv("ETHERSCAN_API_KEY", "")

PRO_PRICE_USD  = float(os.getenv("PRO_PRICE_USD", "2.99"))
PRO_PRICE_USDT = PRO_PRICE_USD  # Stablecoins are 1:1

ALLOWED_ORIGINS = os.getenv(
    "ALLOWED_ORIGINS",
    "http://localhost:3000,http://127.0.0.1:3000,http://localhost:8080,https://your-frontend.pages.dev"
).split(",")

# ── In-memory payment store ──────────────────────────────────────────────────
# Production: replace with Redis or PostgreSQL for persistence across restarts
_pending_payments: dict[str, dict] = {}
_confirmed_payments: set[str] = set()
_confirmed_at: dict[str, float] = {}   # order_id -> unix time payment was confirmed

def mark_confirmed(order_id: str) -> float:
    """Record a confirmed payment once; later calls keep the original time."""
    _confirmed_payments.add(order_id)
    return _confirmed_at.setdefault(order_id, time.time())

# ─── Rate Limiter ────────────────────────────────────────────────────────────
limiter = Limiter(key_func=get_remote_address)

# ─── FastAPI App ─────────────────────────────────────────────────────────────
app = FastAPI(title="Universal Video Downloader API", version="1.0.0")
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# ─── Pydantic Models ─────────────────────────────────────────────────────────
class AnalyzeRequest(BaseModel):
    url: str

class DownloadRequest(BaseModel):
    url: str
    format_id: str
    token: Optional[str] = None

class PaymentRequest(BaseModel):
    network: str = "trc20"  # "trc20" | "erc20" | "solana"

class VerifyPaymentRequest(BaseModel):
    order_id: str

# ─── Network Definitions ─────────────────────────────────────────────────────
NETWORK_CONFIG = {
    "trc20": {
        "label": "USDT (TRC-20)",
        "currency": "USDT",
        "chain": "TRON",
        "note": "Lowest fees ~$1",
    },
    "erc20": {
        "label": "USDT (ERC-20)",
        "currency": "USDT",
        "chain": "Ethereum",
        "note": "Higher gas fees",
    },
    "solana": {
        "label": "USDC (Solana)",
        "currency": "USDC",
        "chain": "Solana",
        "note": "Fast & cheap",
    },
}

def get_wallet_address(network: str) -> str:
    return {
        "trc20": NEXAPAY_USDT_TRC20_ADDRESS,
        "erc20": NEXAPAY_USDT_ERC20_ADDRESS,
        "solana": NEXAPAY_USDC_SOL_ADDRESS,
    }.get(network, "")

# ─── JWT Token Helpers ────────────────────────────────────────────────────────
def create_pro_token(order_id: str, issued_at: Optional[float] = None) -> str:
    """Token lifetime always counts from the moment the payment was confirmed."""
    iat = int(issued_at or time.time())
    payload = {
        "sub": order_id,
        "tier": "pro",
        "iat": iat,
        "exp": iat + (PRO_TOKEN_TTL_HOURS * 3600),
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)

def verify_pro_token(token: str) -> bool:
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
        return payload.get("tier") == "pro"
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="Pro token expired. Please renew.")
    except jwt.InvalidTokenError:
        return False

# ─── yt-dlp Helpers ──────────────────────────────────────────────────────────
SUPPORTED_DOMAINS = [
    "youtube.com", "youtu.be", "tiktok.com",
    "twitter.com", "x.com", "facebook.com", "fb.watch", "instagram.com",
]

def validate_url(url: str) -> bool:
    return any(d in url.lower() for d in SUPPORTED_DOMAINS)

def get_ytdlp_base_cmd() -> list[str]:
    return ["yt-dlp", "--no-playlist", "--no-warnings", "--socket-timeout", "30", "--retries", "3"]

async def fetch_formats(url: str) -> list[dict]:
    cmd = get_ytdlp_base_cmd() + ["-J", "--flat-playlist", url]
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=60)
    except TimeoutError:
        proc.kill()
        await proc.communicate()
        raise HTTPException(status_code=504, detail="Timed out while fetching video information")

    if proc.returncode != 0:
        err = stderr.decode(errors="ignore")
        logger.warning(f"yt-dlp error: {err[:500]}")
        raise HTTPException(status_code=422, detail=f"Could not fetch video info: {err[:200]}")

    info = json.loads(stdout)
    seen, clean = set(), []

    for f in info.get("formats", []):
        height = f.get("height")
        ext    = f.get("ext", "")
        if f.get("vcodec", "none") == "none" or not height or ext == "mhtml":
            continue
        key = (height, ext)
        if key in seen:
            continue
        seen.add(key)
        filesize = f.get("filesize") or f.get("filesize_approx") or 0
        clean.append({
            "format_id":   f.get("format_id", ""),
            "ext":         ext,
            "height":      height,
            "width":       f.get("width"),
            "fps":         f.get("fps"),
            "vcodec":      f.get("vcodec", ""),
            "acodec":      f.get("acodec", "none"),
            "filesize":    filesize,
            "filesize_mb": round(filesize / 1_048_576, 1) if filesize else None,
            "label":       f"{height}p" + (f" {int(f.get('fps',30))}fps" if f.get("fps", 30) > 30 else ""),
            "is_pro":      height > 720,
            "has_audio":   f.get("acodec", "none") != "none",
            "note":        f.get("format_note", ""),
        })

    clean.sort(key=lambda x: x["height"], reverse=True)
    return clean

async def stream_video(url: str, format_id: str):
    """Merge separate video+audio streams with ffmpeg pipe (YouTube DASH)."""
    ytdlp_cmd = get_ytdlp_base_cmd() + [
        "-f", f"{format_id}+bestaudio[ext=m4a]/bestaudio/{format_id}",
        "--merge-output-format", "mp4", "-o", "-", url,
    ]
    ffmpeg_cmd = [
        "ffmpeg", "-i", "pipe:0",
        "-c:v", "copy", "-c:a", "aac", "-b:a", "128k",
        "-movflags", "frag_keyframe+empty_moov+faststart",
        "-f", "mp4", "pipe:1", "-loglevel", "error",
    ]
    logger.info(f"Stream merge: format={format_id}")
    try:
        yp = await asyncio.create_subprocess_exec(*ytdlp_cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        fp = await asyncio.create_subprocess_exec(*ffmpeg_cmd, stdin=yp.stdout, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        while chunk := await fp.stdout.read(65536):
            yield chunk
        await fp.wait(); await yp.wait()
    except asyncio.CancelledError:
        try: yp.kill(); fp.kill()
        except Exception: pass

async def stream_video_direct(url: str, format_id: str):
    """Direct pipe — audio already embedded (TikTok, FB, IG)."""
    cmd = get_ytdlp_base_cmd() + ["-f", format_id, "-o", "-", url]
    proc = await asyncio.create_subprocess_exec(*cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        while chunk := await proc.stdout.read(65536):
            yield chunk
        await proc.wait()
    except asyncio.CancelledError:
        proc.kill()

# ─── On-chain Verification ────────────────────────────────────────────────────

def amount_micro(amount: float) -> int:
    return int(round(amount * 1_000_000))

# Transactions that already unlocked an order. In-memory like the rest of the MVP store;
# move to Redis/Postgres together with _pending_payments when you scale.
_used_txs: set[str] = set()

def match_trc20(txs: list, wallet: str, want_micro: int, since_ms: int, used: set):
    """Incoming USDT transfer of exactly the order amount, made after the order was created."""
    for tx in txs:
        if tx.get("to") != wallet or tx.get("type", "Transfer") != "Transfer":
            continue
        if int(tx.get("value", 0)) != want_micro or int(tx.get("block_timestamp", 0)) < since_ms:
            continue
        tid = tx.get("transaction_id")
        if tid and tid not in used:
            return tid
    return None

def match_erc20(txs: list, wallet: str, want_micro: int, since_s: int, used: set):
    for tx in txs:
        if (tx.get("to") or "").lower() != wallet.lower():
            continue
        if int(tx.get("value", 0)) != want_micro or int(tx.get("timeStamp", 0)) < since_s:
            continue
        h = tx.get("hash")
        if h and h not in used:
            return h
    return None

def match_solana(tx: dict, wallet: str, mint: str, want_micro: int, since_s: int):
    """True if this transaction credited the wallet with exactly want_micro of the mint."""
    if not tx or (tx.get("meta") or {}).get("err") is not None:
        return False
    if int(tx.get("blockTime") or 0) < since_s:
        return False
    meta = tx.get("meta") or {}
    def bal(items):
        return {b["accountIndex"]: int(b.get("uiTokenAmount", {}).get("amount", 0))
                for b in items or [] if b.get("mint") == mint and b.get("owner") == wallet}
    pre, post = bal(meta.get("preTokenBalances")), bal(meta.get("postTokenBalances"))
    return any(v - pre.get(i, 0) == want_micro for i, v in post.items())

async def verify_trc20(address: str, want_micro: int, since_ts: float):
    """Returns the transaction id that paid this order, or None."""
    if not address:
        return None
    USDT_CONTRACT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t"
    url = f"https://api.trongrid.io/v1/accounts/{address}/transactions/trc20"
    headers = {"TRON-PRO-API-KEY": TRONGRID_API_KEY} if TRONGRID_API_KEY else {}
    params = {"contract_address": USDT_CONTRACT, "limit": 50, "only_confirmed": True, "only_to": True}
    try:
        async with httpx.AsyncClient(timeout=15) as c:
            r = await c.get(url, params=params, headers=headers)
        tid = match_trc20(r.json().get("data", []), address, want_micro, int((since_ts - 60) * 1000), _used_txs)
        if tid:
            logger.info(f"TRC20 verified: {tid}")
        return tid
    except Exception as e:
        logger.exception(f"TRC20 verify error: {e}")
        return None

async def verify_erc20(address: str, want_micro: int, since_ts: float):
    if not address:
        return None
    USDT_ETH = "0xdAC17F958D2ee523a2206206994597C13D831ec7"
    params = {
        "module": "account", "action": "tokentx", "contractaddress": USDT_ETH,
        "address": address, "page": 1, "offset": 50, "sort": "desc",
    }
    if ETHERSCAN_API_KEY:
        params["apikey"] = ETHERSCAN_API_KEY
    try:
        async with httpx.AsyncClient(timeout=15) as c:
            r = await c.get("https://api.etherscan.io/api", params=params)
        txs = r.json().get("result", [])
        if not isinstance(txs, list):
            return None
        h = match_erc20(txs, address, want_micro, int(since_ts - 60), _used_txs)
        if h:
            logger.info(f"ERC20 verified: {h}")
        return h
    except Exception as e:
        logger.exception(f"ERC20 verify error: {e}")
        return None

async def verify_solana(address: str, want_micro: int, since_ts: float):
    if not address:
        return None
    USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    RPC = "https://api.mainnet-beta.solana.com"
    try:
        async with httpx.AsyncClient(timeout=20) as c:
            r = await c.post(RPC, json={"jsonrpc": "2.0", "id": 1, "method": "getTokenAccountsByOwner",
                "params": [address, {"mint": USDC_MINT}, {"encoding": "jsonParsed"}]})
            accounts = r.json().get("result", {}).get("value", [])
            if not accounts:
                return None
            r2 = await c.post(RPC, json={"jsonrpc": "2.0", "id": 1, "method": "getSignaturesForAddress",
                "params": [accounts[0]["pubkey"], {"limit": 20}]})
            for sig in r2.json().get("result", []):
                if sig["signature"] in _used_txs:
                    continue
                r3 = await c.post(RPC, json={"jsonrpc": "2.0", "id": 1, "method": "getTransaction",
                    "params": [sig["signature"], {"encoding": "jsonParsed", "maxSupportedTransactionVersion": 0}]})
                if match_solana(r3.json().get("result"), address, USDC_MINT, want_micro, int(since_ts - 60)):
                    logger.info(f"Solana USDC verified: {sig['signature']}")
                    return sig["signature"]
    except Exception as e:
        logger.exception(f"Solana verify error: {e}")
    return None

# ─── API Routes ───────────────────────────────────────────────────────────────

@app.get("/health")
async def health():
    return {
        "status": "ok",
        "version": "1.0.0",
        "payment_provider": "nexapay",
        "wallets_configured": {
            "trc20":  bool(NEXAPAY_USDT_TRC20_ADDRESS),
            "erc20":  bool(NEXAPAY_USDT_ERC20_ADDRESS),
            "solana": bool(NEXAPAY_USDC_SOL_ADDRESS),
        },
    }

@app.get("/payment-config")
async def payment_config():
    """Frontend calls this to know which networks/wallets are active."""
    networks = [
        {**{"id": k}, **{kk: v for kk, v in cfg.items()}}
        for k, cfg in NETWORK_CONFIG.items()
        if get_wallet_address(k)
    ]
    return {
        "networks":     networks,
        "price_usd":    PRO_PRICE_USD,
        "price_usdt":   PRO_PRICE_USDT,
        "nexapay_link": NEXAPAY_PAYMENT_LINK or None,
        "ttl_hours":    PRO_TOKEN_TTL_HOURS,
    }

@app.post("/analyze")
@limiter.limit("20/minute")
async def analyze(request: Request, body: AnalyzeRequest):
    url = body.url.strip()
    if not validate_url(url):
        raise HTTPException(status_code=400, detail="Unsupported platform.")
    logger.info(f"Analyzing: {url[:80]}")
    formats = await fetch_formats(url)
    if not formats:
        raise HTTPException(status_code=404, detail="No downloadable formats found.")
    return {"success": True, "formats": formats, "pro_price_usd": PRO_PRICE_USD}

@app.post("/download")
@limiter.limit("10/minute")
async def download(request: Request, body: DownloadRequest):
    url = body.url.strip()
    if not validate_url(url):
        raise HTTPException(status_code=400, detail="Unsupported platform.")
    formats = await fetch_formats(url)
    fmt = next((f for f in formats if f["format_id"] == body.format_id), None)
    if not fmt:
        raise HTTPException(status_code=404, detail="Format not found. Re-analyze the URL.")
    if fmt["is_pro"]:
        if not body.token:
            raise HTTPException(status_code=403, detail="Pro access required for 1080p+ downloads.")
        if not verify_pro_token(body.token):
            raise HTTPException(status_code=403, detail="Invalid or expired Pro token.")
    resolution = fmt.get("label", f"{fmt['height']}p")
    filename   = f"video_{resolution}_{int(time.time())}.mp4"
    logger.info(f"Download: format={body.format_id}, res={resolution}, pro={fmt['is_pro']}")
    gen = stream_video_direct(url, body.format_id) if fmt["has_audio"] else stream_video(url, body.format_id)
    return StreamingResponse(gen, media_type="video/mp4", headers={
        "Content-Disposition": f'attachment; filename="{filename}"',
        "X-Resolution": resolution,
        "Cache-Control": "no-store",
    })

@app.post("/pay")
@limiter.limit("5/minute")
async def create_payment(request: Request, body: PaymentRequest):
    """Create a payment order — returns wallet address to send stablecoin to."""
    network = body.network
    if network not in NETWORK_CONFIG:
        raise HTTPException(status_code=400, detail=f"Unsupported network: {network}")
    wallet = get_wallet_address(network)
    if not wallet:
        raise HTTPException(status_code=503,
            detail=f"Network '{network}' not configured. Choose another network.")

    order_id = str(uuid.uuid4())[:12].upper()
    cfg = NETWORK_CONFIG[network]

    # Every order gets its own amount (price + 0.0001..0.0900) so a transfer on the chain
    # can be matched to exactly one order. Without this, one payment would unlock any order.
    taken = {p["amount_micro"] for p in _pending_payments.values() if p["network"] == network}
    micro = None
    for _ in range(60):
        candidate = amount_micro(PRO_PRICE_USDT) + 100 * (1 + secrets.randbelow(900))
        if candidate not in taken:
            micro = candidate
            break
    if micro is None:
        raise HTTPException(status_code=503, detail="Too many open orders. Try again in a few minutes.")
    pay_amount = micro / 1_000_000

    _pending_payments[order_id] = {
        "network":      network,
        "address":      wallet,
        "amount":       pay_amount,
        "amount_micro": micro,
        "currency":     cfg["currency"],
        "created_at":   time.time(),
        "expires_at":   time.time() + 7200,
    }
    logger.info(f"Payment order created: id={order_id}, network={network}")
    return {
        "success":            True,
        "order_id":           order_id,
        "network":            network,
        "chain":              cfg["chain"],
        "currency":           cfg["currency"],
        "label":              cfg["label"],
        "pay_address":        wallet,
        "pay_amount":         pay_amount,
        "pay_amount_text":    f"{pay_amount:.4f}",
        "expires_at":         int(time.time() + 7200),
        "pro_duration_hours": PRO_TOKEN_TTL_HOURS,
        "memo":               f"VidPull-{order_id}",
    }

@app.post("/verify-payment")
@limiter.limit("20/minute")
async def verify_payment(request: Request, body: VerifyPaymentRequest):
    """Trustless on-chain payment verification. No NexaPay API key needed."""
    order_id = body.order_id.upper().strip()

    if order_id in _confirmed_payments:
        paid_at = mark_confirmed(order_id)
        remaining = paid_at + PRO_TOKEN_TTL_HOURS * 3600 - time.time()
        if remaining <= 0:
            raise HTTPException(status_code=410, detail="This payment's Pro access has expired. Please buy a new pass.")
        return {
            "success": True, "status": "paid",
            "token": create_pro_token(order_id, paid_at),
            "expires_in_hours": round(remaining / 3600, 2),
            "message": "Pro access is active.",
        }

    pending = _pending_payments.get(order_id)
    if not pending:
        raise HTTPException(status_code=404, detail="Order not found. Please create a new payment.")
    if time.time() > pending["expires_at"]:
        _pending_payments.pop(order_id, None)
        raise HTTPException(status_code=410, detail="Payment window expired. Please start a new payment.")

    network = pending["network"]
    args = (pending["address"], pending["amount_micro"], pending["created_at"])
    tx_id = None
    if network == "trc20":
        tx_id = await verify_trc20(*args)
    elif network == "erc20":
        tx_id = await verify_erc20(*args)
    elif network == "solana":
        tx_id = await verify_solana(*args)

    if tx_id and tx_id not in _used_txs:
        _used_txs.add(tx_id)
        paid_at = mark_confirmed(order_id)
        _pending_payments.pop(order_id, None)
        logger.info(f"Payment confirmed: order={order_id}")
        return {
            "success": True, "status": "paid",
            "token": create_pro_token(order_id, paid_at),
            "expires_in_hours": PRO_TOKEN_TTL_HOURS,
            "message": f"✅ Payment confirmed! Pro access for {PRO_TOKEN_TTL_HOURS}h.",
        }

    return {
        "success": True, "status": "pending",
        "message": "Payment not yet detected. Wait 1–3 min and check again.",
        "expires_at": int(pending["expires_at"]),
    }

class CheckTokenRequest(BaseModel):
    token: str

@app.post("/check-token")
@limiter.limit("60/minute")
async def check_token(request: Request, body: CheckTokenRequest):
    """Desktop app calls this before every Pro download. Always answers 200."""
    try:
        payload = jwt.decode(body.token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
    except jwt.ExpiredSignatureError:
        return {"valid": False, "reason": "expired"}
    except jwt.InvalidTokenError:
        return {"valid": False, "reason": "invalid"}
    if payload.get("tier") != "pro":
        return {"valid": False, "reason": "invalid"}
    return {"valid": True, "expires_at": payload.get("exp")}

@app.post("/nexapay-webhook")
async def nexapay_webhook(request: Request):
    """
    Webhook for NexaPay hosted payment link notifications.
    Set this URL in your NexaPay merchant dashboard.
    Expected payload: { "event": "payment.completed", "order_id": "...", "status": "completed" }
    """
    body_bytes = await request.body()

    # Without a secret there is no way to know the call really came from NexaPay,
    # so the webhook stays switched off instead of trusting anyone who posts to it.
    if not NEXAPAY_WEBHOOK_SECRET:
        raise HTTPException(status_code=503, detail="Webhook disabled: NEXAPAY_WEBHOOK_SECRET is not set.")

    sig = request.headers.get("x-nexapay-signature", "")
    expected = hmac_lib.new(NEXAPAY_WEBHOOK_SECRET.encode(), body_bytes, "sha256").hexdigest()
    if not hmac_lib.compare_digest(expected, sig):
        logger.warning("NexaPay webhook signature mismatch — rejected")
        raise HTTPException(status_code=400, detail="Invalid signature")

    try:
        data = json.loads(body_bytes)
    except json.JSONDecodeError:
        raise HTTPException(status_code=400, detail="Invalid JSON")

    status = data.get("status", "")
    event  = data.get("event", "")
    ref    = (data.get("order_id") or data.get("reference", "")).upper()

    logger.info(f"NexaPay webhook: event={event}, status={status}, ref={ref}")

    if ref and (status in ("completed", "confirmed") or event == "payment.completed"):
        mark_confirmed(ref)
        logger.info(f"Webhook confirmed payment: order={ref}")

    return JSONResponse({"ok": True})
