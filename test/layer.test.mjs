// Layer extension points (lib/layer.js), intake (api/intake), the
// availability re-check and the daily-crawl cron gate, against a real
// Postgres with no ANTHROPIC_API_KEY (unscored path).
//   TEST_DATABASE_URL=postgres://finds:dev@localhost/finds_test npm test
import { skip, ADMIN } from "./env.mjs";
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { attributes, postingUrl } from "../lib/crawlers/craigslist.js";

const req = (path, init = {}) => new Request("http://localhost" + path, init);
const auth = { authorization: "Bearer " + ADMIN };
let api, db;

const SEARCH = {
  id: "search-desk", name: "Standing desk", criteria: "Solid frame, 25-50in height range.",
  statuses: [{ label: "New", group: "review" }, { label: "Shortlist", group: "shortlist" }, { label: "Bought", group: "done" },
    { label: "Passed", group: "archived" }, { label: "Sold", group: "archived" }],
  metrics: [{ field: "Maker page", label: "Maker page", unit: "", good: null, ok: null }],
};

before(async () => {
  if (skip) return;
  ({ db } = await import("../lib/db.js"));
  await db().query("drop table if exists listings, sources, searches, sync_state cascade");
  const layer = await import("../lib/layer.js");
  layer.registerCrawler("fakesite", {
    Blocked: class extends Error {},
    discover: async () => [{ key: "fk-1", title: "Uplift V2 desk" }, { key: "fk-2", title: "Jarvis bamboo desk" }],
    details: async c => ({ url: "https://fake.example/" + c.key, title: c.title, price: 400, location: "Brooklyn",
      description: "Desk " + c.key + " in great shape, barely used, from a smoke-free home, pickup only, frame and top included.",
      photos: [{ id: c.key + "-0", url: "https://fake.example/" + c.key + ".jpg" }], raw: {} }),
    alive: async l => !l.url.endsWith("/dead"),
  });
  layer.registerEnricher("official", async ({ listing, details }) => {
    if (!/Uplift/.test(details.title)) return;
    listing.photos.push({ id: "official-uplift", url: "https://maker.example/uplift.jpg", label: "Official" });
    listing.fields["Maker page"] = "https://maker.example/uplift-v2";
  });
  layer.registerEnricher("broken", async () => { throw new Error("boom"); });
  api = {
    importer: await import("../api/admin/import.js"),
    snapshot: await import("../api/snapshot.js"),
    crawl: await import("../api/crawl.js"),
    intake: await import("../api/intake.js"),
  };
  const snap = {
    searches: [SEARCH],
    sources: [{ id: "src-fake", searchIds: ["search-desk"], name: "Fake site", crawler: "fakesite" },
      { id: "desk-fb", searchIds: ["search-desk"], name: "Facebook Marketplace", access: "Manual" }],
    listings: [
      { id: "l-dead", searchIds: ["search-desk"], title: "Old desk", status: "Shortlist", source: "Fake site", url: "https://fake.example/dead" },
      { id: "l-up", searchIds: ["search-desk"], title: "Other desk", status: "New", source: "Fake site", url: "https://fake.example/up" },
      { id: "l-passed", searchIds: ["search-desk"], title: "Passed desk", status: "Passed", source: "Fake site", url: "https://fake.example/dead" },
    ],
  };
  const r = await api.importer.POST(req("/api/admin/import?photos=0", { method: "POST", headers: auth, body: JSON.stringify(snap) }));
  assert.equal(r.status, 200);
});

const snap = async () => (await api.snapshot.GET(req("/api/snapshot"))).json();

test("craigslist: new attribute markup and posting URLs", () => {
  const html = `<div class="attrgroup"><div class="attr condition"><span class="labl">condition:</span>
    <span class="valu"> <a href="x">excellent</a></span></div><div class="attr"><span class="labl">make / manufacturer:</span><span class="valu">Herman Miller</span></div></div>`;
  assert.deepEqual(attributes(html), ["condition: excellent", "make / manufacturer: Herman Miller"]);
  assert.deepEqual(attributes(`<span class="attr important">1BR / 1Ba</span>`), ["1BR / 1Ba"]);
  assert.equal(postingUrl({ slug: "a-desk", code: "XyZ", pid: "1" }), "https://www.craigslist.org/view/d/a-desk/XyZ");
  assert.equal(postingUrl({ slug: "a-desk", pid: "7", subarea: "brk" }, { category: "fuo" }), "https://newyork.craigslist.org/brk/fuo/d/a-desk/7.html");
});

test("a layer's crawler and enrichers run in the crawl; gone posts are marked sold", { skip }, async () => {
  const r = await api.crawl.POST(req("/api/crawl", { method: "POST", body: JSON.stringify({ searchId: "search-desk" }) }));
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.added, 2);
  const s = await snap();
  const uplift = s.listings.find(l => l.id === "crawl-fk-1");
  assert.deepEqual(uplift.photos.map(p => p.label || ""), ["", "Official"], "official image last, labeled");
  assert.equal(uplift.fields["Maker page"], "https://maker.example/uplift-v2");
  assert.equal(s.listings.find(l => l.id === "crawl-fk-2").photos.length, 1, "a throwing enricher doesn't stop the save");

  assert.equal(body.availability.status, "Sold");
  assert.equal(s.listings.find(l => l.id === "l-dead").status, "Sold");
  assert.equal(s.listings.find(l => l.id === "l-up").status, "New");
  assert.equal(s.listings.find(l => l.id === "l-passed").status, "Passed", "archived listings aren't re-checked");
});

test("intake: admin only, screens then adds, skips what it has seen", { skip }, async () => {
  const post = (body, headers = auth) => api.intake.POST(req("/api/intake", { method: "POST", headers, body: JSON.stringify(body) }));
  assert.equal((await post({ searchId: "search-desk", source: "Facebook Marketplace", step: "screen", candidates: [{ key: "fb-1" }] }, {})).status, 401);
  assert.equal((await post({ searchId: "search-desk", source: "Facebook Marketplace", step: "nope" })).status, 400);
  assert.equal((await post({ searchId: "search-desk", source: "Facebook Marketplace", step: "screen", candidates: [{ title: "no key" }] })).status, 400);
  assert.equal((await post({ searchId: "nope", source: "Facebook Marketplace", step: "screen", candidates: [{ key: "x" }] })).status, 404);

  const candidates = [
    { key: "fb-1", title: "Herman Miller Aeron size B", price: "$450", location: "Park Slope", url: "https://www.facebook.com/marketplace/item/1/" },
    { key: "fb-2", title: "Uplift V2 desk", price: 300, url: "https://fake.example/fk-1-already" },
  ];
  let r = await post({ searchId: "search-desk", source: "Facebook Marketplace", step: "screen", candidates });
  let body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.deepEqual(body.keep, ["fb-1"], "a title already on the board is dropped");

  r = await post({ searchId: "search-desk", source: "Facebook Marketplace", step: "add", items: [{
    key: "fb-1", url: "https://www.facebook.com/marketplace/item/1/", title: "Herman Miller Aeron size B", price: "$450",
    location: "Park Slope", description: "Fully loaded Aeron, size B, graphite, lumbar pad, all levers work. Pickup in Park Slope.",
    photos: ["https://scontent.example/1.jpg", { url: "https://scontent.example/2.jpg" }, "javascript:alert(1)"] }] });
  body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.added, 1);
  const s = await snap();
  const aeron = s.listings.find(l => l.id === "crawl-fb-1");
  assert.equal(aeron.price, 450);
  assert.equal(aeron.source, "Facebook Marketplace");
  assert.equal(aeron.photos.length, 2);
  assert.equal(s.sources.filter(x => x.name === "Facebook Marketplace").length, 1, "intake files under the existing source");
  const src = s.sources.find(x => x.name === "Facebook Marketplace");
  assert.equal(src.id, "desk-fb");
  assert.match(src.lastResult, /1 sent · 1 added/);

  // Sent again: already on the board, and a re-screen doesn't offer it.
  body = await (await post({ searchId: "search-desk", source: "Facebook Marketplace", step: "add", items: [{ key: "fb-1", url: "https://www.facebook.com/marketplace/item/1/", title: "x" }] })).json();
  assert.equal(body.added, 0);
  assert.equal(body.known, 1);
  body = await (await post({ searchId: "search-desk", source: "Facebook Marketplace", step: "screen", candidates })).json();
  assert.deepEqual(body.keep, []);
});

test("when Claude can't screen, the crawl still adds listings, unscreened, and says why", { skip }, async () => {
  await db().query("update searches set last_crawl_at = null");
  await db().query("delete from listings where id like 'crawl-fk-%'");
  await db().query("update sources set seen = '[]'::jsonb where id = 'src-fake'");
  process.env.ANTHROPIC_API_KEY = "sk-test-dummy";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => String(url).includes("anthropic.com")
    ? new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } }), { status: 400, headers: { "content-type": "application/json" } })
    : realFetch(url, init);
  try {
    const r = await api.crawl.POST(req("/api/crawl", { method: "POST", body: JSON.stringify({ searchId: "search-desk" }) }));
    const body = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(body.added, 2);
    assert.match(body.results[0].result, /not screened \(Anthropic credit balance too low\)/);
    const s = await snap();
    assert.match(s.listings.find(l => l.id === "crawl-fk-1").summary, /Not scored yet \(Anthropic credit balance too low\)/);
    const src = (await db().query("select seen from sources where id = 'src-fake'")).rows[0].seen;
    assert.deepEqual([...src].sort(), ["fk-1", "fk-2"], "only what was added is marked seen");
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test("intake: replies with board links, takes data: photos, and publishes a plan", { skip }, async () => {
  const post = body => api.intake.POST(req("/api/intake", { method: "POST", headers: auth, body: JSON.stringify(body) }));
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
  const r = await post({ searchId: "search-desk", source: "Facebook Marketplace", step: "add", items: [
    { key: "fb-9", url: "https://www.facebook.com/marketplace/item/9/", title: "Walnut desk", description: "A long walnut desk top, frame included, pickup Brooklyn, works great, barely used, no scratches at all.", photos: [png, "ftp://nope"] },
    { key: "fb-1", url: "https://www.facebook.com/marketplace/item/1/", title: "again" },
  ] });
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  assert.equal(body.board, "http://localhost/?s=search-desk");
  assert.deepEqual(body.listings.map(x => [x.key, x.id, x.result, x.board]).sort(), [
    ["fb-1", "crawl-fb-1", "known", "http://localhost/?l=crawl-fb-1"],
    ["fb-9", "crawl-fb-9", "added", "http://localhost/?l=crawl-fb-9"],
  ]);
  const s = await snap();
  assert.deepEqual(s.listings.find(l => l.id === "crawl-fb-9").photos.map(p => p.url.slice(0, 15)), ["data:image/png;"], "data: kept, ftp dropped");

  const plan = await (await api.intake.GET(req("/api/intake?source=facebook%20marketplace"))).json();
  const desk = plan.searches.find(x => x.searchId === "search-desk");
  assert.equal(desk.board, "http://localhost/?s=search-desk");
  assert.ok(desk.listings >= 2);
  assert.ok("home" in desk && "homeGeo" in desk, "the plan carries each search's own location");
  assert.equal((await api.intake.GET(req("/api/intake"))).status, 400);
});

test("rehost: finds photos in another Blob store; admin only; needs a store", { skip }, async () => {
  const rehost = await import("../api/admin/rehost.js");
  const photos = await import("../lib/photos.js");
  const pg = await import("../lib/postgres.js");
  const post = headers => rehost.POST(req("/api/admin/rehost", { method: "POST", headers, body: "{}" }));
  assert.equal((await post({})).status, 401);
  assert.equal((await post(auth)).status, 400, "no Blob store connected");

  process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_NEWstore123_secretpart";
  try {
    assert.equal(photos.ownBlobHost(), "newstore123.public.blob.vercel-storage.com");
    assert.ok(photos.isOwnBlob("https://newstore123.public.blob.vercel-storage.com/photos/a.jpg"));
    assert.ok(!photos.isOwnBlob("https://oldstore456.public.blob.vercel-storage.com/photos/a.jpg"));
    await db().query("delete from listings where id like 'rh-%'");
    for (const [id, url] of [["rh-old", "https://oldstore456.public.blob.vercel-storage.com/photos/a.jpg"], ["rh-new", "https://newstore123.public.blob.vercel-storage.com/photos/b.jpg"], ["rh-ext", "https://images.craigslist.org/c.jpg"]]) {
      await db().query("insert into listings (id, search_id, title, photos) values ($1, 'search-desk', $1, $2)", [id, JSON.stringify([{ id: "p", url }])]);
    }
    const foreign = await pg.listingsWithForeignPhotos(photos.ownBlobHost());
    assert.deepEqual(foreign.map(l => l.id), ["rh-old"], "only photos in a different Blob store");
    assert.deepEqual((await pg.listingsWithForeignPhotos(photos.ownBlobHost(), { after: "rh-old" })).map(l => l.id), []);
    // The copy itself needs a real store; a fake one fails the fetch/put and the photo is left as it was.
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("no", { status: 403 });
    try {
      const body = await (await post(auth)).json();
      assert.equal(body.copied, 0);
      assert.ok(body.failed >= 1);
      assert.equal((await pg.listingsWithForeignPhotos(photos.ownBlobHost())).length, 1, "left for a retry");
    } finally {
      globalThis.fetch = realFetch;
    }
  } finally {
    delete process.env.BLOB_READ_WRITE_TOKEN;
    await db().query("delete from listings where id like 'rh-%'");
  }
});

test("CLAUDE_REFINEMENT=off: a key is set but nothing calls Claude; posts still come in, and it says so", { skip }, async () => {
  await db().query("update searches set last_crawl_at = null");
  await db().query("delete from listings where id like 'crawl-fk-%'");
  await db().query("update sources set seen = '[]'::jsonb where id = 'src-fake'");
  process.env.ANTHROPIC_API_KEY = "sk-test-dummy";
  process.env.CLAUDE_REFINEMENT = "Off";
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => { if (String(url).includes("anthropic.com")) calls.push(String(url)); return realFetch(url, init); };
  try {
    const health = await (await (await import("../api/health.js")).GET()).json();
    assert.equal(health.setup.scoring, true, "a key is set");
    assert.equal(health.setup.claudeRefinement, false);

    const r = await api.crawl.POST(req("/api/crawl", { method: "POST", body: JSON.stringify({ searchId: "search-desk" }) }));
    const body = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(body.added, 2);
    assert.equal(body.scored, false);
    assert.match(body.results[0].result, /not screened \(Claude refinement is off\)/);
    assert.deepEqual(calls, [], "no request to Anthropic");
    const s = await snap();
    const uplift = s.listings.find(l => l.id === "crawl-fk-1");
    assert.match(uplift.summary, /Not scored \(Claude refinement is off\)/);

    const rescore = await (await import("../api/admin/rescore.js")).POST(req("/api/admin/rescore", { method: "POST", headers: auth, body: JSON.stringify({ searchId: "search-desk" }) }));
    assert.equal(rescore.status, 400);
    assert.match((await rescore.json()).error, /Claude refinement is off/);

    process.env.CLAUDE_REFINEMENT = "on";
    assert.equal((await (await (await import("../api/health.js")).GET()).json()).setup.claudeRefinement, true);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_REFINEMENT;
  }
});

test("rescore: admin only, needs scoring", { skip }, async () => {
  const rescore = await import("../api/admin/rescore.js");
  const post = (headers) => rescore.POST(req("/api/admin/rescore", { method: "POST", headers, body: JSON.stringify({ searchId: "search-desk" }) }));
  assert.equal((await post({})).status, 401);
  const r = await post(auth);
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /Claude refinement is unavailable \(no ANTHROPIC_API_KEY\)/);
});

test("daily crawl: cron runs only where DAILY_CRAWL=1; by hand needs the admin token", { skip }, async () => {
  process.env.CRON_SECRET = "cron-secret-1234567890";
  try {
    assert.equal((await api.crawl.GET(req("/api/crawl"))).status, 401);
    const off = await (await api.crawl.GET(req("/api/crawl", { headers: { authorization: "Bearer cron-secret-1234567890" } }))).json();
    assert.match(off.skipped, /DAILY_CRAWL/);
    const realFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, init) => { calls.push([String(url), JSON.parse(init.body).searchId]); return Response.json({ ok: true, added: 3 }); };
    try {
      const on = await (await api.crawl.GET(req("/api/crawl", { headers: auth }))).json();
      assert.deepEqual(calls, [["http://localhost/api/crawl", "search-desk"]]);
      assert.deepEqual(on.runs, [{ searchId: "search-desk", status: 200, added: 3, gone: 0 }]);
    } finally {
      globalThis.fetch = realFetch;
    }
  } finally {
    delete process.env.CRON_SECRET;
  }
});

test("R2 photo storage: signed PUT, public URL, hard monthly write cap", { skip }, async () => {
  const photos = await import("../lib/photos.js");
  const saved = { ...process.env };
  Object.assign(process.env, { R2_ACCOUNT_ID: "acct", R2_ACCESS_KEY_ID: "AKID", R2_SECRET_ACCESS_KEY: "secret", R2_BUCKET: "bkt", R2_PUBLIC_URL: "https://pub.example.dev/" });
  delete process.env.BLOB_READ_WRITE_TOKEN;
  const realFetch = globalThis.fetch;
  const puts = [];
  globalThis.fetch = async (url, init = {}) => {
    if (init.method === "PUT") { puts.push({ url, headers: init.headers }); return new Response("", { status: 200 }); }
    return new Response("img", { status: 200, headers: { "content-type": "image/png" } });
  };
  try {
    assert.equal(photos.storageBackend(), "r2");
    assert.ok(photos.isHosted("https://pub.example.dev/photos/a/b.jpg"));
    await db().query("delete from storage_usage");
    const l = { id: "r2 x", photos: [{ id: "p1", url: "https://images.craigslist.org/a.jpg" }, { id: "p2", url: "https://pub.example.dev/photos/z.jpg" }] };
    const r = await photos.copyPhotosToBlob([l]);
    assert.equal(r.copied, 1);
    assert.equal(l.photos[0].url, "https://pub.example.dev/photos/r2_x/p1.png");
    assert.equal(l.photos[0].original, "https://images.craigslist.org/a.jpg");
    assert.equal(puts[0].url, "https://acct.r2.cloudflarestorage.com/bkt/photos/r2_x/p1.png");
    assert.match(puts[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);

    // A suspended Vercel Blob photo is re-fetched from its original source.
    const m = { id: "mv", photos: [{ id: "q", url: "https://abc.public.blob.vercel-storage.com/photos/q.jpg", original: "https://images.craigslist.org/q.jpg" }] };
    assert.equal((await photos.copyPhotosToBlob([m], { foreign: true })).copied, 1);
    assert.equal(m.photos[0].url, "https://pub.example.dev/photos/mv/q.png");

    // The cap is hard: once the month's writes are used up, nothing more is written.
    process.env.R2_MONTHLY_PUTS = "3";
    const n = { id: "cap", photos: [1, 2, 3, 4].map(i => ({ id: "c" + i, url: "https://images.craigslist.org/" + i + ".jpg" })) };
    const before = puts.length;
    const c = await photos.copyPhotosToBlob([n]);
    assert.equal(c.copied, 1, "2 of the 3 writes were already used");
    assert.equal(c.capped, true);
    assert.equal(puts.length - before, 1);
    assert.equal(n.photos.filter(p => photos.isHosted(p.url)).length, 1);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await db().query("delete from storage_usage");
  }
});
