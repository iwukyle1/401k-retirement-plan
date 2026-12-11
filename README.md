# 401k Retirement Plan — Transitional Math QLS

A classroom stock-picking simulation for Transitional Math QLS at Argo Community High School (Summit, IL).
Created by Kyle Stern.

Students start 5 years in the past with $3,000 in their 401k, buy 8–15 stocks at that day's closing
prices, spend as close to $3,000 as they can (leftover money can go in a high-yield money market), and
then see what their portfolio is worth today.

## How the prices stay current
`.github/workflows/update-prices.yml` runs every morning and every weekday after the market closes.
It runs `scripts/update_prices.py`, which downloads closing prices from Yahoo Finance and writes `data/prices.json`.
You can also run it any time from the **Actions** tab → *Update stock prices* → *Run workflow*.

## Settings (`data/config.json`)
- `budget` — starting money (3000)
- `min_stocks` / `max_stocks` — 8 and 15
- `years_back` — how far back the start date is (5)
- `fixed_start_date` and `fixed_end_date` — `null` (the default) means the site **updates every day**: new students
  start "5 years ago today" with the latest closing prices. Each day's prices are also saved in `data/archive/`,
  and a student who has started keeps using the prices from the day they began (until they finish or click
  Start over), so their answers never change. Snapshots older than 180 days are deleted.
  To put everyone on the same prices instead, set both dates (the end date must be a day the market was open).

## Adding companies
Add a line to `data/companies.json` with the stock symbol, company name and other names students might type.
Companies that weren't trading on the start date, or that have since been bought out, are left out automatically.
