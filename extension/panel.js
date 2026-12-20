// Full-screen panel on primevideo.com: runs the catalog scan (same-origin, so
// requests look exactly like the site's own) and lists qualifying movies and TV seasons.
(function () {
	const C = PrimeCatalog;
	const STORE_KEY = "scan";
	const SETTINGS_KEY = "settings";
	const PAGE = 120;
	const defaults = { v: 2, minRating: 4.2, minCount: 0, kind: "all", prime: true, free: true, genre: "", yearFrom: "", yearTo: "", query: "", sort: "balanced" };
	const SORTS = {
		balanced: (a, b) => b.adjusted - a.adjusted || b.ratingCount - a.ratingCount,
		rating: (a, b) => b.rating - a.rating || b.ratingCount - a.ratingCount,
		count: (a, b) => b.ratingCount - a.ratingCount || b.rating - a.rating,
		newest: (a, b) => b.yearNumber - a.yearNumber || b.adjusted - a.adjusted,
		oldest: (a, b) => (a.yearNumber || 9999) - (b.yearNumber || 9999) || b.adjusted - a.adjusted,
		seen: (a, b) => b.firstSeen - a.firstSeen || b.adjusted - a.adjusted,
		title: (a, b) => a.title.localeCompare(b.title) || String(a.season).localeCompare(String(b.season), undefined, { numeric: true }),
	};

	let settings = { ...defaults };
	let state = null;
	let scanning = false;
	let stopRequested = false;
	let retry = null; // { waitMs, attempt, of, at } while Amazon is throttling
	let host = null;
	let root = null;
	let shown = PAGE;
	let results = { list: [], kinds: { movie: 0, tv: 0 } };
	let index = { size: -1, items: [], mean: 0 };

	const $ = (id) => root.getElementById(id);
	const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
	const num = (n) => Number(n).toLocaleString();

	// ---- Data -------------------------------------------------------------

	// Flat, precomputed view of the scan; rebuilt only when the number of titles changes.
	function rebuildIndex() {
		const all = Object.values((state && state.items) || {});
		if (all.length === index.size) return;
		const rated = all.filter((i) => i.rating !== null);
		const mean = rated.reduce((sum, i) => sum + i.rating, 0) / (rated.length || 1);
		index = {
			size: all.length,
			mean,
			movies: all.filter((i) => i.kind === "movie").length,
			unrated: all.length - rated.length,
			items: rated.map((i) => ({ ...i, adjusted: C.adjustedRating(i, mean), yearNumber: Number(i.year) || 0, text: `${i.title} ${i.season}`.toLowerCase() })),
			genres: [...new Set(all.flatMap((i) => i.genres || []))].sort(),
		};
	}

	function filter() {
		rebuildIndex();
		const s = settings;
		const query = s.query.trim().toLowerCase();
		const from = Number(s.yearFrom) || 0;
		const to = Number(s.yearTo) || Infinity;
		const kinds = { movie: 0, tv: 0 };
		const list = [];
		for (const i of index.items) {
			if (i.rating < s.minRating || i.ratingCount < s.minCount) continue;
			if (!((s.prime && i.offers.includes("prime")) || (s.free && i.offers.includes("free")))) continue;
			if (s.genre && !(i.genres || []).includes(s.genre)) continue;
			if ((from || to !== Infinity) && !(i.yearNumber >= from && i.yearNumber <= to)) continue;
			if (query && !i.text.includes(query)) continue;
			kinds[i.kind]++;
			if (s.kind === "all" || s.kind === i.kind) list.push(i);
		}
		results = { list: list.sort(SORTS[s.sort] || SORTS.balanced), kinds };
	}

	// ---- Scan lifecycle ---------------------------------------------------

	function phase() {
		if (scanning) return stopRequested ? "stopping" : state && state.discovery ? "discovering" : "scanning";
		if (!state) return "idle";
		if (state.lastError) return "error";
		return state.finishedAt ? "complete" : "paused";
	}

	let saveTimer = null;
	function saveSoon() {
		saveTimer = saveTimer || setTimeout(saveNow, 15000);
	}
	async function saveNow() {
		clearTimeout(saveTimer);
		saveTimer = null;
		if (state) await chrome.storage.local.set({ [STORE_KEY]: state });
	}

	async function runScan(next) {
		state = next;
		state.lastError = null;
		scanning = true;
		stopRequested = false;
		retry = null;
		renderStatus();
		const scanner = C.createScanner({
			log: (m) => console.log("[star-filter]", m),
			onRetry: (r) => {
				retry = { ...r, at: Date.now() };
				renderStatus();
			},
		});
		let lastResults = 0;
		try {
			await scanner.scan({
				state,
				shouldStop: () => stopRequested,
				onProgress: () => {
					retry = null;
					saveSoon();
					scheduleStatus();
					if (Date.now() - lastResults > 5000) {
						lastResults = Date.now();
						refresh(false);
					}
				},
			});
		} catch (error) {
			state.lastError = error.message;
		}
		scanning = false;
		retry = null;
		await saveNow();
		refresh(true);
	}

	function primaryAction() {
		const p = phase();
		if (p === "scanning" || p === "discovering") {
			stopRequested = true;
			renderStatus(); // immediate feedback; the scanner stops after its current request
		} else if (p === "complete") runScan(C.newState(state));
		else if (p === "paused" || p === "error") runScan(state);
		else if (p === "idle") runScan(C.newState(null));
	}

	// ---- Rendering --------------------------------------------------------

	let statusFrame = 0;
	function scheduleStatus() {
		if (!statusFrame) statusFrame = setTimeout(() => ((statusFrame = 0), renderStatus()), 400);
	}

	function renderStatus() {
		if (!root) return;
		const p = phase();
		const titles = state ? Object.keys(state.items).length : 0;
		const done = state ? state.slices.length : 0;
		const queued = state && state.queue ? state.queue.length : 0;
		const failed = state ? state.failed.length : 0;
		const button = $("scan");
		button.textContent = { idle: "Scan catalog", discovering: "Stop", scanning: "Stop", stopping: "Stopping…", paused: "Resume scan", error: "Resume scan", complete: "Rescan" }[p];
		button.disabled = p === "stopping";
		button.className = p === "discovering" || p === "scanning" || p === "stopping" ? "secondary" : "primary";
		$("restart").hidden = !(p === "paused" || p === "error");
		$("retryFailed").hidden = !(p === "complete" && failed);
		$("retryFailed").textContent = `Retry ${failed} failed list${failed === 1 ? "" : "s"}`;

		let headline;
		let detail = "";
		let progress = null; // null = hidden, -1 = indeterminate, else 0..1
		if (p === "idle") {
			headline = "No scan yet";
			detail = "Scan reads every Prime Video movie and TV list that is included with Prime or free with ads. It takes about an hour; results stay in this browser.";
		} else if (p === "discovering") {
			const d = state.discovery;
			const total = C.SEED_PAGES.length;
			headline = `Finding lists — page ${Math.min(total - d.pending.length + 1, total)} of ${total}`;
			detail = `${num(d.rows.length)} lists found so far. Titles start appearing once all pages are read (about a minute).`;
			progress = (total - d.pending.length) / total;
		} else if (p === "scanning") {
			headline = `Loading lists — ${num(done)} done, ${num(queued)} to go`;
			detail = `${num(titles)} titles found so far. Lists cut off at Amazon's ${C.CAP}-title limit are split by genre, so more lists may be added.`;
			progress = done / Math.max(done + queued, 1);
		} else if (p === "stopping") {
			headline = "Stopping…";
			detail = "Finishing the request in progress, then saving. Resume continues from here.";
			progress = -1;
		} else if (p === "paused") {
			headline = "Scan paused";
			detail = `${num(titles)} titles so far · ${state.discovery ? "still finding lists" : `${num(queued)} lists left`}. Resume continues where it stopped.`;
		} else if (p === "error") {
			headline = "Scan stopped by an error";
			detail = `${state.lastError}. Progress is saved — Resume to try again.`;
		} else {
			const cov = C.coverage(state);
			headline = `Scan complete · ${new Date(state.finishedAt).toLocaleDateString()}`;
			detail = `${num(titles)} titles (${num(index.movies ?? 0)} movies, ${num(titles - (index.movies ?? 0))} TV seasons) from ${num(cov.slices)} lists.`;
			if (state.legacyMoviesOnly) detail += " This scan was made before TV support — Rescan to add TV.";
		}
		if (retry && scanning) detail = `Amazon is slowing requests — retrying in ${Math.round(retry.waitMs / 1000)}s (attempt ${retry.attempt} of ${retry.of}). ${detail}`;
		$("headline").textContent = headline;
		$("detail").textContent = detail;
		$("statusbar").dataset.phase = p;
		const bar = $("progress");
		bar.hidden = progress === null;
		bar.classList.toggle("indeterminate", progress === -1);
		$("progressFill").style.width = progress > 0 ? `${Math.round(progress * 100)}%` : "0";
		renderCoverage();
	}

	function renderCoverage() {
		const box = $("coverage");
		if (!state || (!state.slices.length && !state.failed.length)) {
			box.hidden = true;
			return;
		}
		box.hidden = false;
		const cov = C.coverage(state);
		const notes = [];
		if (!cov.complete) notes.push(`<b>Incomplete:</b> the scan has not finished, so some titles are not loaded yet.`);
		if (cov.risky.length) notes.push(`<b>${cov.risky.length} lists</b> were cut off at Amazon's ${C.CAP}-title limit while still finding new titles; titles past that point may be missing.`);
		if (cov.failed.length) notes.push(`<b>${cov.failed.length} lists failed</b> to load after retries.`);
		if (cov.warnings.length) notes.push(`<b>${cov.warnings.length} list pages</b> could only be read partly.`);
		notes.push(`${cov.split} long lists were split by genre; ${cov.saturated.length} cut-off lists had no unseen titles in their first ${C.CAP}. Amazon publishes no catalog total, so completeness can't be proven.`);
		$("coverageSummary").innerHTML = notes.join(" ");
		if (!box.open) return; // the full list is only built when someone looks at it
		const line = (s) =>
			`<li class="${s.error || (s.capped && !s.split && s.added) ? "warn" : ""}">${esc(s.label)} <span class="dim">(${s.kind === "tv" ? "TV" : "movies"}, ${s.offer === "prime" ? "Prime" : "free"})</span>: ${s.error ? `failed — ${esc(s.error)}` : `${num(s.count)} titles, ${num(s.added)} new${s.capped ? (s.split ? " · cut off, split by genre" : s.added ? " · cut off, may be missing titles" : " · cut off, nothing new") : ""}`}</li>`;
		$("slices").innerHTML = [...cov.failed.map(line), ...cov.warnings.map((w) => `<li class="warn">${esc(w)}</li>`), ...state.slices.map(line)].join("");
	}

	function card(i) {
		const sub = [i.season, i.year, i.kind === "movie" ? i.runtime : ""].filter(Boolean).map(esc).join(" · ");
		const offers = [i.offers.includes("prime") ? '<span class="pill prime">Prime</span>' : "", i.offers.includes("free") ? '<span class="pill free">Free with ads</span>' : ""].join("");
		const adjusted = settings.sort === "balanced" ? `<span class="adjusted" title="Derived by this extension from Amazon's stars and number of ratings — not an Amazon rating">Adjusted ${i.adjusted.toFixed(2)}</span>` : "";
		return `<a class="card" href="${C.detailUrl(i)}" target="_blank" rel="noopener">
			<div class="poster"><img loading="lazy" decoding="async" src="${esc(C.imageUrl(i))}" alt=""><span class="kind ${i.kind}">${i.kind === "tv" ? "TV" : "Movie"}</span></div>
			<div class="body">
				<h3 class="title">${esc(i.title)}</h3>
				<div class="sub">${sub}</div>
				<div class="rating"><span class="stars" aria-label="Amazon rating ${i.rating} out of 5">★ ${i.rating.toFixed(1)}</span><span class="count">${num(i.ratingCount)} rating${i.ratingCount === 1 ? "" : "s"}</span>${i.ratingCount < 10 ? '<span class="few">few ratings</span>' : ""}</div>
				${adjusted}
				<div class="offers">${offers}${i.availability ? `<span class="amazon" title="Amazon's wording for this viewer">“${esc(i.availability)}”</span>` : ""}</div>
			</div></a>`;
	}

	function renderResults(reset) {
		const { list, kinds } = results;
		$("count").textContent = `${num(list.length)} ${settings.kind === "tv" ? "TV seasons" : settings.kind === "movie" ? "movies" : "titles"} match${list.length > shown ? ` · showing ${num(Math.min(shown, list.length))}` : ""}`;
		for (const b of root.querySelectorAll("[data-kind]")) {
			b.setAttribute("aria-pressed", String(settings.kind === b.dataset.kind));
			b.querySelector("small").textContent = num(b.dataset.kind === "all" ? kinds.movie + kinds.tv : kinds[b.dataset.kind]);
		}
		const grid = $("grid");
		if (reset) grid.innerHTML = list.slice(0, shown).map(card).join("");
		else grid.insertAdjacentHTML("beforeend", list.slice(grid.children.length, shown).map(card).join(""));
		const more = $("more");
		more.hidden = list.length <= shown;
		more.textContent = `Show ${num(Math.min(PAGE, list.length - shown))} more (${num(list.length - shown)} not shown yet)`;
		$("empty").hidden = list.length > 0 || !state;
		$("adjustedNote").hidden = settings.sort !== "balanced";
		$("adjustedNote").textContent = `Best match ranks by a confidence-adjusted score: Amazon's average stars blended with ${C.PRIOR_RATINGS} ratings at the catalog average (${index.mean.toFixed(2)}★), so a perfect score from a handful of ratings doesn't outrank a well-established one. It is derived by this extension, not an Amazon rating; stars and counts on each card are Amazon's own.`;
		$("seenNote").hidden = settings.sort !== "seen";
		const genre = $("genre");
		const options = `<option value="">All genres</option>${(index.genres || []).map((g) => `<option value="${esc(g)}">${esc(C.GENRE_HUBS[g] || g)}</option>`).join("")}`;
		if (genre.dataset.options !== options) {
			genre.innerHTML = genre.dataset.options = options;
			genre.value = settings.genre;
		}
	}

	// Recomputes the result list. `reset` re-renders the grid from the top.
	function refresh(reset) {
		if (!root) return;
		if (reset) shown = PAGE;
		filter();
		renderResults(true);
		renderStatus();
	}

	// ---- Panel ------------------------------------------------------------

	const STYLE = `
		:host{all:initial}
		*{box-sizing:border-box}
		.wrap{position:absolute;inset:0;overflow:auto;background:#0b1117;color:#e8eef3;font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
		header{position:sticky;top:0;z-index:2;background:rgba(11,17,23,.94);backdrop-filter:blur(8px);border-bottom:1px solid #1d2a36;padding:14px clamp(14px,3vw,32px) 12px}
		.top{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
		h1{font-size:18px;margin:0;font-weight:700;letter-spacing:.2px} h1 span{color:#ffc43d}
		.spacer{flex:1}
		button{font:inherit;cursor:pointer;border-radius:8px;padding:8px 14px;border:1px solid #2c3d4d;background:#17222d;color:#e8eef3}
		button:hover:not(:disabled){border-color:#4f6a82} button:disabled{opacity:.6;cursor:default}
		button.primary{background:#1a98ff;border-color:#1a98ff;color:#fff;font-weight:600}
		:focus-visible{outline:2px solid #ffc43d;outline-offset:2px}
		#statusbar{margin-top:12px;display:grid;gap:4px}
		#headline{font-weight:650} #detail{color:#9fb1c1;font-size:13px}
		#statusbar[data-phase=error] #headline{color:#ff7a6b}
		#progress{height:4px;border-radius:2px;background:#1d2a36;overflow:hidden;margin-top:2px}
		#progressFill{height:100%;background:#1a98ff;transition:width .4s}
		#progress.indeterminate #progressFill{width:30%!important;animation:slide 1.2s infinite ease-in-out}
		@keyframes slide{from{transform:translateX(-100%)}to{transform:translateX(340%)}}
		.controls{display:grid;grid-template-columns:minmax(220px,2fr) auto minmax(170px,1fr);gap:10px;margin-top:12px;align-items:center}
		.filters{display:flex;flex-wrap:wrap;gap:8px 16px;margin-top:10px;align-items:center;color:#c3d0db;font-size:13px}
		label{display:inline-flex;gap:6px;align-items:center}
		input,select{font:inherit;background:#121b24;color:#e8eef3;border:1px solid #2c3d4d;border-radius:8px;padding:7px 9px}
		input[type=search]{width:100%} input[type=number]{width:72px} .year{width:72px}
		.segmented{display:inline-flex;border:1px solid #2c3d4d;border-radius:9px;overflow:hidden}
		.segmented button{border:0;border-radius:0;background:transparent;padding:7px 12px}
		.segmented button[aria-pressed=true]{background:#24384b;color:#fff}
		.segmented small{color:#8ea3b6;margin-left:6px}
		main{padding:16px clamp(14px,3vw,32px) 40px}
		.resultbar{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:baseline;margin-bottom:12px}
		#count{font-weight:650;font-size:15px}
		.note{color:#8ea3b6;font-size:12.5px;max-width:980px}
		details#coverage{background:#111a23;border:1px solid #1d2a36;border-radius:10px;padding:10px 14px;margin-bottom:14px;font-size:13px;color:#c3d0db}
		details#coverage summary{cursor:pointer;font-weight:600;color:#e8eef3}
		#coverageSummary{margin:8px 0 4px} #slices{max-height:260px;overflow:auto;margin:6px 0 0;padding-left:18px;font-size:12px}
		.warn{color:#ffb84d} .dim{color:#7f93a6}
		#grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:16px}
		.card{display:flex;flex-direction:column;background:#121b24;border:1px solid #1b2733;border-radius:12px;overflow:hidden;color:inherit;text-decoration:none;transition:transform .12s,border-color .12s}
		.card:hover{transform:translateY(-2px);border-color:#3b5873}
		.poster{position:relative;aspect-ratio:16/9;background:#1b2733}
		.poster img{width:100%;height:100%;object-fit:cover;display:block}
		.kind{position:absolute;top:8px;left:8px;font-size:11px;font-weight:700;letter-spacing:.4px;padding:2px 7px;border-radius:5px;background:rgba(0,0,0,.72);color:#fff}
		.kind.tv{background:rgba(26,152,255,.9)}
		.body{padding:10px 12px 12px;display:grid;gap:5px}
		.title{font-size:14.5px;font-weight:650;margin:0;line-height:1.3;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
		.sub{color:#8ea3b6;font-size:12.5px;min-height:1em}
		.rating{display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}
		.stars{color:#ffc43d;font-weight:750;font-size:15px} .count{color:#9fb1c1;font-size:12.5px}
		.few{font-size:11px;color:#ffb84d;border:1px solid #6b4d1d;border-radius:4px;padding:0 5px}
		.adjusted{font-size:12px;color:#b6c6d4}
		.offers{display:flex;gap:6px;flex-wrap:wrap;align-items:center;font-size:12px}
		.pill{padding:1px 7px;border-radius:999px;font-weight:600;font-size:11.5px} .pill.prime{background:#123a5c;color:#9fd2ff} .pill.free{background:#173d2b;color:#9fe0bd}
		.amazon{color:#7f93a6}
		#more{display:block;margin:22px auto 0} #more[hidden],[hidden]{display:none!important}
		#empty{color:#9fb1c1;padding:30px 0;text-align:center}
		@media (max-width:760px){header{position:static}.controls{grid-template-columns:1fr}.segmented{justify-self:start}#grid{grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px}}`;

	function open() {
		if (host) {
			host.style.display = "block";
			return;
		}
		host = document.createElement("div");
		host.id = "prime-star-filter";
		host.style.cssText = "position:fixed;inset:0;z-index:2147483647;";
		root = host.attachShadow({ mode: "open" });
		root.innerHTML = `<style>${STYLE}</style>
		<div class="wrap" id="wrap">
			<header>
				<div class="top">
					<h1><span>★</span> Prime Video Star Filter</h1>
					<span class="spacer"></span>
					<button id="scan" class="primary"></button>
					<button id="restart" hidden>Start over</button>
					<button id="retryFailed" hidden></button>
					<button id="close" aria-label="Close panel">Close ✕</button>
				</div>
				<div id="statusbar" aria-live="polite"><div id="headline"></div><div id="detail"></div><div id="progress" hidden><div id="progressFill"></div></div></div>
				<div class="controls">
					<input id="query" type="search" placeholder="Search titles and series" aria-label="Search titles">
					<div class="segmented" role="group" aria-label="Type">
						<button data-kind="all">All<small></small></button><button data-kind="movie">Movies<small></small></button><button data-kind="tv">TV<small></small></button>
					</div>
					<select id="sort" aria-label="Sort">
						<option value="balanced">Best match (stars × number of ratings)</option>
						<option value="rating">Highest Amazon stars</option>
						<option value="count">Most ratings</option>
						<option value="newest">Newest release</option>
						<option value="oldest">Oldest release</option>
						<option value="seen">Newest to your scans</option>
						<option value="title">Title A–Z</option>
					</select>
				</div>
				<div class="filters">
					<label>Min Amazon stars <input id="minRating" type="number" min="0" max="5" step="0.1"></label>
					<label>Min ratings <input id="minCount" type="number" min="0" step="1"></label>
					<label>Released <input id="yearFrom" class="year" type="number" min="1900" max="2100" placeholder="from"> – <input id="yearTo" class="year" type="number" min="1900" max="2100" placeholder="to"></label>
					<select id="genre" aria-label="Genre"></select>
					<label><input id="prime" type="checkbox"> Included with Prime</label>
					<label><input id="free" type="checkbox"> Free with ads</label>
					<button id="reset">Reset filters</button>
				</div>
			</header>
			<main>
				<details id="coverage" hidden><summary>Coverage</summary><div id="coverageSummary"></div><ul id="slices"></ul></details>
				<div class="resultbar"><span id="count"></span><span class="note">Stars and counts are Amazon customer ratings from Prime Video's own data (TV is rated per season), not IMDb or Rotten Tomatoes.</span></div>
				<p class="note" id="adjustedNote"></p>
				<p class="note" id="seenNote" hidden>Amazon doesn't publish when a title was added to Prime. This sort uses when your scans first saw each title, so it only becomes meaningful after a later rescan; within one scan every title shares the same date.</p>
				<div id="grid"></div>
				<div id="empty" hidden>No titles match these filters.</div>
				<button id="more" hidden></button>
			</main>
		</div>`;
		document.documentElement.appendChild(host);

		const inputs = ["minRating", "minCount", "yearFrom", "yearTo", "prime", "free", "genre", "sort", "query"];
		let typing = 0;
		for (const id of inputs) {
			const el = $(id);
			if (el.type === "checkbox") el.checked = settings[id];
			else el.value = settings[id];
			el.addEventListener("input", () => {
				settings[id] = el.type === "checkbox" ? el.checked : el.type === "number" && !el.classList.contains("year") ? Number(el.value) || 0 : el.value;
				chrome.storage.local.set({ [SETTINGS_KEY]: settings });
				clearTimeout(typing);
				if (id === "query") typing = setTimeout(() => refresh(true), 150);
				else refresh(true);
			});
		}
		for (const b of root.querySelectorAll("[data-kind]"))
			b.addEventListener("click", () => {
				settings.kind = b.dataset.kind;
				chrome.storage.local.set({ [SETTINGS_KEY]: settings });
				refresh(true);
			});
		$("reset").addEventListener("click", () => {
			settings = { ...defaults, sort: settings.sort };
			for (const id of inputs) $(id).type === "checkbox" ? ($(id).checked = settings[id]) : ($(id).value = settings[id]);
			chrome.storage.local.set({ [SETTINGS_KEY]: settings });
			refresh(true);
		});
		$("scan").addEventListener("click", primaryAction);
		$("restart").addEventListener("click", () => confirm("Discard this partial scan and start again from the beginning?") && runScan(C.newState(state)));
		$("retryFailed").addEventListener("click", () => runScan(C.requeueFailed(state)));
		$("close").addEventListener("click", () => (host.style.display = "none"));
		$("coverage").addEventListener("toggle", renderCoverage);
		const showMore = () => {
			shown += PAGE;
			renderResults(false);
		};
		$("more").addEventListener("click", showMore);
		// Load the next page automatically as the button scrolls into view.
		new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && !$("more").hidden && showMore(), { root: $("wrap"), rootMargin: "600px" }).observe($("more"));
		refresh(true);
	}

	chrome.runtime.onMessage.addListener((message, _sender, reply) => {
		if (message !== "toggle-star-filter") return;
		if (host && host.style.display !== "none") host.style.display = "none";
		else open();
		reply(true);
	});

	chrome.storage.local.get([STORE_KEY, SETTINGS_KEY]).then((stored) => {
		state = C.migrate(stored[STORE_KEY] || null);
		const saved = stored[SETTINGS_KEY] || {};
		// Version 1 settings: "Highest rated" was only the default, so switch to the confidence-aware sort once.
		settings = { ...defaults, ...saved, ...(saved.v ? {} : { sort: { count: "count", year: "newest", title: "title" }[saved.sort] || "balanced", v: 2 }) };
		if (location.hash === "#star-filter") open();
	});
})();
