#!/usr/bin/env python3
"""
Cross-sectional validation for both general (daily) and intraday (1h) modes.

Results split by NIFTY regime (uptrend / downtrend) on each test date.

Usage:
  python3 validate_picks.py --start 2025-10-03 --end 2025-12-17 --every 3
  python3 validate_picks.py --start 2025-10-03 --end 2025-12-17 --every 3 --mode intraday
  python3 validate_picks.py --recent 15
"""

import argparse
import datetime
from concurrent.futures import ThreadPoolExecutor, as_completed

import numpy as np
import pandas as pd

from config import (NIFTY_50_TICKERS, SECTOR_MAP,
                    DEFAULT_PERIOD, DEFAULT_INTERVAL, SCORE_WEIGHTS,
                    SWING_INTERVAL, SWING_MIN_ROWS)
from data_fetcher import fetch_ticker_data
from indicators import (add_all_indicators, add_all_indicators_swing,
                        add_regime_columns, add_relative_strength)
from scorer import score_stock, score_stock_swing, rank_stocks


# ── Date helpers ──────────────────────────────────────────────────────────────

def trading_days_back(n: int) -> list:
    dates, d = [], datetime.date.today() - datetime.timedelta(days=1)
    while len(dates) < n:
        if d.weekday() < 5:
            dates.append(d)
        d -= datetime.timedelta(days=1)
    return list(reversed(dates))


def trading_days_in_range(start: datetime.date, end: datetime.date,
                           every: int = 3) -> list:
    dates, d, count = [], start, 0
    while d <= end:
        if d.weekday() < 5:
            if count % every == 0:
                dates.append(d)
            count += 1
        d += datetime.timedelta(days=1)
    return dates


# ── Data loading ──────────────────────────────────────────────────────────────

def load_all_data(tickers: list, score_interval: str,
                  daily_period: str = "2y") -> tuple:
    """
    Returns (score_data, daily_data, nifty_score_closes, nifty_daily_closes).
    score_data  : {ticker: df} at score_interval (1h or 1d)
    daily_data  : {ticker: df} at 1d for forward-return calculation
    """
    score_period = daily_period   # 2y covers all historical windows for 1h too
    all_tickers  = tickers + ["^NSEI"]

    score_data, daily_data = {}, {}

    def _fetch_score(t):
        return ("score", t, fetch_ticker_data(t, score_period, score_interval, use_cache=True))

    def _fetch_daily(t):
        return ("daily", t, fetch_ticker_data(t, daily_period, "1d", use_cache=True))

    tasks = {**{f"s_{t}": (t, "score") for t in all_tickers},
             **{f"d_{t}": (t, "daily") for t in all_tickers}}

    with ThreadPoolExecutor(max_workers=12) as ex:
        futures = {}
        for t in all_tickers:
            futures[ex.submit(_fetch_score, t)] = ("score", t)
            if score_interval != "1d":   # avoid double-fetching for general mode
                futures[ex.submit(_fetch_daily, t)] = ("daily", t)

        for fut, (kind, t) in futures.items():
            _, _, df = fut.result()
            if not df.empty:
                if kind == "score":
                    score_data[t] = df
                else:
                    daily_data[t] = df

    # In general mode 1d, score_data IS daily_data
    if score_interval == "1d":
        daily_data = score_data

    nifty_score = score_data.pop("^NSEI", None)
    nifty_daily = daily_data.pop("^NSEI", None)

    nifty_score_closes = nifty_score["Close"] if nifty_score is not None else None
    nifty_daily_closes = nifty_daily["Close"] if nifty_daily is not None else None

    print(f"Loaded {len(score_data)} tickers ({score_interval}). "
          f"NIFTY: {'OK' if nifty_score_closes is not None else 'MISSING'}")
    return score_data, daily_data, nifty_score_closes, nifty_daily_closes


# ── Regime detection ──────────────────────────────────────────────────────────

def nifty_regime_on_date(nifty_daily_closes, date: datetime.date) -> str:
    if nifty_daily_closes is None:
        return "unknown"
    cut = nifty_daily_closes[nifty_daily_closes.index.normalize().date <= date]
    if len(cut) < 50:
        return "unknown"
    ma50  = cut.rolling(50).mean().iloc[-1]
    close = cut.iloc[-1]
    return "uptrend" if close > ma50 else "downtrend"


# ── Per-date scoring ──────────────────────────────────────────────────────────

def picks_for_date(date: datetime.date, score_data: dict, daily_data: dict,
                   nifty_score_closes, nifty_daily_closes,
                   mode: str, min_rows: int, top_n: int) -> list:
    is_swing = (mode == "intraday")

    # Benchmark truncated to target date
    bench_score = None
    if nifty_score_closes is not None:
        b = nifty_score_closes[nifty_score_closes.index.normalize().date <= date]
        if len(b) >= 20:
            bench_score = b

    # Truncate and enrich
    enriched = {}
    for ticker, df in score_data.items():
        df_cut = df[df.index.normalize().date <= date]
        if len(df_cut) < min_rows:
            continue
        try:
            if is_swing:
                df_ind = add_all_indicators_swing(df_cut)
                if bench_score is not None:
                    df_ind = add_relative_strength(df_ind, bench_score)
            else:
                df_ind = add_all_indicators(df_cut, benchmark_closes=bench_score)
                df_ind = add_regime_columns(df_ind)
            enriched[ticker] = df_ind
        except Exception:
            pass

    # Score
    scored = {}
    for ticker, df in enriched.items():
        try:
            if is_swing:
                scored[ticker] = score_stock_swing(df)
            else:
                scored[ticker] = score_stock(df, weights=SCORE_WEIGHTS, use_regime=True)
        except Exception:
            pass

    ranked = rank_stocks(scored)

    # Sector momentum (general mode only — intraday is short-duration)
    if not is_swing and bench_score is not None and len(bench_score) >= 20:
        nifty_ret_20d = float(bench_score.pct_change(20).iloc[-1] * 100)
        buckets: dict = {}
        for ticker, df in enriched.items():
            if len(df) >= 20:
                ret = df["Close"].pct_change(20).iloc[-1] * 100
                if not pd.isna(ret):
                    s = SECTOR_MAP.get(ticker, "Other")
                    buckets.setdefault(s, []).append(float(ret))
        srs = {s: float(np.median(v)) - nifty_ret_20d for s, v in buckets.items()}
        for r in ranked:
            smom = srs.get(SECTOR_MAP.get(r["ticker"], "Other"), 0.0)
            if smom < -2.0:
                r["score"] = max(0.0, round(r["score"] - min(12.0, abs(smom) * 1.2), 1))
            elif smom > 2.0:
                r["score"] = min(100.0, round(r["score"] + min(5.0, smom * 0.5), 1))
        ranked.sort(key=lambda x: x["score"], reverse=True)

    return ranked[:top_n]


# ── Forward return (always from daily closes) ────────────────────────────────

def forward_return(ticker: str, entry_date: datetime.date,
                   daily_data: dict, horizon_days: int):
    df = daily_data.get(ticker)
    if df is None:
        return None
    future = df[df.index.normalize().date > entry_date]
    future = future[future.index.dayofweek < 5]
    if len(future) < horizon_days:
        return None
    mask = df.index.normalize().date == entry_date
    if mask.sum() == 0:
        # Use last available close on or before entry date
        before = df[df.index.normalize().date <= entry_date]
        if before.empty:
            return None
        entry_close = float(before["Close"].iloc[-1])
    else:
        entry_close = float(df[mask]["Close"].iloc[-1])
    exit_close = float(future["Close"].iloc[horizon_days - 1])
    return (exit_close - entry_close) / entry_close * 100


# ── Reporting ─────────────────────────────────────────────────────────────────

def report(label: str, rows: list, top_n: int, horizons: list) -> None:
    df = pd.DataFrame(rows)
    if df.empty:
        print(f"\n  {label}: no data")
        return

    print(f"\n{'='*68}")
    print(f"  {label}")
    print(f"  Dates: {df['date'].nunique()}  |  Picks: {len(df)}  |  Top-{top_n}/day")
    print(f"{'='*68}")

    for h in horizons:
        col  = f"ret_{h}d"
        mask = df[col].notna()
        sub  = df[mask]
        if sub.empty:
            print(f"\n  {h}-day: no outcomes yet")
            continue
        wr     = (sub[col] > 0).mean() * 100
        avg    = sub[col].mean()
        median = sub[col].median()
        best, worst = sub[col].max(), sub[col].min()
        flag   = "✓ above 50%" if wr > 50 else "✗ below 50%"
        print(f"\n  {h}-day ({len(sub)} picks)")
        print(f"    Win rate  : {wr:.1f}%  {flag}")
        print(f"    Avg return: {avg:+.2f}%")
        print(f"    Median    : {median:+.2f}%")
        print(f"    Best/Worst: {best:+.2f}% / {worst:+.2f}%")

    short_h = horizons[0]
    col     = f"ret_{short_h}d"
    mask    = df[col].notna()
    print(f"\n  Per-date ({short_h}-day):")
    for date, grp in df[mask].groupby("date"):
        wr  = (grp[col] > 0).mean() * 100
        avg = grp[col].mean()
        picks_str = ", ".join(
            f"{r.ticker}({getattr(r, col):+.1f}%)" for _, r in grp.iterrows()
        )
        print(f"    {date}  wr={wr:.0f}%  avg={avg:+.2f}%  |  {picks_str}")


# ── Main ──────────────────────────────────────────────────────────────────────

def main():
    p = argparse.ArgumentParser(formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--mode",   choices=["general", "intraday"], default="general")
    p.add_argument("--recent", type=int, default=None)
    p.add_argument("--start",  type=str, default=None)
    p.add_argument("--end",    type=str, default=None)
    p.add_argument("--every",  type=int, default=3)
    p.add_argument("--top",    type=int, default=10)
    args = p.parse_args()

    is_swing      = args.mode == "intraday"
    score_interval = SWING_INTERVAL if is_swing else DEFAULT_INTERVAL
    min_rows       = SWING_MIN_ROWS if is_swing else 60
    horizons       = [2, 5] if is_swing else [5, 10]

    print(f"\nMode: {args.mode.upper()} | Interval: {score_interval} | "
          f"Forward horizons: {horizons[0]}d / {horizons[1]}d")

    score_data, daily_data, nifty_score_closes, nifty_daily_closes = \
        load_all_data(NIFTY_50_TICKERS.copy(), score_interval)

    if args.start and args.end:
        start = datetime.date.fromisoformat(args.start)
        end   = datetime.date.fromisoformat(args.end)
        dates = trading_days_in_range(start, end, args.every)
        print(f"Testing {len(dates)} dates: {start} → {end} (every {args.every}rd trading day)")
    else:
        n     = args.recent or 15
        dates = trading_days_back(n)
        print(f"Testing last {n} trading dates")

    uptrend_rows, downtrend_rows = [], []

    for date in dates:
        regime = nifty_regime_on_date(nifty_daily_closes, date)
        picks  = picks_for_date(date, score_data, daily_data,
                                nifty_score_closes, nifty_daily_closes,
                                args.mode, min_rows, args.top)
        for r in picks:
            t = r["ticker"]
            row = {"date": date.isoformat(), "ticker": t.replace(".NS", ""),
                   "score": round(r["score"], 1), "regime": regime}
            for h in horizons:
                ret = forward_return(t, date, daily_data, h)
                row[f"ret_{h}d"] = round(ret, 2) if ret is not None else None
            (uptrend_rows if regime == "uptrend" else downtrend_rows).append(row)

    if uptrend_rows:
        report("UPTREND (trade these)", uptrend_rows, args.top, horizons)
    if downtrend_rows:
        report("DOWNTREND (avoid)", downtrend_rows, args.top, horizons)

    all_rows = uptrend_rows + downtrend_rows
    if uptrend_rows and downtrend_rows:
        report("ALL DATES COMBINED", all_rows, args.top, horizons)

    print()


if __name__ == "__main__":
    main()
