// Fill missing card photos and links. Used by POST /api/admin/rehost with { items } (the Pi's
// card-media.mjs). Lives in lib/ so it adds no serverless function (Hobby plan allows 12).
// Gaps only: a link is set when the listing has none, photos when it has none. Never overwrites.
import * as pg from "./postgres.js";
import { copyPhotosToBlob } from "./photos.js";
import { pushAfterWrite } from "./sync.js";

const https = u => typeof u === "string" && /^https:\/\/[^\s]+$/.test(u) && u.length < 1000;

export async function fillMedia(rawItems) {
  const items = Array.isArray(rawItems) ? rawItems.slice(0, 50) : [];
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
  return { ok: true, ...out, airtable };
}
