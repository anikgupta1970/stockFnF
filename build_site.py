#!/usr/bin/env python3
"""
Build the static, read-only dashboard for GitHub Pages (stocks.kalysta.in).

Does one scheduler cycle of dashboard_server.py (general + intraday runs,
price updates), then writes the same JSON the local server's API returns:

  <out>/index.html                 dashboard.html (switches to static mode off localhost)
  <out>/api/status-general.json    == /api/status?mode=general
  <out>/api/status-intraday.json   == /api/status?mode=intraday
  <out>/api/backtest.json          == /api/backtest
  <out>/api/market-7d.json         NIFTY/Bank NIFTY + NIFTY 50 movers, last 7 sessions
  <out>/data/dashboard_data.json   full history, read back on the next run

Usage:
  python3 build_site.py --out site            # run analysis, then build
  python3 build_site.py --out site --no-run   # rebuild from existing data only
"""

import argparse
import json
import shutil
from datetime import datetime
from pathlib import Path

import dashboard_server as ds

ROOT = Path(__file__).parent


def write_json(path: Path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w") as f:
        json.dump(obj, f, default=str, separators=(",", ":"))


def market_summary(days: int = 7) -> dict:
    """NIFTY / Bank NIFTY closes plus NIFTY 50 gainers, losers and sectors over the last `days` sessions."""
    import yfinance as yf
    from config import NIFTY_50_TICKERS, SECTOR_MAP

    def closes(tickers):
        df = yf.download(tickers, period="1mo", interval="1d", progress=False,
                         auto_adjust=True, threads=True)["Close"]
        return df.dropna(how="all").tail(days + 1)

    out = {"as_of": datetime.now().isoformat(), "days": days, "indices": []}
    idx = closes(["^NSEI", "^NSEBANK"])
    for sym, name in (("^NSEI", "NIFTY 50"), ("^NSEBANK", "Bank NIFTY")):
        s = idx[sym].dropna()
        if len(s) < 2:
            continue
        rows = [{"date": d.strftime("%Y-%m-%d"), "close": round(float(c), 2),
                 "chg_pct": round(float(c / p - 1) * 100, 2)}
                for d, c, p in zip(s.index[1:], s.values[1:], s.values[:-1])]
        out["indices"].append({"name": name, "rows": rows,
                               "chg_pct": round(float(s.iloc[-1] / s.iloc[0] - 1) * 100, 2)})

    stk = closes(list(NIFTY_50_TICKERS))
    moves = []
    for t in stk.columns:
        s = stk[t].dropna()
        if len(s) >= 2:
            moves.append({"ticker": t.replace(".NS", ""), "sector": SECTOR_MAP.get(t, "Other"),
                          "close": round(float(s.iloc[-1]), 2),
                          "chg_pct": round(float(s.iloc[-1] / s.iloc[0] - 1) * 100, 2)})
    moves.sort(key=lambda m: m["chg_pct"], reverse=True)
    out["gainers"] = moves[:5]
    out["losers"] = moves[-5:][::-1]

    buckets = {}
    for m in moves:
        buckets.setdefault(m["sector"], []).append(m["chg_pct"])
    out["sectors"] = sorted(
        ({"sector": k, "chg_pct": round(sum(v) / len(v), 2), "count": len(v)} for k, v in buckets.items()),
        key=lambda x: x["chg_pct"], reverse=True)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="site")
    ap.add_argument("--no-run", action="store_true", help="skip the analysis runs")
    args = ap.parse_args()
    out = Path(args.out)

    # History carried between runs lives in the published site itself.
    hist = out / "data" / "dashboard_data.json"
    if hist.exists():
        shutil.copy(hist, ds.DATA_FILE)

    data = ds.load_data()
    if not args.no_run:
        for mode in ("general", "intraday"):
            try:
                data = ds.process_run(data, mode)
            except Exception as e:  # keep publishing the other mode / old data
                print(f"  {mode} run failed: {e}")
        data["last_updated"] = datetime.now().isoformat()
    ds.save_data(data)

    for mode in ("general", "intraday"):
        stats = ds.compute_stats(data.get(mode, {"runs": [], "predictions": {}}))
        stats["last_updated"] = data.get("last_updated")
        stats["mode"] = mode
        write_json(out / "api" / f"status-{mode}.json", stats)

    try:
        write_json(out / "api" / "backtest.json", ds.run_backtest(data))
    except Exception as e:
        print(f"  backtest failed: {e}")

    try:
        write_json(out / "api" / "market-7d.json", market_summary())
    except Exception as e:
        print(f"  market summary failed: {e}")

    write_json(hist, data)
    shutil.copy(ROOT / "dashboard.html", out / "index.html")
    (out / "CNAME").write_text("stocks.kalysta.in\n")
    (out / ".nojekyll").touch()

    counts = {m: len(data.get(m, {}).get("runs", [])[-1:][0]["stocks"]) if data.get(m, {}).get("runs") else 0
              for m in ("general", "intraday")}
    print(f"Built {out}/ — latest picks: {counts}")


if __name__ == "__main__":
    main()
