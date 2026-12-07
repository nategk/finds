# Working on Finds

## Shipping changes
- Small changes (UI tweaks, copy, styling, small fixes): merge to `main`
  and push without asking. Open a PR from the working branch and merge it
  right away, so there's a record. Run `node --check` on touched JS (and
  `npm test` when `TEST_DATABASE_URL` is available) first.
- Larger changes (schema/API changes, sync logic, anything that touches
  data or credentials, multi-file refactors): open a PR and ask before
  merging.
- `main` deploys to Vercel. Bump `SHELL` in `app/sw.js` when app files
  change so installed copies pick up the new version.

## Live data
One app holds every find (furniture, rugs, NY Car, the archived
apartment hunt): https://finds-nate-3636s-projects.vercel.app (the Vercel
project "finds", deployed from `nategk/finds`). Photos live in Cloudflare R2 (Vercel Blob as fallback; see lib/photos.js); the old
apartment project is paused as "shortlist-archived", its original name. Its data is in its database,
not this repo. Use `scripts/remote.mjs` or `scripts/send.mjs`
(`FINDS_URL`, `ADMIN_TOKEN`) to triage, update or send listings.
There is no Airtable mirror on it.

## Crawling ("update" the lists)
"Update" means: crawl every source (Facebook Marketplace too, when Claude
desktop/Chrome is available), add new matches, drop expired and wrong ones,
rank. Never touch archived searches. Be token-efficient: print compact
lists, not full snapshots. Before or after a crawl, read the notes on
Passed and Shortlisted listings (skip generated seed notes: VINs, "ask
about…", "Pruned:") to learn what the user likes and dislikes. A "Passed: …" line
in the notes is the reason he gave when passing (tapped tags like
price/size/style/condition/location, plus free text): weigh those most. Propose
criteria updates and **confirm them with the user before editing a
search's criteria**.

## Facebook Marketplace
Never crawled from the server. The Mac's Marketplace plugin and the
Claude-in-Chrome routine send listings in through `/api/intake`
(`clients/finds.mjs`, `routines/`), at a human pace.
