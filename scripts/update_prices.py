"""Builds data/prices.json for the 401k Retirement Plan site.

Runs on GitHub Actions (see .github/workflows/update-prices.yml).

For every company in data/companies.json it records:
  p0  - the actual closing price on the start date (5 years before today)
  f   - how many shares 1 share has become because of stock splits since then
  p1  - the most recent closing price
Companies with no price on the start date (not public yet) or no recent
price (bought out / delisted) are left out automatically.

It also works out how much $1 in a high-yield money market fund would have
grown over the same period, using the 3-month Treasury bill rate from FRED
(money market funds earn close to that rate) minus a small fund fee.
"""
import csv
import datetime as dt
import io
import json
import math
import os
import time
import urllib.request
from zoneinfo import ZoneInfo

import yfinance as yf

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(ROOT, "data")
CONFIG = json.load(open(os.path.join(DATA, "config.json")))
COMPANIES = json.load(open(os.path.join(DATA, "companies.json")))
OUT = os.path.join(DATA, "prices.json")
ARCHIVE = os.path.join(DATA, "archive")  # one file per day of prices; students keep the day they started
KEEP_DAYS = 180
META = os.path.join(DATA, "meta.json")  # sector + share count per company (refreshed monthly)
MMF_FEE = 0.0025  # typical money market expense ratio (0.25%)


def five_years_ago(d):
    try:
        return d.replace(year=d.year - CONFIG.get("years_back", 5))
    except ValueError:  # Feb 29
        return d.replace(year=d.year - CONFIG.get("years_back", 5), day=28)


def num(x):
    try:
        x = float(x)
        return None if math.isnan(x) else x
    except (TypeError, ValueError):
        return None


def download(tickers, start, end):
    frames = {}
    for i in range(0, len(tickers), 40):
        chunk = tickers[i:i + 40]
        for attempt in range(3):
            try:
                df = yf.download(chunk, start=start, end=end, auto_adjust=False,
                                 actions=True, group_by="ticker", threads=True,
                                 progress=False)
                break
            except Exception as e:  # network hiccup -> retry
                print("retry", chunk[0], e)
                time.sleep(10)
        else:
            continue
        for t in chunk:
            try:
                frames[t] = df[t] if len(chunk) > 1 else df
            except KeyError:
                pass
        time.sleep(2)
    return frames


def summarize(sub, target, today):
    sub = sub[[ts.date() <= today for ts in sub.index]]
    close = sub["Close"].dropna()
    if close.empty:
        return None
    dates = [ts.date() for ts in close.index]
    before = [i for i, d in enumerate(dates) if d <= target]
    if not before:
        return None
    i0 = before[-1]
    d0 = dates[i0]
    if (target - d0).days > 7:  # no trading near the start date
        return None
    d1 = dates[-1]
    if (today - d1).days > 10:  # stopped trading (bought out / delisted)
        return None
    p0_adj = num(close.iloc[i0])
    p1 = num(close.iloc[-1])
    if not p0_adj or not p1:
        return None
    splits = []
    factor = 1.0
    if "Stock Splits" in sub:
        for ts, r in sub["Stock Splits"].dropna().items():
            r = num(r)
            if r and r > 0 and r != 1 and ts.date() > d0:
                factor *= r
                splits.append([ts.date().isoformat(), round(r, 4)])
    # Dividends reinvested: each dividend buys more shares at that day's closing price.
    # Yahoo's Close and Dividends are both split-adjusted, so they can be combined directly.
    drip = 1.0
    divs_paid = 0
    if "Dividends" in sub:
        close_by_day = {ts.date(): num(v) for ts, v in close.items()}
        for ts, dv in sub["Dividends"].dropna().items():
            dv = num(dv)
            day = ts.date()
            if dv and dv > 0 and d0 < day <= d1:
                px = close_by_day.get(day)
                if px:
                    drip *= 1 + dv / px
                    divs_paid += 1
    # Yahoo's Close is already split-adjusted; undo that to get the real price then.
    return {
        "d": round(drip, 6),
        "nd": divs_paid,
        "d0": d0.isoformat(),
        "d1": d1.isoformat(),
        "p0": round(p0_adj * factor, 2),
        "f": round(factor, 6),
        "p1": round(p1, 2),
        "sp": splits,
    }


def shares_near(t, target):
    """Shares outstanding around the start date (from Yahoo's share-count history)."""
    try:
        ser = yf.Ticker(t).get_shares_full(start=(target - dt.timedelta(days=120)).isoformat(),
                                           end=(target + dt.timedelta(days=120)).isoformat())
    except Exception as e:
        print("shares history failed", t, e)
        return None
    if ser is None or len(ser) == 0:
        return None
    ser = ser.dropna()
    ser = ser[ser > 0]
    if len(ser) == 0:
        return None
    return float(ser.median())


# S&P 500 sector weights (%), Yahoo sector names. Used only if the live SPY data can't be downloaded.
# Source: Schwab sector table, weights as of 2/28/2026 (GICS names mapped to Yahoo's).
SP500_SECTORS_FALLBACK = {
    "Technology": 32.4, "Financial Services": 12.5, "Communication Services": 10.5,
    "Consumer Cyclical": 10.0, "Healthcare": 9.8, "Industrials": 9.2, "Consumer Defensive": 5.4,
    "Energy": 3.5, "Utilities": 2.5, "Basic Materials": 2.1, "Real Estate": 2.0,
}
YAHOO_SECTOR_KEYS = {
    "technology": "Technology", "financial_services": "Financial Services",
    "communication_services": "Communication Services", "consumer_cyclical": "Consumer Cyclical",
    "healthcare": "Healthcare", "industrials": "Industrials", "consumer_defensive": "Consumer Defensive",
    "energy": "Energy", "utilities": "Utilities", "basic_materials": "Basic Materials", "realestate": "Real Estate",
}


def sp500_sectors(today):
    try:
        raw = yf.Ticker("SPY").funds_data.sector_weightings or {}
        out = {YAHOO_SECTOR_KEYS[k]: round(float(v) * 100, 1) for k, v in raw.items() if k in YAHOO_SECTOR_KEYS and v}
        if len(out) >= 8 and 90 <= sum(out.values()) <= 110:
            return {"weights": out, "source": f"SPY fund holdings from Yahoo Finance, {today.strftime('%B %Y')}"}
        print("SPY sector data looked wrong:", raw)
    except Exception as e:
        print("SPY sector download failed:", e)
    return {"weights": SP500_SECTORS_FALLBACK, "source": "S&P 500 sector weights as of February 28, 2026 (Charles Schwab)"}


def weekly_beta(sub, spy_sub, d0):
    """How much a stock moved compared with the S&P 500 (SPY), using weekly prices since the start date."""
    try:
        a = sub["Close"].dropna()
        b = spy_sub["Close"].dropna()
        a = a[[ts.date() >= d0 for ts in a.index]].resample("W-FRI").last()
        b = b[[ts.date() >= d0 for ts in b.index]].resample("W-FRI").last()
        ra, rb = a.pct_change(), b.pct_change()
        both = ra.to_frame("a").join(rb.to_frame("b"), how="inner").dropna()
        if len(both) < 26 or both["b"].var() == 0:
            return None
        return round(float(both["a"].cov(both["b"]) / both["b"].var()), 2)
    except Exception as e:
        print("beta failed", e)
        return None


def update_meta(tickers, last_price, today, target=None):
    """Sector and an equivalent share count for each company, cached in data/meta.json."""
    meta = {}
    if os.path.exists(META):
        try:
            meta = json.load(open(META))
        except Exception:
            meta = {}
    def needs(t):
        m = meta.get(t)
        if not m or (today - dt.date.fromisoformat(m.get("checked", "2000-01-01"))).days > 30:
            return True
        if target is not None and (
                "shares0_date" not in m or abs((dt.date.fromisoformat(m["shares0_date"]) - target).days) > 30):
            return True
        return False
    stale = [t for t in tickers if needs(t)]
    fetched = 0
    for t in stale[:350]:
        try:
            info = yf.Ticker(t).info or {}
        except Exception as e:
            print("info failed", t, e)
            time.sleep(5)
            continue
        cap = num(info.get("marketCap"))
        price = num(info.get("currentPrice")) or num(info.get("regularMarketPrice")) or last_price.get(t)
        entry = dict(meta.get(t, {}))
        if info.get("sector"):
            entry["sector"] = info["sector"]
        if cap and price:
            entry["shares"] = cap / price  # in units of the shares students buy
        if target is not None:
            entry["shares0"] = shares_near(t, target)  # None if Yahoo has no history
            entry["shares0_date"] = target.isoformat()
        if entry:
            entry["checked"] = today.isoformat()
            meta[t] = entry
            fetched += 1
        time.sleep(0.4)
    with open(META, "w") as fh:
        json.dump(dict(sorted(meta.items())), fh, indent=0)
    print(f"meta refreshed for {fetched} of {len(stale)} stale tickers")
    return meta


def money_market_growth(start, end, previous):
    url = "https://fred.stlouisfed.org/graph/fredgraph.csv?id=DTB3&cosd=" + (start - dt.timedelta(days=20)).isoformat()
    try:
        raw = urllib.request.urlopen(url, timeout=60).read().decode()
        rates = {}
        for row in csv.DictReader(io.StringIO(raw)):
            v = num(row.get("DTB3"))
            day = row.get("observation_date") or row.get("DATE")
            if v is not None and day:
                rates[dt.date.fromisoformat(day)] = v / 100
        growth, rate, d = 1.0, None, start - dt.timedelta(days=20)
        while d < end:
            if d in rates:
                rate = rates[d]
            if d >= start and rate is not None:
                growth *= 1 + max(rate - MMF_FEE, 0) / 365
            d += dt.timedelta(days=1)
        latest = max(rates) if rates else None
        return {"growth": round(growth, 6),
                "current_rate": round(max(rates[latest] - MMF_FEE, 0) * 100, 2) if latest else None,
                "source": "3-month U.S. Treasury bill rate (FRED series DTB3) minus a 0.25% fund fee, compounded daily"}
    except Exception as e:
        print("FRED download failed:", e)
        return previous


def main():
    today = dt.datetime.now(ZoneInfo("America/Chicago")).date()
    fixed = CONFIG.get("fixed_start_date")
    fixed_end = CONFIG.get("fixed_end_date")
    # "end" is the day stocks are valued ("today" on the site). Freezing it keeps every
    # student's numbers the same for the whole assignment.
    end = min(dt.date.fromisoformat(fixed_end), today) if fixed_end else today
    target = dt.date.fromisoformat(fixed) if fixed else five_years_ago(end)

    tickers = [c["ticker"] for c in COMPANIES] + ["SPY"]
    frames = download(tickers, (target - dt.timedelta(days=14)).isoformat(),
                      (end + dt.timedelta(days=1)).isoformat())

    previous = {}
    if os.path.exists(OUT):
        try:
            previous = json.load(open(OUT))
        except Exception:
            pass

    summaries = {}
    skipped = []
    for c in COMPANIES:
        t = c["ticker"]
        s = summarize(frames[t], target, end) if t in frames else None
        if s:
            summaries[t] = s
        else:
            skipped.append(t)
    meta = update_meta(list(summaries), {t: s["p1"] for t, s in summaries.items()}, today, target)

    stocks = {}
    for c in COMPANIES:
        t = c["ticker"]
        if t not in summaries:
            continue
        s = summaries[t]
        m = meta.get(t, {})
        entry = {"n": c["name"], "a": c.get("aka", ""), "p0": s["p0"], "f": s["f"],
                 "p1": s["p1"], "sp": s["sp"], "sec": m.get("sector", ""), "d": s["d"], "nd": s["nd"]}
        if m.get("shares"):
            # value of the whole company (billions of $): today, and about what it was on the start date
            entry["c1"] = round(m["shares"] * s["p1"] / 1e9, 2)
            estimate = m["shares"] * s["p0"] / s["f"]  # today's share count at the old price
            c0 = estimate
            if m.get("shares0"):
                # Yahoo's share history may or may not be split-adjusted; use whichever reading
                # is closer to the rough estimate. This fixes companies that issued or bought
                # back lots of shares since then (e.g. AMC, GameStop).
                a = m["shares0"] * s["p0"]          # unadjusted share count
                b = m["shares0"] * s["p0"] / s["f"]  # split-adjusted share count
                c0 = min((a, b), key=lambda v: abs(math.log(v / estimate)))
            entry["c0"] = round(c0 / 1e9, 2)
        override = CONFIG.get("start_cap_overrides_billions", {}).get(t)
        if override:
            entry["c0"] = override
        if "SPY" in frames:
            entry["b"] = weekly_beta(frames[t], frames["SPY"], dt.date.fromisoformat(s["d0"]))
        stocks[t] = entry
    # When the dates are frozen, never lose a company (or change the S&P sector pie) because of a
    # one-day download hiccup: students may already own it. Reuse what we had for the same dates.
    same_dates = bool(fixed_end) and previous.get("start_date") == target.isoformat() and previous.get("frozen")
    if same_dates:
        for t, old in previous.get("stocks", {}).items():
            if t not in stocks:
                stocks[t] = old
                print("kept from previous run:", t)
        skipped = [t for t in skipped if t not in stocks]
    spy = summarize(frames["SPY"], target, end) if "SPY" in frames else None
    if not spy and same_dates and previous.get("spy"):
        spy = {"d0": previous["trade_date"], "d1": previous["as_of"], **previous["spy"]}
    if not spy or len(stocks) < 50:
        raise SystemExit(f"Too little data downloaded ({len(stocks)} stocks); keeping old prices.json")

    result = {
        "frozen": bool(fixed_end),
        "start_date": target.isoformat(),      # "5 years ago today"
        "trade_date": spy["d0"],                # last market close on/before that date
        "as_of": spy["d1"],                     # most recent market close
        "generated": dt.datetime.now(ZoneInfo("America/Chicago")).isoformat(timespec="minutes"),
        "budget": CONFIG.get("budget", 3000),
        "min_stocks": CONFIG.get("min_stocks", 8),
        "max_stocks": CONFIG.get("max_stocks", 15),
        "spy": {"p0": spy["p0"], "f": spy["f"], "p1": spy["p1"], "d": spy["d"]},
        "dividends_reinvested": True,
        "money_market": money_market_growth(dt.date.fromisoformat(spy["d0"]),
                                            dt.date.fromisoformat(spy["d1"]),
                                            previous.get("money_market")),
        "sp500_sectors": previous["sp500_sectors"] if same_dates and previous.get("sp500_sectors") else sp500_sectors(today),
        "stocks": dict(sorted(stocks.items(), key=lambda kv: kv[1]["n"].lower())),
        "skipped": skipped,
    }
    snap = f"{result['trade_date']}_{result['as_of']}"
    result["snap"] = snap
    os.makedirs(ARCHIVE, exist_ok=True)
    arch = os.path.join(ARCHIVE, snap + ".json")
    if os.path.exists(arch):
        # Students may already be using this day's prices: never change them. Serve the same file.
        result = json.load(open(arch))
        print("snapshot", snap, "already exists; keeping it unchanged")
    else:
        with open(arch, "w") as fh:
            json.dump(result, fh, separators=(",", ":"))
    with open(OUT, "w") as fh:
        json.dump(result, fh, separators=(",", ":"))
    # remove snapshots older than KEEP_DAYS (by their "today" date)
    for name in os.listdir(ARCHIVE):
        try:
            as_of = dt.date.fromisoformat(name.split("_")[1][:10])
        except (IndexError, ValueError):
            continue
        if (today - as_of).days > KEEP_DAYS:
            os.remove(os.path.join(ARCHIVE, name))
            print("removed old snapshot", name)
    print(f"start {result['trade_date']}  as of {result['as_of']}  stocks {len(stocks)}  skipped {skipped}")


if __name__ == "__main__":
    main()
