// Hourly site stats for Kroma Studio (run by .github/workflows/stats.yml; logic in ./stats-core.mjs).
// Reads GitHub release download counts and GoatCounter (visits, download clicks, countries), keeps running totals
// in stats.json (published on the "stats" branch for the site's live counter), and posts to a Discord webhook.
//
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY (default Heang-Dev/kroma), GOATCOUNTER_CODE, GOATCOUNTER_TOKEN,
//      DISCORD_STATS_WEBHOOK, PREV (previous stats.json path), OUT (where to write), DRY_RUN=1 (print, don't post).
// A GitHub failure, or a broken previous stats.json, exits 1 without writing. A GoatCounter failure still updates the
// GitHub numbers, keeps the GoatCounter window for the next run, and exits 1 so the failure shows in Actions.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { advance, dailyDue, dailyMessage, forgetMilestones, goatWindow, hourlyMessage, installerTotals, markDaily, milestoneMessage, parsePrev, siteClicks } from "./stats-core.mjs";

const env = process.env;
const REPO = env.GITHUB_REPOSITORY || "Heang-Dev/kroma";
const DRY = env.DRY_RUN === "1";
const HOUR = 3600_000;

async function getJson(url, headers) {
	const res = await fetch(url, { headers: { "User-Agent": "kroma-stats", ...headers }, signal: AbortSignal.timeout(30_000) });
	if (!res.ok) throw new Error(`${res.status} ${url.replace(/\?.*/, "")}`);
	return res.json();
}

async function githubReleases() {
	const headers = { Accept: "application/vnd.github+json", ...(env.GITHUB_TOKEN ? { Authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}) };
	const all = [];
	for (let page = 1; page < 50; page++) {
		const batch = await getJson(`https://api.github.com/repos/${REPO}/releases?per_page=100&page=${page}`, headers);
		all.push(...batch);
		if (batch.length < 100) break;
	}
	return all;
}

const goat = (path, params) => {
	const q = new URLSearchParams(params).toString();
	return getJson(`https://${env.GOATCOUNTER_CODE}.goatcounter.com/api/v0${path}?${q}`, { Authorization: `Bearer ${env.GOATCOUNTER_TOKEN}`, "Content-Type": "application/json" });
};
/** Country code from a GoatCounter location row (its id is the code, e.g. "KH"; regions look like "US-CA"). */
const countryOf = (row) => String(row.id || row.name || "").split("-")[0].toUpperCase();

/** Visitors, download clicks and countries for [start, end), or null when GoatCounter isn't set up. */
async function goatcounterSample(start, end) {
	if (!env.GOATCOUNTER_CODE || !env.GOATCOUNTER_TOKEN) return null;
	if (start >= end) return { visitors: 0, clicks: siteClicks([]), countries: [] };
	const range = { start, end };
	const total = await goat("/stats/total", range);
	const hits = [];
	const seen = [];
	for (let i = 0; i < 50; i++) {
		const r = await goat("/stats/hits", { ...range, limit: "100", ...(seen.length ? { exclude_paths: seen.join(",") } : {}) });
		hits.push(...(r.hits ?? []));
		seen.push(...(r.hits ?? []).map((h) => h.path_id));
		if (!r.more) break;
	}
	const locations = await goat("/stats/locations", { ...range, limit: "100" });
	return {
		visitors: Math.max(0, (total.total ?? 0) - (total.total_events ?? 0)),
		clicks: siteClicks(hits),
		countries: (locations.stats ?? []).map(countryOf).filter((c) => /^[A-Z]{2}$/.test(c)),
	};
}

/** The last day's top countries and referrers for the daily summary ("Cambodia 20"). */
async function dailyExtras(endIso) {
	if (!env.GOATCOUNTER_CODE || !env.GOATCOUNTER_TOKEN) return {};
	const range = { start: new Date(Date.parse(endIso) - 24 * HOUR).toISOString(), end: endIso, limit: "5" };
	const fmt = (rows) => (rows ?? []).filter((r) => r.count > 0).map((r) => `${r.name || r.id || "direct"} ${r.count}`);
	const [locs, refs] = await Promise.all([goat("/stats/locations", range).catch(() => ({})), goat("/stats/toprefs", range).catch(() => ({}))]);
	return { topCountries: fmt(locs.stats), topReferrers: fmt(refs.stats) };
}

/** Posts to Discord; true when it went through (a dry run always does). */
async function post(content) {
	if (DRY || !env.DISCORD_STATS_WEBHOOK) {
		console.log(`[discord] ${content}\n`);
		return true;
	}
	try {
		const res = await fetch(`${env.DISCORD_STATS_WEBHOOK}?wait=true`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "User-Agent": "kroma-stats" },
			body: JSON.stringify({ username: "Kroma Stats", content, allowed_mentions: { parse: [] } }),
			signal: AbortSignal.timeout(30_000),
		});
		if (res.ok) return true;
		console.error(`Discord answered ${res.status}`);
	} catch (err) {
		console.error(`Discord: ${err.message}`);
	}
	return false;
}

async function main() {
	const now = new Date();
	const nowIso = now.toISOString();
	// A broken previous stats.json stops here (exit 1): starting over would reset the public totals.
	const prev = parsePrev(env.PREV ? readFileSync(env.PREV, "utf8") : "");
	// Whole hours since the last run (a missed run is covered here), never reading an hour twice.
	const { start, end, runAt } = goatWindow(prev?.last?.runAt, now);

	const github = installerTotals(await githubReleases());
	let gc = null;
	let goatFailed = false;
	try {
		gc = await goatcounterSample(start, end);
	} catch (err) {
		goatFailed = true;
		console.error(`GoatCounter: ${err.message}. GitHub numbers updated; the next run reads these hours again.`);
	}
	const sample = { github, clicks: gc?.clicks ?? null, visitors: gc?.visitors ?? 0, countries: gc?.countries ?? [], windowEnd: gc ? runAt : null };
	let next = advance(prev, sample, nowIso);
	const seeded = !prev?.last?.runAt;

	const hourly = hourlyMessage(prev, next);
	if (hourly) await post(hourly);
	const failed = [];
	for (const m of next.newMilestones) if (!(await post(milestoneMessage(m)))) failed.push(m);
	if (failed.length) next = forgetMilestones(next, failed);
	if (!seeded && dailyDue(nowIso, next.last.dailyPostDate) && (await post(dailyMessage(next, await dailyExtras(end))))) next = markDaily(next, nowIso);

	const { newMilestones, ...out } = next;
	const json = `${JSON.stringify(out, null, 2)}\n`;
	if (env.OUT) {
		mkdirSync(dirname(env.OUT), { recursive: true });
		writeFileSync(env.OUT, json);
	}
	if (DRY || !env.OUT) console.log(json);
	console.log(`downloads ${out.downloads.total} · site clicks ${out.siteDownloads.total} · visitors ${out.visitors} · countries ${out.countries}${seeded ? " · first run (seeded, nothing posted)" : ""}`);
	if (goatFailed) process.exitCode = 1;
}

main().catch((err) => {
	console.error(err.message);
	process.exit(1);
});
