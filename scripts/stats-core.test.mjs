import { test } from "node:test";
import assert from "node:assert/strict";
import { advance, dailyDue, dailyMessage, hourlyMessage, installerTotals, milestoneMessage, newMilestones, siteClicks } from "./stats-core.mjs";

const asset = (name, n) => ({ name, download_count: n });
const releases = [
	{ tag_name: "v0.12.0", assets: [asset("Kroma-Studio-0.12.0-arm64.dmg", 3), asset("Kroma-Studio-Setup-0.12.0.exe", 5), asset("Kroma-Studio-Setup-0.12.0.exe.blockmap", 9), asset("latest.yml", 40), asset("Kroma-Studio-0.12.0-x86_64.AppImage", 1), asset("Kroma-Studio-0.12.0-amd64.deb", 2), asset("latest-linux.yml", 7)] },
	{ tag_name: "v0.11.1", assets: [asset("Kroma-Studio-0.11.1-arm64.dmg", 10), asset("latest.yml", 3)] },
];

test("installerTotals counts installers by platform and update manifests separately", () => {
	assert.deepEqual(installerTotals(releases), { total: 21, mac: 13, windows: 5, linux: 3, updateChecks: 50 });
});

test("siteClicks reads the download events and ignores pages", () => {
	const hits = [{ path: "download-mac", event: true, count: 2 }, { path: "download-deb", event: true, count: 1 }, { path: "/download/", event: false, count: 30 }, { path: "download-mac", event: false, count: 99 }];
	assert.deepEqual(siteClicks(hits), { mac: 2, windows: 0, appimage: 0, deb: 1 });
});

const gh = (total, extra = {}) => ({ total, mac: 0, windows: total, linux: 0, updateChecks: 10, ...extra });
const sample = (o = {}) => ({ github: gh(274), clicks: { mac: 0, windows: 0, appimage: 0, deb: 0 }, visitors: 0, countries: [], windowEnd: "2026-12-01T10:00:00Z", ...o });

test("first run seeds silently: past milestones are marked done and nothing is posted", () => {
	const next = advance(null, sample({ clicks: { mac: 0, windows: 260, appimage: 0, deb: 0 } }), "2026-12-01T10:07:00Z");
	assert.deepEqual(next.last.milestones, [100, 250]);
	assert.equal(next.last.runAt, "2026-12-01T10:00:00Z");
	assert.equal(hourlyMessage(null, next), null);
	assert.equal(next.last.dailyPostDate, "2026-12-01");
});

test("running totals add up and never go down", () => {
	const a = advance(null, sample({ visitors: 5, countries: ["KH"], clicks: { mac: 1, windows: 0, appimage: 0, deb: 0 } }), "2026-12-01T10:07:00Z");
	const b = advance(a, sample({ github: gh(270), visitors: 3, countries: ["KH", "TH"], clicks: { mac: 0, windows: 2, appimage: 0, deb: 0 }, windowEnd: "2026-12-01T11:00:00Z" }), "2026-12-01T11:07:00Z");
	assert.equal(b.visitors, 8);
	assert.equal(b.siteDownloads.total, 3);
	assert.deepEqual(b.countriesSeen, ["KH", "TH"]);
	assert.equal(b.countries, 2);
	assert.equal(b.downloads.total, 274, "a smaller GitHub total (deleted release) keeps the old total");
});

test("hourly message only when there are new downloads", () => {
	const a = advance(null, sample(), "2026-12-01T10:07:00Z");
	const quiet = advance(a, sample({ visitors: 40, windowEnd: "2026-12-01T11:00:00Z" }), "2026-12-01T11:07:00Z");
	assert.equal(hourlyMessage(a, quiet), null);
	const busy = advance(quiet, sample({ github: gh(277, { mac: 1, windows: 276 }), visitors: 41, clicks: { mac: 0, windows: 2, appimage: 0, deb: 0 }, windowEnd: "2026-12-01T12:00:00Z" }), "2026-12-01T12:07:00Z");
	const msg = hourlyMessage(quiet, busy);
	assert.match(msg, /2 downloads from the site\*\* \(Windows 2\)/);
	assert.match(msg, /3 GitHub downloads/);
	assert.match(msg, /41 visits this hour/);
});

test("newMilestones fires each crossed milestone once", () => {
	assert.deepEqual(newMilestones(510, [100]), [250, 500]);
	assert.deepEqual(newMilestones(510, [100, 250, 500]), []);
	assert.match(milestoneMessage(1000), /1,000 downloads/);
});

test("advance records milestones crossed after the first run", () => {
	const a = advance(null, sample(), "2026-12-01T10:07:00Z");
	const b = advance(a, sample({ clicks: { mac: 0, windows: 520, appimage: 0, deb: 0 }, windowEnd: "2026-12-01T11:00:00Z" }), "2026-12-01T11:07:00Z");
	assert.deepEqual(b.newMilestones, [100, 250, 500]);
	assert.deepEqual(b.last.milestones, [100, 250, 500]);
});

test("dailyDue after 09:00 Cambodia time, once per day", () => {
	assert.equal(dailyDue("2026-12-02T01:59:00Z", "2026-12-01"), false, "08:59 in Phnom Penh");
	assert.equal(dailyDue("2026-12-02T02:00:00Z", "2026-12-01"), true, "09:00 in Phnom Penh");
	assert.equal(dailyDue("2026-12-02T05:00:00Z", "2026-12-02"), false, "already posted today");
});

test("dailyMessage reports the day's change from the last daily snapshot", () => {
	const a = advance(null, sample({ visitors: 10 }), "2026-12-01T10:07:00Z");
	const b = advance(a, sample({ github: { total: 284, mac: 4, windows: 278, linux: 2, updateChecks: 25 }, visitors: 30, countries: ["KH", "TH"], clicks: { mac: 1, windows: 3, appimage: 0, deb: 0 }, windowEnd: "2026-12-02T02:00:00Z" }), "2026-12-02T02:07:00Z");
	const msg = dailyMessage(b, { topCountries: ["Cambodia 20", "Thailand 5"], topReferrers: ["facebook.com 12"] });
	assert.match(msg, /4 downloads from the site \(Windows 3, Mac 1\)/);
	assert.match(msg, /10 GitHub downloads \(incl\. bots and updates\)/);
	assert.match(msg, /30 visits/);
	assert.match(msg, /15 update checks/);
	assert.match(msg, /Cambodia 20/);
	assert.match(msg, /facebook\.com 12/);
	assert.match(msg, /Σ 4 downloads from the site · 284 on GitHub/);
});

test("markDaily makes today's numbers the base for tomorrow's summary", async () => {
	const { markDaily } = await import("./stats-core.mjs");
	const a = advance(null, sample({ visitors: 10 }), "2026-12-01T10:07:00Z");
	const b = advance(a, sample({ github: gh(300), visitors: 5, windowEnd: "2026-12-02T02:00:00Z" }), "2026-12-02T02:07:00Z");
	const c = markDaily(b, "2026-12-02T02:07:00Z");
	assert.equal(c.last.dailyPostDate, "2026-12-02");
	assert.equal(c.last.daily.downloads, 300);
	assert.match(dailyMessage(c), /📥 0 downloads/);
});

test("dailyMessage leaves out countries until there are some", () => {
	const a = advance(null, sample(), "2026-12-01T10:07:00Z");
	assert.doesNotMatch(dailyMessage(a), /0 countries/);
});

test("fix: the GoatCounter window ends one second before the hour it stops at, so no hour is read twice", async () => {
	const { goatWindow } = await import("./stats-core.mjs");
	assert.deepEqual(goatWindow("2026-12-01T10:00:00.000Z", new Date("2026-12-01T11:27:00Z")), { start: "2026-12-01T10:00:00.000Z", end: "2026-12-01T10:59:59.000Z", runAt: "2026-12-01T11:00:00.000Z" });
	assert.deepEqual(goatWindow(undefined, new Date("2026-12-01T11:27:00Z")), { start: "2026-12-01T10:00:00.000Z", end: "2026-12-01T10:59:59.000Z", runAt: "2026-12-01T11:00:00.000Z" });
});

test("fix: a broken previous stats.json stops the run instead of starting over", async () => {
	const { parsePrev } = await import("./stats-core.mjs");
	assert.equal(parsePrev(""), null);
	assert.equal(parsePrev("  \n"), null);
	assert.deepEqual(parsePrev('{"a":1}'), { a: 1 });
	assert.throws(() => parsePrev("{broken"));
});

test("fix: without GoatCounter numbers the window doesn't move, but GitHub totals still update", () => {
	const a = advance(null, sample(), "2026-12-01T10:07:00Z");
	const b = advance(a, { github: gh(300), clicks: null, visitors: 0, countries: [], windowEnd: null }, "2026-12-01T11:07:00Z");
	assert.equal(b.last.runAt, a.last.runAt);
	assert.equal(b.downloads.total, 300);
});

test("fix: milestones whose post failed are posted again next run", async () => {
	const { forgetMilestones } = await import("./stats-core.mjs");
	const a = advance(null, sample(), "2026-12-01T10:07:00Z");
	const b = advance(a, sample({ clicks: { mac: 0, windows: 520, appimage: 0, deb: 0 }, windowEnd: "2026-12-01T11:00:00Z" }), "2026-12-01T11:07:00Z");
	const c = forgetMilestones(b, [500]);
	assert.deepEqual(c.last.milestones, [100, 250]);
	const d = advance(c, sample({ clicks: { mac: 0, windows: 1, appimage: 0, deb: 0 }, windowEnd: "2026-12-01T12:00:00Z" }), "2026-12-01T12:07:00Z");
	assert.deepEqual(d.newMilestones, [500]);
});

test("better: the daily summary's countries and referrers cover exactly yesterday in Cambodia", async () => {
	const { yesterdayRange } = await import("./stats-core.mjs");
	assert.deepEqual(yesterdayRange("2026-12-02T02:07:00Z"), { start: "2026-11-30T17:00:00.000Z", end: "2026-12-01T16:59:59.000Z", label: "2026-12-01" });
});

test("better: posts say visits (GoatCounter counts a visit per page) and name the real span after missed runs", () => {
	const a = advance(null, sample(), "2026-12-01T10:07:00Z");
	const one = advance(a, sample({ clicks: { mac: 0, windows: 1, appimage: 0, deb: 0 }, visitors: 4, windowEnd: "2026-12-01T11:00:00Z" }), "2026-12-01T11:07:00Z");
	assert.match(hourlyMessage(a, one), /4 visits this hour/);
	const three = advance(one, sample({ clicks: { mac: 0, windows: 1, appimage: 0, deb: 0 }, visitors: 9, windowEnd: "2026-12-01T14:00:00Z" }), "2026-12-01T14:07:00Z");
	assert.match(hourlyMessage(one, three), /9 visits in the last 3 hours/);
	assert.match(dailyMessage(three), /visits/);
	assert.doesNotMatch(dailyMessage(three), /visitor/);
});

test("better: the platform split always adds up to the total", () => {
	const a = advance(null, sample({ github: gh(274, { mac: 10, windows: 260, linux: 4 }) }), "2026-12-01T10:07:00Z");
	const b = advance(a, sample({ github: { total: 270, mac: 12, windows: 254, linux: 4, updateChecks: 10 }, windowEnd: "2026-12-01T11:00:00Z" }), "2026-12-01T11:07:00Z");
	assert.equal(b.downloads.total, b.downloads.mac + b.downloads.windows + b.downloads.linux);
	assert.ok(b.downloads.total >= a.downloads.total);
});

test("better: referrer and country names can't add links or formatting to Discord", async () => {
	const { cleanName } = await import("./stats-core.mjs");
	assert.equal(cleanName("[click](https://evil.example)"), "click evil.example");
	assert.equal(cleanName("**bold** _x_ `y` @everyone"), "bold x y everyone");
	assert.equal(cleanName("facebook.com"), "facebook.com");
	assert.equal(cleanName("x".repeat(80)).length, 40);
});

test("better: the hourly post leaves out visits when there were none", () => {
	const a = advance(null, sample(), "2026-12-01T10:07:00Z");
	const b = advance(a, sample({ clicks: { mac: 0, windows: 1, appimage: 0, deb: 0 }, windowEnd: "2026-12-01T11:00:00Z" }), "2026-12-01T11:07:00Z");
	assert.doesNotMatch(hourlyMessage(a, b), /visit/);
});

test("honest: milestones count real site downloads, not GitHub's total", () => {
	const a = advance(null, sample({ github: gh(274) }), "2026-12-01T10:07:00Z");
	assert.deepEqual(a.last.milestones, [], "274 GitHub downloads (mostly bots) is no milestone");
	const b = advance(a, sample({ github: gh(274), clicks: { mac: 60, windows: 50, appimage: 0, deb: 0 }, windowEnd: "2026-12-01T11:00:00Z" }), "2026-12-01T11:07:00Z");
	assert.deepEqual(b.newMilestones, [100]);
});

test("honest: GitHub downloads alone (bots, app updates) don't post every hour", () => {
	const a = advance(null, sample(), "2026-12-01T10:07:00Z");
	const b = advance(a, sample({ github: gh(280), windowEnd: "2026-12-01T11:00:00Z" }), "2026-12-01T11:07:00Z");
	assert.equal(hourlyMessage(a, b), null);
});

test("honest: posts lead with site downloads and label GitHub's count", () => {
	const a = advance(null, sample(), "2026-12-01T10:07:00Z");
	const b = advance(a, sample({ github: gh(280), clicks: { mac: 1, windows: 2, appimage: 0, deb: 0 }, visitors: 9, windowEnd: "2026-12-01T11:00:00Z" }), "2026-12-01T11:07:00Z");
	const msg = hourlyMessage(a, b);
	assert.match(msg, /^📥 \*\*3 downloads from the site\*\* \(Windows 2, Mac 1\)/);
	assert.match(msg, /6 GitHub downloads \(incl\. bots and updates\)/);
	assert.match(dailyMessage(b), /GitHub downloads \(incl\. bots and updates\)/);
	assert.match(milestoneMessage(100), /100 downloads from the website/);
});

test("honest: a milestone marked done before site downloads reached it is posted when they do", () => {
	const a = advance(null, sample(), "2026-12-01T10:07:00Z");
	const old = { ...a, last: { ...a.last, milestones: [100] } };
	const b = advance(old, sample({ clicks: { mac: 0, windows: 101, appimage: 0, deb: 0 }, windowEnd: "2026-12-01T11:00:00Z" }), "2026-12-01T11:07:00Z");
	assert.deepEqual(b.newMilestones, [100]);
});

test("goatcounter: a window is asked for one UTC day at a time", async () => {
	const { utcDayChunks } = await import("./stats-core.mjs");
	assert.deepEqual(utcDayChunks("2026-12-02T22:00:00.000Z", "2026-12-03T00:59:59.000Z"), [
		{ start: "2026-12-02T22:00:00.000Z", end: "2026-12-02T23:59:59.000Z" },
		{ start: "2026-12-03T00:00:00.000Z", end: "2026-12-03T00:59:59.000Z" },
	]);
	assert.deepEqual(utcDayChunks("2026-12-02T10:00:00.000Z", "2026-12-02T10:59:59.000Z"), [{ start: "2026-12-02T10:00:00.000Z", end: "2026-12-02T10:59:59.000Z" }]);
	assert.deepEqual(utcDayChunks("2026-12-02T11:00:00.000Z", "2026-12-02T10:59:59.000Z"), []);
});
