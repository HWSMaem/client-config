"use strict";

class CoreError extends Error {
  constructor(code, status) {
    super(code);
    this.name = "CoreError";
    this.code = code;
    this.status = status;
  }
}
const fail = (code = "INVALID_INPUT", status = 400) => {
  throw new CoreError(code, status);
};
const record = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const organization = (value) => typeof value === "string" && value.length > 0 &&
  value.length <= 1024 && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);

// The persisted JSON fields have the same character limits on write and read.
// Publication adds snapshot metadata beyond the bounded HTTP request body.
const MAX_STORED_JSON_LENGTH = 1048576;
function envelopeSize(value) {
  for (const key of ["content", "publication"])
    if (Object.hasOwn(value, key) && JSON.stringify(value[key]).length > MAX_STORED_JSON_LENGTH)
      fail("ENVELOPE_TOO_LARGE", 413);
}

// Reject JavaScript-only values before JSON serialization can silently drop them.
// Read descriptors so getters and toJSON hooks are never executed.
function jsonCopy(value) {
  const ancestors = new Set();
  function check(item) {
    if (item === null || typeof item === "string" || typeof item === "boolean")
      return;
    if (typeof item === "number" && Number.isFinite(item)) return;
    if (typeof item !== "object" || ancestors.has(item)) fail();
    const array = Array.isArray(item);
    if (array && Object.getPrototypeOf(item) !== Array.prototype) fail();
    if (
      !array &&
      ![Object.prototype, null].includes(Object.getPrototypeOf(item))
    )
      fail();
    if (Object.getOwnPropertySymbols(item).length) fail();
    ancestors.add(item);
    const descriptors = Object.getOwnPropertyDescriptors(item);
    if (array && Object.keys(descriptors).length !== item.length + 1) fail();
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (array && key === "length") continue;
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) fail();
      if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= item.length))
        fail();
      check(descriptor.value);
    }
    ancestors.delete(item);
  }
  try {
    check(value);
    return JSON.parse(JSON.stringify(value));
  } catch (error) {
    if (error instanceof CoreError) throw error;
    fail();
  }
}

const requiredText = [
  "topicField",
  "question",
  "teaser",
  "leadIndicator",
  "keyStatement",
  "interpretation",
  "caveat",
  "owner",
  "ownerMail",
  "lastReviewed",
];
function contentCopy(value, id, creating = false, allowPublished = false) {
  const content = jsonCopy(value);
  if (!record(content)) fail();
  // Editorial owner/contact text is content. Security metadata belongs to the envelope.
  if (
    ["ownerId", "permissions", "revision"].some((key) =>
      Object.hasOwn(content, key),
    )
  )
    fail();
  if (creating ? Object.hasOwn(content, "id") : content.id !== id)
    fail("INVALID_CONTENT_ID");
  if (content.schemaVersion !== 1 || typeof content.published !== "boolean" ||
      (!allowPublished && content.published !== false))
    fail("DRAFT_REQUIRED");
  if (Object.hasOwn(content, "isPublic") &&
      (typeof content.isPublic !== "boolean" || (!content.published && content.isPublic)))
    fail("DRAFT_REQUIRED");
  const text = (object, key) => {
    if (typeof object[key] !== "string") fail();
  };
  for (const key of requiredText) text(content, key);
  for (const key of ["leadIndicatorId", "spatialLevel", "notice"])
    if (Object.hasOwn(content, key)) text(content, key);
  for (const key of [
    "companionIndicators",
    "companionIndicatorIds",
    "ageCohorts",
    "lifeSituations",
    "georesources",
  ])
    if (
      Object.hasOwn(content, key) &&
      (!Array.isArray(content[key]) ||
        content[key].some((v) => typeof v !== "string"))
    )
      fail();
  if (Object.hasOwn(content, "year") && !Number.isSafeInteger(content.year))
    fail();
  const names = content.companionIndicators || [];
  const ids = content.companionIndicatorIds;
  if (ids && ids.length !== names.length) fail();
  if (names.some((name) => !name.trim())) fail();
  if (
    (content.leadIndicator || content.leadIndicatorId) &&
    !content.leadIndicator.trim()
  )
    fail();
  const selectedIds = [content.leadIndicatorId, ...(ids || [])].filter(Boolean);
  if (new Set(selectedIds).size !== selectedIds.length) fail();
  if (Object.hasOwn(content, "timeSeriesSource")) {
    const source = content.timeSeriesSource;
    if (!record(source)) fail();
    const keys = source.kind === "regional-reference"
      ? ["kind", "indicatorId", "field", "label"]
      : source.kind === "area" ? ["kind", "indicatorId", "spatialLevelId", "areaId", "label"] : [];
    if (!keys.length || Object.keys(source).sort().join(",") !== keys.sort().join(",") ||
        keys.some((key) => typeof source[key] !== "string" || !source[key].trim()) ||
        source.indicatorId !== content.leadIndicatorId ||
        (source.kind === "regional-reference" && !["regionalSum", "regionalAverage"].includes(source.field))) fail();
  }
  // Layout is a forward-compatible UI extension, including historical widths.
  if (
    Object.hasOwn(content, "layout") &&
    (!Array.isArray(content.layout) ||
      content.layout.some(
        (entry) =>
          !record(entry) || typeof entry.id !== "string" || !entry.id.trim(),
      ))
  )
    fail();
  if (Object.hasOwn(content, "media")) {
    const media = content.media;
    if (!record(media)) fail();
    // The frontend stores the central reference inside its ordinary image block.
    if (Object.hasOwn(media, "media")) {
      const reference = media.media;
      if (!record(reference) || Object.keys(reference).sort().join(",") !== "contentType,kind,mediaId" ||
          (media.kind !== undefined && media.kind !== "image") || reference.kind !== "central" ||
          !uuid(reference.mediaId) || !["image/png", "image/jpeg", "image/webp"].includes(reference.contentType)) fail();
    }
    if (
      Object.hasOwn(media, "kind") &&
      !["image", "video", "external", "central"].includes(media.kind)
    )
      fail();
    if (media.kind === "central") {
      if (
        !uuid(media.mediaId) ||
        !["image/png", "image/jpeg", "image/webp"].includes(media.contentType)
      )
        fail();
      for (const key of ["caption", "altText"])
        if (Object.hasOwn(media, key)) text(media, key);
    } else {
      for (const key of ["caption", "altText"]) text(media, key);
    }
    for (const key of ["source", "captionsFile"])
      if (Object.hasOwn(media, key)) text(media, key);
  }
  if (Object.hasOwn(content, "thresholds")) {
    const thresholds = content.thresholds;
    if (!record(thresholds)) fail();
    for (const key of ["lowerBound", "upperBound"])
      if (
        typeof thresholds[key] !== "number" ||
        !Number.isFinite(thresholds[key])
      )
        fail();
    if (!["low", "high", "none"].includes(thresholds.favourable)) fail();
    if (Object.hasOwn(thresholds, "wording")) {
      if (!record(thresholds.wording)) fail();
      for (const key of ["low", "middle", "high"])
        text(thresholds.wording, key);
    }
  }
  content.id = id;
  if (!allowPublished) content.isPublic = false;
  return content;
}

// Match the existing editorial publication rules. Incomplete drafts remain valid.
function publicationFields(content) {
  const fields = ["topicField", "question", "teaser", "leadIndicator", "spatialLevel", "keyStatement", "owner"]
    .filter((key) => typeof content[key] !== "string" || !content[key].trim());
  // Same optional mail/calendar rules as the editor. Preserve original date text.
  const email = /^(?=.{1,254}$)(?=.{1,64}@)[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-zA-Z0-9!#$%&'*+/=?^_`{|}~-]+)*@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
  if (content.ownerMail.trim() && !email.test(content.ownerMail.trim())) fields.push("ownerMail");
  if (content.lastReviewed.trim() && !calendarDay(content.lastReviewed)) fields.push("lastReviewed");
  if (content.thresholds && content.thresholds.lowerBound >= content.thresholds.upperBound)
    fields.push("thresholds");
  const placeholders = ["raumebene", "mittel", "einheit", "hoechster", "hoechsterWert", "niedrigster",
    "niedrigsterWert", "spannweite", "deutlichDarueber", "gebiete", "jahr", "seit", "veraenderung", "richtung",
    "veraenderungsEinheit", "stufen", "ersteStufe", "ersteStufeAnzahl", "letzteStufe", "letzteStufeAnzahl",
    "haeufigsteStufe", "haeufigsteStufeAnzahl"];
  if ((content.keyStatement.match(/\{[\wäöüÄÖÜ]+\}/g) || []).some((p) => !placeholders.includes(p.slice(1, -1))))
    fields.push("keyStatement");
  const media = content.media;
  if (media) {
    for (const key of ["caption", "altText"])
      if (typeof media[key] !== "string" || !media[key].trim()) fields.push("media." + key);
    if (media.source && !mediaUrl(media.source)) fields.push("media.source");
    if (media.kind === "video" && ((media.source && !media.captionsFile?.trim()) ||
        (media.captionsFile && !mediaUrl(media.captionsFile)))) fields.push("media.captionsFile");
  }
  return [...new Set(fields)];
}
function calendarDay(value) {
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const german = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(value);
  if (!iso && !german) return false;
  const [year, month, day] = iso ? iso.slice(1).map(Number) : [Number(german[3]), Number(german[2]), Number(german[1])];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return year > 0 && month >= 1 && month <= 12 && day > 0 && day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}
function mediaUrl(value) {
  if (!value || /[\u0000-\u0020\u007f-\u009f<>"'`\\]/.test(value) ||
      /%(?:0[0-9a-f]|1[0-9a-f]|20|7f|5c)/i.test(value) || value.startsWith("//")) return false;
  const scheme = /^[a-z][a-z0-9+.-]*:/i.test(value);
  if (scheme ? !/^https?:\/\//i.test(value) : !/^(?:\.?\.?\/|[a-z0-9_-])/i.test(value)) return false;
  try {
    const url = new URL(value, "https://media.invalid/");
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}
function publicationInvalid(fields) {
  const error = new CoreError("PUBLICATION_INVALID", 400);
  error.fields = [...new Set(fields)];
  throw error;
}
function centralMediaReference(content) {
  return content.media?.media || (content.media?.kind === "central" ? content.media : null);
}

// The draft and the released snapshot share identity/ACL, never mutable content.
// Legacy envelopes are projected in memory; only an explicit write persists v2.
function publicationCopy(value, id) {
  const item = jsonCopy(value);
  if (!record(item) || Object.keys(item).sort().join(",") !== "desiredPublic,snapshot,version" ||
      item.version !== 2 || typeof item.desiredPublic !== "boolean") fail();
  if (item.snapshot !== null) {
    const snapshot = item.snapshot;
    if (!record(snapshot) || Object.keys(snapshot).sort().join(",") !== "content,revision" ||
        !uuid(snapshot.revision)) fail();
    snapshot.content = contentCopy(snapshot.content, id, false, true);
    if (snapshot.content.published !== true || typeof snapshot.content.isPublic !== "boolean") fail();
  }
  return item;
}
function normalizeEnvelope(value) {
  const item = jsonCopy(value);
  if (!record(item) || !uuid(item.id) || !uuid(item.revision) ||
      !["content,id,ownerId,permissions,revision", "content,id,ownerId,permissions,publication,revision"].includes(Object.keys(item).sort().join(","))) fail();
  const legacy = !Object.hasOwn(item, "publication");
  item.content = contentCopy(item.content, item.id, false, legacy);
  item.publication = legacy ? {
    version: 2, desiredPublic: item.content.isPublic === true,
    snapshot: item.content.published ? { revision: item.revision, content: { ...item.content, isPublic: item.content.isPublic === true } } : null,
  } : publicationCopy(item.publication, item.id);
  item.content = { ...item.content, published: false, isPublic: false };
  return item;
}

const uuid = (value) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
module.exports = { CoreError, fail, record, organization, jsonCopy, contentCopy, uuid, publicationFields, publicationInvalid, centralMediaReference, publicationCopy, normalizeEnvelope, envelopeSize, MAX_STORED_JSON_LENGTH };
