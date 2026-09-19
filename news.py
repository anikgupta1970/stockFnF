"""
Google News RSS sentiment fetching and scoring.
Uses feedparser + VADER sentiment analysis. No API key required.
Always fetches fresh — no caching.
"""

import re
import time
import random
from concurrent.futures import ThreadPoolExecutor, as_completed

import feedparser
from vaderSentiment.vaderSentiment import SentimentIntensityAnalyzer

_analyzer = None  # lazy init


def _get_analyzer() -> SentimentIntensityAnalyzer:
    global _analyzer
    if _analyzer is None:
        _analyzer = SentimentIntensityAnalyzer()
    return _analyzer


def _compound_to_score(compound: float) -> float:
    """Map VADER compound score [-1, 1] → [0, 100]. Neutral (0) → 50."""
    return round(50.0 + compound * 50.0, 1)


def _build_search_name(ticker: str, company_name: str = None) -> str:
    """
    Return a clean search string for Google News.
    Strips common legal suffixes so "Reliance Industries Ltd." → "Reliance Industries".
    Falls back to bare ticker symbol if no company name is provided.
    """
    name = company_name or ticker.replace(".NS", "")
    name = re.sub(
        r"\s+(Ltd\.?|Limited|Inc\.?|Corp\.?|Industries|Enterprises|"
        r"Holdings|Group|Ventures)$",
        "",
        name,
        flags=re.IGNORECASE,
    ).strip()
    return name


def fetch_news_sentiment(ticker: str, company_name: str = None) -> dict:
    """
    Fetch the latest Google News headlines for *ticker* and return a sentiment dict:
      score    — 0-100  (50 = neutral, >50 = positive, <50 = negative)
      label    — human-readable summary e.g. "News: Positive (4↑ 1↓ / 8)"
      count    — number of articles analysed
      compound — raw VADER compound average (-1 to 1)
    """
    search_name = _build_search_name(ticker, company_name)
    url = (
        f"https://news.google.com/rss/search"
        f"?q={search_name}+NSE+stock"
        f"&hl=en-IN&gl=IN&ceid=IN:en"
    )

    # Small random delay to avoid hammering Google too fast in parallel runs
    time.sleep(random.uniform(0.05, 0.2))

    try:
        feed = feedparser.parse(url)
        entries = feed.entries[:10]
    except Exception:
        return {"score": 50.0, "label": "News: fetch error", "count": 0, "compound": 0.0}

    if not entries:
        return {"score": 50.0, "label": "News: no articles", "count": 0, "compound": 0.0}

    analyzer = _get_analyzer()
    compounds = []
    for entry in entries:
        text = entry.get("title", "") + " " + entry.get("summary", "")
        compounds.append(analyzer.polarity_scores(text)["compound"])

    avg_compound = sum(compounds) / len(compounds)
    score        = _compound_to_score(avg_compound)

    pos = sum(1 for c in compounds if c >  0.05)
    neg = sum(1 for c in compounds if c < -0.05)
    n   = len(entries)

    if avg_compound > 0.20:
        sentiment = "Bullish"
    elif avg_compound > 0.05:
        sentiment = "Mildly Bullish"
    elif avg_compound < -0.20:
        sentiment = "Bearish"
    elif avg_compound < -0.05:
        sentiment = "Mildly Bearish"
    else:
        sentiment = "Neutral"

    label = f"{sentiment} · {pos}/{n} articles"
    return {"score": score, "label": label, "count": n, "pos": pos, "neg": neg,
            "compound": round(avg_compound, 3)}


def fetch_all_news(tickers: list, fund_data: dict = None,
                   max_workers: int = 5) -> dict:
    """
    Fetch news sentiment for all *tickers* in parallel.
    Uses company long names from *fund_data* when available.
    Always fetches fresh data.
    """
    fund_data = fund_data or {}
    results   = {}

    def _fetch(ticker):
        company = (fund_data.get(ticker) or {}).get("longName")
        return ticker, fetch_news_sentiment(ticker, company)

    with ThreadPoolExecutor(max_workers=max_workers) as ex:
        futures = {ex.submit(_fetch, t): t for t in tickers}
        for fut in as_completed(futures):
            ticker, data = fut.result()
            results[ticker] = data

    return results
