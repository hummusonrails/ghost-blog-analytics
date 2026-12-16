## Ghost blog analytics

Scripts that pull stats from the Ghost Admin API and Ghost's Tinybird web analytics.

- `newsletter-stats.js`: member and subscriber growth, newsletter performance and site traffic for a date range, written to an Excel workbook.
- `analytics.js`: page views and visits for every post published in the last 12 months, written to two CSVs (aggregate and daily) plus a console table.

### Setup
- Node 18+
- `.env` with `GHOST_URL` (or `GHOST_ADMIN_URL`), `GHOST_ADMIN_KEY`, optional `TIMEZONE` (defaults to `Etc/UTC`).
- Install deps: `npm install`

### Env vars
- `GHOST_URL`: URL of your Ghost blog
- `GHOST_ADMIN_KEY`: Staff API key from Ghost Admin from Settings -> Staff -> Your Profile

### Newsletter and subscriber stats
- `node newsletter-stats.js` covers the current half year (January to June, or July to December).
- `node newsletter-stats.js --from=2026-07-01 --to=2026-12-31` covers any range. Data stops at today when the range runs past it.
- Writes `exports/ghost-stats-<from>-to-<through>.xlsx` with these sheets:
  - Summary: members and subscribers at the start and end, net growth, signups, subscribes and unsubscribes, and delivery, open and click rates per newsletter
  - Monthly: the same figures by month, plus site visits and pageviews
  - Emails: every newsletter send with sent, delivered, failed, opens, open rate, clicks and click rate
  - Daily: members, subscribers per newsletter, subscribes, unsubscribes and site traffic for each day
  - Signup sources, Unsubscribe sources, Traffic sources and Top posts

Open rate is unique opens divided by recipients and click rate is unique clickers divided by recipients, the same way Ghost Admin calculates them.

### Post traffic
- `node analytics.js`
- Outputs `analytics-aggregate-<timestamp>.csv` and `analytics-daily-<timestamp>.csv` in the repo root.

### License
MIT
