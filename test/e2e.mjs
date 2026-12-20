// End-to-end test: loads the unpacked extension into Chromium, opens the panel
// on primevideo.com, checks the scan lifecycle live (immediate discovery and
// stop feedback, pause, resume), runs a real catalog scan from the panel, and
// checks results, types, sorts and filters against hand-verified titles.
//
// Usage: PLAYWRIGHT_DIR=<dir containing node_modules/playwright-core> node test/e2e.mjs
// Set REUSE_SCAN=1 to load test/last-scan.json instead of the full scan (the
// live lifecycle check still runs). A movies-only v1 file exercises migration.
import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import assert from "node:assert/strict";

const require = createRequire(path.join(process.env.PLAYWRIGHT_DIR || process.cwd(), "/"));
const { chromium } = require("playwright-core");
const extension = path.resolve(import.meta.dirname, "../extension");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "star-filter-"));

const context = await chromium.launchPersistentContext(profile, {
	channel: "chromium", // full Chromium in new headless mode; the headless shell cannot load extensions
	headless: true,
	locale: "en-US",
	viewport: { width: 1440, height: 900 },
	args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
const step = (msg) => console.log(`${new Date().toISOString().slice(11, 19)} ${msg}`);
try {
	const worker = context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker"));
	step(`extension loaded: ${worker.url()}`);
	const page = await context.newPage();
	page.on("console", (m) => m.text().startsWith("[star-filter]") && /found|failed|retrying/.test(m.text()) && step(m.text()));
	await page.goto("https://www.primevideo.com/storefront/movie#star-filter", { waitUntil: "domcontentloaded" });
	const panel = page.locator("#prime-star-filter");
	const headline = panel.locator("#headline");
	const scanButton = panel.locator("#scan");
	await scanButton.waitFor();
	assert.equal(await headline.innerText(), "No scan yet");
	assert.equal(await panel.locator("#minRating").inputValue(), "4.2");
	assert.equal(await panel.locator("#sort").inputValue(), "balanced");
	step("panel opened: idle state, 4.2 threshold, confidence-aware sort by default");

	// Toolbar-button path: the worker sends the toggle message to the tab.
	const toggle = () => worker.evaluate(async () => chrome.tabs.sendMessage((await chrome.tabs.query({ url: "https://www.primevideo.com/*" }))[0].id, "toggle-star-filter"));
	await toggle();
	assert.equal(await panel.evaluate((el) => el.style.display), "none");
	await toggle();
	assert.equal(await panel.evaluate((el) => el.style.display), "block");
	step("toolbar toggle hides and shows the panel");

	// Lifecycle, live: feedback must be immediate, not after the discovery phase.
	await scanButton.click();
	await page.waitForFunction(() => /^Finding lists/.test(document.querySelector("#prime-star-filter").shadowRoot.querySelector("#headline").textContent), null, { timeout: 2000 });
	step(`after Scan: "${await headline.innerText()}" / "${await panel.locator("#detail").innerText()}"`);
	await page.waitForTimeout(4000);
	await scanButton.click();
	const stopClicked = Date.now();
	await page.waitForFunction(() => document.querySelector("#prime-star-filter").shadowRoot.querySelector("#headline").textContent === "Stopping…", null, { timeout: 1000 });
	assert.ok(await scanButton.isDisabled());
	step(`Stop: "Stopping…" shown within ${Date.now() - stopClicked} ms`);
	await page.waitForFunction(() => document.querySelector("#prime-star-filter").shadowRoot.querySelector("#headline").textContent === "Scan paused", null, { timeout: 60000 });
	step(`paused ${((Date.now() - stopClicked) / 1000).toFixed(1)} s after Stop: "${await panel.locator("#detail").innerText()}"; button "${await scanButton.innerText()}"`);
	assert.equal(await scanButton.innerText(), "Resume scan");
	const paused = await worker.evaluate(async () => (await chrome.storage.local.get("scan")).scan);
	assert.ok(paused.discovery && paused.discovery.pending.length < 22, "a paused discovery is saved with its progress");

	const started = Date.now();
	if (process.env.REUSE_SCAN) {
		const saved = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "last-scan.json"), "utf8"));
		await worker.evaluate((scan) => chrome.storage.local.set({ scan }), saved);
		await page.reload({ waitUntil: "domcontentloaded" });
		step(`reusing test/last-scan.json (version ${saved.version || 1})`);
	} else {
		await scanButton.click(); // Resume: continues discovery, then loads every list
		await page.waitForFunction(() => /^Loading lists/.test(document.querySelector("#prime-star-filter").shadowRoot.querySelector("#headline").textContent), null, { timeout: 180000 });
		step(`resumed: "${await headline.innerText()}"`);
		// Progress is saved during the scan, not only at the end.
		await page.waitForTimeout(40000);
		const mid = await worker.evaluate(async () => (await chrome.storage.local.get("scan")).scan);
		assert.ok(Object.keys(mid.items).length > 0 && !mid.finishedAt, "progress is saved while scanning");
		step(`saved mid-scan: ${Object.keys(mid.items).length} titles`);
	}
	await page.waitForFunction(() => /^Scan complete/.test(document.querySelector("#prime-star-filter")?.shadowRoot.querySelector("#headline").textContent), null, { timeout: 0, polling: 5000 });
	step(`scan done in ${((Date.now() - started) / 60000).toFixed(1)} min: ${await panel.locator("#detail").innerText()}`);
	const stored = (await worker.evaluate(async () => chrome.storage.local.get("scan"))).scan;
	if (!process.env.REUSE_SCAN) fs.writeFileSync(path.join(import.meta.dirname, "last-scan.json"), JSON.stringify(stored));
	const items = Object.values(stored.items || stored.movies);
	const legacy = !stored.version;
	step(`coverage: ${await panel.locator("#coverageSummary").textContent()}`);

	// Hand-verified on Amazon (Dec 2026).
	for (const [title, rating] of [["The Beekeeper", 4.7], ["Good Will Hunting", 4.7], ["The Accountant 2", 4.2]]) {
		const found = items.filter((m) => m.title === title);
		assert.ok(found.some((m) => m.rating === rating && m.offers.includes("prime")), `${title} ★${rating} (Prime) missing; got ${found.map((m) => m.rating)}`);
	}
	assert.ok(items.some((m) => m.title === "Wonka" && m.offers.includes("prime")), "Wonka (kids-flagged Prime title) missing");
	step("ok: hand-verified titles and kids-flagged Wonka present");

	const count = async () => Number((await panel.locator("#count").innerText()).match(/[\d,]+/)[0].replace(/,/g, ""));
	const cards = async (n = 60) => panel.locator(".card").evaluateAll((els, n) => els.slice(0, n).map((el) => ({ kind: el.querySelector(".kind").textContent, title: el.querySelector(".title").textContent, sub: el.querySelector(".sub").textContent, stars: Number(el.querySelector(".stars").textContent.replace(/[^\d.]/g, "")), count: Number(el.querySelector(".count").textContent.replace(/\D/g, "")), adjusted: Number((el.querySelector(".adjusted")?.textContent || "").replace(/[^\d.]/g, "")) || null })), n);
	const nonIncreasing = (xs) => xs.every((x, i) => i === 0 || xs[i - 1] >= x);

	// Threshold semantics: raw Amazon stars >= 4.2 and the minimum-ratings control.
	const rated = items.filter((m) => m.rating !== null);
	const expectedDefault = rated.filter((m) => m.rating >= 4.2).length;
	assert.equal(await count(), expectedDefault);
	assert.ok((await cards(200)).every((c) => c.stars >= 4.2));
	await panel.locator("#minCount").fill("100");
	assert.ok((await cards(200)).every((c) => c.count >= 100));
	assert.equal(await count(), rated.filter((m) => m.rating >= 4.2 && m.ratingCount >= 100).length);
	await panel.locator("#minCount").fill("0");
	step(`ok: ${expectedDefault} titles ≥4.2★; min-ratings filter exact`);

	// Confidence-aware default vs raw Amazon stars.
	const balanced = await cards(60);
	assert.ok(nonIncreasing(balanced.map((c) => c.adjusted)), "best match is ordered by the adjusted score");
	assert.ok((await panel.locator("#adjustedNote").innerText()).includes("not an Amazon rating"));
	await panel.locator("#sort").selectOption("rating");
	const raw = await cards(60);
	assert.ok(nonIncreasing(raw.map((c) => c.stars)) && raw[0].stars === 5, "raw sort keeps Amazon's highest stars first");
	assert.ok((await panel.locator(".adjusted").count()) === 0, "adjusted score only shown for the derived sort");
	// Where do titles with fewer than 10 ratings first appear in the first 600 cards?
	const firstFew = async () => {
		for (let i = 0; i < 4; i++) await panel.locator("#more").evaluate((b) => b.click()) /* auto-load moves the button while scrolling */;
		return (await cards(600)).findIndex((c) => c.count < 10);
	};
	const rawFew = await firstFew();
	await panel.locator("#sort").selectOption("balanced");
	const balancedFew = await firstFew();
	step(`ok: first title with <10 ratings — raw stars: #${rawFew + 1}; best match: ${balancedFew < 0 ? "not in the top 600" : `#${balancedFew + 1}`} (top: ${balanced[0].title} ★${balanced[0].stars} × ${balanced[0].count} → adjusted ${balanced[0].adjusted})`);
	assert.ok(rawFew >= 0 && (balancedFew < 0 || balancedFew > rawFew * 3));
	for (const [sort, key] of [["count", "count"], ["newest", "year"]]) {
		await panel.locator("#sort").selectOption(sort);
		const xs = await cards(60);
		const values = key === "year" ? xs.map((c) => Number((c.sub.match(/\b(19|20)\d\d\b/) || [0])[0])) : xs.map((c) => c.count);
		assert.ok(nonIncreasing(values), `${sort} order`);
	}
	await panel.locator("#sort").selectOption("balanced");
	step("ok: most ratings and newest release orders");

	// Type control.
	const kindCount = async (k) => Number((await panel.locator(`[data-kind=${k}] small`).innerText()).replace(/,/g, ""));
	const [movies, tv] = [await kindCount("movie"), await kindCount("tv")];
	assert.equal(movies + tv, expectedDefault);
	await panel.locator("[data-kind=tv]").click();
	assert.equal(await count(), tv);
	if (legacy) {
		assert.equal(tv, 0);
		assert.match(await panel.locator("#detail").innerText(), /before TV support/);
		step("ok: movies-only v1 scan migrated; TV shows 0 and a rescan notice");
	} else {
		assert.ok(tv > 0 && (await cards(100)).every((c) => c.kind === "TV"));
		const season = (await cards(100)).find((c) => /Season|Series/.test(c.sub));
		assert.ok(season, "TV cards show their season");
		step(`ok: TV filter shows ${tv} seasons only, e.g. ${season.title} · ${season.sub}`);
	}
	await panel.locator("[data-kind=movie]").click();
	assert.equal(await count(), movies);
	assert.ok((await cards(100)).every((c) => c.kind === "Movie"));
	await panel.locator("[data-kind=all]").click();
	step(`ok: type control — ${movies} movies, ${tv} TV seasons`);

	await panel.locator("#query").fill("Good Will Hunting");
	await page.waitForTimeout(300); // search is debounced
	assert.match((await cards(1))[0].title, /Good Will Hunting/);
	assert.equal((await cards(1))[0].stars, 4.7);
	await panel.locator("#query").fill("");
	await page.waitForTimeout(300);

	// Every match is reachable.
	while (await panel.locator("#more").isVisible()) await panel.locator("#more").evaluate((b) => b.click()) /* auto-load moves the button while scrolling */;
	assert.equal(await panel.locator(".card").count(), expectedDefault);
	step(`ok: all ${expectedDefault} matches reachable via Show more`);

	await page.reload({ waitUntil: "domcontentloaded" });
	await panel.locator("#count").waitFor();
	await page.waitForFunction(() => /match/.test(document.querySelector("#prime-star-filter").shadowRoot.querySelector("#count").textContent));
	assert.equal(await count(), expectedDefault, "results persist across reloads");
	step("ok: results persist after reload");
	await page.screenshot({ path: path.join(import.meta.dirname, "panel.png") });
	await page.setViewportSize({ width: 430, height: 900 });
	await page.screenshot({ path: path.join(import.meta.dirname, "panel-narrow.png") });
	console.log("PASS");
} finally {
	await context.close();
	fs.rmSync(profile, { recursive: true, force: true });
}
