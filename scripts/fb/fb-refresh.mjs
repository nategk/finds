// Facebook Marketplace refresh, run on the Pi with no LLM in the loop.
// All deterministic work (plan, browse, extract, post) happens here; the
// server's /api/intake does the screening and scoring. Pace rules follow
// routines/fb-refresh.md: saved searches only, first screen or two, <=5
// listings per search, pauses between pages, stop on any checkpoint.
//
//   node fb-refresh.mjs --login     one-time: opens a window, you sign in
//   node fb-refresh.mjs             daily run (headless)
//   node fb-refresh.mjs --dry       browse and extract, post nothing
//
// Env: FINDS_URL, ADMIN_TOKEN (from ~/.config/finds/env, see install.sh).
import { chromium } from "playwright-core";
import { finds } from "../../clients/finds.mjs";
import { splitByRules } from "../../lib/prefilter.js";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";

const LOC = JSON.parse(readFileSync(new URL("./locations.json", import.meta.url)));
// A search's location: the app's own setting (its `home`, geocoded) beats the default;
// locations.json can still override one search.
const homes = new Map();
const locFor = id => { const h = homes.get(id); return { ...LOC.default, ...(h?.lat ? { lat: h.lat, lon: h.lon } : {}), ...(LOC.searches[id] || {}) }; };
// Pin the search to the search's own location; Facebook otherwise uses whatever the profile last had.
const withLocation = (url, l) => { const u = new URL(url); u.searchParams.set("latitude", l.lat); u.searchParams.set("longitude", l.lon); u.searchParams.set("radius", l.radiusKm); return u.href; };
const rank = (c, l) => { const i = (l.prefer || []).findIndex(p => c.location.toLowerCase().includes(p.toLowerCase())); return i < 0 ? 99 : i; };

const PROFILE = process.env.FB_PROFILE || path.join(os.homedir(), ".local/share/finds-fb-profile");
const MAX_PER_SEARCH = 5, MAX_TOTAL = 25;
const args = new Set(process.argv.slice(2));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pause = (a = 3000, b = 7000) => sleep(a + Math.random() * (b - a));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const launch = (headless, fit = false) => chromium.launchPersistentContext(PROFILE, {
  executablePath: "/usr/bin/chromium", headless, args: ["--no-sandbox", ...(process.env.FB_SCALE ? ["--force-device-scale-factor=" + process.env.FB_SCALE] : []), ...(process.env.WAYLAND_DISPLAY ? ["--ozone-platform=wayland"] : [])],
  viewport: fit ? null : { width: 1280, height: 900 }, locale: "en-US",
});

if (args.has("--login")) {
  const ctx = await launch(false, true);   // fit the window to whatever screen is shared
  const page = ctx.pages()[0] || await ctx.newPage();
  await page.goto("https://www.facebook.com/marketplace/");
  log("Sign in in the window, then close it. The session is saved in", PROFILE);
  await new Promise(r => ctx.on("close", r));
  process.exit(0);
}

const board = finds({ url: process.env.FINDS_URL, token: process.env.ADMIN_TOKEN });
const dry = args.has("--dry");
const halted = async page => /checkpoint|captcha|\/login/i.test(page.url()) ||
  /confirm you.re human|going too fast|temporarily blocked|log in to continue/i.test(await page.locator("body").innerText().catch(() => ""));
class Stop extends Error {}

// Free rule filter (lib/prefilter.js), run here before anything goes to Claude: cards are
// checked by title before screening, opened posts by title + text before they're sent to be
// scored. Drops are logged, never sent.
const filterStage = (sid, items, stage) => {
  const { keep, dropped } = splitByRules(sid, items);
  for (const d of dropped) log(`  skip (${stage}): ${d.item.title?.slice(0, 60)} - ${d.why}`);
  return { keep, dropped: dropped.length };
};

const { searches } = await board.plan();
for (const x of searches) if (x.homeGeo?.lat) homes.set(x.searchId, { lat: x.homeGeo.lat, lon: x.homeGeo.lon });
const only = process.argv.find(a => a.startsWith("--only="))?.slice(7);
const jobs = args.has("--favorites-only") ? [] : searches.filter(s => s.links?.length && (!only || s.searchId === only));
if (!jobs.length && only) { log("nothing to search"); process.exit(0); }

const ctx = await launch(true);
const report = [];
let opened = 0;

// Read result cards from a page that is already open.
const readCards = async (page, into) => {
  const found = await page.$$eval('a[href*="/marketplace/item/"]', as => as.map(a => ({
    href: a.href, lines: a.innerText.split("\n").map(x => x.trim()).filter(Boolean),
  })));
  for (const f of found) {
    const id = f.href.match(/\/marketplace\/item\/(\d+)/)?.[1];
    if (!id || into.has("fb-" + id)) continue;
    if (f.lines.some(l => /^sold\b/i.test(l))) continue;                       // sold: skip
    if (f.lines.some(l => /^unread\b|listing you saved|price is now/i.test(l))) continue;   // notification-panel links, not result cards
    const prices = f.lines.filter(l => /^(\$[\d,]+|free)$/i.test(l));
    const price = prices[prices.length - 1] || "";                               // price drops show old then new
    const rest = f.lines.filter(l => !prices.includes(l) && !/^(just listed|sponsored|free shipping|\d+:\d+)/i.test(l));
    into.set("fb-" + id, { key: "fb-" + id, title: rest[0] || "", price, location: rest[rest.length - 1] || "",
      url: `https://www.facebook.com/marketplace/item/${id}/` });
  }
};

// Open one listing: full text and every gallery photo (big images in the main column only).
const openListing = async c => {
  const page = await ctx.newPage();
  try {
    await page.goto(c.url, { waitUntil: "domcontentloaded" });
    await pause(3000, 6000);
    if (await halted(page)) throw new Stop("checkpoint on listing " + c.key);
    const photos = new Map();
    const grab = async () => (await page.$$eval('[role="main"] img', is => is.filter(i => i.naturalWidth >= 400).map(i => i.src)))
      .forEach(u => /scontent.*fbcdn/.test(u) && photos.set(u.split("?")[0].split("/").pop(), u));
    await grab();
    for (let i = 0; i < 15; i++) {
      const next = page.locator('[aria-label="Next photo"], [aria-label="Next Photo"]').first();
      if (!await next.isVisible().catch(() => false)) break;
      await next.click(); await sleep(700 + Math.random() * 500); await grab();
    }
    const text = (await page.locator('[role="main"]').first().innerText().catch(() => "")).replace(/^(\d+:\d+ \/ \d+:\d+\n)+/, "");
    opened++;
    return { ...c, title: c.title || text.split("\n").find(l => l.trim().length > 3) || "", description: text.slice(0, 4000),
      photos: [...photos.values()].slice(0, 15), raw: { condition: text.match(/Condition\s*\n\s*(.+)/)?.[1] || "", details: text.slice(0, 1500) } };
  } finally { await page.close(); await pause(); }
};

// Which search does a favorite belong to? Every word of one of the search's saved queries
// (or of its name) must appear in the title. Cheap, runs on the Pi; leftovers go back to Claude.
const words = t => t.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter(w => w.length > 2).map(w => w.replace(/s$/, ""));
const matchSearch = (title, all) => {
  const t = new Set(words(title));
  return all.find(s => [s.name, ...s.links.map(l => new URL(l.url).searchParams.get("query") || "")]
    .some(q => { const w = words(q); return w.length && w.every(x => t.has(x)); }));
};

// --query="king bed frame" [--max=1800] [--top=25] [--save=<searchId>]
// One-off search for a request: compact lines out, nothing posted unless --save. Capped per day
// (every run is a real browsing session on the user's Facebook account).
const arg = k => process.argv.find(a => a.startsWith(k + "="))?.slice(k.length + 1);
if (arg("--query")) {
  const stateFile = path.join(os.homedir(), ".local/state/finds-fb/adhoc.json");
  const day = new Date().toISOString().slice(0, 10);
  let st = { day, n: 0 }; try { st = JSON.parse(readFileSync(stateFile)); } catch {}
  if (st.day !== day) st = { day, n: 0 };
  if (st.n >= 10) { console.log("Daily ad-hoc limit (10) reached; try again tomorrow."); process.exit(3); }
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(path.dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ day, n: st.n + 1 }));

  const sid = arg("--save") || [...homes.keys()][0];
  const u = new URL("https://www.facebook.com/marketplace/nyc/search");
  u.searchParams.set("query", arg("--query")); u.searchParams.set("sortBy", "creation_time_descend"); u.searchParams.set("exact", "false");
  if (arg("--max")) u.searchParams.set("maxPrice", arg("--max"));
  const loc = locFor(sid), cards = new Map();
  const page = await ctx.newPage();
  try {
    await page.goto(withLocation(u.href, loc), { waitUntil: "domcontentloaded" });
    await pause(4000, 8000);
    if (await halted(page)) { console.log("STOPPED: checkpoint or login wall"); process.exitCode = 2; }
    else { await page.mouse.wheel(0, 900); await pause(2000, 4000); await readCards(page, cards); }
  } finally { await page.close(); }
  const list = [...cards.values()].sort((a, b) => rank(a, loc) - rank(b, loc));
  console.log(`${list.length} results for "${arg("--query")}"`);
  for (const c of list.slice(0, +arg("--top") || 25)) console.log(`${c.price || "?"} | ${c.title} | ${c.location} | ${c.url}`);
  if (arg("--save") && list.length) {
    const cardsOk = filterStage(sid, list, "title").keep;
    const { keep } = cardsOk.length ? await board.screen(sid, cardsOk) : { keep: [] };
    const opened = []; for (const k of keep.slice(0, MAX_PER_SEARCH)) opened.push(await openListing(cards.get(k)));
    const items = filterStage(sid, opened, "text").keep;
    if (items.length) console.log(`saved ${(await board.add(sid, items)).added} to ${sid}`);
  }
  await ctx.close();
  process.exit(process.exitCode || 0);
}

// --shortlist=searchId:itemId,searchId:itemId  add those listings and put them on the Shortlist.
const manual = process.argv.find(a => a.startsWith("--shortlist="));
if (manual) {
  const base = process.env.FINDS_URL.replace(/\/$/, "");
  try {
    for (const pair of manual.slice(12).split(",")) {
      const [sid, item] = pair.split(":");
      const c = { key: "fb-" + item, title: "", price: "", location: "", url: `https://www.facebook.com/marketplace/item/${item}/` };
      await board.add(sid, [await openListing(c)]);
      const r = await fetch(base + "/api/listings/crawl-fb-" + item, { method: "PATCH",
        headers: { "content-type": "application/json", authorization: "Bearer " + process.env.ADMIN_TOKEN }, body: JSON.stringify({ status: "Shortlist" }) });
      log(sid, item, r.ok ? "shortlisted" : "HTTP " + r.status);
    }
  } finally { await ctx.close(); }
  process.exit(0);
}

try {
  for (const s of jobs) {
    const row = { search: s.searchId, read: 0, ruled: 0, kept: 0, added: 0 };
    report.push(row);
    const cards = new Map();
    for (const link of s.links) {
      const page = await ctx.newPage();
      try {
        await page.goto(withLocation(link.url, locFor(s.searchId)), { waitUntil: "domcontentloaded" });
        await pause(4000, 8000);
        if (await halted(page)) throw new Stop("checkpoint or login wall on " + link.url);
        await page.mouse.wheel(0, 900); await pause(2000, 4000);   // second screen at most
        await readCards(page, cards);
      } finally { await page.close(); }
      await pause();
    }
    row.read = cards.size;
    if (!cards.size) continue;
    if (dry) { log(s.searchId, "cards", cards.size, [...cards.values()].slice(0, 3)); continue; }

    const byRank = [...cards.values()].sort((a, b) => rank(a, locFor(s.searchId)) - rank(b, locFor(s.searchId)));
    const cardsOk = filterStage(s.searchId, byRank, "title");
    row.ruled = cardsOk.dropped;
    if (!cardsOk.keep.length) continue;
    const { keep } = await board.screen(s.searchId, cardsOk.keep);
    const todo = keep.slice(0, Math.min(MAX_PER_SEARCH, MAX_TOTAL - opened));
    row.kept = todo.length;
    const openedItems = [];
    for (const key of todo) openedItems.push(await openListing(cards.get(key)));
    const textOk = filterStage(s.searchId, openedItems, "text");
    row.ruled += textOk.dropped;
    const items = textOk.keep;
    if (items.length) row.added = (await board.add(s.searchId, items)).added;   // right away: photo URLs expire
  }

  // Favorites: Marketplace's saved items. Related ones go on the board's Shortlist.
  if (!only && !args.has("--no-favorites")) {
    const favs = new Map();
    const page = await ctx.newPage();
    try {
      await page.goto("https://www.facebook.com/marketplace/you/saved/", { waitUntil: "domcontentloaded" });
      await pause(4000, 8000);
      if (await halted(page)) throw new Stop("checkpoint or login wall on saved items");
      await page.mouse.wheel(0, 900); await pause(2000, 4000);
      await readCards(page, favs);
    } finally { await page.close(); }
    const snap = await (await fetch(process.env.FINDS_URL.replace(/\/$/, "") + "/api/snapshot")).json();
    const onBoard = new Map(snap.listings.map(l => [l.id, l]));
    const fav = { read: favs.size, shortlisted: 0, unmatched: [] };
    const all = searches.filter(s => s.links?.length);
    const auth = { "content-type": "application/json", authorization: "Bearer " + process.env.ADMIN_TOKEN };
    for (const c of favs.values()) {
      const s = matchSearch(c.title, all);
      if (!s) { fav.unmatched.push(`${c.title} ${c.price} ${c.location} ${c.url}`); continue; }
      const id = "crawl-" + c.key, have = onBoard.get(id);
      if (have && have.status === "Shortlist") continue;
      if (dry) { log("favorite ->", s.searchId, c.title); continue; }
      if (!have && opened < MAX_TOTAL + 10) await board.add(s.searchId, [await openListing(c)]);
      const r = await fetch(process.env.FINDS_URL.replace(/\/$/, "") + "/api/listings/" + encodeURIComponent(id),
        { method: "PATCH", headers: auth, body: JSON.stringify({ status: "Shortlist" }) });
      if (r.ok) fav.shortlisted++;
    }
    report.push({ favorites: fav });
  }
} catch (e) {
  log(e instanceof Stop ? "STOPPED:" : "ERROR:", e.message);
  process.exitCode = 2;
} finally {
  await ctx.close();
}
for (const r of report) {
  if (r.favorites) {
    log(`favorites: read ${r.favorites.read}, shortlisted ${r.favorites.shortlisted}, unmatched ${r.favorites.unmatched.length}`);
    r.favorites.unmatched.slice(0, 15).forEach(u => log("  ?", u));
  } else log(`${r.search}: read ${r.read}, rules dropped ${r.ruled}, kept ${r.kept}, added ${r.added}`);
}
