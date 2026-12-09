// Free, rule-based filter that runs BEFORE any Claude call (screening or
// scoring). It only drops what the text clearly rules out; anything unclear
// passes, because the rubric (and Claude) decide the gray areas.
//
// Used on the Pi (scripts/fb/fb-refresh.mjs), by the server crawl and by
// re-scoring, so tokens are only spent on listings that pass.
//
//   prefilter(searchId, { title, description? })  -> { ok: true } | { ok: false, why }
//
// Stages: with only a title (a results card) the title test runs; with a
// description (the opened post) the must-have text checks run as well.
// Searches without rules here pass everything.

// "RH Maxwell" etc.: a brand and one of its model names, both in the title.
const model = (brand, names) => ({ brand: new RegExp(brand, "i"), names: new RegExp(`\\b(${names})\\b`, "i") });

const SLEEPER = {
  // The title must say it's a sleeper...
  title: /\b(sleeper|sleep sofa|sofa ?bed|couch ?bed|pull[- ]?out|pullout|convertible sofa|day (&|and) night)\b/i,
  // ...or name a known sleeper model (these often omit the word "sleeper").
  models: [
    model("american leather", "comfort sleeper|tiffany|rogue|24/7"),
    model("\\b(rh|restoration hardware)\\b", "maxwell|lancaster"),
    model("room (&|and) board", "berin|watson|day (&|and) night"),
    model("west elm", "shelter"),
    model("article", "timber"),
    model("poly (&|and) bark", "girona"),
    model("interior define", "lee|skylar"),
    model("mitchell gold", "\\w+"),
    model("carlyle", "tribeca"),
    model("eq3", "reva"),
    model("vanguard", "claremont"),
    model("apt2b", "logan"),
    model("incanto", "i712"),
  ],
  // Hard rules from the criteria. Each drops only on a clear statement.
  // `in: "title"` rules read the title only: post bodies mention other furniture, other
  // listings and retailers all the time ("getting a sectional", "table from Wayfair").
  // `in: "text"` rules are narrow, sleeper-specific phrases that are safe in a body.
  drops: [
    { in: "title", re: /\b(sectional|l-?shaped|chaise)\b/i, why: "sectional (too big)" },
    { in: "title", re: /\b(futon|click[- ]?clack|luonto|tri-?fold|bi-?fold|foam puzzle)\b/i, why: "not one continuous mattress" },
    { in: "title", re: /\b(twin|twin xl|full|double|king|cal(ifornia)? king)(-| )?(size[d]?|\b(?= sleeper| sofa| bed| pull))/i, why: "not a queen", unless: /\bqueen\b/i },
    { in: "title", re: /\b(ikea|wayfair|amazon|zinus)\b/i, why: "hard-no brand" },
    // Body: only a size stated for the sleeper itself, and only when "queen" appears nowhere.
    { in: "text", re: /\b(twin|full|double)([- ]size[d]?)? (sleeper|sofa ?bed|pull[- ]?out)\b/i, why: "not a queen", unless: /\bqueen\b/i },
    // Body: a bar-and-springs mechanism, unless the post says there is no bar.
    { in: "text", re: /\b(mattress bar|bar (across|under|in the back|in back)|bar-?and-?spring|thin (foam )?mattress)\b/i, why: "bar-type mechanism", unless: /\b(no|without|zero|bar-?free)[- ](mattress |back )?bar\b/i },
  ],
};

const RULES = { "sleeper-sofa": SLEEPER };

export function hasRules(searchId) { return !!RULES[searchId]; }

export function prefilter(searchId, { title = "", description = "" } = {}) {
  const r = RULES[searchId];
  if (!r) return { ok: true };
  const t = String(title), d = String(description || "");
  if (!r.title.test(t) && !r.models.some(m => m.brand.test(t) && m.names.test(t))) return { ok: false, why: "title isn't a sleeper or a known model" };
  const text = `${t}\n${d}`;
  for (const x of r.drops) {
    if (x.re.test(x.in === "title" ? t : text) && !(x.unless && x.unless.test(text))) return { ok: false, why: x.why };
  }
  return { ok: true };
}

// Split a list into what passes and what's dropped (with reasons).
export function splitByRules(searchId, items) {
  const keep = [], dropped = [];
  for (const it of items) {
    const r = prefilter(searchId, it);
    if (r.ok) keep.push(it); else dropped.push({ item: it, why: r.why });
  }
  return { keep, dropped };
}
