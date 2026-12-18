#!/usr/bin/env python3
"""
Build the public market-data viewer for www.kalysta.in.

Publishes facts only — prices, returns, volume, ranges, breadth, fundamentals
and headlines. No scores, signals or trade levels (those stay in the private
prediction dashboard).

Output (all under --out):
  index.html, app.js, app.css, vendor/      the single-page viewer (copied from viewer/)
  data/snapshot.json                        every instrument with its metrics
  data/h/<SYMBOL>.json                      2y daily + 5d 5-minute OHLCV for one instrument
  data/closes.json                          2y daily closes for all instruments (custom-range movers)
  data/fundamentals.json                    refreshed once a day (IST)
  data/news.json                            refreshed once an hour
  data/universe.json                        index constituents, refreshed once a day
  data/ipos.json                            NSE current / upcoming / recently listed IPOs
  data/holidays.json                        NSE + NASDAQ trading holidays
  data/crypto.json                          top 100 coins (CoinGecko)
  data/mf.json, data/mfhist.json            AMFI mutual fund NAVs and returns

Usage:
  python3 build_viewer.py --out site            # full build
  python3 build_viewer.py --out site --quick    # prices only (near-live mode)
"""

from __future__ import annotations

import argparse
import json
import math
import re
import shutil
import time
import warnings
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote_plus

import numpy as np
import pandas as pd
import requests
import yfinance as yf

warnings.filterwarnings("ignore")
ROOT = Path(__file__).parent
UA = ("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0 Safari/537.36")

# ── Instruments ───────────────────────────────────────────────────────────────

INDICES = [
    # (yahoo symbol, display name, group)
    ("^NSEI", "NIFTY 50", "IN"), ("^BSESN", "SENSEX", "IN"), ("^NSEBANK", "NIFTY Bank", "IN"),
    ("NIFTY_FIN_SERVICE.NS", "NIFTY Financial", "IN"), ("^CNXIT", "NIFTY IT", "IN"),
    ("^CNXAUTO", "NIFTY Auto", "IN"), ("^CNXPHARMA", "NIFTY Pharma", "IN"),
    ("^CNXFMCG", "NIFTY FMCG", "IN"), ("^CNXMETAL", "NIFTY Metal", "IN"),
    ("^CNXREALTY", "NIFTY Realty", "IN"), ("^CNXENERGY", "NIFTY Energy", "IN"),
    ("^NSEMDCP50", "NIFTY Midcap 50", "IN"), ("^INDIAVIX", "India VIX", "IN"),
    ("^IXIC", "NASDAQ Composite", "US"), ("^NDX", "NASDAQ-100", "US"), ("^GSPC", "S&P 500", "US"),
    ("^DJI", "Dow Jones", "US"), ("^RUT", "Russell 2000", "US"), ("^SOX", "PHLX Semiconductor", "US"),
    ("^VIX", "CBOE VIX", "US"), ("^TNX", "US 10Y Yield", "US"),
    ("^N225", "Nikkei 225", "GLOBAL"), ("^HSI", "Hang Seng", "GLOBAL"), ("^FTSE", "FTSE 100", "GLOBAL"),
    ("^GDAXI", "DAX", "GLOBAL"),
    ("USDINR=X", "USD/INR", "MACRO"), ("DX-Y.NYB", "US Dollar Index", "MACRO"),
    ("GC=F", "Gold", "MACRO"), ("SI=F", "Silver", "MACRO"), ("CL=F", "Crude Oil (WTI)", "MACRO"),
    ("BTC-USD", "Bitcoin", "MACRO"), ("ETH-USD", "Ethereum", "MACRO"),
]

# Fallback NASDAQ-100 list, used when the live constituent fetch fails.
NASDAQ100_FALLBACK = """AAPL MSFT NVDA AMZN META GOOGL GOOG AVGO TSLA COST NFLX PLTR ASML AMD CSCO TMUS AZN
LIN PEP INTU ISRG TXN QCOM ADBE AMGN BKNG AMAT HON GILD PDD CMCSA ARM LRCX MU ADP PANW KLAC APP ADI
VRTX MELI SBUX INTC CRWD CEG MSTR ORLY CDNS DASH SNPS ABNB CTAS MAR MDLZ FTNT REGN PYPL MRVL ADSK
WDAY AXON ROP CSX CHTR AEP NXPI PCAR MNST FAST TRI PAYX IDXX KDP ROST CPRT FANG EXC XEL BKR CCEP
DDOG TTWO EA ZS VRSK CTSH GEHC KHC ODFL TEAM LULU CSGP DXCM ON BIIB CDW TTD WBD GFS MDB SHOP""".split()


def fetch_nifty100():
    url = "https://nsearchives.nseindia.com/content/indices/ind_nifty100list.csv"
    r = requests.get(url, headers={"User-Agent": UA}, timeout=20)
    r.raise_for_status()
    df = pd.read_csv(pd.io.common.StringIO(r.text))
    return [{"sym": f"{s}.NS", "code": s, "name": n, "sector": ind, "mkt": "IN"}
            for s, n, ind in zip(df["Symbol"], df["Company Name"], df["Industry"])]


def fetch_nasdaq100():
    """[(ticker, company, industry)] from Wikipedia's NASDAQ-100 constituents list."""
    r = requests.get("https://en.wikipedia.org/wiki/List_of_NASDAQ-100_companies",
                     headers={"User-Agent": UA}, timeout=20)
    r.raise_for_status()
    for t in pd.read_html(pd.io.common.StringIO(r.text)):
        cols = {str(c).lower().split("[")[0].strip(): c for c in t.columns}
        if "ticker" in cols and len(t) >= 90:
            ind = next((cols[k] for k in cols if "industry" in k or "sector" in k), None)
            return [(str(row[cols["ticker"]]).strip(), str(row[cols.get("company", cols["ticker"])]).strip(),
                     str(row[ind]).strip() if ind is not None else "") for _, row in t.iterrows()]
    raise ValueError("NASDAQ-100 table not found")


def load_universe(out: Path, today: str) -> dict:
    """Constituents, refreshed once a day; keeps the last good list if a fetch fails."""
    path = out / "data" / "universe.json"
    old = json.loads(path.read_text()) if path.exists() else {}
    if old.get("date") == today and old.get("usLive") and old.get("inLive"):
        return old
    uni = {"date": today, "IN": old.get("IN"), "US": old.get("US"), "inLive": False, "usLive": False}
    try:
        uni["IN"] = fetch_nifty100()
        uni["inLive"] = True
    except Exception as e:
        print(f"  NIFTY 100 list fetch failed ({e}); using previous/fallback")
    if not uni["IN"]:
        from config import NIFTY_50_TICKERS, SECTOR_MAP
        uni["IN"] = [{"sym": t, "code": t[:-3], "name": t[:-3], "sector": SECTOR_MAP.get(t, "Other"),
                      "mkt": "IN"} for t in NIFTY_50_TICKERS]
    try:
        uni["US"] = [{"sym": t.replace(".", "-"), "code": t, "name": n, "sector": ind, "mkt": "US"}
                     for t, n, ind in fetch_nasdaq100()]
        uni["usLive"] = True
    except Exception as e:
        print(f"  NASDAQ-100 list fetch failed ({e}); using previous/fallback")
        if not uni["US"]:
            uni["US"] = [{"sym": t, "code": t, "name": t, "sector": "", "mkt": "US"} for t in NASDAQ100_FALLBACK]
    return uni


# ── Prices ────────────────────────────────────────────────────────────────────

def download(symbols, **kw):
    """yf.download in chunks; returns {symbol: DataFrame(Open,High,Low,Close,Volume)}."""
    out = {}
    for i in range(0, len(symbols), 80):
        chunk = symbols[i:i + 80]
        for attempt in range(3):
            try:
                df = yf.download(chunk, group_by="ticker", auto_adjust=False, progress=False,
                                 threads=True, **kw)
                break
            except Exception as e:
                print(f"  download retry {attempt + 1}: {e}")
                time.sleep(3)
        else:
            continue
        for s in chunk:
            try:
                d = df[s] if isinstance(df.columns, pd.MultiIndex) else df
                d = d[["Open", "High", "Low", "Close", "Volume"]].dropna(subset=["Close"])
                if len(d):
                    out[s] = d
            except KeyError:
                pass
    return out


def rnd(x, n=2):
    if x is None or (isinstance(x, float) and (math.isnan(x) or math.isinf(x))):
        return None
    return round(float(x), n)


def pct(a, b):
    return rnd((a / b - 1) * 100) if a is not None and b not in (None, 0) and not pd.isna(b) else None


def rsi(close: pd.Series, n=14):
    d = close.diff()
    up = d.clip(lower=0).ewm(alpha=1 / n, adjust=False).mean()
    dn = (-d.clip(upper=0)).ewm(alpha=1 / n, adjust=False).mean()
    rs = up / dn.replace(0, np.nan)
    return float((100 - 100 / (1 + rs)).iloc[-1])


def metrics(daily: pd.DataFrame, intra: pd.DataFrame | None):
    c = daily["Close"]
    # The daily bar carries the live price during the session and the exchange's
    # official close afterwards (NSE's close is a 30-minute VWAP, not the last trade).
    last = float(c.iloc[-1])
    last_ts = daily.index[-1]
    if intra is not None and len(intra):
        last_ts = intra.index[-1]
    prev = float(c.iloc[-2]) if len(c) > 1 else None
    today_open = float(daily["Open"].iloc[-1])
    hi, lo = float(daily["High"].iloc[-1]), float(daily["Low"].iloc[-1])
    yr = daily.loc[daily.index >= daily.index[-1] - pd.Timedelta(days=365)]
    hi52, lo52 = float(yr["High"].max()), float(yr["Low"].min())

    def back(days):
        s = c.loc[c.index <= daily.index[-1] - pd.Timedelta(days=days)]
        return float(s.iloc[-1]) if len(s) else None

    ytd = c.loc[c.index < pd.Timestamp(daily.index[-1].year, 1, 1, tz=daily.index.tz)]
    vol = daily["Volume"]
    avg20 = float(vol.iloc[-21:-1].mean()) if len(vol) > 21 else None
    tr = pd.concat([daily["High"] - daily["Low"], (daily["High"] - c.shift()).abs(),
                    (daily["Low"] - c.shift()).abs()], axis=1).max(axis=1)
    atr = float(tr.rolling(14).mean().iloc[-1]) if len(tr) > 15 else None
    dma50 = float(c.rolling(50).mean().iloc[-1]) if len(c) >= 50 else None
    dma200 = float(c.rolling(200).mean().iloc[-1]) if len(c) >= 200 else None
    spark = [rnd(x) for x in (intra["Close"].iloc[-78:] if intra is not None and len(intra) else c.iloc[-30:])]
    return {
        "last": rnd(last), "prev": rnd(prev), "chg": rnd(last - prev) if prev else None,
        "chg1d": pct(last, prev), "chg1w": pct(last, back(7)), "chg1m": pct(last, back(30)),
        "chg3m": pct(last, back(91)), "chg6m": pct(last, back(182)), "chg1y": pct(last, back(365)),
        "chgytd": pct(last, float(ytd.iloc[-1])) if len(ytd) else None,
        "open": rnd(today_open), "high": rnd(hi), "low": rnd(lo),
        "gap": pct(today_open, prev), "hi52": rnd(hi52), "lo52": rnd(lo52),
        "fromHi": pct(last, hi52), "fromLo": pct(last, lo52),
        "rangePos": rnd((last - lo52) / (hi52 - lo52) * 100, 1) if hi52 > lo52 else None,
        "vol": int(vol.iloc[-1]) if not pd.isna(vol.iloc[-1]) else None,
        "avgVol": int(avg20) if avg20 else None,
        "relVol": rnd(vol.iloc[-1] / avg20) if avg20 else None,
        "turnover": rnd(last * float(vol.iloc[-1]), 0) if not pd.isna(vol.iloc[-1]) else None,
        "rsi": rnd(rsi(c), 1) if len(c) > 20 else None,
        "atrPct": rnd(atr / last * 100) if atr else None,
        "vs50": pct(last, dma50), "vs200": pct(last, dma200),
        "asOf": pd.Timestamp(last_ts).tz_convert("UTC").isoformat() if pd.Timestamp(last_ts).tzinfo
                else pd.Timestamp(last_ts).isoformat(),
        "spark": spark,
    }


def ohlcv_rows(df: pd.DataFrame, intraday: bool):
    rows = []
    for ts, r in df.iterrows():
        t = int(pd.Timestamp(ts).timestamp()) if intraday else pd.Timestamp(ts).strftime("%Y-%m-%d")
        rows.append([t, rnd(r.Open), rnd(r.High), rnd(r.Low), rnd(r.Close),
                     None if pd.isna(r.Volume) else int(r.Volume)])
    return rows


# ── Fundamentals & news ───────────────────────────────────────────────────────

def fundamentals(symbols):
    def one(s):
        for attempt in range(2):
            try:
                i = yf.Ticker(s).info
                return s, {k: i.get(v) for k, v in {
                    "name": "longName", "sector": "sector", "industry": "industry",
                    "mcap": "marketCap", "pe": "trailingPE", "fpe": "forwardPE", "pb": "priceToBook",
                    "div": "dividendYield", "beta": "beta", "eps": "trailingEps",
                    "roe": "returnOnEquity", "margin": "profitMargins", "currency": "currency",
                    "website": "website", "employees": "fullTimeEmployees",
                    "summary": "longBusinessSummary"}.items()}
            except Exception:
                time.sleep(2)
        return s, None

    with ThreadPoolExecutor(8) as ex:
        res = dict(ex.map(one, symbols))
    for v in res.values():
        if v and v.get("summary"):
            v["summary"] = v["summary"][:600]
    return {k: v for k, v in res.items() if v}


def news_for(query, region):
    import feedparser
    hl, gl = ("en-IN", "IN") if region == "IN" else ("en-US", "US")
    url = f"https://news.google.com/rss/search?q={quote_plus(query)}&hl={hl}&gl={gl}&ceid={gl}:en"
    feed = feedparser.parse(requests.get(url, headers={"User-Agent": UA}, timeout=15).content)
    items = []
    for e in feed.entries[:6]:
        title = re.sub(r"\s+-\s+[^-]+$", "", e.get("title", ""))
        items.append({"title": title, "link": e.get("link"),
                      "source": (e.get("source") or {}).get("title", ""),
                      "time": e.get("published")})
    return items


def all_news(instruments, names):
    jobs = {"_IN": ("Sensex Nifty stock market", "IN"), "_US": ("Nasdaq Wall Street stocks", "US")}
    for x in instruments:
        q = names.get(x["sym"]) or x["name"]
        jobs[x["sym"]] = (f'"{q}" stock' if x["mkt"] == "US" else f"{q} share price", x["mkt"])

    def one(item):
        k, (q, reg) = item
        try:
            return k, news_for(q, reg)
        except Exception:
            return k, []

    with ThreadPoolExecutor(10) as ex:
        return dict(ex.map(one, jobs.items()))


# ── IPOs (NSE) ────────────────────────────────────────────────────────────────

def _num(x):
    try:
        return float(str(x).replace(",", ""))
    except (TypeError, ValueError):
        return None


def _band_hi(txt):
    nums = re.findall(r"[\d.]+", str(txt or ""))
    return float(nums[-1]) if nums else None


def nse_ipos():
    """Current, upcoming and recently listed IPOs from NSE's public website API."""
    s = nse_session()
    get = lambda u: s.get("https://www.nseindia.com/api/" + u, timeout=20).json()

    current = {}
    for r in get("ipo-current-issue"):
        c = current.setdefault(r["symbol"], {
            "symbol": r["symbol"], "name": r["companyName"], "series": r.get("series"),
            "type": r.get("issueType"), "band": r.get("issuePrice"), "open": r.get("issueStartDate"),
            "close": r.get("issueEndDate"), "shares": _num(r.get("issueSize")), "subs": {}})
        cat = r.get("category") or "Total"
        c["subs"][cat] = _num(r.get("noOfTime"))
    upcoming = [{"symbol": r["symbol"], "name": r["companyName"], "series": r.get("series"),
                 "type": r.get("issueType"), "band": r.get("issuePrice"), "open": r.get("issueStartDate"),
                 "close": r.get("issueEndDate"), "shares": _num(r.get("issueSize"))}
                for r in get("all-upcoming-issues?category=ipo")]

    listed = []
    cutoff = pd.Timestamp.now() - pd.Timedelta(days=60)
    for r in get("public-past-issues"):
        ld = pd.to_datetime(r.get("listingDate"), format="%d-%b-%Y", errors="coerce")
        if pd.isna(ld) or ld < cutoff or (r.get("securityType") or "").upper() == "DEBT":
            continue
        listed.append({"symbol": r["symbol"], "name": r.get("companyName") or r.get("company"),
                       "series": r.get("securityType"), "listed": ld.strftime("%Y-%m-%d"),
                       "issuePrice": _num(r.get("issuePrice")) or _band_hi(r.get("priceRange")),
                       "band": r.get("priceRange")})
    listed.sort(key=lambda x: x["listed"], reverse=True)
    main = [x for x in listed if (x["series"] or "").upper() != "SME"][:40]
    if main:  # price performance for mainboard listings
        px = download([f"{x['symbol']}.NS" for x in main], period="3mo", interval="1d")
        for x in main:
            d = px.get(f"{x['symbol']}.NS")
            if d is None or not len(d):
                continue
            first = d.loc[d.index >= pd.Timestamp(x["listed"], tz=d.index.tz)]
            x["listOpen"] = rnd(first["Open"].iloc[0]) if len(first) else None
            x["last"] = rnd(d["Close"].iloc[-1])
            x["listGain"] = pct(x["listOpen"], x["issuePrice"])
            x["sinceIssue"] = pct(x["last"], x["issuePrice"])
    return {"asOf": datetime.now(timezone.utc).isoformat(), "current": list(current.values()),
            "upcoming": upcoming, "listed": listed[:60]}


# ── Market holidays ───────────────────────────────────────────────────────────

def us_holidays(year: int) -> dict:
    """NYSE/NASDAQ full-day closures for `year`, from the exchanges' standing rules.
    One-off closures (e.g. a national day of mourning) can't be predicted."""
    from datetime import date, timedelta

    def nth(month, weekday, n):          # n-th weekday of month (n=-1: last)
        if n > 0:
            d = date(year, month, 1)
            d += timedelta((weekday - d.weekday()) % 7)
            return d + timedelta(weeks=n - 1)
        d = date(year, month + 1, 1) - timedelta(1) if month < 12 else date(year, 12, 31)
        return d - timedelta((d.weekday() - weekday) % 7)

    def observed(d):                     # Saturday -> Friday, Sunday -> Monday
        return d - timedelta(1) if d.weekday() == 5 else d + timedelta(1) if d.weekday() == 6 else d

    def easter():                        # Anonymous Gregorian algorithm
        a, b, c = year % 19, year // 100, year % 100
        d, e = b // 4, b % 4
        g = (8 * b + 13) // 25
        h = (19 * a + b - d - g + 15) % 30
        i, k = c // 4, c % 4
        l = (32 + 2 * e + 2 * i - h - k) % 7
        m = (a + 11 * h + 22 * l) // 451
        month = (h + l - 7 * m + 114) // 31
        return date(year, month, (h + l - 7 * m + 114) % 31 + 1)

    out = {}
    ny = date(year, 1, 1)
    if ny.weekday() != 5:                # NYSE does not close the Friday before a Saturday New Year
        out[observed(ny)] = "New Year's Day"
    out[nth(1, 0, 3)] = "Martin Luther King Jr. Day"
    out[nth(2, 0, 3)] = "Presidents' Day"
    out[easter() - timedelta(2)] = "Good Friday"
    out[nth(5, 0, -1)] = "Memorial Day"
    if year >= 2022:
        out[observed(date(year, 6, 19))] = "Juneteenth"
    out[observed(date(year, 7, 4))] = "Independence Day"
    out[nth(9, 0, 1)] = "Labor Day"
    out[nth(11, 3, 4)] = "Thanksgiving"
    out[observed(date(year, 12, 25))] = "Christmas"
    return {d.isoformat(): n for d, n in sorted(out.items())}


def nse_session():
    s = requests.Session()
    s.headers.update({"User-Agent": UA, "Accept": "application/json, text/plain, */*",
                      "Accept-Language": "en-US,en;q=0.9", "Referer": "https://www.nseindia.com/"})
    s.get("https://www.nseindia.com/", timeout=20)
    return s


def holidays(prev: dict) -> dict:
    yr = datetime.now().year
    us = {**us_holidays(yr - 1), **us_holidays(yr), **us_holidays(yr + 1)}
    out = {"US": [{"date": d, "name": n} for d, n in sorted(us.items())], "NSE": prev.get("NSE", [])}
    try:
        j = nse_session().get("https://www.nseindia.com/api/holiday-master?type=trading", timeout=20).json()
        out["NSE"] = [{"date": pd.to_datetime(h["tradingDate"], format="%d-%b-%Y").strftime("%Y-%m-%d"),
                       "name": h.get("description", "")} for h in j.get("CM", [])]
    except Exception as e:
        print(f"  NSE holiday fetch failed: {e}")
    return out


# ── Crypto (CoinGecko) ────────────────────────────────────────────────────────

def crypto():
    r = requests.get("https://api.coingecko.com/api/v3/coins/markets", timeout=30, headers={"User-Agent": UA},
                     params={"vs_currency": "usd", "order": "market_cap_desc", "per_page": 100, "page": 1,
                             "sparkline": "true", "price_change_percentage": "1h,24h,7d,30d,1y"})
    r.raise_for_status()
    keep = []
    for c in r.json():
        sp = (c.get("sparkline_in_7d") or {}).get("price") or []
        keep.append({"id": c["id"], "sym": c["symbol"].upper(), "name": c["name"], "image": c.get("image"),
                     "rank": c.get("market_cap_rank"), "price": c.get("current_price"),
                     "mcap": c.get("market_cap"), "vol": c.get("total_volume"),
                     "chg1h": rnd(c.get("price_change_percentage_1h_in_currency")),
                     "chg1d": rnd(c.get("price_change_percentage_24h_in_currency")),
                     "chg1w": rnd(c.get("price_change_percentage_7d_in_currency")),
                     "chg1m": rnd(c.get("price_change_percentage_30d_in_currency")),
                     "chg1y": rnd(c.get("price_change_percentage_1y_in_currency")),
                     "ath": c.get("ath"), "athChg": rnd(c.get("ath_change_percentage")),
                     "supply": c.get("circulating_supply"),
                     "spark": [rnd(x, 6 if (c.get("current_price") or 1) < 1 else 2) for x in sp[::4]]})
    return {"asOf": datetime.now(timezone.utc).isoformat(), "coins": keep}


# ── Mutual funds (AMFI) ───────────────────────────────────────────────────────

def parse_amfi(text: str):
    """Parse an AMFI NAV file (daily NAVAll.txt or a historical report) into {code: row}."""
    rows, cat, kind, amc, hdr = {}, "", "", "", None
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        if ";" not in line:
            m = re.match(r"(.+?Schemes?)\s*\((.+)\)\s*$", line)
            if m:
                kind, cat = m.group(1).strip(), m.group(2).strip()
            else:
                amc = line
            continue
        f = [x.strip() for x in line.split(";")]
        if hdr is None or f[0].lower().startswith("scheme code"):
            hdr = {h.lower(): i for i, h in enumerate(f)}
            continue
        if not f[0].isdigit():
            continue
        g = lambda name: f[hdr[name]] if name in hdr and hdr[name] < len(f) else ""
        nav = _num(g("net asset value"))
        if nav is None:
            continue
        rows[f[0]] = {"code": int(f[0]), "name": g("scheme name"), "plan": g("plan"), "option": g("option"),
                      "nav": nav, "date": g("date"), "cat": cat, "kind": kind, "amc": amc}
    return rows


def amfi_on(day: pd.Timestamp, cache: dict):
    """NAVs on `day`, or the closest earlier day with data (holidays). Uses/updates cache {date: {code: nav}}."""
    for back in range(7):
        d = (day - pd.Timedelta(days=back)).strftime("%Y-%m-%d")
        if d in cache:
            return d, cache[d]
        try:
            r = requests.get("https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx",
                             params={"frmdt": (day - pd.Timedelta(days=back)).strftime("%d-%b-%Y")},
                             headers={"User-Agent": UA}, timeout=90)
            navs = {k: v["nav"] for k, v in parse_amfi(r.text).items()}
        except Exception as e:
            print(f"  AMFI history {d} failed: {e}")
            continue
        if len(navs) > 1000:
            cache[d] = navs
            return d, navs
    return None, {}


def mf_category(raw: str, name: str):
    """AMFI category text -> (group, tidy category)."""
    c = re.sub(r"^(Equity|Debt|Hybrid|Other|Solution Oriented)\s+Schemes?\s*-\s*", "", raw or "").strip()
    c = re.sub(r"\s*-\s*Fund of Funds Scheme \(Domestic\)$", "", c)
    low, nm = (raw or "").lower(), name.lower()
    if "index" in low or " etf" in nm or "index" in nm:
        grp = "Index & ETF"
    elif "fund of funds" in low or "fof" in low:
        grp = "Fund of Funds"
    elif low.startswith("equity") or "elss" in low:
        grp = "Equity"
    elif low.startswith("debt") or "money market" in low or "liquid" in low or "gilt" in low:
        grp = "Debt"
    elif low.startswith("hybrid") or "arbitrage" in low:
        grp = "Hybrid"
    elif "solution" in low or "retirement" in low or "children" in low:
        grp = "Solution oriented"
    else:
        grp = "Other"
    return grp, c or "Other"


def mutual_funds(prev_hist: dict):
    r = requests.get("https://www.amfiindia.com/spages/NAVAll.txt", headers={"User-Agent": UA}, timeout=60)
    r.raise_for_status()
    latest = parse_amfi(r.text)

    def is_growth(x):
        o = (x["option"] or x["name"]).lower()
        return "growth" in o and "idcw" not in o and "dividend" not in o

    funds = {k: x for k, x in latest.items() if x["kind"].lower().startswith("open ended") and is_growth(x)}
    asof = pd.to_datetime(max((x["date"] for x in funds.values()), key=lambda d: pd.to_datetime(d, errors="coerce")))
    hist = {}
    offsets = {"chg1d": 1, "chg1w": 7, "chg1m": 30, "chg3m": 91, "chg6m": 182, "chg1y": 365, "cagr3y": 1095, "cagr5y": 1826}
    got = {}
    for k, days in offsets.items():
        d, navs = amfi_on(asof - pd.Timedelta(days=days), prev_hist)
        if d and (k != "chg1d" or (asof - pd.Timestamp(d)).days <= 5):
            hist[d] = {c: navs[c] for c in funds if c in navs}
            got[k] = (d, hist[d])
    out = []
    for c, x in funds.items():
        grp, cat = mf_category(x["cat"], x["name"])
        row = {"code": x["code"], "name": x["name"], "amc": x["amc"].replace(" Mutual Fund", ""), "cat": cat, "grp": grp,
               "plan": "Direct" if "direct" in (x["plan"] + x["name"]).lower() else "Regular",
               "nav": x["nav"], "date": x["date"]}
        for k, (d, navs) in got.items():
            old = navs.get(c)
            if not old:
                continue
            yrs = offsets[k] / 365.25
            row[k] = rnd(((x["nav"] / old) ** (1 / yrs) - 1) * 100) if k.startswith("cagr") else pct(x["nav"], old)
        out.append(row)
    return {"asOf": asof.strftime("%Y-%m-%d"), "funds": out}, hist

# ── Build ─────────────────────────────────────────────────────────────────────

def write_json(path: Path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, separators=(",", ":"), default=str))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="site")
    ap.add_argument("--quick", action="store_true",
                    help="prices only (near-live mode): reuse fundamentals, news, funds, crypto and "
                         "holidays as published; refresh IPOs at most every 15 minutes")
    args = ap.parse_args()
    q = args.quick
    out = Path(args.out)
    t0 = time.time()
    now_ist = datetime.now(timezone.utc).astimezone(
        __import__("zoneinfo").ZoneInfo("Asia/Kolkata"))
    today = now_ist.strftime("%Y-%m-%d")

    uni = load_universe(out, today)
    write_json(out / "data" / "universe.json", uni)
    stocks = uni["IN"] + uni["US"]
    idx = [{"sym": s, "code": s, "name": n, "sector": "", "mkt": g, "kind": "index"} for s, n, g in INDICES]
    instruments = idx + [dict(x, kind="stock") for x in stocks]
    syms = [x["sym"] for x in instruments]
    print(f"Universe: {len(uni['IN'])} IN + {len(uni['US'])} US stocks, {len(idx)} indices/macro")

    daily = download(syms, period="2y", interval="1d")
    intra = download(syms, period="5d", interval="5m", prepost=False)
    print(f"Prices: {len(daily)} daily, {len(intra)} intraday ({time.time() - t0:.0f}s)")

    # Fundamentals once a day
    fpath = out / "data" / "fundamentals.json"
    fund = json.loads(fpath.read_text()) if fpath.exists() else {}
    if fund.get("_date") != today and not (q and fund):
        fresh = fundamentals([x["sym"] for x in stocks])
        if len(fresh) > len(stocks) * 0.5:
            fund = dict(fresh, _date=today)
        print(f"Fundamentals: {len(fresh)} refreshed ({time.time() - t0:.0f}s)")
    write_json(fpath, fund)

    # News once an hour
    npath = out / "data" / "news.json"
    news = json.loads(npath.read_text()) if npath.exists() else {}
    hour = now_ist.strftime("%Y-%m-%dT%H")
    if news.get("_hour") != hour and not (q and news):
        names = {s: (v or {}).get("name") for s, v in fund.items() if not s.startswith("_")}
        fresh = all_news([x for x in instruments if x["kind"] == "stock"], names)
        if sum(1 for v in fresh.values() if v) > len(fresh) * 0.3:
            news = dict(fresh, _hour=hour)
        print(f"News: {sum(1 for v in fresh.values() if v)} feeds ({time.time() - t0:.0f}s)")
    write_json(npath, news)

    # Holidays once a day
    hpath = out / "data" / "holidays.json"
    hol = json.loads(hpath.read_text()) if hpath.exists() else {}
    if (hol.get("_date") != today or not hol.get("NSE")) and not (q and hol):
        hol = dict(holidays(hol), _date=today)
    write_json(hpath, hol)

    try:
        if not (q and (out / "data" / "crypto.json").exists()):  # browsers fetch crypto live anyway
            write_json(out / "data" / "crypto.json", crypto())
    except Exception as e:
        print(f"  crypto fetch failed: {e}")

    # Mutual funds: NAVs publish once a day in the evening; check hourly
    mpath, mhpath = out / "data" / "mf.json", out / "data" / "mfhist.json"
    mf = json.loads(mpath.read_text()) if mpath.exists() else {}
    if mf.get("_hour") != hour and not (q and mf):
        try:
            prev_hist = json.loads(mhpath.read_text()) if mhpath.exists() else {}
            mf, hist = mutual_funds(prev_hist)
            mf["_hour"] = hour
            write_json(mhpath, hist)
            print(f"Mutual funds: {len(mf['funds'])} schemes, NAV {mf['asOf']} ({time.time() - t0:.0f}s)")
        except Exception as e:
            print(f"  mutual fund fetch failed: {e}")
    if mf:
        write_json(mpath, mf)

    ipath = out / "data" / "ipos.json"
    try:
        old = json.loads(ipath.read_text()) if ipath.exists() else {}
        age = (datetime.now(timezone.utc) - datetime.fromisoformat(old["asOf"])).total_seconds() if old.get("asOf") else 1e9
        if q and age < 900:
            raise StopIteration
        write_json(ipath, nse_ipos())
        print(f"IPOs refreshed ({time.time() - t0:.0f}s)")
    except StopIteration:
        pass
    except Exception as e:  # NSE can refuse non-Indian IPs; keep the last good copy
        print(f"  IPO fetch failed: {e}")

    rows = []
    hdir = out / "data" / "h"
    hdir.mkdir(parents=True, exist_ok=True)
    for x in instruments:
        d = daily.get(x["sym"])
        if d is None or len(d) < 2:
            continue
        i = intra.get(x["sym"])
        try:
            m = metrics(d, i)
        except Exception as e:
            print(f"  metrics failed for {x['sym']}: {e}")
            continue
        f = fund.get(x["sym"]) or {}
        row = {"sym": x["sym"], "code": x["code"], "mkt": x["mkt"], "kind": x["kind"],
               "name": f.get("name") or x["name"],
               "sector": x["sector"] or f.get("sector") or "",
               "industry": f.get("industry"), "mcap": f.get("mcap"), "pe": rnd(f.get("pe")),
               "pb": rnd(f.get("pb")), "div": rnd(f.get("div")), "beta": rnd(f.get("beta")),
               "currency": "INR" if x["mkt"] == "IN" else ("USD" if x["mkt"] == "US" else f.get("currency")),
               **m}
        rows.append(row)
        write_json(hdir / f"{x['sym'].replace('^', '_').replace('=', '_')}.json",
                   {"d": ohlcv_rows(d, False), "i": ohlcv_rows(i, True) if i is not None else []})

    # Daily closes for every instrument on one date axis (custom-range movers in the browser)
    series = {x["sym"]: daily[x["sym"]]["Close"] for x in instruments if x["sym"] in daily}
    dates = sorted({pd.Timestamp(t).strftime("%Y-%m-%d") for s_ in series.values() for t in s_.index})
    pos = {d: i for i, d in enumerate(dates)}
    closes = {}
    for sym, s_ in series.items():
        arr = [None] * len(dates)
        for t, v in s_.items():
            if not pd.isna(v):
                arr[pos[pd.Timestamp(t).strftime("%Y-%m-%d")]] = round(float(v), 2)
        closes[sym] = arr
    write_json(out / "data" / "closes.json", {"dates": dates, "c": closes})

    write_json(out / "data" / "snapshot.json",
               {"built": datetime.now(timezone.utc).isoformat(), "rows": rows})

    for p in (ROOT / "viewer").iterdir():
        dst = out / p.name
        if p.is_dir():
            shutil.copytree(p, dst, dirs_exist_ok=True)
        else:
            shutil.copy(p, dst)
    (out / "CNAME").write_text("www.kalysta.in\n")
    (out / ".nojekyll").touch()
    # Retire the old prediction-dashboard files from the public site.
    for old in ("api", "data/dashboard_data.json"):
        p = out / old
        if p.is_dir():
            shutil.rmtree(p)
        elif p.exists():
            p.unlink()
    print(f"Built {out}/ — {len(rows)} instruments in {time.time() - t0:.0f}s")


if __name__ == "__main__":
    main()
