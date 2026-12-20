# Amazon Filters: Prime Video Star Filter

A Manifest V3 extension for Chromium browsers (Dia, Chrome, Edge, Brave). It lists every Prime Video **movie and TV season** that is **included with Prime or free with ads**, filtered and ranked by **Amazon's own customer star ratings**.

Ratings come from Prime Video's own data. The extension doesn't use IMDb, Rotten Tomatoes or any other source.

## Features

- **Full catalog.** It scans Prime Video's movie and TV lists, not just the titles on screen.
- **Amazon ratings.** Each card shows Amazon's average stars and its number of ratings. TV is rated per season, as on Amazon.
- **Filters.** Type (movies or TV), minimum stars (default 4.2), minimum number of ratings, release-year range, genre, Included with Prime, Free with ads, and title search.
- **Sorts.** Best match (confidence-adjusted), highest Amazon stars, most ratings, newest or oldest release, newest to your scans, and title.
- **Clear scan status.** The panel reports each stage (finding lists, loading, stopping, paused, retrying, error, complete) as it happens. Progress is saved, and a stopped scan resumes where it left off.
- **Coverage report.** It shows which lists hit Amazon's 999-title limit, which failed, and what that means for completeness.

## Install

1. Clone or download this repository.
2. Open `chrome://extensions` (Dia uses the same page) and turn on **Developer mode**.
3. Click **Load unpacked** and select the `extension` folder.

To update, replace the files and click the reload icon on the extension's card. Reloading cuts off any scan running in an open tab; that scan keeps only what it saved in the last 15 seconds.

## Usage

1. Click the toolbar button. It opens primevideo.com with the panel showing; on a Prime Video tab it shows or hides the panel.
2. Press **Scan catalog**. List-finding takes about a minute; the full scan takes about 25 minutes. You can browse results while it runs.
3. Filter and sort. Results load as you scroll, and the count always shows the full total.
4. Click a card to open the title on Prime Video. Rescan occasionally, since the catalog and ratings change.

## Ranking

Thousands of titles show a perfect 5.0 from only a few ratings. In one scan, 2,124 of the 2,234 titles rated 5.0 had fewer than 10. **Best match** (the default sort) ranks by a Bayesian average:

```
adjusted = (n × stars + 25 × catalog_mean) / (n + 25)
```

Each title counts as if it also had 25 ratings at the catalog average (about 3.96 stars); 25 is roughly the median number of ratings per title.

| Amazon stars | Ratings | Adjusted |
|---|---|---|
| 5.0 | 5 | 4.13 |
| 4.8 | 120 | 4.66 |
| 4.7 | 56,623 | 4.70 |
| any | 0 or missing | catalog mean |

The adjusted score is derived by this extension and is **not an Amazon rating**. It only affects ordering: the star threshold and the minimum-ratings filter always use Amazon's raw values. **Highest Amazon stars** keeps the raw order.

## How it works

1. **Find the lists.** The scanner reads 22 seed pages: the genre hubs, Kids, and the Movies and TV storefronts. Each page embeds its data as JSON, and each row's "See more" link encodes an Amazon search query. The scanner keeps the movie and TV lists restricted to Included with Prime or free with ads.

   Seed pages are read **without cookies**. Signed in, Amazon personalises them and drops most catalog rows. A signed-in scan found 20 lists where a cookie-less read finds 159.
2. **Load each list.** It pages through `/api/paginateCollection`, three lists at a time, with the user's session.
3. **Get past the 999-title limit.** Amazon stops every list at 999 titles. A list that hits the limit while still finding new titles is split once using Amazon's own genre filters. A second level of splitting was measured and found almost nothing (2 titles from 330 more lists).

Scans run inside the primevideo.com tab, because Amazon returns empty pages to paging requests made from outside the site.

## Limitations

- **Completeness can't be proven.** Amazon publishes no catalog total. See the panel's Coverage section and the measured coverage below.
- **No date added.** Prime Video exposes release dates but not when a title joined Prime. "Newest to your scans" uses the date this extension first saw a title, so it becomes meaningful only after a rescan.
- **Indian cinema** is excluded by Amazon's genre-hub queries, so those titles are the likeliest to be missing.
- **"Free" means** included with Prime or free with ads. Paid channels and rentals aren't included.
- **TV counts are per season,** matching how Amazon lists and rates TV.
- **US only.** It was built and tested on the US site, and tested signed out.
- **Private interface.** It relies on Prime Video's private web interface, so a site redesign can break scanning.

**Measured results (US, signed out, December 2026):**

- **Full scan:** 25 minutes, 692 lists, 32,532 titles (26,195 movies and 6,337 TV seasons). 11,092 are rated 4.2★ or higher. No lists failed; 58 hit the 999-title limit while still finding new titles.
- **Independent check:** `test/coverage.mjs` loaded ten curated collection lists the scanner never reads. The scan contained 225 of their 242 rated titles (93%). Ten missing titles were rated 4.2★ or higher, mostly older arthouse, Indian and newly added titles. Unrated new arrivals account for most of the remaining misses.

## Development

There is no build step. Tests use a local copy of `playwright-core` (nothing is installed by this project):

```sh
node test/unit.mjs                                    # offline: ranking, parsing, migration
PLAYWRIGHT_DIR=<dir with node_modules> node test/acquisition.mjs   # live list-finding + stop/resume (~1 min)
PLAYWRIGHT_DIR=<dir with node_modules> node test/e2e.mjs           # extension end to end, full scan
REUSE_SCAN=1 PLAYWRIGHT_DIR=<dir with node_modules> node test/e2e.mjs  # UI only, reuses test/last-scan.json
PLAYWRIGHT_DIR=<dir with node_modules> node test/coverage.mjs      # independent coverage check
```

| Path | Purpose |
|---|---|
| `extension/manifest.json` | Manifest V3. Permissions: `storage`, `unlimitedStorage`, and host access to `www.primevideo.com` only |
| `extension/catalog.js` | Scanner: list-finding, loading, splitting, coverage, migration, ranking |
| `extension/panel.js` | The in-page panel: status, controls, results |
| `extension/background.js` | Toolbar button |
| `test/` | Unit, live acquisition, end-to-end and coverage tests. `test/last-scan.json` (written by the end-to-end test) is git-ignored |
