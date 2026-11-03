"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createTopicViewCore } = require("../topic-views/core.cjs");
const p = { subject: "synthetic", groups: ["alpha"], realmRoles: ["alpha.unit-resources-creator"] };
const content = () => ({ schemaVersion: 1, published: false, isPublic: false,
  topicField: "Bildung", question: "Frage", teaser: "Anriss", leadIndicator: "Indikator",
  spatialLevel: "Stadtteile", keyStatement: "Aussage", interpretation: "", caveat: "",
  owner: "Redaktion", ownerMail: "", lastReviewed: "" });
function fixture(initial, now) {
  const items = new Map(initial ? [[initial.id, structuredClone(initial)]] : []);
  let writes = 0;
  const store = {
    get: async (id) => structuredClone(items.get(id) ?? null),
    list: async () => [...items.values()].map((item) => structuredClone(item)),
    insertIfAbsent: async (item) => { writes++; if (items.has(item.id)) return false; items.set(item.id, item); return true; },
    compareAndSwap: async (id, revision, item) => { writes++; if (items.get(id)?.revision !== revision) return false;
      if (item) items.set(id, item); else items.delete(id); return true; },
  };
  const core = createTopicViewCore({ store, globalAdminRole: "kommonitor-creator", ...(now ? { now } : {}) });
  return { core, items, writes: () => writes };
}

// Keep this contract aligned with the editor's data-backed PLACEHOLDER_NAMES.
const statementPlaceholders = ["raumebene", "jahr", "mittel", "einheit", "hoechster", "hoechsterWert",
  "niedrigster", "niedrigsterWert", "deutlichDarueber", "spannweite", "seit", "veraenderung",
  "veraenderungsEinheit", "richtung", "gebiete", "stufen", "ersteStufe", "ersteStufeAnzahl",
  "letzteStufe", "letzteStufeAnzahl", "haeufigsteStufe", "haeufigsteStufeAnzahl"];
for (const keyStatement of [
  "Die Gebietsanzahl je gelieferter Stufe beträgt {stufen}.",
  "Seit {seit} um {veraenderung} {veraenderungsEinheit} {richtung}.",
  ...statementPlaceholders.map((name) => `Aussage {${name}}.`),
]) test("editor statement publishes directly and from a saved draft: " + keyStatement, async () => {
  const { core } = fixture();
  const direct = await core.create(p, { content: { ...content(), keyStatement }, version: 2, published: true, isPublic: true });
  assert.equal((await core.getPublished(null, direct.id)).content.keyStatement, keyStatement);
  const draft = await core.create(p, { content: { ...content(), keyStatement }, version: 2 });
  await core.publication(p, draft.id, { content: draft.content, version: 2, expectedRevision: draft.revision, published: true, isPublic: true });
  assert.equal((await core.getPublished(null, draft.id)).content.keyStatement, keyStatement);
});

test("unknown placeholders still reject direct and repeat publication without changing draft or live snapshot", async () => {
  const f = fixture();
  const live = await f.core.create(p, { content: content(), version: 2, published: true, isPublic: true });
  const before = await f.core.get(p, live.id);
  const snapshot = await f.core.getPublished(null, live.id);
  const writes = f.writes();
  for (const mark of ["{unbekannt}", "{Stufen}", "{ersteStufeAnzahlen}", "{constructor}", "{toString}", "{__proto__}"]) {
    const invalid = { ...content(), keyStatement: `Verteilung {stufen} ${mark}.` };
    // Identifier-shaped tokens are rejected even when a known token precedes them.
    await assert.rejects(f.core.create(p, { content: invalid, version: 2, published: true, isPublic: true }),
      { code: "PUBLICATION_INVALID", status: 400, fields: ["keyStatement"] });
    await assert.rejects(f.core.publication(p, live.id, { content: { ...invalid, id: live.id }, version: 2,
      expectedRevision: live.revision, published: true, isPublic: true }),
      { code: "PUBLICATION_INVALID", status: 400, fields: ["keyStatement"] });
  }
  assert.equal(f.writes(), writes);
  assert.deepEqual(await f.core.get(p, live.id), before);
  assert.deepEqual(await f.core.getPublished(null, live.id), snapshot);
});

for (const [lowerBound, upperBound] of [[10, 10], [20, 10]]) {
  test(`unordered assessment bounds ${lowerBound}/${upperBound} reject creation and republishing without writes`, async () => {
    const f = fixture();
    const live = await f.core.create(p, { content: content(), version: 2, published: true, isPublic: true });
    const before = await f.core.get(p, live.id);
    const snapshot = await f.core.getPublished(null, live.id);
    const writes = f.writes();
    const invalid = { ...content(), thresholds: { lowerBound, upperBound, favourable: "high" } };
    const error = { code: "PUBLICATION_INVALID", status: 400, fields: ["thresholds"] };
    const results = await Promise.allSettled([
      f.core.create(p, { content: invalid, version: 2, published: true, isPublic: true }),
      f.core.publication(p, live.id, { content: { ...invalid, id: live.id }, version: 2,
        expectedRevision: live.revision, published: true, isPublic: true }),
    ]);
    assert.deepEqual(results.map((result) => result.status), ["rejected", "rejected"]);
    for (const result of results) assert.deepEqual({ code: result.reason.code, status: result.reason.status,
      fields: result.reason.fields }, error);
    assert.equal(f.writes(), writes);
    assert.deepEqual(await f.core.get(p, live.id), before);
    assert.deepEqual(await f.core.getPublished(null, live.id), snapshot);
  });

  test(`legacy draft with unordered assessment bounds ${lowerBound}/${upperBound} stays readable and saveable`, async () => {
    const id = randomUUID();
    const invalid = { ...content(), id, thresholds: { lowerBound, upperBound, favourable: "high" } };
    const legacy = { id, revision: randomUUID(), ownerId: p.subject,
      permissions: [{ orgId: "alpha", level: "creator" }], content: invalid };
    const f = fixture(legacy);
    const opened = await f.core.get(p, id);
    assert.deepEqual(opened.content.thresholds, invalid.thresholds);
    const saved = await f.core.update(p, id, { ...opened.content, question: "Draft saved" }, opened.revision);
    assert.deepEqual((await f.core.get(p, id)).content, saved.content);
    const draft = await f.core.create(p, { content: { ...content(), thresholds: invalid.thresholds }, version: 2 });
    assert.deepEqual(draft.content.thresholds, invalid.thresholds);
    const repaired = await f.core.publication(p, id, { version: 2, expectedRevision: saved.revision,
      published: true, isPublic: true, content: { ...saved.content, thresholds: { ...invalid.thresholds, lowerBound: -10, upperBound: 0 } } });
    assert.deepEqual((await f.core.getPublished(null, id)).content.thresholds, repaired.content.thresholds);
  });
}
test("draft save preserves live content, revision, visibility and durable desired visibility", async () => {
  const { core } = fixture();
  const live = await core.create(p, { content: content(), version: 2, published: true, isPublic: true });
  const before = await core.getPublished(null, live.id);
  const draft = await core.update(p, live.id, { ...live.content, question: "Unfertige Bearbeitung", teaser: "" }, live.revision, false);
  assert.deepEqual(await core.getPublished(null, live.id), before);
  assert.equal(draft.content.published, false);
  assert.equal(draft.content.isPublic, false);
  assert.equal(draft.publication.desiredPublic, false);
  assert.equal((await core.get(p, live.id)).publication.snapshot.content.question, "Frage");
});
test("atomic publication releases current edit in one CAS and invalid/stale requests leave live unchanged", async () => {
  const f = fixture();
  let item = await f.core.create(p, { content: content(), version: 2, published: true, isPublic: true });
  const before = await f.core.getPublished(null, item.id);
  const writes = f.writes();
  await assert.rejects(f.core.publication(p, item.id, { version: 2, content: { ...item.content, teaser: "" }, expectedRevision: item.revision, published: true, isPublic: false }), { code: "PUBLICATION_INVALID" });
  assert.equal(f.writes(), writes);
  assert.deepEqual(await f.core.getPublished(null, item.id), before);
  const old = item;
  item = await f.core.publication(p, item.id, { version: 2, content: { ...item.content, question: "Neu" }, expectedRevision: item.revision, published: true, isPublic: false });
  assert.equal(f.writes(), writes + 1);
  assert.equal((await f.core.getPublished(p, item.id)).content.question, "Neu");
  await assert.rejects(f.core.getPublished(null, item.id), { code: "NOT_FOUND" });
  await assert.rejects(f.core.publication(p, item.id, { version: 2, content: old.content, expectedRevision: old.revision, published: true, isPublic: true }), { code: "CONFLICT" });
  const withdrawn = await f.core.publication(p, item.id, { version: 2, expectedRevision: item.revision, published: false });
  assert.equal(withdrawn.publication.snapshot, null);
  assert.equal(withdrawn.content.question, "Neu");
});
test("legacy read upgrades in memory only, explicit save retains legacy live snapshot", async () => {
  const id = randomUUID();
  const legacy = { id, revision: randomUUID(), ownerId: p.subject, permissions: [{ orgId: "alpha", level: "creator" }], content: { ...content(), id, published: true, isPublic: true } };
  const f = fixture(legacy);
  const normalized = await f.core.get(p, id);
  assert.equal(normalized.publication.version, 2);
  assert.equal(f.writes(), 0);
  assert.deepEqual(f.items.get(id), legacy);
  const saved = await f.core.update(p, id, { ...normalized.content, question: "Draft" }, legacy.revision, false);
  assert.equal(saved.publication.snapshot.content.question, "Frage");
  assert.equal((await f.core.getPublished(null, id)).revision, legacy.revision);
});
test("unknown publication version and legacy release requests fail closed", async () => {
  const f = fixture();
  const item = await f.core.create(p, { content: content(), version: 2 });
  for (const version of [undefined, 1, 3])
    await assert.rejects(f.core.publication(p, item.id, { ...(version === undefined ? {} : { version }), expectedRevision: item.revision, published: true, isPublic: true, content: item.content }), { code: "INVALID_INPUT" });
});
test("two concurrent releases accept only one revision and expose no draft-only data", async () => {
  const f = fixture();
  const item = await f.core.create(p, { content: content(), version: 2 });
  const result = await Promise.allSettled(["Erste", "Zweite"].map((question) => f.core.publication(p, item.id, {
    version: 2, expectedRevision: item.revision, content: { ...item.content, question }, published: true, isPublic: true,
  })));
  assert.equal(result.filter((entry) => entry.status === "fulfilled").length, 1);
  assert.equal(result.find((entry) => entry.status === "rejected").reason.code, "CONFLICT");
  assert.equal((await f.core.listPublished(null)).length, 1);
  assert.deepEqual(Object.keys((await f.core.listPublished(null))[0]).sort(), ["content", "id", "revision"]);
});
for (const [instant, expected] of [
  ["2024-02-28T23:30:00Z", "2024-02-29"],
  ["2026-03-28T23:30:00Z", "2026-03-29"],
  ["2026-03-29T22:30:00Z", "2026-03-30"],
  ["2026-10-24T22:30:00Z", "2026-10-25"],
  ["2026-10-25T23:30:00Z", "2026-10-26"],
]) test("publication records server Berlin calendar day at " + instant, async () => {
  const f = fixture(null, () => new Date(instant));
  let item = await f.core.create(p, { version: 2, published: true, isPublic: true, content: { ...content(), lastReviewed: "historisch ungueltig" } });
  assert.equal(item.content.lastReviewed, expected);
  assert.equal(item.publication.snapshot.content.lastReviewed, expected);
  item = await f.core.update(p, item.id, { ...item.content, lastReviewed: "Altes Datum" }, item.revision, true);
  assert.equal(item.content.lastReviewed, "Altes Datum");
  assert.equal((await f.core.getPublished(null, item.id)).content.lastReviewed, expected);
  await assert.rejects(f.core.publication(p, item.id, { version: 2, content: { ...item.content, teaser: "" }, expectedRevision: item.revision, published: true, isPublic: false }), { code: "PUBLICATION_INVALID" });
  assert.equal((await f.core.get(p, item.id)).content.lastReviewed, "Altes Datum");
});
