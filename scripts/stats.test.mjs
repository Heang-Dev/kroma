import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "./stats.mjs";

const releases = [{ tag_name: "v1", assets: [{ name: "Kroma-Studio-Setup-1.exe", download_count: 300 }, { name: "latest.yml", download_count: 50 }] }];

/** A fake network: GitHub releases, GoatCounter and Discord, recording every request. */
function fakeNet({ goatFails = false, discordFails = false, hits = [] } = {}) {
	const calls = [];
	const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
	const fetch = async (url, init = {}) => {
		calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
		const u = new URL(url);
		if (u.hostname === "api.github.com") return json(u.searchParams.get("page") === "1" ? releases : []);
		if (u.hostname.endsWith("goatcounter.com")) {
			if (goatFails) return json({ error: "nope" }, 500);
			if (u.pathname.endsWith("/stats/total")) return json({ total: 12, total_events: 2 });
			if (u.pathname.endsWith("/stats/hits")) return json({ hits, more: false });
			if (u.pathname.endsWith("/stats/locations")) return json({ stats: [{ id: "KH", name: "Cambodia", count: 8 }, { id: "TH", name: "Thailand", count: 2 }] });
			if (u.pathname.endsWith("/stats/toprefs")) return json({ stats: [{ name: "[x](https://evil.example)", count: 3 }] });
		}
		if (u.hostname === "discord.com") return discordFails ? json({}, 429) : json({ id: "1" });
		return json({}, 404);
	};
	return { fetch, calls };
}
const env = { GOATCOUNTER_CODE: "kroma", GOATCOUNTER_TOKEN: "t", DISCORD_STATS_WEBHOOK: "https://discord.com/api/webhooks/1/x", GITHUB_TOKEN: "g" };
const prev = (o = {}) => JSON.stringify({ downloads: { total: 240, mac: 0, windows: 240, linux: 0 }, updateChecks: 40, siteDownloads: { total: 99, mac: 0, windows: 99, appimage: 0, deb: 0 }, visitors: 0, countries: 0, countriesSeen: [], last: { runAt: "2026-12-01T10:00:00.000Z", milestones: [], dailyPostDate: "2026-12-01", daily: { downloads: 240, byPlatform: { mac: 0, windows: 240, linux: 0 }, updateChecks: 40, siteDownloads: 0, visitors: 0 } }, ...o });

test("asks GoatCounter for the hours since the last run, ending a second before this one", async () => {
	const net = fakeNet();
	await run({ env, fetch: net.fetch, now: new Date("2026-12-01T12:07:00Z"), prevText: prev() });
	const total = new URL(net.calls.find((c) => c.url.includes("/stats/total")).url);
	assert.equal(total.searchParams.get("start"), "2026-12-01T10:00:00.000Z");
	assert.equal(total.searchParams.get("end"), "2026-12-01T11:59:59.000Z");
});

test("posts new downloads and a crossed milestone, and saves the new totals", async () => {
	const net = fakeNet({ hits: [{ path: "download-windows", event: true, count: 2, path_id: 1 }] });
	const r = await run({ env, fetch: net.fetch, now: new Date("2026-12-01T12:07:00Z"), prevText: prev() });
	const posts = net.calls.filter((c) => c.url.startsWith("https://discord.com")).map((c) => c.body.content);
	assert.match(posts[0], /2 downloads from the site/);
	assert.match(posts[0], /60 GitHub downloads/);
	assert.match(posts[0], /10 visits in the last 2 hours/);
	assert.match(posts[1], /100 downloads from the website/);
	assert.equal(r.exitCode, 0);
	assert.equal(r.out.downloads.total, 300);
	assert.deepEqual(r.out.countriesSeen, ["KH", "TH"]);
	assert.equal(r.out.last.runAt, "2026-12-01T12:00:00.000Z");
});

test("a GoatCounter outage keeps its window, still saves GitHub numbers, and fails the run", async () => {
	const net = fakeNet({ goatFails: true });
	const r = await run({ env, fetch: net.fetch, now: new Date("2026-12-01T12:07:00Z"), prevText: prev() });
	assert.equal(r.exitCode, 1);
	assert.equal(r.out.last.runAt, "2026-12-01T10:00:00.000Z");
	assert.equal(r.out.downloads.total, 300);
});

test("a milestone whose post failed is kept for the next run", async () => {
	const net = fakeNet({ discordFails: true, hits: [{ path: "download-windows", event: true, count: 2, path_id: 1 }] });
	const r = await run({ env, fetch: net.fetch, now: new Date("2026-12-01T12:07:00Z"), prevText: prev() });
	assert.deepEqual(r.out.last.milestones, [], "100 is posted again next run");
});

test("the daily summary covers yesterday, with cleaned-up referrer names", async () => {
	const net = fakeNet();
	await run({ env, fetch: net.fetch, now: new Date("2026-12-02T02:07:00Z"), prevText: prev({}) });
	const daily = net.calls.filter((c) => c.url.startsWith("https://discord.com")).map((c) => c.body.content).find((t) => t.includes("daily summary"));
	assert.ok(daily, "a daily summary was posted");
	assert.match(daily, /2026-12-01: x evil\.example 3/);
	const loc = new URL(net.calls.find((c) => c.url.includes("/stats/locations") && c.url.includes("limit=5")).url);
	assert.equal(loc.searchParams.get("start"), "2026-11-30T17:00:00.000Z");
});

test("a broken previous stats.json stops the run without writing", async () => {
	const net = fakeNet();
	await assert.rejects(run({ env, fetch: net.fetch, now: new Date(), prevText: "{broken" }));
});

test("without GoatCounter set up, the job still moves on (and has no site downloads to post)", async () => {
	const net = fakeNet();
	const noGoat = { DISCORD_STATS_WEBHOOK: env.DISCORD_STATS_WEBHOOK, GITHUB_TOKEN: "g" };
	const r = await run({ env: noGoat, fetch: net.fetch, now: new Date("2026-12-01T12:07:00Z"), prevText: prev() });
	assert.equal(r.out.last.runAt, "2026-12-01T12:00:00.000Z");
	assert.equal(r.exitCode, 0);
	assert.ok(!net.calls.some((c) => c.url.startsWith("https://discord.com")), "GitHub's count alone posts nothing");
});

test("an API error says what the server answered", async () => {
	const fetch = async (url) => {
		const u = new URL(url);
		if (u.hostname === "api.github.com") return { ok: true, status: 200, json: async () => [] };
		return { ok: false, status: 404, json: async () => ({ error: "no site for this token" }), text: async () => '{"error":"no site for this token"}' };
	};
	const logs = [];
	await run({ env, fetch, now: new Date("2026-12-01T12:07:00Z"), prevText: prev(), log: (m) => logs.push(m) });
	assert.ok(logs.some((l) => l.includes("404") && l.includes("no site for this token")), logs.join("\n"));
});

test("goatcounter: a day with no data yet ('not found') counts as zero, and the run succeeds", async () => {
	const calls = [];
	const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
	const fetch = async (url) => {
		calls.push(String(url));
		const u = new URL(url);
		if (u.hostname === "api.github.com") return json(u.searchParams.get("page") === "1" ? releases : []);
		if (u.hostname.endsWith("goatcounter.com")) {
			// GoatCounter answers "not found" for a range in a day that has no visits yet.
			if ((u.searchParams.get("end") ?? "").startsWith("2026-12-03")) return json({ error: "not found" }, 404);
			if (u.pathname.endsWith("/stats/total")) return json({ total: 7, total_events: 1 });
			if (u.pathname.endsWith("/stats/hits")) return json({ hits: [{ path: "download-mac", event: true, count: 1, path_id: 3 }], more: false });
			if (u.pathname.endsWith("/stats/locations")) return json({ stats: [{ id: "KH", name: "Cambodia", count: 6 }] });
		}
		return json({ id: "1" });
	};
	const r = await run({ env, fetch, now: new Date("2026-12-03T01:37:00Z"), prevText: prev({ last: { runAt: "2026-12-02T22:00:00.000Z", milestones: [], dailyPostDate: "2026-12-03", daily: null } }) });
	assert.equal(r.exitCode, 0);
	assert.equal(r.out.visitors, 6);
	assert.equal(r.out.siteDownloads.mac, 1);
	assert.equal(r.out.last.runAt, "2026-12-03T01:00:00.000Z");
});

test("goatcounter: a rate limit (429) is waited out and retried, and calls are paced", async () => {
	const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
	let limited = 0;
	const waits = [];
	const fetch = async (url) => {
		const u = new URL(url);
		if (u.hostname === "api.github.com") return json(u.searchParams.get("page") === "1" ? releases : []);
		if (u.hostname.endsWith("goatcounter.com")) {
			if (u.pathname.endsWith("/stats/hits") && limited < 2) {
				limited++;
				return json({ error: "rate limited exceeded; try again in 278.952967ms" }, 429);
			}
			if (u.pathname.endsWith("/stats/total")) return json({ total: 3, total_events: 0 });
			if (u.pathname.endsWith("/stats/hits")) return json({ hits: [], more: false });
			if (u.pathname.endsWith("/stats/locations")) return json({ stats: [] });
		}
		return json({ id: "1" });
	};
	const r = await run({ env, fetch, now: new Date("2026-12-01T12:07:00Z"), prevText: prev(), sleep: async (ms) => waits.push(ms) });
	assert.equal(r.exitCode, 0);
	assert.equal(r.out.visitors, 3);
	assert.ok(waits.filter((ms) => ms >= 279).length >= 2, `waited out the limit: ${waits}`);
	assert.ok(waits.some((ms) => ms >= 250 && ms < 279), `paced the calls: ${waits}`);
});
