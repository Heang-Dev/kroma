// The stats job's logic, with no network: totals, running state, and the Discord messages.
// scripts/stats.mjs does the fetching and posting; scripts/stats-core.test.mjs tests this file (node --test scripts/).

export const MILESTONES = [100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];
/** Cambodia (UTC+7): the daily summary goes out after 09:00 there. */
const TZ_HOURS = 7;
const DAILY_HOUR = 9;

const PLATFORM_OF = [
	[/\.dmg$/i, "mac"],
	[/\.exe$/i, "windows"],
	[/\.appimage$/i, "linux"],
	[/\.deb$/i, "linux"],
];
const UPDATE_MANIFEST = /^latest(-linux)?\.yml$/i;

/** Installer downloads across all releases, by platform; update manifests (latest*.yml) counted apart. */
export function installerTotals(releases) {
	const out = { total: 0, mac: 0, windows: 0, linux: 0, updateChecks: 0 };
	for (const r of releases)
		for (const a of r.assets ?? []) {
			const n = a.download_count ?? 0;
			if (UPDATE_MANIFEST.test(a.name)) {
				out.updateChecks += n;
				continue;
			}
			const hit = PLATFORM_OF.find(([re]) => re.test(a.name));
			if (!hit) continue;
			out[hit[1]] += n;
			out.total += n;
		}
	return out;
}

/** Download-button clicks from GoatCounter's hits (events named download-<platform>). */
export function siteClicks(hits) {
	const out = { mac: 0, windows: 0, appimage: 0, deb: 0 };
	for (const h of hits ?? []) {
		const m = h.event && /^download-(mac|windows|appimage|deb)$/.exec(h.path ?? "");
		if (m) out[m[1]] += h.count ?? 0;
	}
	return out;
}

/** Milestones reached and not posted yet (including one whose post failed earlier). */
export function newMilestones(total, done) {
	return MILESTONES.filter((m) => m <= total && !done.includes(m));
}

const localDate = (iso) => new Date(Date.parse(iso) + TZ_HOURS * 3600_000).toISOString().slice(0, 10);
const localHour = (iso) => new Date(Date.parse(iso) + TZ_HOURS * 3600_000).getUTCHours();
const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);

function snapshot(s) {
	const sd = s.siteDownloads;
	return { downloads: s.downloads.total, updateChecks: s.updateChecks, siteDownloads: sd.total, site: { mac: sd.mac ?? 0, windows: sd.windows ?? 0, appimage: sd.appimage ?? 0, deb: sd.deb ?? 0 }, visitors: s.visitors };
}

/**
 * The next state from the previous one and this run's sample. Running totals only grow, so they never drop when
 * GoatCounter's old data expires or a release is deleted. The first run (no previous state) seeds: milestones
 * already passed count as done, and the daily summary starts tomorrow.
 */
export function advance(prev, sample, nowIso) {
	const seeded = !prev?.last?.runAt;
	const p = seeded ? null : prev;
	const max = (a, b) => Math.max(a ?? 0, b ?? 0);
	const g = sample.github;
	// Each platform only grows (a deleted release can't lower it), and the total is always their sum.
	const downloads = { mac: max(p?.downloads.mac, g.mac), windows: max(p?.downloads.windows, g.windows), linux: max(p?.downloads.linux, g.linux) };
	downloads.total = downloads.mac + downloads.windows + downloads.linux;
	const site = { ...(p?.siteDownloads ?? { mac: 0, windows: 0, appimage: 0, deb: 0 }) };
	delete site.total;
	for (const k of ["mac", "windows", "appimage", "deb"]) site[k] = (site[k] ?? 0) + (sample.clicks?.[k] ?? 0);
	const countriesSeen = [...new Set([...(p?.countriesSeen ?? []), ...(sample.countries ?? [])])].sort();
	const done0 = p?.last.milestones ?? [];
	// Milestones follow real downloads from the site. GitHub's total is mostly bots fetching every file of every
	// release and installed apps downloading their updates, so it's reported, never celebrated.
	const siteTotal = sum(site);
	// A milestone above the site total can't have been reached (older state counted GitHub's total): post it then.
	const done = done0.filter((m) => m <= (p?.siteDownloads?.total ?? 0));
	const fresh = seeded ? [] : newMilestones(siteTotal, done);
	const milestones = seeded ? MILESTONES.filter((m) => m <= siteTotal) : [...done, ...fresh].sort((a, b) => a - b);
	const next = {
		updated: nowIso,
		downloads,
		updateChecks: max(p?.updateChecks, g.updateChecks),
		siteDownloads: { total: sum(site), ...site },
		visitors: (p?.visitors ?? 0) + (sample.visitors ?? 0),
		countries: countriesSeen.length,
		countriesSeen,
		// No GoatCounter numbers this run (failed or not set up): the window stays, so the next run reads it.
		last: { runAt: sample.windowEnd ?? p?.last.runAt ?? null, milestones, dailyPostDate: p?.last.dailyPostDate ?? localDate(nowIso), daily: p?.last.daily ?? null },
		newMilestones: fresh,
	};
	if (seeded) next.last.daily = snapshot(next);
	return next;
}

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const bySitePlatform = (d) =>
	[
		["Windows", d.windows],
		["Mac", d.mac],
		["AppImage", d.appimage],
		[".deb", d.deb],
	]
		.filter(([, n]) => n > 0)
		.map(([name, n]) => `${name} ${n}`)
		.join(", ");
const diff = (a, b) => ({ mac: (a.mac ?? 0) - (b.mac ?? 0), windows: (a.windows ?? 0) - (b.windows ?? 0), appimage: (a.appimage ?? 0) - (b.appimage ?? 0), deb: (a.deb ?? 0) - (b.deb ?? 0) });
const GITHUB_LABEL = "GitHub downloads (incl. bots and updates)";

/**
 * The hourly post, or null when nobody downloaded from the site. GitHub's count goes along as context only: it moves
 * on every release from bots and from installed apps updating themselves, which is no news.
 */
export function hourlyMessage(prev, next) {
	if (!prev?.last?.runAt) return null;
	const clicks = next.siteDownloads.total - prev.siteDownloads.total;
	if (clicks <= 0) return null;
	const split = bySitePlatform(diff(next.siteDownloads, prev.siteDownloads));
	const github = next.downloads.total - prev.downloads.total;
	const visits = next.visitors - prev.visitors;
	const hours = Math.round((Date.parse(next.last.runAt) - Date.parse(prev.last.runAt)) / 3600_000);
	const parts = [`📥 **${plural(clicks, "download from the site", "downloads from the site")}**${split ? ` (${split})` : ""}`];
	if (github > 0) parts.push(`${github.toLocaleString("en-US")} ${GITHUB_LABEL}`);
	if (visits > 0) parts.push(`${plural(visits, "visit")} ${hours > 1 ? `in the last ${hours} hours` : "this hour"}`);
	return parts.join(" · ");
}

export function milestoneMessage(m) {
	return `🎉 Kroma Studio passed **${m.toLocaleString("en-US")} downloads from the website**!`;
}

/** Whether today's summary (Cambodia time) is due: after 09:00 and not posted yet today. */
export function dailyDue(nowIso, lastDailyDate) {
	return localHour(nowIso) >= DAILY_HOUR && localDate(nowIso) !== lastDailyDate;
}

/** The daily summary: the change since the last summary, the totals, and the day's top countries and referrers. */
export function dailyMessage(state, extras = {}) {
	const base = state.last.daily ?? snapshot(state);
	const now = snapshot(state);
	const split = bySitePlatform(diff(now.site, base.site ?? {}));
	const lines = [
		"📊 **Kroma Studio · daily summary**",
		`📥 ${plural(now.siteDownloads - base.siteDownloads, "download from the site", "downloads from the site")}${split ? ` (${split})` : ""} · ${(now.downloads - base.downloads).toLocaleString("en-US")} ${GITHUB_LABEL}`,
		`👀 ${plural(now.visitors - base.visitors, "visit")} · 🔄 ${plural(now.updateChecks - base.updateChecks, "update check")} (≈ apps in use, Windows + Linux)`,
	];
	if (extras.topCountries?.length) lines.push(`🌏 ${extras.label ? `${extras.label}: ` : ""}${extras.topCountries.join(", ")}`);
	if (extras.topReferrers?.length) lines.push(`🔗 ${extras.label ? `${extras.label}: ` : ""}${extras.topReferrers.join(", ")}`);
	lines.push(`Σ ${plural(state.siteDownloads.total, "download")} from the site · ${state.downloads.total.toLocaleString("en-US")} on GitHub${state.countries > 0 ? ` · people in ${plural(state.countries, "country", "countries")}` : ""}`);
	return lines.join("\n");
}

/** After posting the summary: today's snapshot becomes the base for tomorrow's. */
export function markDaily(state, nowIso) {
	return { ...state, last: { ...state.last, dailyPostDate: localDate(nowIso), daily: snapshot(state) } };
}

const HOUR = 3600_000;

/**
 * The GoatCounter window for this run. GoatCounter counts by the hour and its `end` is inclusive, so the window ends
 * one second before the hour this run stops at (`runAt`); the next run starts at `runAt`, and no hour is read twice.
 */
export function goatWindow(prevRunAt, now) {
	const runAt = new Date(Math.floor(now.getTime() / HOUR) * HOUR);
	const start = prevRunAt ?? new Date(runAt.getTime() - HOUR).toISOString();
	return { start, end: new Date(runAt.getTime() - 1000).toISOString(), runAt: runAt.toISOString() };
}

/** The previous stats.json: null when there is none (first run), an error when it's there but broken. */
export function parsePrev(text) {
	return text.trim() ? JSON.parse(text) : null;
}

/** Milestones whose Discord post failed go back to "not posted", so the next run posts them. */
export function forgetMilestones(state, failed) {
	return { ...state, last: { ...state.last, milestones: state.last.milestones.filter((m) => !failed.includes(m)) } };
}

/** Yesterday in Cambodia, as a GoatCounter range (it reports countries and referrers by whole days). */
export function yesterdayRange(nowIso) {
	const today = localDate(nowIso);
	const startOfToday = Date.parse(`${today}T00:00:00Z`) - TZ_HOURS * HOUR;
	return { start: new Date(startOfToday - 24 * HOUR).toISOString(), end: new Date(startOfToday - 1000).toISOString(), label: localDate(new Date(startOfToday - 1).toISOString()) };
}

/** A referrer or country name safe to put in a Discord message: no links, no formatting, no mentions, 40 characters at most. */
export function cleanName(name) {
	return String(name)
		.replace(/\[([^\]]*)\]\(([^)]*)\)/g, "$1 $2")
		.replace(/[a-z]+:\/\//gi, "")
		.replace(/[*_`~|>\[\]()@#<]/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 40);
}

/**
 * A GoatCounter window split at UTC midnight, one piece per day. GoatCounter answers "not found" for a range that runs
 * into a day with no visits yet, so each day is asked on its own and an empty day counts as zero.
 */
export function utcDayChunks(start, end) {
	const out = [];
	let from = Date.parse(start);
	const to = Date.parse(end);
	while (from <= to) {
		const dayEnd = Date.UTC(new Date(from).getUTCFullYear(), new Date(from).getUTCMonth(), new Date(from).getUTCDate() + 1) - 1000;
		const pieceEnd = Math.min(dayEnd, to);
		out.push({ start: new Date(from).toISOString(), end: new Date(pieceEnd).toISOString() });
		from = pieceEnd + 1000;
	}
	return out;
}
