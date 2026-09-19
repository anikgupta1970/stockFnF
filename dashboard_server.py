#!/usr/bin/env python3
"""
Stock Analysis Dashboard Server — General + Intraday modes
Runs analysis every 5 minutes and serves results via local HTTP API.

Usage: python3 dashboard_server.py
Then open dashboard.html in your browser.
"""

import json
import re
import subprocess
import sys
import threading
import time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

INTERVAL_MINUTES = 15
DATA_FILE = Path("dashboard_data.json")
PORT = 8765

_PY = sys.executable  # use the same interpreter that's running this server

COMMANDS = {
    "general": [
        _PY, "main.py", "general",
        "--index", "nifty50", "--top", "20", "--no-cache",
        "--no-market-filter", "--news"
    ],
    "intraday": [
        _PY, "main.py", "intraday",
        "--index", "nifty50", "--top", "20", "--no-cache",
        "--no-market-filter", "--news"
    ],
}

# ── Data store ────────────────────────────────────────────────────────────────

def load_data():
    if DATA_FILE.exists():
        with open(DATA_FILE) as f:
            return json.load(f)
    return {
        "general":  {"runs": [], "predictions": {}},
        "intraday": {"runs": [], "predictions": {}},
        "last_updated": None,
    }

def save_data(data):
    with open(DATA_FILE, "w") as f:
        json.dump(data, f, indent=2, default=str)

# ── Parser ────────────────────────────────────────────────────────────────────

ANSI_ESCAPE = re.compile(r'\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])')

def strip_ansi(text):
    return ANSI_ESCAPE.sub('', text)

def safe_float(s):
    try:
        s = str(s).strip().replace(',', '').replace('\u20b9', '')
        return float(s) if s else None
    except (ValueError, AttributeError):
        return None

def parse_output(raw_output, mode="general"):
    text = strip_ansi(raw_output)
    stocks = []

    try:
        with open(f"last_output_{mode}.txt", "w") as f:
            f.write(text)
    except Exception:
        pass

    lines = text.split('\n')

    # Strategy 1: match ₹-prefixed price columns — works with actual rich table output
    # Format: rank  TICKER  Sector  █████░░░░░ 58  ₹daylow  ₹entry  ₹stop  ₹target  RR
    ticker_re = re.compile(
        r'^\s*(\d{1,3})\s+'
        r'([A-Z][A-Z0-9&\-]{1,14})\s+'
        r'(.+?)\s+'
        r'[\u2588\u2591\u2593\u2592]{5,}\s+'
        r'(\d{2,3})\s+'
        r'\u20b9([\d,]+\.?\d*)\s+'
        r'\u20b9([\d,]+\.?\d*)\s+'
        r'\u20b9([\d,]+\.?\d*)\s+'
        r'\u20b9([\d,]+\.?\d*)',
        re.MULTILINE
    )

    for m in ticker_re.finditer(text):
        try:
            ticker = m.group(2).strip().replace('.NS', '')
            sector = m.group(3).strip()
            score  = safe_float(m.group(4))
            entry  = safe_float(m.group(6))
            stop   = safe_float(m.group(7))
            target = safe_float(m.group(8))

            if any(v is None for v in [score, entry, stop, target]):
                continue
            if not (0 < stop < entry < target):
                continue

            signal = "STRONG BUY" if score >= 70 else "BUY" if score >= 55 else "WATCH"
            rr = round((target - entry) / (entry - stop), 2) if (entry - stop) > 0 else 0

            stocks.append({
                "rank": int(m.group(1)),
                "ticker": ticker,
                "sector": sector or "-",
                "score": score,
                "signal": signal,
                "entry": entry,
                "stop": stop,
                "target": target,
                "rr": rr,
                "mode": mode,
            })
        except Exception:
            continue

    # Strategy 2: line-by-line fallback
    if not stocks:
        SKIP = {'Banking','IT','Pharma','FMCG','Auto','Energy','Metal','Realty',
                'Infra','Telecom','Finance','Insurance','Bull','Bear','Gold','Death',
                'Above','Below','Strong','Weak','None','True','False'}
        for line in lines:
            line = line.strip()
            if len(line) < 20:
                continue
            if not re.search(r'\b\d{3,5}\.\d\b', line):
                continue

            ticker_found = None
            for tok in line.split():
                clean = tok.replace('.NS', '')
                if re.match(r'^[A-Z][A-Z0-9&\-]{2,14}$', clean) and clean not in SKIP:
                    ticker_found = clean
                    break
            if not ticker_found:
                continue

            nums = []
            for n in re.findall(r'[\d,]*\.?\d+', line):
                v = safe_float(n)
                if v is not None and v > 50:
                    nums.append(v)
            if len(nums) < 3:
                continue

            entry, stop, target = nums[-3], nums[-2], nums[-1]
            if not (0 < stop < entry < target):
                continue

            stocks.append({
                "rank": len(stocks) + 1,
                "ticker": ticker_found,
                "sector": "-",
                "score": 60.0,
                "signal": "BUY",
                "entry": entry,
                "stop": stop,
                "target": target,
                "rr": round((target - entry) / (entry - stop), 2),
                "mode": mode,
            })

    # Deduplicate
    seen = {}
    for s in stocks:
        t = s["ticker"]
        if t not in seen or s["score"] > seen[t]["score"]:
            seen[t] = s
    return sorted(seen.values(), key=lambda x: x["rank"])

# ── Price / accuracy ──────────────────────────────────────────────────────────

def fetch_current_price(ticker):
    try:
        import yfinance as yf
        hist = yf.Ticker(f"{ticker}.NS").history(period="1d", interval="1m")
        if not hist.empty:
            return float(hist['Close'].iloc[-1])
    except Exception:
        pass
    return None

def evaluate_prediction(pred):
    price = pred.get("current_price")
    if not price:
        return "OPEN", None
    entry, stop, target = pred["entry"], pred["stop"], pred["target"]
    pct = round(((price - entry) / entry) * 100, 2)
    if price >= target:
        return "TARGET_HIT", pct
    elif price <= stop:
        return "STOP_HIT", pct
    return "OPEN", pct

def update_prices(mode_data):
    """
    For each open prediction fetch OHLCV from its recorded date and walk
    bar-by-bar to find the first day stop or target was touched.
    This is more accurate than a spot-price check because it catches outcomes
    that already happened but then reversed.
    """
    from concurrent.futures import ThreadPoolExecutor, as_completed as _as_completed

    open_preds = []   # (ticker, pred_dict)
    for ticker, pred_list in mode_data.get("predictions", {}).items():
        for pred in pred_list:
            if pred.get("outcome") not in ("TARGET_HIT", "STOP_HIT"):
                open_preds.append((ticker, pred))

    if not open_preds:
        print("  Price updates: 0 (none open)")
        return mode_data

    def _eval(item):
        ticker, pred = item
        since = pred.get("recorded_at", "")[:10]
        if not since:
            return
        bars = fetch_ohlcv_since(ticker, since)
        if not bars:
            # Fall back to spot price only if OHLCV fetch failed
            price = fetch_current_price(ticker)
            if price:
                pred["current_price"] = price
                pred["last_price_update"] = datetime.now().isoformat()
                pred["outcome"], pred["pct_change"] = evaluate_prediction(pred)
            return
        outcome, days, exit_price, exit_date = bar_by_bar_outcome(
            pred["entry"], pred["stop"], pred["target"], bars
        )
        pred["outcome"]            = outcome
        pred["exit_date"]          = exit_date
        pred["days_held"]          = days
        pred["current_price"]      = exit_price
        pred["last_price_update"]  = datetime.now().isoformat()
        if exit_price and pred.get("entry"):
            pred["pct_change"] = round((exit_price - pred["entry"]) / pred["entry"] * 100, 2)

    updated = 0
    with ThreadPoolExecutor(max_workers=10) as ex:
        futures = {ex.submit(_eval, item): item for item in open_preds}
        for fut in _as_completed(futures):
            fut.result()
            updated += 1

    print(f"  Price updates (bar-by-bar): {updated}")
    return mode_data

# ── Bar-by-bar backtest ───────────────────────────────────────────────────────

def fetch_ohlcv_since(ticker, since_date):
    """Fetch daily OHLCV from since_date onwards for a ticker."""
    try:
        import yfinance as yf
        t = yf.Ticker(f"{ticker}.NS")
        df = t.history(start=since_date, interval="1d", auto_adjust=True)
        if df is None or df.empty:
            return []
        df.columns = [c.strip().title() for c in df.columns]
        rows = []
        for idx, row in df.iterrows():
            rows.append({
                "date": str(idx)[:10],
                "high": float(row.get("High", 0)),
                "low":  float(row.get("Low", 0)),
                "close": float(row.get("Close", 0)),
            })
        return rows
    except Exception:
        return []


def bar_by_bar_outcome(entry, stop, target, bars):
    """
    Walk bars forward. Returns (outcome, days_held, exit_price, exit_date).
    Stop takes priority if both touched in same bar (conservative).
    """
    for i, bar in enumerate(bars):
        if bar["low"] <= stop:
            return "STOP_HIT", i + 1, round(bar["close"], 2), bar["date"]
        if bar["high"] >= target:
            return "TARGET_HIT", i + 1, round(bar["close"], 2), bar["date"]
    last = bars[-1] if bars else {}
    return "OPEN", len(bars), round(last.get("close", entry), 2), last.get("date", "")


def run_backtest(data):
    """
    For every prediction in data (both modes), fetch OHLCV and determine
    bar-by-bar outcome. Returns a summary dict.
    """
    from concurrent.futures import ThreadPoolExecutor, as_completed

    all_preds = []
    for mode in ("general", "intraday"):
        md = data.get(mode, {})
        for ticker, pred_list in md.get("predictions", {}).items():
            for pred in pred_list:
                all_preds.append(dict(pred, ticker=ticker, mode=mode))

    if not all_preds:
        return {"records": [], "summary": {}}

    # Fetch OHLCV per (ticker, since_date) — deduplicate fetches
    fetch_keys = {}
    for p in all_preds:
        since = p.get("recorded_at", "")[:10]
        key = (p["ticker"], since)
        fetch_keys[key] = None

    def _fetch(key):
        ticker, since = key
        return key, fetch_ohlcv_since(ticker, since)

    print(f"  Backtest: fetching {len(fetch_keys)} OHLCV series...")
    with ThreadPoolExecutor(max_workers=10) as ex:
        futures = {ex.submit(_fetch, k): k for k in fetch_keys}
        for fut in as_completed(futures):
            key, bars = fut.result()
            fetch_keys[key] = bars or []

    # Evaluate each prediction
    records = []
    hits = stops = open_count = 0
    days_to_hit = []
    days_to_stop = []
    sector_acc = {}
    score_bands = {"high": {"hits": 0, "stops": 0, "open": 0},
                   "medium": {"hits": 0, "stops": 0, "open": 0}}

    for p in all_preds:
        since = p.get("recorded_at", "")[:10]
        bars = fetch_keys.get((p["ticker"], since), [])
        entry  = p.get("entry", 0)
        stop   = p.get("stop", 0)
        target = p.get("target", 0)

        if not bars or not entry or not stop or not target:
            outcome, days, exit_price, exit_date = "OPEN", 0, entry, ""
        else:
            outcome, days, exit_price, exit_date = bar_by_bar_outcome(entry, stop, target, bars)

        band = "high" if p.get("score", 0) >= 70 else "medium"
        sector = p.get("sector", "-")

        if outcome == "TARGET_HIT":
            hits += 1
            days_to_hit.append(days)
            score_bands[band]["hits"] += 1
            sector_acc.setdefault(sector, {"hits": 0, "stops": 0, "open": 0})["hits"] += 1
        elif outcome == "STOP_HIT":
            stops += 1
            days_to_stop.append(days)
            score_bands[band]["stops"] += 1
            sector_acc.setdefault(sector, {"hits": 0, "stops": 0, "open": 0})["stops"] += 1
        else:
            open_count += 1
            score_bands[band]["open"] += 1
            sector_acc.setdefault(sector, {"hits": 0, "stops": 0, "open": 0})["open"] += 1

        sector_acc.setdefault(sector, {"hits": 0, "stops": 0, "open": 0})  # ensure key

        pct_change = round((exit_price - entry) / entry * 100, 2) if entry else None

        records.append({
            "ticker":      p["ticker"],
            "mode":        p.get("mode", "general"),
            "recorded_at": p.get("recorded_at", ""),
            "score":       p.get("score", 0),
            "signal":      p.get("signal", ""),
            "sector":      sector,
            "entry":       entry,
            "stop":        stop,
            "target":      target,
            "rr":          p.get("rr"),
            "outcome":     outcome,
            "exit_price":  exit_price,
            "exit_date":   exit_date,
            "days_held":   days,
            "pct_change":  pct_change,
        })

    settled = hits + stops
    summary = {
        "total":       len(records),
        "hits":        hits,
        "stops":       stops,
        "open":        open_count,
        "win_rate":    round(hits / settled * 100, 1) if settled else None,
        "avg_days_to_hit":  round(sum(days_to_hit)  / len(days_to_hit),  1) if days_to_hit  else None,
        "avg_days_to_stop": round(sum(days_to_stop) / len(days_to_stop), 1) if days_to_stop else None,
        "score_bands": score_bands,
        "sector_acc":  sector_acc,
    }

    records.sort(key=lambda r: r["recorded_at"], reverse=True)
    return {"records": records, "summary": summary}


# ── Runner ────────────────────────────────────────────────────────────────────

def run_analysis(mode):
    print(f"[{datetime.now().strftime('%H:%M:%S')}] Running {mode}...")
    try:
        result = subprocess.run(
            COMMANDS[mode], capture_output=True, text=True,
            timeout=300, cwd=Path(__file__).parent
        )
        raw = result.stdout + result.stderr
    except subprocess.TimeoutExpired:
        return None, "TIMEOUT"
    except Exception as e:
        return None, str(e)

    stocks = parse_output(raw, mode)
    print(f"  -> {len(stocks)} picks")
    return stocks, raw

def enrich_with_news(stocks, mode):
    """
    Read news sentiment from the sidecar JSON written by main.py --news
    and attach news_score / news_label to each stock dict.
    """
    if not stocks:
        return stocks
    sidecar = Path(f"news_run_{mode}.json")
    if not sidecar.exists():
        print(f"  No news sidecar found ({sidecar}) — news column will be empty")
        return stocks
    try:
        with open(sidecar) as f:
            news_map = json.load(f)
        attached = 0
        for s in stocks:
            nd = news_map.get(s["ticker"], {})
            if nd:
                s["news_score"] = nd.get("score")
                s["news_label"] = nd.get("label", "")
                s["news_pos"]   = nd.get("pos", 0)
                s["news_neg"]   = nd.get("neg", 0)
                s["news_total"] = nd.get("total", 0)
                attached += 1
        print(f"  News sentiment attached for {attached}/{len(stocks)} stocks")
    except Exception as e:
        print(f"  News sidecar read failed: {e}")
    return stocks


def process_run(data, mode):
    md = data.setdefault(mode, {"runs": [], "predictions": {}})
    stocks, raw = run_analysis(mode)

    if stocks:
        stocks = enrich_with_news(stocks, mode)

    md.setdefault("runs", []).append({
        "timestamp": datetime.now().isoformat(),
        "mode": mode,
        "raw_output": raw[-4000:],
        "stock_count": len(stocks) if stocks else 0,
        "stocks": stocks or [],
        "error": None if stocks else "No stocks parsed",
    })

    if stocks:
        now = datetime.now().isoformat()
        preds = md.setdefault("predictions", {})
        for s in stocks:
            preds.setdefault(s["ticker"], []).append({
                "recorded_at": now,
                "mode": mode,
                "score": s["score"],
                "signal": s["signal"],
                "entry": s["entry"],
                "stop": s["stop"],
                "target": s["target"],
                "rr": s["rr"],
                "sector": s["sector"],
                "news_score": s.get("news_score"),
                "news_label": s.get("news_label", ""),
                "news_pos":   s.get("news_pos", 0),
                "news_neg":   s.get("news_neg", 0),
                "news_total": s.get("news_total", 0),
                "outcome": "OPEN",
                "current_price": None,
                "pct_change": None,
            })

    md = update_prices(md)
    md["runs"] = md["runs"][-48:]
    data[mode] = md
    return data

# ── Scheduler ─────────────────────────────────────────────────────────────────

def scheduler_loop():
    time.sleep(2)
    while True:
        try:
            data = load_data()
            for mode in ["general", "intraday"]:
                data = process_run(data, mode)
            data["last_updated"] = datetime.now().isoformat()
            save_data(data)
            print(f"  Done. Next in {INTERVAL_MINUTES} min.")
        except Exception as e:
            print(f"  Scheduler error: {e}")
        time.sleep(INTERVAL_MINUTES * 60)

# ── Stats ─────────────────────────────────────────────────────────────────────

def compute_stats(mode_data):
    predictions = mode_data.get("predictions", {})
    hits = stops = open_count = total = 0
    sector_acc = {}
    score_acc = {"high": {"hits":0,"total":0}, "medium": {"hits":0,"total":0}}
    all_preds = []

    for ticker, pred_list in predictions.items():
        for pred in pred_list:
            p = dict(pred, ticker=ticker)
            all_preds.append(p)
            total += 1
            outcome = pred.get("outcome", "OPEN")
            sector  = pred.get("sector", "-")
            band    = "high" if pred.get("score", 0) >= 70 else "medium"

            if outcome == "TARGET_HIT":
                hits += 1
                sector_acc.setdefault(sector, {"hits":0,"total":0})["hits"] += 1
                score_acc[band]["hits"] += 1
            elif outcome == "STOP_HIT":
                stops += 1
            else:
                open_count += 1

            sector_acc.setdefault(sector, {"hits":0,"total":0})["total"] += 1
            score_acc[band]["total"] += 1

    runs = mode_data.get("runs", [])
    settled = hits + stops
    return {
        "total_runs": len(runs),
        "total_predictions": total,
        "hits": hits,
        "stops": stops,
        "open": open_count,
        "accuracy_pct": round(hits/settled*100,1) if settled > 0 else None,
        "latest_stocks": runs[-1]["stocks"] if runs else [],
        "recent_runs": runs[-5:],
        "sector_accuracy": sector_acc,
        "score_accuracy": score_acc,
        "all_predictions": sorted(all_preds, key=lambda x: x.get("recorded_at",""), reverse=True),
    }

# ── HTTP Server ───────────────────────────────────────────────────────────────

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args): pass

    def send_json(self, obj, status=200):
        body = json.dumps(obj, default=str).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        from urllib.parse import urlparse, parse_qs
        parsed = urlparse(self.path)
        path   = parsed.path
        mode   = parse_qs(parsed.query).get("mode", ["general"])[0]
        if mode not in ("general", "intraday"):
            mode = "general"

        if path == "/api/status":
            data = load_data()
            stats = compute_stats(data.get(mode, {"runs":[], "predictions":{}}))
            stats["last_updated"] = data.get("last_updated")
            stats["mode"] = mode
            self.send_json(stats)

        elif path == "/api/run-now":
            def _run():
                try:
                    d = load_data()
                    d = process_run(d, mode)
                    d["last_updated"] = datetime.now().isoformat()
                    save_data(d)
                except Exception as e:
                    print(f"  run-now error: {e}")
            threading.Thread(target=_run, daemon=True).start()
            self.send_json({"status": "started", "mode": mode})

        elif path == "/api/run-both":
            def _run():
                try:
                    d = load_data()
                    for m in ["general", "intraday"]:
                        d = process_run(d, m)
                    d["last_updated"] = datetime.now().isoformat()
                    save_data(d)
                except Exception as e:
                    print(f"  run-both error: {e}")
            threading.Thread(target=_run, daemon=True).start()
            self.send_json({"status": "running both"})

        elif path == "/api/debug":
            try:
                with open(f"last_output_{mode}.txt") as f:
                    content = f.read()
                self.send_json({"output": content, "mode": mode})
            except FileNotFoundError:
                self.send_json({"output": "No output yet.", "mode": mode})

        elif path == "/api/backtest":
            data = load_data()
            result = run_backtest(data)
            self.send_json(result)

        elif path == "/api/clear":
            save_data({"general":{"runs":[],"predictions":{}},"intraday":{"runs":[],"predictions":{}},"last_updated":None})
            self.send_json({"status": "cleared"})

        else:
            self.send_response(404)
            self.end_headers()

# ── Main ──────────────────────────────────────────────────────────────────────

def main():
    print("=" * 60)
    print("  StockFnF Dashboard Server")
    print(f"  API: http://localhost:{PORT}")
    print(f"  Running: general + intraday every {INTERVAL_MINUTES} min")
    print("  Open dashboard.html in your browser")
    print("=" * 60)
    threading.Thread(target=scheduler_loop, daemon=True).start()
    server = HTTPServer(("localhost", PORT), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServer stopped.")

if __name__ == "__main__":
    main()
