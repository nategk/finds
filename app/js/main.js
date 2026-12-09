// App wiring: pick the adapter from the saved connection, open its offline
// store, render, and route UI events to store writes.
import { ADAPTERS, loadConnection, saveConnection, createAdapter, connectionKey } from "./adapters/index.js";
import { Store } from "./store.js";
import { fit, parseFeatures, featuresText, groupOf, rankable, rerank, boards, archived, slug } from "./model.js";
import * as ui from "./ui.js";

const $ = s => document.querySelector(s);
const pref = {
  // Saved as finds.<key>; values saved under the earlier name (shortlist.<key>) are still read.
  get(k, d) { try { return localStorage.getItem("finds." + k) ?? localStorage.getItem("shortlist." + k) ?? d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem("finds." + k, v); } catch (e) {} },
};

let conn = null;
let adapter = null;
let store = null;
let view = { searchId: pref.get("search", ""), tab: pref.get("tab", "all") };
let warmedKey = "";
const expanded = new Set();   // cards whose summary/description is open

// Links into the board: ?s=<search id> opens that item's tab; ?l=<listing
// id> opens the listing's item and status tab, scrolls to its card and
// highlights it. Integrations reply with these (api/intake `board`). The
// link is applied once the listing is loaded, then dropped from the address.
const link = (() => {
  const q = new URLSearchParams(location.search);
  return { search: q.get("s") || "", listing: q.get("l") || "" };
})();
let focus = { id: "", until: 0, timer: null };

// Addresses: every find has its own, /<name> (/sleeper-sofa). Opening
// one picks it; moving between them updates the address (Back works).
let route = pathRoute();
let lastPath = "";
function pathRoute() {
  const parts = location.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  return { name: parts[parts.length - 1] || "" };
}
function applyRoute(state) {
  if (!route || !route.name) { route = null; return; }
  if (!state.searches.length) return;   // not loaded yet
  const s = state.searches.find(x => slug(x.name) === route.name) || state.searches.find(x => x.id === route.name);
  if (s) { view.searchId = s.id; pref.set("search", s.id); }
  route = null;
}
const pathFor = search => (search ? "/" + slug(search.name) : "/");
addEventListener("popstate", () => { route = pathRoute(); if (store) render(); });
function applyLink(state) {
  if (!link.search && !link.listing) return;
  if (link.listing) {
    const l = state.listings.find(x => x.id === link.listing);
    if (!l) return;   // not loaded yet: try again after the next render
    const s = state.searches.find(x => (l.searchIds || []).includes(x.id));
    if (s) view.searchId = s.id;
    view.tab = groupOf(s, l.status) === "archived" ? "archived" : "all";
    expanded.add(l.id);
    focus = { id: l.id, until: Date.now() + 3000, timer: null };
  } else if (state.searches.some(x => x.id === link.search)) {
    view.searchId = link.search;
    view.tab = "all";
  } else return;
  pref.set("search", view.searchId); pref.set("tab", view.tab);
  link.search = link.listing = "";
  history.replaceState(null, "", location.pathname);   // the path is set by render()
}

async function boot() {
  if (!conn) { conn = await loadConnection(); adapter = createAdapter(conn); }
  store = await new Store(adapter, "shortlist:" + connectionKey(conn) /* internal name, kept so offline data survives the rename */).open();
  store.subscribe(render);
  render();
  store.pull().then(() => store.flush());
}

// The search on screen: the one picked (archived ones too, when opened from
// the Finds menu), else the first active one.
function currentSearch(state) {
  const shown = state.searches.filter(s => !archived(s));
  const active = shown.filter(s => s.state !== "Done");
  return state.searches.find(s => s.id === view.searchId) || active[0] || shown[0] || state.searches[0] || null;
}

// Ranked listings in a search (shortlist / in progress, with a rank).
function rankedIn(search, listings) {
  return listings.filter(l => l.rank != null && rankable(groupOf(search, l.status)));
}

// Set one listing's rank; the others shift so ranks stay 1..n.
function setRank(id, rank) {
  const search = currentSearch(store.state);
  const ranked = rankedIn(search, listingsFor(store.state, search));
  const self = store.state.listings.find(l => l.id === id);
  // Include the listing itself with its real current rank, even when it's no
  // longer rankable (e.g. just passed), so clearing it is written too.
  for (const p of rerank(self && !ranked.includes(self) ? [...ranked, self] : ranked, id, rank)) store.update(p.id, { rank: p.rank });
}

function listingsFor(state, search) {
  if (!search) return state.listings;
  return state.listings.filter(l => !l.searchIds || !l.searchIds.length || l.searchIds.includes(search.id));
}

function render() {
  const { state, status } = store;
  applyLink(state);
  applyRoute(state);
  const search = currentSearch(state);
  const d = adapter.describe();
  const listings = listingsFor(state, search);

  // Data source pill: always visible so it's clear where edits are going.
  $("#source-name").textContent = d.name;
  $("#source-kind").textContent = d.kind + (d.writable ? "" : " · read-only");
  $("#source-dot").className = "dot " + (status.syncing ? "busy" : status.error ? "bad" : !status.online ? "warn" : status.lastPulled ? "ok" : "");

  // Header: one tab per find (archived ones only when open), and the
  // ⋯ button that opens the Finds menu (add, rename, archive).
  const tabItems = state.searches.filter(s => !archived(s) || s === search);
  if (search) {
    $("#title-wrap").innerHTML = ui.esc(search.name) + (archived(search) ? ` <span class="arch">Archived</span>` : "");
    document.title = search.name + " · " + (document.querySelector(".brand")?.textContent || "Finds");
  } else {
    $("#title-wrap").textContent = store.hasData ? "No finds yet" : status.syncing ? "Loading…" : "No finds yet";
  }
  const openCount = s => listingsFor(state, s).filter(l => groupOf(s, l.status) !== "archived" && !ui.unscored(s, l)).length;
  $("#items").hidden = !store.hasData && !state.searches.length;
  $("#items").innerHTML = ui.items(tabItems, search || {}, openCount) + `<button class="item more" type="button" id="board-btn" aria-label="Finds: add, rename, archive">⋯</button>`;
  // Refresh the open Finds menu, unless an edit is in progress there.
  if ($("#lists").open && !$("#lists form.rename, #lists form.confirm") && !$("#lists").contains(document.activeElement?.closest("form"))) renderLists();
  // Keep the address on the open find / item. A new place is a new
  // history entry; the first render just corrects the address.
  if (search && !route && !link.search && !link.listing) {
    const path = pathFor(search);
    if (path !== location.pathname) {
      if (lastPath) history.pushState(null, "", path + location.search + location.hash);
      else history.replaceState(null, "", path + location.search + location.hash);
    }
    lastPath = path;
  }

  // Sync line
  const pending = state.outbox.length;
  const bits = [];
  if (status.syncing) bits.push("Syncing…");
  else if (status.lastPulled) bits.push("Updated " + ui.ago(status.lastPulled));
  if (!status.online) bits.push("offline, changes save on this device");
  if (pending) bits.push(pending + " change" + (pending === 1 ? "" : "s") + (!d.writable ? " kept on this device (read-only source)" : " waiting to upload"));
  if (status.error && !status.readOnly) bits.push(status.error);
  $("#sync").textContent = bits.join(" · ");
  $("#sync").classList.toggle("err", !!status.error && !status.readOnly);

  // Tabs + cards
  const tab = view.tab;
  $("#tabs").innerHTML = ui.tabs(search, listings, tab);
  // Your ranked listings first (#1, #2…), then the rest by fit.
  const shown = listings
    .filter(l => ui.inTab(search, l, tab))
    .map(l => [l, fit(search, l).total ?? -1, l.rank ?? Infinity])
    .sort((a, b) => a[2] - b[2] || b[1] - a[1])
    .map(([l]) => l);
  const rankCount = rankedIn(search, listings).length;
  const pendingIds = new Set(state.outbox.map(o => o.id));
  preserveDraft(() => {
    $("#grid").innerHTML = shown.length
      ? shown.map(l => ui.card(search, l, pendingIds, expanded, rankCount)).join("")
      : `<div class="empty">${store.hasData ? "Nothing in this tab." : status.error ? "Couldn't load: " + ui.esc(status.error) : "Loading listings…"}</div>`;
  });
  fitSummaries();
  // Renders right after a link (cache, then the fresh pull) replace the
  // cards, so the linked one is found and centered again on each.
  if (focus.id && Date.now() < focus.until) {
    const card = document.querySelector(`.card[data-id="${CSS.escape(focus.id)}"]`);
    if (card) card.classList.add("focus");
    // Photos and fonts loading above it shift it down; keep it centered
    // until things settle, unless the user starts scrolling.
    if (!focus.timer) {
      const stop = () => { clearInterval(focus.timer); focus.timer = null; removeEventListener("touchstart", stop); removeEventListener("wheel", stop); };
      addEventListener("touchstart", stop, { once: true, passive: true });
      addEventListener("wheel", stop, { once: true, passive: true });
      focus.timer = setInterval(() => {
        const c = document.querySelector(`.card[data-id="${CSS.escape(focus.id)}"]`);
        if (Date.now() >= focus.until) { stop(); c?.classList.remove("focus"); return; }
        if (c) { c.classList.add("focus"); const r = c.getBoundingClientRect(); if (Math.abs(r.top + r.height / 2 - innerHeight / 2) > 40) c.scrollIntoView({ block: "center" }); }
      }, 150);
    }
  }

  // Criteria, contact template and sources live in the sheet, opened from the database group.
  if (search) {
    fillDoc("#home", search.home);
    $("#home-hint").textContent = !search.home ? "Set it to see how far each listing is, with directions."
      : search.homeGeo ? `Found: ${search.homeGeo.label} (${search.homeGeo.fidelity})` : "Locating…";
    // Finds in the same collection share one home location.
    const sharing = state.searches.filter(x => x.collection && x.collection === search.collection && x.id !== search.id).map(x => x.name);
    $("#home-shared").hidden = !sharing.length;
    $("#home-shared").textContent = sharing.length ? "; also used by " + sharing.join(", ") : "";
    fillDoc("#criteria", search.criteria);
    fillDoc("#contact", search.contactTemplate);
    fillDoc("#features", featuresText(search.features));
  }
  $("#run-crawl").hidden = !(search && adapter.crawl && d.writable);
  const srcs = state.sources.filter(s => !search || !s.searchIds.length || s.searchIds.includes(search.id));
  $("#sources").innerHTML = ui.sources(srcs);
  $("#open-criteria").hidden = !search;
  $("#open-contact").hidden = !search;
  $("#open-sources").hidden = !srcs.length;
  if (!search && $("#sheet").open) $("#sheet").close();

  warmPhotos(listings);
}

// Editable text areas: refresh from data unless the user has unsaved edits.
function fillDoc(sel, value) {
  const el = $(sel);
  if (el.dataset.dirty === "1") return;
  if (el.value !== (value || "")) el.value = value || "";
}

// Re-rendering must not eat a note the user is typing.
function preserveDraft(fn) {
  const el = document.activeElement;
  const draft = el && el.matches && el.matches("textarea[data-notes]") ? { id: el.id, value: el.value, pos: el.selectionStart } : null;
  fn();
  if (draft) {
    const t = document.getElementById(draft.id);
    if (t) { t.value = draft.value; t.focus(); t.setSelectionRange(draft.pos, draft.pos); }
  }
}

// Ask the service worker to download every photo for offline use (once per
// set of photos).
// Clamp each closed summary to the whole lines that fit in the space left,
// ending in an ellipsis; tapping it opens the rest.
function fitSummaries() {
  for (const text of document.querySelectorAll(".card .text:not(.open)")) {
    const summary = text.querySelector(".summary");
    if (!summary) continue;
    const line = parseFloat(getComputedStyle(summary).lineHeight) || 20;
    const lines = String(Math.max(1, Math.min(8, Math.floor(text.clientHeight / line))));
    summary.style.webkitLineClamp = lines;
    summary.style.lineClamp = lines;
  }
}

addEventListener("resize", () => { if (store) fitSummaries(); });
// Line heights settle once the web font loads; measure again then.
if (document.fonts) document.fonts.ready.then(() => { if (store) fitSummaries(); });

function warmPhotos(listings) {
  const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
  if (!sw) return;
  const photos = listings.flatMap(l => l.photos || []).filter(p => p.id && p.url);
  const key = photos.map(p => p.id).join(",");
  if (!photos.length || key === warmedKey) return;
  warmedKey = key;
  sw.postMessage({ type: "warm-photos", photos });
}

// ---- events ----
document.addEventListener("click", e => {
  const item = e.target.closest("button[data-search]");
  if (item) {
    view.searchId = item.dataset.search; pref.set("search", view.searchId);
    const b = boards(store.state.searches, { all: true }).find(x => x.searches.some(s => s.id === view.searchId));
    if (b) pref.set("item:" + b.key, view.searchId);
    render(); return;
  }
  const tab = e.target.closest(".tab");
  if (tab) { view.tab = tab.dataset.tab; pref.set("tab", view.tab); render(); return; }
  const chip = e.target.closest("button[data-feature]");
  if (chip) {
    const id = chip.closest(".card").dataset.id;
    const l = store.state.listings.find(x => x.id === id);
    const label = chip.dataset.feature;
    const now = (l.features || []).filter(x => x.toLowerCase() !== label.toLowerCase());
    if (chip.getAttribute("aria-pressed") !== "true") now.push(label);
    store.update(id, { features: now });
    return;
  }
  const photo = e.target.closest("button[data-photo]");
  if (photo) { openLightbox(photo.closest(".card"), Number(photo.dataset.photo)); return; }
  // Carousel arrows: step one photo; swiping still works.
  const step = e.target.closest("button[data-slide]");
  if (step) {
    const slides = step.parentElement.querySelector(".slides");
    slides.scrollBy({ left: Number(step.dataset.slide) * slides.clientWidth, behavior: "smooth" });
    return;
  }
  const more = e.target.closest("[data-expand]");
  if (more && !e.target.closest("a")) {
    const id = more.closest(".card").dataset.id;
    if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
    render();
    return;
  }
  if (e.target.closest("#source-pill")) { openSettings(); return; }
  const sheetBtn = e.target.closest("[data-sheet]");
  if (sheetBtn) { openSheet(sheetBtn.dataset.sheet); return; }
});
// Photo carousel position: "3 / 12".
document.addEventListener("scroll", e => {
  const el = e.target;
  if (!el.classList || !el.classList.contains("slides")) return;
  const i = Math.round(el.scrollLeft / el.clientWidth), n = el.children.length;
  const count = el.parentElement.querySelector(".count");
  if (count) count.textContent = `${i + 1} / ${n}`;
  // Hides the prev/next arrow at either end.
  el.parentElement.dataset.pos = i <= 0 ? "start" : i >= n - 1 ? "end" : "mid";
}, true);
// ---- lightbox: full-screen photo carousel, opened by tapping a photo ----
$("#lb-close").innerHTML = ui.ICON.close;
$(".lb-prev").innerHTML = ui.ICON.prev;
$(".lb-next").innerHTML = ui.ICON.next;
function openLightbox(card, index) {
  const imgs = [...card.querySelectorAll(".slides img")];
  $("#lb-slides").innerHTML = imgs.map(img =>
    `<div class="lb-slide"><img src="${ui.esc(img.currentSrc || img.src)}" data-fallback="${ui.esc(img.dataset.fallback || "")}" alt="">${img.closest(".slide")?.dataset.label ? `<span class="plabel">${ui.esc(img.closest(".slide").dataset.label)}</span>` : ""}</div>`).join("");
  $("#lightbox").showModal();
  const el = $("#lb-slides");
  el.scrollTo({ left: index * el.clientWidth, behavior: "instant" });
  lightboxPos();
}
function lightboxPos() {
  const el = $("#lb-slides"), n = el.children.length;
  const i = Math.round(el.scrollLeft / (el.clientWidth || 1));
  $("#lb-count").textContent = n > 1 ? `${i + 1} / ${n}` : "";
  $("#lightbox").dataset.pos = n < 2 ? "only" : i <= 0 ? "start" : i >= n - 1 ? "end" : "mid";
}
const lbStep = d => { const el = $("#lb-slides"); el.scrollBy({ left: d * el.clientWidth, behavior: "smooth" }); };
$("#lb-slides").addEventListener("scroll", lightboxPos);
$("#lb-close").addEventListener("click", () => $("#lightbox").close());
for (const b of document.querySelectorAll("[data-lb]")) b.addEventListener("click", () => lbStep(Number(b.dataset.lb)));
$("#lightbox").addEventListener("keydown", e => {
  if (e.key === "ArrowRight") { e.preventDefault(); lbStep(1); }
  if (e.key === "ArrowLeft") { e.preventDefault(); lbStep(-1); }
});
// Tapping the dark area around a photo closes it.
$("#lightbox").addEventListener("click", e => { if (e.target.classList.contains("lb-slide")) $("#lightbox").close(); });
$("#lightbox").addEventListener("close", () => { $("#lb-slides").innerHTML = ""; });
addEventListener("resize", () => { if ($("#lightbox").open) lightboxPos(); });

// Keyboard: Enter / Space on the summary opens or closes it.
document.addEventListener("keydown", e => {
  if ((e.key === "Enter" || e.key === " ") && e.target.matches && e.target.matches("[data-expand]")) { e.preventDefault(); e.target.click(); }
});
document.addEventListener("click", e => {
  const b = e.target.closest && e.target.closest("button[data-decide]");
  if (!b) return;
  const id = b.closest(".card").dataset.id;
  store.update(id, { status: b.dataset.decide });
  askWhy(id, b.dataset.decide);
});

// After a pass, ask why (one tap or a few words) so future crawls can learn
// the taste. The pass is already saved; skipping or closing keeps it as is.
// The reason goes on the listing's notes as a "Passed: …" line.
let whyFor = null;
function askWhy(id, status) {
  if (!/^passed$/i.test(status)) return;
  whyFor = id;
  $("#why-form").reset();
  for (const c of document.querySelectorAll("[data-why]")) { c.classList.remove("on"); c.setAttribute("aria-pressed", "false"); }
  $("#why").showModal();
}
$("#why").addEventListener("click", e => {
  const c = e.target.closest && e.target.closest("[data-why]");
  if (!c) return;
  const on = !c.classList.contains("on");
  c.classList.toggle("on", on);
  c.setAttribute("aria-pressed", String(on));
});
$("#why").addEventListener("close", () => {
  const id = whyFor; whyFor = null;
  if (!id || $("#why").returnValue !== "save") return;
  const tags = [...document.querySelectorAll("[data-why].on")].map(c => c.dataset.why.toLowerCase());
  const text = $("#why-text").value.trim();
  const reason = [tags.join(", "), text].filter(Boolean).join(". ");
  const l = store.state.listings.find(x => x.id === id);
  if (!reason || !l) return;
  const line = `Passed: ${reason}`;
  store.update(id, { notes: l.notes ? `${l.notes.trimEnd()}\n${line}` : line });
});
document.addEventListener("change", e => {
  if (e.target.matches("select[data-status]")) {
    const id = e.target.closest(".card").dataset.id, status = e.target.value;
    store.update(id, { status });
    askWhy(id, status);
    // Leaving the shortlist / in progress drops its rank; the rest close up.
    const search = currentSearch(store.state), l = store.state.listings.find(x => x.id === id);
    if (l && l.rank != null && !rankable(groupOf(search, status))) setRank(id, null);
  }
  if (e.target.matches("select[data-rank]")) setRank(e.target.closest(".card").dataset.id, e.target.value ? Number(e.target.value) : null);

});
const noteTimers = {};
document.addEventListener("input", e => {
  if (!e.target.matches("textarea[data-notes]")) return;
  const el = e.target, id = el.closest(".card").dataset.id;
  clearTimeout(noteTimers[id]);
  noteTimers[id] = setTimeout(() => store.update(id, { notes: el.value }), 700);
});
// Fall back to the remote photo if the cached route fails.
document.addEventListener("error", e => {
  const img = e.target;
  if (img.tagName === "IMG" && img.dataset.fallback && img.src !== img.dataset.fallback) img.src = img.dataset.fallback;
}, true);
$("#copy-contact").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText($("#contact").value); $("#copy-contact").textContent = "Copied"; }
  catch (e) { $("#contact").select(); }
});

// Criteria (with its bonus features) and the contact template: edit, then
// Save (saved on this device at once, uploaded in the background like triage).
for (const [sels, btn, hint, label, patchOf] of [
  [["#home", "#criteria", "#features"], "#save-criteria", "#criteria-hint", "Criteria", () => ({ home: $("#home").value.replace(/\s+/g, " ").trim(), criteria: $("#criteria").value, features: parseFeatures($("#features").value) })],
  [["#contact"], "#save-contact", "#contact-hint", "Template", () => ({ contactTemplate: $("#contact").value })],
]) {
  for (const sel of sels) $(sel).addEventListener("input", () => { $(sel).dataset.dirty = "1"; $(btn).disabled = false; $(hint).textContent = "Unsaved changes"; });
  $(btn).addEventListener("click", async () => {
    const search = currentSearch(store.state);
    if (!search) return;
    const patch = patchOf();
    // The home location belongs to the whole board: a changed one is set on
    // every item, and found again on the server.
    if ("home" in patch) {
      if (patch.home === (search.home || "")) delete patch.home;
      else {
        const b = boards(store.state.searches, { all: true }).find(x => x.searches.includes(search));
        for (const s of b.searches) if (s.id !== search.id) await store.update(s.id, { home: patch.home, homeGeo: null }, "search");
        patch.homeGeo = null;
      }
    }
    await store.update(search.id, patch, "search");
    if (patch.features) $("#features").value = featuresText(patch.features);
    for (const sel of sels) $(sel).dataset.dirty = "";
    $(btn).disabled = true;
    $(hint).textContent = label + " saved" + (navigator.onLine ? "" : " on this device; uploads when you're back online");
  });
}

// Crawl: runs on the server (a few minutes at most), then pulls fresh data.
$("#run-crawl").addEventListener("click", async () => {
  const search = currentSearch(store.state);
  if (!search || !adapter.crawl) return;
  const btn = $("#run-crawl"), hint = $("#crawl-hint");
  btn.disabled = true; btn.textContent = "Crawling…";
  hint.textContent = "Checking sources and scoring new listings. This can take a few minutes.";
  try {
    const r = await adapter.crawl(search.id);
    hint.textContent = r.added
      ? `${r.added} new listing${r.added === 1 ? "" : "s"} added to To review${r.scored ? "" : " (unscored)"}.`
      : "No new listings this time.";
    const p = r.photos;
    if (p && !p.enabled) hint.textContent += " Photos not saved: connect a Vercel Blob store.";
    else if (p && (p.copied || p.failed || p.left)) {
      hint.textContent += ` ${p.copied} photo${p.copied === 1 ? "" : "s"} saved to Blob` +
        (p.failed ? `, ${p.failed} couldn't be fetched` : "") + (p.left ? `, ${p.left} left for next run` : "") + ".";
    }
    if (r.added) { view.tab = "review"; pref.set("tab", "review"); }
  } catch (e) {
    hint.textContent = e.message;
  } finally {
    btn.disabled = false; btn.textContent = "Run crawl";
    await store.pull();
  }
});

// ---- criteria / contact / sources sheet ----
function openSheet(which) {
  for (const b of document.querySelectorAll(".sheet-tab")) b.setAttribute("aria-pressed", String(b.dataset.sheet === which));
  for (const name of ["criteria", "contact", "sources"]) $("#sheet-" + name).hidden = which !== name;
  if (!$("#sheet").open) $("#sheet").showModal();
}
// Tap outside the sheet to close it.
$("#sheet").addEventListener("click", e => { if (e.target === $("#sheet")) $("#sheet").close(); });

// ---- settings ----
function openSettings() {
  const sel = $("#set-adapter");
  sel.innerHTML = Object.entries(ADAPTERS).map(([k, a]) => `<option value="${k}"${k === conn.adapter ? " selected" : ""}>${ui.esc(a.label)}</option>`).join("");
  fillFields(conn.adapter);
  $("#settings").showModal();
}
function fillFields(kind) {
  const fields = ADAPTERS[kind].module.FIELDS_FOR_SETTINGS;
  $("#set-fields").innerHTML = fields.map(f => `<label>${ui.esc(f.label)}
    <input id="set-${f.key}" name="${f.key}" ${f.secret ? 'type="password" autocomplete="off"' : ""} placeholder="${ui.esc(f.placeholder || "")}" value="${ui.esc(kind === conn.adapter ? conn[f.key] || "" : "")}" ${f.required ? "required" : ""}></label>`).join("");
  $("#set-hint").textContent = {
    api: "Uses the database this site is deployed with (mirrored to Airtable on the server). Its credentials stay on the server; nothing to enter here.",
  }[kind] || "";
}
$("#set-adapter").addEventListener("change", e => fillFields(e.target.value));
$("#settings-form").addEventListener("submit", async e => {
  if (e.submitter && e.submitter.value !== "save") return;
  const kind = $("#set-adapter").value;
  const next = { adapter: kind };
  for (const f of ADAPTERS[kind].module.FIELDS_FOR_SETTINGS) next[f.key] = $("#set-" + f.key).value.trim();
  conn = next;
  saveConnection(conn);
  adapter = createAdapter(conn);
  warmedKey = "";
  await boot();
});
$("#set-clear").addEventListener("click", async () => {
  if (store.state.outbox.length && !confirmInline()) return;
  await store.destroy();
  $("#settings").close();
  await boot();
});
// The viewer can't show confirm(); refuse to drop unsynced edits instead.
function confirmInline() {
  $("#set-hint").textContent = "There are edits that haven't uploaded yet. Reconnect and let them sync before clearing.";
  return false;
}

if ("serviceWorker" in navigator) {
  // The shell is served stale-while-revalidate, so a deploy shows up only
  // after a reload. When a new worker takes over a page an older one was
  // controlling, reload once — but not mid-typing; wait until the field
  // loses focus or the tab is hidden.
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  const typing = () => { const el = document.activeElement; return !!el && /^(TEXTAREA|INPUT|SELECT)$/.test(el.tagName); };
  const reloadWhenIdle = () => {
    if (reloading) return;
    if (!typing()) { reloading = true; location.reload(); return; }
    document.addEventListener("focusout", () => setTimeout(reloadWhenIdle, 0), { once: true });
    document.addEventListener("visibilitychange", reloadWhenIdle, { once: true });
  };
  navigator.serviceWorker.register("sw.js").catch(() => {});
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    warmedKey = ""; if (store) render();
    if (hadController) reloadWhenIdle();
  });
}

// ---- Finds menu: jump between finds; add, rename, archive,
// delete them and their items. Editing goes to /api/admin/boards with the
// admin token, kept on this device only. ----
const adminToken = {
  get() { try { return localStorage.getItem("finds.admin") || localStorage.getItem("shortlist.admin") || ""; } catch (e) { return ""; } },
  set(v) { try { if (v) localStorage.setItem("finds.admin", v); else { localStorage.removeItem("finds.admin"); localStorage.removeItem("shortlist.admin"); } } catch (e) {} },
};
let listsMsg = "";   // the menu's status line ("Saving…", "Renamed.", an error)
function renderLists() {
  const state = store.state;
  const counts = x => state.listings.filter(l => (l.searchIds || []).includes(x.id)).length;
  $("#lists-body").innerHTML = ui.listsSheet({ searches: state.searches, current: currentSearch(state), counts, canEdit: !!adminToken.get() });
  $("#lists-hint").textContent = listsMsg;
}
async function manageBoards(body, done) {
  const say = m => { listsMsg = m; const h = $("#lists-hint"); if (h) h.textContent = m; };
  say("Saving…");
  try {
    const res = await fetch("api/admin/boards", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + adminToken.get() }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => ({}));
    if (res.status === 401) { adminToken.set(""); throw new Error("That admin token didn't work; unlock again."); }
    if (!res.ok) throw new Error(out.error || "HTTP " + res.status);
    await store.pull();
    if (out.searchId) { view.searchId = out.searchId; pref.set("search", view.searchId); }
    listsMsg = done;
    render();
    renderLists();
  } catch (e) {
    say(e.message);
    renderLists();
  }
}
document.addEventListener("click", e => {
  if (e.target.closest("#board-btn")) { listsMsg = ""; renderLists(); $("#lists").showModal(); return; }
  if (!e.target.closest("#lists")) return;
  const item = e.target.closest("[data-open]");
  if (item) { view.searchId = item.dataset.open; view.tab = "all"; pref.set("search", view.searchId); pref.set("tab", "all"); $("#lists").close(); render(); return; }
  const act = e.target.closest("[data-act]");
  if (!act) return;
  const a = act.dataset.act;
  if (a === "lock") { adminToken.set(""); renderLists(); return; }
  const li = act.closest("li"), searchId = li?.dataset.item;
  const name = li?.querySelector("b")?.textContent || "";
  if (a === "rename" || a === "rename-item") {
    // Rename in place: the row's name becomes an input; Enter saves.
    const b = li.querySelector(".go");
    b.outerHTML = `<form class="inline rename" data-form="${a}"><input name="name" value="${ui.esc(name)}" aria-label="New name" required><button class="btn small primary" type="submit">Save</button></form>`;
    li.querySelector("input").select();
    return;
  }
  if (a === "delete" || a === "delete-item") {
    li.querySelector(".acts").outerHTML = `<form class="inline confirm" data-form="${a}"><input name="confirm" placeholder="Type “${ui.esc(name)}” to delete" aria-label="Confirm by typing the name" required><button class="btn small danger" type="submit">Delete for good</button></form>`;
    li.querySelector("input").focus();
    return;
  }
  manageBoards({ action: a, searchId }, a.includes("unarchive") ? "Unarchived." : "Archived.");
});
document.addEventListener("submit", e => {
  const form = e.target.closest("#lists form[data-form]");
  if (!form) return;
  e.preventDefault();
  const f = Object.fromEntries(new FormData(form)), kind = form.dataset.form;
  const li = form.closest("li"), searchId = li?.dataset.item;
  if (kind === "unlock") { adminToken.set(f.token.trim()); renderLists(); return; }
  const body = {
    create: { action: "create", name: f.name, item: f.name },
    "rename-item": { action: "rename-item", searchId, name: f.name },
    "delete-item": { action: "delete-item", searchId, confirm: f.confirm },
  }[kind];
  const said = { create: "Created.", "rename-item": "Renamed.", "delete-item": "Deleted." }[kind];
  if (body) manageBoards(body, said);
});
$("#lists").addEventListener("click", e => { if (e.target === $("#lists")) $("#lists").close(); });

boot();
