// POST /api/admin/media  (Authorization: Bearer $ADMIN_TOKEN)
//   { items: [{ id, url?, photos?: [https url…] }] }   up to 50
// Fills gaps only: a link is set when the listing has none, photos when it has none.
// Existing data is never overwritten. New photos are copied into our storage like any intake photo.
// Used by the Pi's card-media.mjs.
import * as pg from "../../lib/postgres.js";
import { copyPhotosToBlob } from "../../lib/photos.js";
import { pushAfterWrite } from "../../lib/sync.js";
import { databaseUrl } from "../../lib/db.js";
import { json, fail, requireAdmin } from "../../lib/http.js";

const https = u => typeof u === "string" && /^https:\/\/[^\s]+$/.test(u) && u.length < 1000;

export async function POST(request) {
  try {
    requireAdmin(request);
    if (!databaseUrl()) return json({ error: "Needs the Postgres backend (set DATABASE_URL)." }, 501);
    let body = {};
    try { body = await request.json(); } catch (e) {}
    const items = Array.isArray(body.items) ? body.items.slice(0, 50) : [];
    if (!items.length) return json({ error: "Send { items: [{ id, url?, photos? }] }." }, 400);
    const deadline = Date.now() + 240_000;
    const out = { links: 0, photos: 0, skipped: 0 }, changed = [];
    for (const it of items) {
      const have = typeof it?.id === "string" ? await pg.getListingMedia(it.id) : null;
      if (!have) { out.skipped++; continue; }
      let did = false;
      if (!have.url && https(it.url)) { await pg.setListingUrl(it.id, it.url); out.links++; did = true; }
      const fresh = (Array.isArray(it.photos) ? it.photos : []).filter(https).slice(0, 12);
      if (!have.photos.length && fresh.length) {
        const photos = fresh.map((url, i) => ({ id: `${it.id}-${i + 1}`, url }));
        await copyPhotosToBlob([{ id: it.id, photos }], { deadline });
        await pg.setListingPhotos(it.id, photos); out.photos++; did = true;
      }
      if (did) changed.push(it.id); else out.skipped++;
    }
    const airtable = await pushAfterWrite({ listings: changed });
    return json({ ok: true, ...out, airtable });
  } catch (e) {
    return fail(e);
  }
}
