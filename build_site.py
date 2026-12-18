#!/usr/bin/env python3
"""
Build the static, read-only dashboard for GitHub Pages (www.kalysta.in).

Does one scheduler cycle of dashboard_server.py (general + intraday runs,
price updates), then writes the same JSON the local server's API returns:

  <out>/index.html                 dashboard.html (switches to static mode off localhost)
  <out>/api/status-general.json    == /api/status?mode=general
  <out>/api/status-intraday.json   == /api/status?mode=intraday
  <out>/api/backtest.json          == /api/backtest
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

    write_json(hist, data)
    shutil.copy(ROOT / "dashboard.html", out / "index.html")
    (out / "CNAME").write_text("www.kalysta.in\n")
    (out / ".nojekyll").touch()

    counts = {m: len(data.get(m, {}).get("runs", [])[-1:][0]["stocks"]) if data.get(m, {}).get("runs") else 0
              for m in ("general", "intraday")}
    print(f"Built {out}/ — latest picks: {counts}")


if __name__ == "__main__":
    main()
