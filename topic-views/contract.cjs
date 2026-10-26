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
function contentCopy(value, id, creating = false) {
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
  if (content.schemaVersion !== 1 || content.published !== false)
    fail("DRAFT_REQUIRED");
  if (Object.hasOwn(content, "isPublic") && content.isPublic !== false)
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
  return content;
}

const uuid = (value) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
module.exports = { CoreError, fail, record, jsonCopy, contentCopy, uuid };
