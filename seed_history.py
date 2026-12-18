#!/usr/bin/env python3
"""
Seed historical predictions into dashboard_data.json.

Runs the full analysis pipeline on the last N trading days and stores
picks as if they were recorded on each of those days. After seeding,
open the dashboard → Backtest tab to see evaluated outcomes.

Usage:
  python3 seed_history.py              # last 20 days, NIFTY 50, top 15
  python3 seed_history.py --days 30    # last 30 days
  python3 seed_history.py --mode general
  python3 seed_history.py --mode intraday
"""

import argparse
import datetime
import json
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

DATA_FILE = Path("dashboard_data.json")


# ── Helpers ───────────────────────────────────────────────────────────────────

def trading_days_back(n: int) -> list[str]:
    """Return the last n weekdays (Mon–Fri) as ISO date strings, most-recent last."""
    dates, d = [], datetime.date.today() - datetime.timedelta(days=1)
    while len(dates) < n:
        if d.weekday() < 5:
            dates.append(d.isoformat())
        d -= datetime.timedelta(days=1)
    return list(reversed(dates))   # chronological order


def load_data() -> dict:
    if DATA_FILE.exists():
        with open(DATA_FILE) as f:
            return json.load(f)
    return {
        "general":  {"runs": [], "predictions": {}},
        "intraday": {"runs": [], "predictions": {}},
    }


def save_data(data: dict) -> None:
    with open(DATA_FILE, "w") as f:
        json.dump(data, f, indent=2, default=str)


# ── Core pipeline for one historical date ────────────────────────────────────

def analyse_date(date_str: str, mode: str, index: str, top: int) -> list[dict]:
    """
    Run the full analysis pipeline as of `date_str` and return top picks.
    Returns a list of dicts with ticker, score, entry, stop, target, etc.
    """
    import datetime as _dt
    import numpy as np

    from config import (NIFTY_50_TICKERS, SECTOR_MAP,
                        DEFAULT_PERIOD, DEFAULT_INTERVAL, SCORE_WEIGHTS,
                        SWING_PERIOD, SWING_INTERVAL, SWING_MIN_ROWS)
    from data_fetcher import fetch_ticker_data
    from indicators import (add_all_indicators, add_all_indicators_swing,
                            add_regime_columns)
    from scorer import score_stock, score_stock_swing, rank_stocks

    target_date = _dt.date.fromisoformat(date_str)
    is_swing    = (mode == "intraday")
    tickers     = NIFTY_50_TICKERS.copy() if index == "nifty50" else []
    if not tickers:
        return []

    period   = SWING_PERIOD   if is_swing else DEFAULT_PERIOD
    interval = SWING_INTERVAL if is_swing else DEFAULT_INTERVAL
    min_rows = SWING_MIN_ROWS if is_swing else 60

    # Extend period to cover the target date PLUS enough bars for indicators.
    # After truncating to target_date, we lose `days_back` worth of bars, so
    # we must fetch at least (days_back + min_rows) trading days of history.
    # Use 1.5× min_rows as a calendar-day buffer (accounts for weekends/holidays).
    days_back  = (_dt.date.today() - target_date).days
    needed     = days_back + int(min_rows * 1.5)
    _periods   = [("3mo", 95), ("6mo", 185), ("1y", 370), ("2y", 740)]
    period     = next((p for p, d in _periods if d >= needed), "2y")

    # yfinance limits for sub-daily data
    max_days = 60 if interval in ("5m", "15m", "30m") else 730
    if days_back > max_days:
        return []   # too far back for this interval

    # Fetch
    raw_data: dict = {}
    def _fetch(t):
        return t, fetch_ticker_data(t, period, interval, use_cache=True)

    with ThreadPoolExecutor(max_workers=10) as ex:
        for fut in as_completed({ex.submit(_fetch, t): t for t in tickers}):
            ticker, df = fut.result()
            if not df.empty and len(df) >= min_rows:
                raw_data[ticker] = df

    # Truncate to target date (no look-ahead)
    import pandas as pd
    pruned: dict = {}
    for ticker, df in raw_data.items():
        df_cut = df[df.index.normalize().date <= target_date]
        if len(df_cut) >= min_rows:
            pruned[ticker] = df_cut
    if not pruned:
        return []

    # Indicators
    enriched: dict = {}
    for ticker, df in pruned.items():
        try:
            if is_swing:
                df_ind = add_all_indicators_swing(df)
            else:
                df_ind = add_all_indicators(df)
                df_ind = add_regime_columns(df_ind)
            enriched[ticker] = df_ind
        except Exception:
            pass

    # Score
    scored: dict = {}
    for ticker, df in enriched.items():
        try:
            if is_swing:
                scored[ticker] = score_stock_swing(df)
            else:
                scored[ticker] = score_stock(df, weights=SCORE_WEIGHTS, use_regime=True)
        except Exception:
            pass

    from config import ENTRY_MIN_SCORE
    ranked = rank_stocks(scored)

    picks = []
    for r in ranked[:top]:
        if r["score"] < ENTRY_MIN_SCORE:   # enforce minimum quality threshold
            break                          # ranked desc — no point checking further
        entry  = r.get("entry", 0)
        stop   = r.get("stop",  0)
        target = r.get("target", 0)
        if not (entry > 0 and stop > 0 and target > entry):
            continue
        rr = round((target - entry) / (entry - stop), 2) if (entry - stop) > 0 else 0
        if rr < 1.0:          # skip poor R:R setups
            continue
        signal = ("STRONG BUY" if r["score"] >= 70
                  else "BUY"   if r["score"] >= 55
                  else "WATCH")
        picks.append({
            "ticker": r["ticker"].replace(".NS", ""),
            "sector": SECTOR_MAP.get(r["ticker"], "-"),
            "score":  r["score"],
            "signal": signal,
            "entry":  entry,
            "stop":   stop,
            "target": target,
            "rr":     rr,
            "mode":   mode,
        })
    return picks


# ── Seeder ────────────────────────────────────────────────────────────────────

def seed(days: int, index: str, top: int, modes: list[str]) -> None:
    dates = trading_days_back(days)
    data  = load_data()
    total_added = 0

    for date_str in dates:
        print(f"\n[{date_str}]", flush=True)
        for mode in modes:
            picks = analyse_date(date_str, mode, index, top)
            if not picks:
                print(f"  {mode}: no picks (insufficient data or too far back)")
                continue

            md    = data.setdefault(mode, {"runs": [], "predictions": {}})
            preds = md.setdefault("predictions", {})
            recorded_at = f"{date_str}T09:15:00"
            added = 0

            for s in picks:
                ticker    = s["ticker"]
                existing  = preds.get(ticker, [])
                duplicate = any(p.get("recorded_at", "")[:10] == date_str for p in existing)
                if duplicate:
                    continue
                preds.setdefault(ticker, []).append({
                    "recorded_at":       recorded_at,
                    "mode":              mode,
                    "score":             s["score"],
                    "signal":            s["signal"],
                    "entry":             s["entry"],
                    "stop":              s["stop"],
                    "target":            s["target"],
                    "rr":                s["rr"],
                    "sector":            s["sector"],
                    "outcome":           "OPEN",
                    "current_price":     None,
                    "pct_change":        None,
                })
                added += 1

            total_added += added
            print(f"  {mode}: {len(picks)} picks parsed · {added} stored")

        save_data(data)   # persist after each date so a crash doesn't lose work

    print(f"\n✓ Seeded {total_added} historical predictions across {len(dates)} days.")
    print("Next step: open dashboard → Backtest tab (or restart dashboard_server.py).")
    print("The backtest tab will fetch OHLCV and evaluate all outcomes bar-by-bar.")


# ── CLI ───────────────────────────────────────────────────────────────────────

def main():
    p = argparse.ArgumentParser(
        description="Seed dashboard_data.json with historical predictions.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  python3 seed_history.py                     # last 20 trading days, both modes
  python3 seed_history.py --days 30           # last 30 trading days
  python3 seed_history.py --mode general      # general mode only
  python3 seed_history.py --mode intraday     # intraday mode only
        """,
    )
    p.add_argument("--days",  type=int, default=20,
                   help="Number of trading days to seed (default: 20)")
    p.add_argument("--index", default="nifty50", choices=["nifty50"],
                   help="Stock universe (default: nifty50)")
    p.add_argument("--top",   type=int, default=15,
                   help="Top N picks per day per mode (default: 15)")
    p.add_argument("--mode",  default="both", choices=["general", "intraday", "both"],
                   help="Which mode to seed (default: both)")
    args = p.parse_args()

    modes = ["general", "intraday"] if args.mode == "both" else [args.mode]
    print(f"Seeding {args.days} trading days · {args.index} · top {args.top} · modes: {modes}")
    seed(args.days, args.index, args.top, modes)


if __name__ == "__main__":
    main()
