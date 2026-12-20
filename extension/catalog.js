// Prime Video catalog scanner. Plain script: loaded as a content script on
// primevideo.com, injected into real pages by the tests, and required by the
// Node unit test, so all of them run the identical logic. (Amazon answers
// paging calls from non-browser clients with empty pages, so scans must run
// inside the site.)
//
// How the catalog is reached (verified against primevideo.com, Dec 2026):
// - Every page embeds its data as JSON in <script id="dv-web-page-hydration-data">.
//   Each title carries the Amazon customer rating in `customerReviews.value`
//   and `.count`. Movies are `entityType: "Movie"`; TV appears as seasons
//   (`entityType: "TV Show"`, title "Series - Season N"), each rated separately.
// - Seed pages (genre hubs, Kids, the Movies and TV storefronts) hold rows such
//   as "Movies", "TV shows", "Free movies" and "Free TV". Each row's "See more"
//   link opens a /browse grid backed by an Amazon search query encoded in
//   `serviceToken`. Further rows load through POST /api/getLandingPage.
//   Seeds are read without cookies: signed in, Amazon personalises these pages
//   and drops most catalog rows (20 lists signed in vs 80 signed out, Dec 2026).
// - Grids page through POST /api/paginateCollection and stop at 999 titles. A
//   capped grid that still found new titles is split once with Amazon's own
//   Genre filter links. A second split level was measured: 330 more lists,
//   35 more minutes, 2 more titles.
// - Amazon exposes release dates but no "date added to Prime", so items record
//   when this extension first saw them (`firstSeen`) instead.
(function () {
	const ORIGIN = "https://www.primevideo.com";
	const CAP = 999;
	// Genre hub id -> the browse page's Genre filter value for the same genre.
	const GENRE_HUBS = {
		action: "Action & Adventure",
		comedy: "Comedy",
		documentary: "Documentary",
		drama: "Drama",
		fantasy: "Fantasy",
		historical: "Historical",
		horror: "Horror",
		romance: "Romance",
		"science-fiction": "Science Fiction",
		suspense: "Suspense",
		anime: "Anime",
		// Not in the site's menu, but served at /genre/<id>:
		kids: "Kids",
		international: "International",
		western: "Westerns",
		"military-and-war": "Military & War",
		lgbtq: "LGBTQ+",
		sports: "Sports",
		arthouse: "Arthouse",
		"special-interest": "Special Interest",
	};
	// The genre hubs' Prime lists exclude titles Amazon flags as kids' titles; the
	// Kids page and the storefronts (including lazily loaded rows) have lists for those.
	const SEED_PAGES = [...Object.keys(GENRE_HUBS).map((hub) => `/genre/${hub}`), "/kids", "/storefront/movie", "/storefront/tv"];
	const ENTITY_TYPE_KIND = { "14069184011": "movie", movieAndMovieBundle: "movie", "14069185011": "tv" };
	const ENTITY_KIND = { Movie: "movie", "TV Show": "tv" };
	const PRIME_WAY = "field-ways_to_watch=12007865011";
	const FREE_WITH_ADS = "field-subscription_id=freewithads";
	// Cover URLs are Amazon composites (artwork + gradient + logo). The plain artwork id
	// alone 403s for some titles, so the full URL is kept, minus constant parts.
	const IMAGE_PREFIX = "https://m.media-amazon.com/images/S/pv-target-images/";
	const IMAGE_PARTS = [
		["~a", "._UR1920,1080_CLs%7C1920,1080%7C/G/bundle/BottomRightCardGradient16x9.png,/G/01/digital/video/merch/subs/benefit-id/"],
		["~b", "%7C0,0,1920,1080+0,0,1920,1080+1578,847,263,156_"],
	];
	// Confidence adjustment: every title is ranked as if it also had this many
	// ratings at the catalog's average star rating (the median title has ~19).
	const PRIOR_RATINGS = 25;
	const VERSION = 2;

	function hydration(html) {
		const match = html.match(/<script id="dv-web-page-hydration-data"[^>]*>([\s\S]*?)<\/script>/);
		if (!match) throw new Error("Prime Video page had no embedded data (blocked, outside a supported region, or the site changed)");
		return JSON.parse(match[1]).init.preparations.body;
	}

	// serviceToken = "v0_" + base64url(protobuf). The search query inside is plain ASCII.
	function tokenQuery(url) {
		const token = new URL(url, ORIGIN).searchParams.get("serviceToken") || "";
		const b64 = token.slice(3).replace(/-/g, "+").replace(/_/g, "/");
		try {
			return atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)).replace(/[^\x20-\x7e]/g, " ");
		} catch {
			return "";
		}
	}

	// What a row's query is restricted to: { offer: "prime" | "free", kind: "movie" | "tv" }, or null.
	function rowScope(query) {
		const types = (query.match(/p_n_entity_type=([^&\s"]*)/) || [, ""])[1].split("|");
		const kinds = new Set(types.map((t) => ENTITY_TYPE_KIND[t]));
		if (kinds.size !== 1 || kinds.has(undefined)) return null;
		const kind = [...kinds][0];
		if (query.includes(PRIME_WAY)) return { offer: "prime", kind };
		if (query.includes(FREE_WITH_ADS)) return { offer: "free", kind };
		// Kids rows say "svod" without a ways-to-watch field; channel rows name a subscription.
		if (query.includes("pv_browse_internal_offer=svod") && !query.includes("field-subscription_id") && !query.includes("field-ways_to_watch")) return { offer: "prime", kind };
		return null;
	}

	function toItem(entity) {
		const kind = ENTITY_KIND[entity.entityType];
		if (!kind || !entity.titleID) return null;
		const full = entity.title || entity.displayTitle || "";
		const series = entity.displayTitle || full;
		// TV seasons: "Reacher - Season 4" with displayTitle "Reacher".
		const season = kind === "tv" && full !== series && full.startsWith(series) ? full.slice(series.length).replace(/^[\s,:\-–]+/, "") : "";
		const reviews = entity.customerReviews;
		const cues = entity.entitlementCues || {};
		const cover = (entity.images && entity.images.cover && entity.images.cover.url) || "";
		return {
			id: entity.titleID,
			kind,
			title: kind === "tv" && season ? series : full,
			season,
			year: entity.releaseYear || "",
			runtime: entity.runtime || "",
			rating: reviews ? reviews.value : null,
			ratingCount: reviews ? reviews.count || 0 : 0,
			image: compactImage(cover),
			// Amazon's own wording for this viewer, e.g. "Included with Prime" or "Watch for free".
			availability: (cues.focusMessage && cues.focusMessage.message) || "",
		};
	}

	function compactImage(url) {
		if (!url.startsWith(IMAGE_PREFIX)) return url;
		let s = url.slice(IMAGE_PREFIX.length);
		for (const [key, part] of IMAGE_PARTS) s = s.replace(part, key);
		return s;
	}

	// Full cover URL at 400px wide.
	function imageUrl(item) {
		if (!item.image || /^https?:/.test(item.image)) return item.image || "";
		let s = item.image;
		for (const [key, part] of IMAGE_PARTS) s = s.replace(key, part);
		return (IMAGE_PREFIX + s).replace(/_\.jpg$/, "_SX400_FMjpg_.jpg");
	}
	const detailUrl = (item) => `${ORIGIN}/detail/${item.id}`;

	// Bayesian average: (n·stars + C·m) / (n + C). Derived here, not an Amazon rating.
	function adjustedRating(item, mean) {
		if (item.rating === null) return null;
		const n = item.ratingCount || 0;
		return (n * item.rating + PRIOR_RATINGS * mean) / (n + PRIOR_RATINGS);
	}

	function newState(previous) {
		const seenBefore = {};
		for (const item of Object.values((previous && previous.items) || {})) seenBefore[item.id] = item.firstSeen;
		return { version: VERSION, startedAt: Date.now(), finishedAt: null, items: {}, slices: [], failed: [], queue: null, discovery: { pending: [...SEED_PAGES], rows: [], warnings: [] }, seenBefore };
	}

	// Saved scans from version 1 (movies only, full URLs) keep working.
	function migrate(saved) {
		if (!saved || saved.version === VERSION) return saved || null;
		const items = {};
		for (const m of Object.values(saved.movies || {})) {
			items[m.id] = { id: m.id, kind: "movie", title: m.title, season: "", year: m.year, runtime: m.runtime, rating: m.rating, ratingCount: m.ratingCount, image: compactImage(String(m.image || "")), availability: m.availability, offers: m.offers, genres: m.genres, firstSeen: saved.startedAt };
		}
		return {
			version: VERSION,
			legacyMoviesOnly: true,
			startedAt: saved.startedAt,
			finishedAt: saved.finishedAt || null,
			items,
			slices: (saved.slices || []).map((s) => ({ ...s, kind: "movie" })),
			failed: [],
			queue: saved.queue ? saved.queue.map((r) => ({ ...r, kind: "movie", added: r.added || 0 })) : [],
			discovery: saved.queue ? null : { pending: [...SEED_PAGES], rows: [], warnings: [] },
			seenBefore: {},
		};
	}

	function createScanner({ fetch = globalThis.fetch, delayMs = 150, concurrency = 3, log = () => {}, onRetry = () => {} } = {}) {
		const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

		async function request(path, init, attempt = 0) {
			const retry = async (reason) => {
				if (attempt >= 4) throw new Error(`${reason} from ${path.slice(0, 60)}`);
				const waitMs = 3000 * 2 ** attempt;
				onRetry({ reason, waitMs, attempt: attempt + 1, of: 4 });
				log(`retrying in ${waitMs / 1000}s (${reason})`);
				await sleep(waitMs);
				return request(path, init, attempt + 1);
			};
			let response;
			try {
				response = await fetch(new URL(path, ORIGIN).href, init);
			} catch (error) {
				return retry(error.message);
			}
			if (response.ok) return response;
			if (response.status === 429 || response.status >= 500) return retry(`HTTP ${response.status}`);
			throw new Error(`HTTP ${response.status} from ${path.slice(0, 60)}`);
		}

		const form = { "content-type": "application/x-www-form-urlencoded", "x-requested-with": "XMLHttpRequest" };

		// All of a seed page's rows: the embedded first screen plus every lazily loaded page.
		async function landingRows(path, shouldStop, warnings) {
			await sleep(delayMs);
			let body = hydration(await (await request(path, { credentials: "omit" })).text());
			const containers = [...(body.containers || [])];
			for (let n = 0; body.pagination && body.pagination.serviceToken && n < 30 && !shouldStop(); n++) {
				const p = body.pagination;
				const params = new URLSearchParams({ pageType: p.contentType, pageId: p.contentId, pageNumber: String(p.pageNumber), pageSize: String(p.pageSize), startIndex: String(p.startIndex), serviceToken: p.serviceToken, targetId: p.targetId, variant: "desktopOSX", payloadScheme: "default" });
				// The scheme and feature fields are required too (400 without them).
				for (const [key, value] of Object.entries(p.queryParameters || {})) {
					if (params.has(key) || key === "contentId" || key === "contentType") continue;
					for (const item of [].concat(value)) params.append(key, String(item));
				}
				await sleep(delayMs);
				try {
					body = await (await request("/api/getLandingPage?", { method: "POST", credentials: "omit", headers: form, body: params })).json();
				} catch (error) {
					warnings.push(`${path}: later rows could not be loaded (${error.message})`);
					break;
				}
				containers.push(...(body.containers || []));
			}
			return containers;
		}

		// Finds every Prime/free-with-ads movie and TV list, one seed page at a time (resumable).
		async function discover(state, onProgress, shouldStop) {
			const d = state.discovery;
			const keys = new Set(d.rows.map((r) => r.key));
			while (d.pending.length && !shouldStop()) {
				const path = d.pending[0];
				const hub = Object.keys(GENRE_HUBS).find((h) => path === `/genre/${h}`);
				let containers = [];
				try {
					containers = await landingRows(path, shouldStop, d.warnings);
				} catch (error) {
					d.warnings.push(`${path}: page could not be read (${error.message})`);
				}
				if (shouldStop()) return; // the page is read again on resume
				for (const container of containers) {
					const url = container.seeMore && container.seeMore.link && container.seeMore.link.url;
					if (!url || !url.includes("serviceToken")) continue;
					const query = tokenQuery(url);
					const scope = rowScope(query);
					const key = query.slice(query.indexOf("qs-offer_type"));
					if (!scope || keys.has(key)) continue;
					keys.add(key);
					d.rows.push({ key, label: `${path}: ${container.title}`, genre: hub || "", applied: hub ? [GENRE_HUBS[hub]] : [], url, ...scope, depth: 0, added: 0 });
				}
				d.pending.shift();
				onProgress(state);
			}
			if (!d.pending.length && !d.rows.length) {
				const warnings = d.warnings.slice(-3).join("; ");
				state.discovery = { pending: [...SEED_PAGES], rows: [], warnings: [] };
				throw new Error(`No Prime Video lists could be found${warnings ? ` (${warnings})` : ""}`);
			}
			if (!d.pending.length) {
				state.queue = d.rows.map(({ key, ...row }) => row);
				state.discoveryWarnings = d.warnings;
				state.discovery = null;
				log(`found ${state.queue.length} lists; ${d.warnings.length} warnings`);
				onProgress(state);
			}
		}

		// Loads one browse grid to the end, or until asked to stop. Returns how many
		// titles it held, whether Amazon's 999-title cap cut it off, and its Genre filter links.
		async function loadGrid(row, onEntities, shouldStop) {
			await sleep(delayMs);
			const body = hydration(await (await request(row.url, { credentials: "include" })).text());
			const grid = (body.containers || []).find((c) => c.containerType === "Grid");
			if (!grid) return { count: 0, capped: false, genreLinks: [] };
			const jic = new URL(row.url, ORIGIN).searchParams.get("jic") || body.journeyIngressContext || "";
			let count = grid.entities.length;
			onEntities(grid.entities);
			let params = grid.paginationServiceToken && { serviceToken: grid.paginationServiceToken, targetId: grid.paginationTargetId, startIndex: grid.paginationStartIndex };
			let more = Boolean(params) && grid.entities.length < (grid.estimatedTotal || 0);
			while (more) {
				if (shouldStop()) return { stopped: true };
				await sleep(delayMs);
				// Every field is required: a missing one answers 400; an empty `variant` answers 200 with no titles.
				const result = await (
					await request(`/api/paginateCollection?jic=${encodeURIComponent(jic)}`, {
						method: "POST",
						credentials: "include",
						headers: form,
						body: new URLSearchParams({ pageType: "browse", pageId: "default", collectionType: "Container", paginationTargetId: params.targetId, serviceToken: params.serviceToken, startIndex: String(params.startIndex), actionScheme: "default", payloadScheme: "default", decorationScheme: "web-search-decoration-tournaments-v2", featureScheme: "web-search-v4", dynamicFeatures: "integration", widgetScheme: "web-explore-v51", variant: "desktopOSX" }),
					})
				).json();
				const entities = result.entities || [];
				onEntities(entities);
				count += entities.length;
				params = result.pagination && result.pagination.queryParameters;
				more = Boolean(result.hasMoreItems && entities.length && params);
			}
			const genreFilter = ((body.filters && body.filters.items) || []).find((f) => f.id === "p_n_theme_browse-bin");
			const genreLinks = ((genreFilter && genreFilter.values) || []).map((v) => ({ text: v.text.trim(), url: v.href }));
			return { count, capped: count >= CAP, genreLinks };
		}

		function merge(state, row, entities) {
			let added = 0;
			for (const entity of entities) {
				const item = toItem(entity);
				if (!item) continue;
				const previous = state.items[item.id];
				if (!previous) added++;
				state.items[item.id] = {
					...previous,
					...item,
					offers: [...new Set([...((previous && previous.offers) || []), row.offer])],
					genres: [...new Set([...((previous && previous.genres) || []), row.genre].filter(Boolean))],
					firstSeen: (previous && previous.firstSeen) || (state.seenBefore && state.seenBefore[item.id]) || state.startedAt,
				};
			}
			return added;
		}

		// Runs (or resumes) a scan. Stops between requests when shouldStop() turns true;
		// lists in progress stay queued and are reloaded on resume.
		async function scan({ state, onProgress = () => {}, shouldStop = () => false } = {}) {
			state = state || newState(null);
			if (state.discovery) await discover(state, onProgress, shouldStop);
			const active = new Set();
			let failuresInARow = 0;
			let fatal = null;
			const stop = () => shouldStop() || Boolean(fatal);
			async function worker() {
				while (!stop()) {
					const row = state.queue.find((r) => !active.has(r));
					if (!row) {
						if (!active.size) return;
						await sleep(250); // a list in progress may still add genre splits
						continue;
					}
					active.add(row);
					try {
						const result = await loadGrid(
							row,
							(entities) => {
								row.added += merge(state, row, entities);
								onProgress(state);
							},
							stop,
						);
						if (result.stopped) continue;
						failuresInARow = 0;
						state.queue.splice(state.queue.indexOf(row), 1);
						// Split a capped list only if it still found new titles: when its first 999
						// were all known, its tail was too in every measured case. Re-applying a genre
						// the list already has returns the same list, so skip those links.
						const split = result.capped && row.depth === 0 && row.added > 0 ? result.genreLinks.filter((link) => !row.applied.includes(link.text)) : [];
						state.slices.push({ label: row.label, offer: row.offer, kind: row.kind, depth: row.depth, count: result.count, added: row.added, capped: result.capped, split: split.length > 0 });
						for (const link of split) state.queue.push({ label: `${row.label} + ${link.text}`, genre: row.genre, applied: [...row.applied, link.text], url: link.url, offer: row.offer, kind: row.kind, depth: row.depth + 1, added: 0 });
						log(`${row.label}: ${result.count} (${row.added} new)${result.capped ? (split.length ? " capped, split" : " capped") : ""}`);
					} catch (error) {
						state.queue.splice(state.queue.indexOf(row), 1);
						state.failed.push({ ...row, error: error.message });
						log(`${row.label} failed: ${error.message}`);
						if (++failuresInARow >= 3) fatal = new Error(`Prime Video stopped answering (${error.message})`);
					} finally {
						active.delete(row);
						onProgress(state);
					}
				}
			}
			if (!state.discovery) await Promise.all(Array.from({ length: concurrency }, worker));
			if (!state.discovery && !state.queue.length) {
				state.finishedAt = Date.now();
				delete state.seenBefore;
			}
			if (fatal) throw fatal;
			return state;
		}

		return { scan, loadGrid };
	}

	// Coverage of a scan. Amazon reports no catalog total, so completeness cannot be
	// proven; this says which lists were cut off at 999 and how they were handled.
	// - risky: cut off while still finding new titles, and not split further.
	// - saturated: cut off, but every title in its first 999 was already found.
	function coverage(state) {
		const capped = state.slices.filter((s) => s.capped && !s.split);
		return {
			slices: state.slices.length,
			risky: capped.filter((s) => s.added > 0),
			saturated: capped.filter((s) => s.added === 0),
			split: state.slices.filter((s) => s.split).length,
			failed: state.failed || [],
			warnings: (state.discovery ? state.discovery.warnings : state.discoveryWarnings) || [],
			complete: Boolean(state.finishedAt),
		};
	}

	// Retry lists that failed in an earlier run.
	function requeueFailed(state) {
		state.queue.push(...state.failed.map(({ error, ...row }) => ({ ...row, added: row.added || 0 })));
		state.failed = [];
		state.finishedAt = null;
		return state;
	}

	const api = { createScanner, coverage, migrate, newState, requeueFailed, rowScope, toItem, imageUrl, detailUrl, adjustedRating, GENRE_HUBS, SEED_PAGES, PRIOR_RATINGS, CAP };
	if (typeof module !== "undefined") module.exports = api;
	else globalThis.PrimeCatalog = api;
})();
