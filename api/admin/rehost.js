// POST /api/admin/rehost  (Authorization: Bearer $ADMIN_TOKEN)   { after?: "<id>" }
// With { items: [{ id, url?, photos? }] } (up to 50) it instead fills missing card photos/links
// (lib/media.js), so the Pi's card-media script needs no extra serverless function.
// Copies photos stored in some other Blob store (the project this one
// replaced) into this deployment's own store, so the old one can be
// deleted. Ten listings per call; while the reply says `more`, call again
// with its `after`. Each photo keeps its old URL as `original`.
import * as pg from "../../lib/postgres.js";
import { copyPhotosToBlob, ownBlobHost, storageBackend } from "../../lib/photos.js";
import { pushAfterWrite } from "../../lib/sync.js";
import { databaseUrl } from "../../lib/db.js";
import { json, fail, requireAdmin } from "../../lib/http.js";
import { fillMedia } from "../../lib/media.js";

export async function POST(request) {
  try {
    requireAdmin(request);
    if (!databaseUrl()) return json({ error: "Needs the Postgres backend (set DATABASE_URL)." }, 501);
    let body = {};
    try { body = await request.json(); } catch (e) {}
    if (Array.isArray(body.items)) return json(await fillMedia(body.items));
    const r2 = storageBackend() === "r2";
    const host = ownBlobHost();
    if (!r2 && !host) return json({ error: "No Blob store connected to this deployment." }, 400);
    const after = typeof body.after === "string" ? body.after : "";
    const deadline = Date.now() + 240_000;
    const batch = await (r2 ? pg.listingsWithBlobPhotos({ after, limit: 10 }) : pg.listingsWithForeignPhotos(host, { after, limit: 10 }));
    let copied = 0, failed = 0, last = after, capped = false;
    const changed = [];
    for (const l of batch) {
      if (Date.now() > deadline) break;
      const r = await copyPhotosToBlob([{ id: l.id, photos: l.photos }], { deadline, foreign: true });
      copied += r.copied; failed += r.failed; capped = capped || r.capped;
      if (r.copied) { await pg.setListingPhotos(l.id, l.photos); changed.push(l.id); }
      last = l.id;
    }
    const more = !capped && batch.length === 10 || last !== (batch[batch.length - 1]?.id ?? last);
    const airtable = await pushAfterWrite({ listings: changed });
    return json({ ok: true, listings: batch.length, copied, failed, capped, more, after: more ? last : null, airtable });
  } catch (e) {
    return fail(e);
  }
}
