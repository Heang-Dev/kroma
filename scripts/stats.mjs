// Hourly site stats for Kroma Studio (run by .github/workflows/stats.yml; logic in ./stats-core.mjs).
// Reads GitHub release download counts and GoatCounter (visits, download clicks, countries), keeps running totals
// in stats.json (published on the "stats" branch for the site's live counter), and posts to a Discord webhook.
//
// Env: GITHUB_TOKEN, GITHUB_REPOSITORY (default Heang-Dev/kroma), GOATCOUNTER_CODE, GOATCOUNTER_TOKEN,
//      DISCORD_STATS_WEBHOOK, PREV (previous stats.json path), OUT (where to write), DRY_RUN=1 (print, don't post).
// A GitHub failure, or a broken previous stats.json, exits 1 without writing. A GoatCounter failure still updates the
// GitHub numbers, keeps the GoatCounter window for the next run, and exits 1 so the failure shows in Actions.
// Tests: scripts/stats.test.mjs drives run() with a fake network.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
	advance,
	cleanName,
	dailyDue,
	dailyMessage,
	forgetMilestones,
	goatWindow,
	hourlyMessage,
	installerTotals,
	markDaily,
	milestoneMessage,
	parsePrev,
	siteClicks,
	utcDayChunks,
	yesterdayRange,
} from "./stats-core.mjs";

/** Country code from a GoatCounter location row (its id is the code, e.g. "KH"; regions look like "US-CA"). */
const countryOf = (row) => String(row.id || row.name || "").split("-")[0].toUpperCase();

/**
 * One run: fetch, update the totals, post. Returns the new stats (null when nothing should be written) and the exit
 * code. Throws on a GitHub failure or a broken previous stats.json.
 */
export async function run({ env, fetch, now, prevText, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
	const repo = env.GITHUB_REPOSITORY || "Heang-Dev/kroma";
	const dry = env.DRY_RUN === "1";
	const getJson = async (url, headers) => {
		const res = await fetch(url, { headers: { "User-Agent": "kroma-stats", ...headers }, signal: AbortSignal.timeout(30_000) });
		if (!res.ok) {
			const body = await (res.text ? res.text() : Promise.resolve("")).catch(() => "");
			throw new Error(`${res.status} ${String(url).replace(/\?.*/, "")}${body ? `: ${body.replace(/\s+/g, " ").slice(0, 200)}` : ""}`);
		}
		return res.json();
	};
	const goatOn = Boolean(env.GOATCOUNTER_CODE && env.GOATCOUNTER_TOKEN);
	// GoatCounter allows 4 requests a second: calls are spaced out, and a 429 is waited out (it says how long) and retried.
	const GOAT_GAP_MS = 260;
	let lastGoat = 0;
	async function goat(path, params) {
		const url = `https://${env.GOATCOUNTER_CODE}.goatcounter.com/api/v0${path}?${new URLSearchParams(params)}`;
		for (let attempt = 0; ; attempt++) {
			const gap = GOAT_GAP_MS - (Date.now() - lastGoat);
			if (gap > 0) await sleep(gap);
			lastGoat = Date.now();
			const res = await fetch(url, { headers: { "User-Agent": "kroma-stats", Authorization: `Bearer ${env.GOATCOUNTER_TOKEN}`, "Content-Type": "application/json" }, signal: AbortSignal.timeout(30_000) });
			if (res.ok) return res.json();
			const body = await (res.text ? res.text() : Promise.resolve("")).catch(() => "");
			if (res.status === 429 && attempt < 4) {
				const ms = Number(/try again in ([\d.]+)ms/.exec(body)?.[1] ?? 1000);
				await sleep(Math.ceil(ms) + 20);
				continue;
			}
			throw new Error(`${res.status} ${url.replace(/\?.*/, "")}${body ? `: ${body.replace(/\s+/g, " ").slice(0, 200)}` : ""}`);
		}
	}

	async function releases() {
		const headers = { Accept: "application/vnd.github+json", ...(env.GITHUB_TOKEN ? { Authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}) };
		const all = [];
		for (let page = 1; page < 50; page++) {
			const batch = await getJson(`https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`, headers);
			all.push(...batch);
			if (batch.length < 100) break;
		}
		return all;
	}

	/** Visits, download clicks and countries for one UTC day's piece of the window. */
	async function goatDay(range) {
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

	/** Visits, download clicks and countries for [start, end], or null when GoatCounter isn't set up. */
	async function goatSample(start, end) {
		if (!goatOn) return null;
		const sum = { visitors: 0, clicks: siteClicks([]), countries: [] };
		for (const range of utcDayChunks(start, end)) {
			let day;
			try {
				day = await goatDay(range);
			} catch (err) {
				// A day with no visits yet: GoatCounter says "not found" instead of zero.
				if (/^404 .*not found/i.test(err.message)) continue;
				throw err;
			}
			sum.visitors += day.visitors;
			for (const k of Object.keys(sum.clicks)) sum.clicks[k] += day.clicks[k];
			sum.countries.push(...day.countries);
		}
		return sum;
	}

	/** Yesterday's top countries and referrers ("Cambodia 20"), cleaned for Discord. */
	async function dailyExtras(nowIso) {
		if (!goatOn) return {};
		const { start, end, label } = yesterdayRange(nowIso);
		const range = { start, end, limit: "5" };
		const fmt = (rows) => (rows ?? []).filter((r) => r.count > 0).map((r) => `${cleanName(r.name || r.id || "direct") || "direct"} ${r.count}`);
		const [locs, refs] = await Promise.all([goat("/stats/locations", range).catch(() => ({})), goat("/stats/toprefs", range).catch(() => ({}))]);
		return { label, topCountries: fmt(locs.stats), topReferrers: fmt(refs.stats) };
	}

	/** Posts to Discord; true when it went through (a dry run always does). */
	async function post(content) {
		if (dry || !env.DISCORD_STATS_WEBHOOK) {
			log(`[discord] ${content}\n`);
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
			log(`Discord answered ${res.status}`);
		} catch (err) {
			log(`Discord: ${err.message}`);
		}
		return false;
	}

	// A broken previous stats.json stops here: starting over would reset the public totals.
	const prev = parsePrev(prevText ?? "");
	const nowIso = now.toISOString();
	// Whole hours since the last run (a missed run is covered here), never reading an hour twice.
	const { start, end, runAt } = goatWindow(prev?.last?.runAt, now);

	const github = installerTotals(await releases());
	let gc = null;
	let goatFailed = false;
	try {
		gc = await goatSample(start, end);
	} catch (err) {
		goatFailed = true;
		log(`GoatCounter: ${err.message}. GitHub numbers updated; the next run reads these hours again.`);
	}
	const sample = { github, clicks: gc?.clicks ?? null, visitors: gc?.visitors ?? 0, countries: gc?.countries ?? [], windowEnd: goatFailed ? null : runAt };
	let next = advance(prev, sample, nowIso);
	const seeded = !prev?.last?.runAt;

	const hourly = hourlyMessage(prev, next);
	if (hourly) await post(hourly);
	const failed = [];
	for (const m of next.newMilestones) if (!(await post(milestoneMessage(m)))) failed.push(m);
	if (failed.length) next = forgetMilestones(next, failed);
	if (!seeded && dailyDue(nowIso, next.last.dailyPostDate) && (await post(dailyMessage(next, await dailyExtras(nowIso))))) next = markDaily(next, nowIso);

	const { newMilestones, ...out } = next;
	log(`downloads ${out.downloads.total} · site clicks ${out.siteDownloads.total} · visits ${out.visitors} · countries ${out.countries}${seeded ? " · first run (seeded, nothing posted)" : ""}`);
	return { out, exitCode: goatFailed ? 1 : 0 };
}

async function main() {
	const env = process.env;
	const prevText = env.PREV ? readFileSync(env.PREV, "utf8") : "";
	const { out, exitCode } = await run({ env, fetch: globalThis.fetch, now: new Date(), prevText, log: (m) => console.log(m) });
	const json = `${JSON.stringify(out, null, 2)}\n`;
	if (env.OUT) {
		mkdirSync(dirname(env.OUT), { recursive: true });
		writeFileSync(env.OUT, json);
	}
	if (env.DRY_RUN === "1" || !env.OUT) console.log(json);
	process.exitCode = exitCode;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
	main().catch((err) => {
		console.error(err.message);
		process.exit(1);
	});
