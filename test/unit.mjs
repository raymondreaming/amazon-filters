// Offline unit test for the scanner's pure logic. Usage: node test/unit.mjs
import { createRequire } from "node:module";
import assert from "node:assert/strict";

const C = createRequire(import.meta.url)("../extension/catalog.js");

// Confidence-adjusted ranking: Bayesian average with C = 25 prior ratings at the mean.
const mean = 3.96;
const score = (rating, ratingCount) => C.adjustedRating({ rating, ratingCount }, mean);
const fewPerfect = score(5, 5); // 5.0 from 5 ratings
const beekeeper = score(4.7, 56623); // 4.7 from 56,623 ratings
const solid = score(4.8, 120);
assert.ok(Math.abs(fewPerfect - (5 * 5 + 25 * mean) / 30) < 1e-12);
assert.ok(fewPerfect < beekeeper && fewPerfect < solid, "a handful of 5-star ratings must not outrank well-established titles");
assert.ok(Math.abs(beekeeper - 4.7) < 0.001, "large counts keep the Amazon average almost unchanged");
assert.equal(score(4.9, 0), mean, "a rating with a missing/zero count falls back to the catalog mean");
assert.equal(score(4.9, undefined), mean);
assert.equal(C.adjustedRating({ rating: null, ratingCount: 0 }, mean), null, "unrated titles have no score");
console.log(`ok confidence: 5.0×5 → ${fewPerfect.toFixed(2)}, 4.8×120 → ${solid.toFixed(2)}, 4.7×56,623 → ${beekeeper.toFixed(2)}, 4.9×0 → ${mean}`);

// TV seasons and movies from Prime's entity data.
// A real cover URL (composite of artwork, gradient and Prime logo).
const cover = "https://m.media-amazon.com/images/S/pv-target-images/9f61480aaf2b5d8b6dad4f0958a2352a1df4e7740c3593206a6ed234f533666d._UR1920,1080_CLs%7C1920,1080%7C/G/bundle/BottomRightCardGradient16x9.png,/G/01/digital/video/merch/subs/benefit-id/m-r/Prime/logos/channels-logo-white.png%7C0,0,1920,1080+0,0,1920,1080+1578,847,263,156_kvf21cb47db8d34aa971cd86f57a65cf8d_.jpg";
const season = C.toItem({ entityType: "TV Show", titleID: "B0H8MJDX37", title: "Reacher - Season 4", displayTitle: "Reacher", releaseYear: "2026", customerReviews: { value: 3.8, count: 907 }, images: { cover: { url: cover } } });
assert.deepEqual([season.kind, season.title, season.season, season.rating, season.ratingCount], ["tv", "Reacher", "Season 4", 3.8, 907]);
assert.ok(season.image.length < cover.length / 2, "cover stored compactly");
assert.equal(C.imageUrl(season), cover.replace(/_\.jpg$/, "_SX400_FMjpg_.jpg"), "compact cover expands to the original, sized to 400px");
assert.equal(C.imageUrl({ image: "https://example.com/x.jpg" }), "https://example.com/x.jpg", "unknown URLs are kept as-is");
assert.equal(C.detailUrl(season), "https://www.primevideo.com/detail/B0H8MJDX37");
const ransom = C.toItem({ entityType: "TV Show", titleID: "X", title: "Ransom, Season 1", displayTitle: "Ransom" });
assert.deepEqual([ransom.title, ransom.season, ransom.rating], ["Ransom", "Season 1", null]);
const movie = C.toItem({ entityType: "Movie", titleID: "B0CQCFG7V6", title: "The Beekeeper", displayTitle: "The Beekeeper", customerReviews: { value: 4.7 } });
assert.deepEqual([movie.kind, movie.title, movie.season, movie.ratingCount], ["movie", "The Beekeeper", "", 0]);
assert.equal(C.toItem({ entityType: "Live Event", titleID: "Y" }), null);
console.log("ok items: movies, TV seasons, missing counts, compact image and page links");

// Row scope from decoded Amazon queries.
assert.deepEqual(C.rowScope("qs-offer_type=1&field-ways_to_watch=12007865011&p_n_entity_type=14069185011&x"), { offer: "prime", kind: "tv" });
assert.deepEqual(C.rowScope("qs-offer_type=3&field-subscription_id=freewithads&p_n_entity_type=movieAndMovieBundle&x"), { offer: "free", kind: "movie" });
assert.deepEqual(C.rowScope("qs-offer_type=1&av_kid_in_territory=US&p_n_entity_type=14069184011&pv_browse_internal_offer=svod&x"), { offer: "prime", kind: "movie" });
assert.equal(C.rowScope("qs-offer_type=2&field-ways_to_watch=12007867011&p_n_entity_type=14069184011"), null, "rent/buy rows are excluded");
assert.equal(C.rowScope("field-ways_to_watch=12007865011&p_n_entity_type=14069184011|14069185011"), null, "mixed-type rows are excluded");
console.log("ok list scope: Prime/free x movie/TV, rent/buy and mixed rows excluded");

// Version 1 saved scans (movies only) migrate without losing pause/resume.
const v1 = {
	startedAt: 1,
	finishedAt: null,
	movies: { B1: { id: "B1", title: "Old", year: "1999", runtime: "", rating: 4.5, ratingCount: 10, url: "https://www.primevideo.com/detail/Z", image: cover, availability: "", offers: ["prime"], genres: ["drama"] } },
	slices: [{ label: "x", offer: "prime", depth: 0, count: 5, added: 5, capped: false, split: false }],
	queue: [{ label: "/genre/drama: Movies", url: "/browse?serviceToken=v0_", offer: "prime", genre: "drama", applied: ["Drama"], depth: 0 }],
};
const v2 = C.migrate(v1);
assert.equal(v2.version, 2);
assert.equal(v2.items.B1.kind, "movie");
assert.equal(C.imageUrl(v2.items.B1), C.imageUrl(season));
assert.equal(v2.queue[0].kind, "movie");
assert.equal(v2.queue[0].added, 0);
assert.equal(v2.discovery, null, "a paused v1 scan resumes its queued lists");
assert.equal(C.migrate({ ...v1, queue: null }).discovery.pending.length, C.SEED_PAGES.length, "a v1 scan paused during discovery restarts discovery");
assert.equal(C.migrate(v2), v2);
console.log("ok migration: v1 scans keep items, queue and pause state");

// Rescans keep each title's first-seen date.
const next = C.newState({ items: { B1: { id: "B1", firstSeen: 123 } } });
assert.equal(next.seenBefore.B1, 123);
console.log("PASS");
