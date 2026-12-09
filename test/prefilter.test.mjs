// The free rule filter: drops only on clear statements, passes the unclear.
import { test } from "node:test";
import assert from "node:assert/strict";
import { prefilter, splitByRules } from "../lib/prefilter.js";

const ok = (title, description = "") => prefilter("sleeper-sofa", { title, description }).ok;

test("title must say sleeper-ish or name a known model", () => {
  for (const t of ["Laurel Sleeper Sofa", "Pull out Couch", "Queen sofa bed", "Restoration Hardware Italian Leather Sleep Sofa - Maxwell",
    "RH Maxwell leather, Chestnut", "Room & Board Berin Day & Night, navy", "American Leather Comfort Sleeper"]) assert.equal(ok(t), true, t);
  for (const t of ["Queen Bed Frame", "Motioncraft Power Recliner", "Happy Fluffy Cloud Comforter", "Maxwell desk", "Shelter couch"]) assert.equal(ok(t), false, t);
});

test("clear must-have violations in the text drop; unknowns pass", () => {
  assert.equal(ok("Pull-Out Sleeper Sectional with Chaise"), false);
  assert.equal(ok("Dixie Foam Puzzle Sofa Bed, Full"), false);
  assert.equal(ok("Convertible Futon Sofa Bed"), false);
  assert.equal(ok("Sleeper sofa", "Full size sleeper, great shape"), false);
  assert.equal(ok("Sleeper sofa", "Queen sleeper. Also fits a full-size sheet"), true);
  assert.equal(ok("Sleeper sofa", "Pull-out has a bar across the back"), false);
  assert.equal(ok("Queen sleeper sofa", "getting a sectional; table from Wayfair"), true);   // stray body mentions pass
  assert.equal(ok("Sleeper sofa", "No bar in the back, real platform"), true);
  assert.equal(ok("Sleeper sofa", ""), true);                      // nothing stated: Claude decides
  assert.equal(ok("IKEA Friheten sleeper sofa"), false);
});

test("searches without rules pass everything; split reports reasons", () => {
  assert.equal(prefilter("standing-desk", { title: "anything" }).ok, true);
  const { keep, dropped } = splitByRules("sleeper-sofa", [{ title: "Laurel Sleeper Sofa" }, { title: "Queen Bed Frame" }]);
  assert.equal(keep.length, 1);
  assert.match(dropped[0].why, /sleeper/);
});
