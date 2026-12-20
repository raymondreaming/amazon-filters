// Independent coverage check for a finished scan (test/last-scan.json, written by e2e.mjs).
// Loads Prime/free movie lists from Amazon's curated collection pages, which the
// scanner never uses as seeds, and reports how many of their movies the scan missed.
//
// Usage: PLAYWRIGHT_DIR=<dir containing node_modules/playwright-core> node test/coverage.mjs
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";

const require = createRequire(path.join(process.env.PLAYWRIGHT_DIR || process.cwd(), "/"));
const { chromium } = require("playwright-core");
const scan = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "last-scan.json"), "utf8"));
if (!scan.items) throw new Error("test/last-scan.json predates TV support; run test/e2e.mjs for a fresh scan first");
const sources = ["/collection/newandupcoming", "/collection/Awards", "/collection/holidayhub", "/collection/primerolatino", "/collection/BHM", "/collection/AccessibleCollection", "/collection/inspire-and-uplift", "/collection/Musicvideosandconcerts", "/collection/obsessionisinsession"];

const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "en-US" })).newPage();
await page.goto("https://www.primevideo.com/storefront/movie", { waitUntil: "domcontentloaded" });
await page.addScriptTag({ path: path.join(import.meta.dirname, "../extension/catalog.js") });
const lists = await page.evaluate(async (sources) => {
	const scanner = PrimeCatalog.createScanner();
	// Discovery only, over the collection pages instead of the scanner's seeds.
	const state = PrimeCatalog.newState(null);
	state.discovery.pending = sources;
	await scanner.scan({ state, shouldStop: () => Boolean(state.queue) });
	const out = [];
	for (const row of state.queue) {
		const ids = [];
		const result = await scanner.loadGrid(row, (entities) => ids.push(...entities.filter((e) => e.entityType === "Movie" || e.entityType === "TV Show").map((e) => [e.titleID, e.title, e.customerReviews ? e.customerReviews.value : null])), () => false);
		out.push({ source: row.label.split(":")[0], title: row.label.slice(row.label.indexOf(":") + 2), offer: `${row.kind}/${row.offer}`, capped: result.capped, ids });
	}
	return out;
}, sources);
await browser.close();

// Titles can appear in several lists; count each once.
const checked = new Map();
for (const list of lists) {
	const gone = list.ids.filter(([id]) => !scan.items[id]);
	for (const [id, title, rating] of list.ids) checked.set(id, { title, rating, missing: !scan.items[id] });
	console.log(`${list.source} · ${list.title} (${list.offer}${list.capped ? ", capped" : ""}): ${list.ids.length} titles, ${gone.length} not in scan${gone.length ? ` e.g. ${gone.slice(0, 3).map(([, t, r]) => `${t} ★${r ?? "unrated"}`).join("; ")}` : ""}`);
}
const all = [...checked.values()];
const rated = all.filter((t) => t.rating !== null);
const pct = (part, whole) => `${((100 * part) / Math.max(whole, 1)).toFixed(1)}%`;
const found = (xs) => xs.filter((t) => !t.missing).length;
console.log(`\nIndependent lists: ${lists.length}; unique titles: ${all.length}, found ${found(all)} (${pct(found(all), all.length)}); rated titles: ${rated.length}, found ${found(rated)} (${pct(found(rated), rated.length)}); missing and rated ≥4.2: ${rated.filter((t) => t.missing && t.rating >= 4.2).length}`);
