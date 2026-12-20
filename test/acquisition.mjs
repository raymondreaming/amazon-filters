// Live acquisition test (about 5 minutes): runs the scanner inside a real
// primevideo.com page.
// 1. Full discovery: counts movie/TV x Prime/free lists across all seed pages.
// 2. A small real scan (Westerns hub only) that is stopped mid-list, then
//    resumed to completion; checks movies and TV seasons with Amazon ratings.
//
// Usage: PLAYWRIGHT_DIR=<dir containing node_modules/playwright-core> node test/acquisition.mjs
import { createRequire } from "node:module";
import path from "node:path";
import assert from "node:assert/strict";

const require = createRequire(path.join(process.env.PLAYWRIGHT_DIR || process.cwd(), "/"));
const { chromium } = require("playwright-core");
const step = (msg) => console.log(`${new Date().toISOString().slice(11, 19)} ${msg}`);

const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ locale: "en-US" })).newPage();
await page.goto("https://www.primevideo.com/storefront/movie", { waitUntil: "domcontentloaded" });
await page.addScriptTag({ path: path.join(import.meta.dirname, "../extension/catalog.js") });

try {
	const discovery = await page.evaluate(async () => {
		const state = PrimeCatalog.newState(null);
		const started = Date.now();
		// Stop as soon as discovery has produced the queue.
		await PrimeCatalog.createScanner().scan({ state, shouldStop: () => Boolean(state.queue) });
		const counts = {};
		for (const r of state.queue) counts[`${r.kind}/${r.offer}`] = (counts[`${r.kind}/${r.offer}`] || 0) + 1;
		return { lists: state.queue.length, counts, warnings: state.discoveryWarnings, seconds: (Date.now() - started) / 1000, labels: state.queue.map((r) => r.label) };
	});
	step(`discovery: ${discovery.lists} lists in ${discovery.seconds.toFixed(0)}s ${JSON.stringify(discovery.counts)}; warnings: ${discovery.warnings.length ? discovery.warnings.join(" | ") : "none"}`);
	for (const key of ["movie/prime", "movie/free", "tv/prime", "tv/free"]) assert.ok(discovery.counts[key] > 0, `no ${key} lists found`);
	assert.ok(discovery.labels.some((l) => l.startsWith("/storefront/movie")), "storefront rows missing");
	assert.ok(discovery.counts["movie/prime"] + discovery.counts["movie/free"] >= 60, "far fewer movie lists than the 80 found before");

	const mini = await page.evaluate(async () => {
		const C = PrimeCatalog;
		const state = C.newState(null);
		state.discovery.pending = ["/genre/western"];
		const scanner = C.createScanner();
		let pages = 0;
		let stopAt = null;
		// Stop mid-scan: after a few loaded pages once lists are queued.
		await scanner.scan({ state, onProgress: () => state.queue && pages++, shouldStop: () => (stopAt ??= state.queue && pages >= 6 ? Date.now() : null) !== null });
		const paused = { finished: Boolean(state.finishedAt), queued: state.queue.length, items: Object.keys(state.items).length };
		const resumedFrom = JSON.parse(JSON.stringify(state)); // what storage would hold
		const done = await scanner.scan({ state: resumedFrom });
		const items = Object.values(done.items);
		const tv = items.filter((i) => i.kind === "tv");
		return {
			paused,
			finished: Boolean(done.finishedAt),
			slices: done.slices.length,
			failed: done.failed.length,
			movies: items.filter((i) => i.kind === "movie").length,
			tv: tv.length,
			ratedTv: tv.filter((i) => i.rating !== null).length,
			seasonSamples: tv.filter((i) => i.season).slice(0, 4).map((i) => `${i.title} · ${i.season} ★${i.rating} (${i.ratingCount})`),
			unparsedTv: tv.filter((i) => !i.season).slice(0, 4).map((i) => i.title),
			// Covers are stored compactly and expand to full Amazon image URLs.
			badImages: items.filter((i) => !i.image || /^https?:/.test(i.image) || !C.imageUrl(i).startsWith("https://m.media-amazon.com/images/")).length,
		};
	});
	step(`mini scan paused: ${JSON.stringify(mini.paused)}`);
	assert.equal(mini.paused.finished, false);
	assert.ok(mini.paused.queued > 0, "stop should leave lists queued");
	step(`mini scan resumed: finished=${mini.finished}, ${mini.slices} lists, ${mini.failed} failed, ${mini.movies} movies, ${mini.tv} TV seasons (${mini.ratedTv} rated)`);
	step(`season samples: ${mini.seasonSamples.join("; ")}; TV titles without a season label: ${mini.unparsedTv.join("; ") || "none"}`);
	assert.ok(mini.finished && mini.movies > 100 && mini.tv > 50 && mini.ratedTv > 0);
	assert.equal(mini.badImages, 0);
	console.log("PASS");
} finally {
	await browser.close();
}
