"use strict";
const { randomUUID } = require("node:crypto");
const {
  CoreError,
  fail,
  record,
  jsonCopy,
  contentCopy,
  uuid,
  publicationFields,
  publicationInvalid,
  centralMediaReference,
  normalizeEnvelope,
  envelopeSize,
} = require("./contract.cjs");
const { createPolicy } = require("./policy.cjs");

/** No default store or auth. Only a trusted server adapter may call create. */
function createTopicViewCore({
  store,
  globalAdminRole,
  media,
  now = () => new Date(),
}) {
  if (
    !store ||
    ["get", "list", "insertIfAbsent", "compareAndSwap"].some(
      (key) => typeof store[key] !== "function",
    )
  )
    fail("INVALID_STORE");
  const policy = createPolicy({ globalAdminRole });
  async function storage(method, ...args) {
    // Reject input size before entering the adapter error boundary or writing.
    if (method === "insertIfAbsent") envelopeSize(args[0]);
    if (method === "compareAndSwap" && args[2] !== null) envelopeSize(args[2]);
    try {
      return await store[method](...args);
    } catch {
      fail("STORE_UNAVAILABLE", 503);
    }
  }
  function envelope(value) {
    try {
      const item = normalizeEnvelope(value);
      item.permissions = policy.metadata(item.ownerId, item.permissions);
      return item;
    } catch {
      fail("STORE_UNAVAILABLE", 503);
    }
  }
  async function find(p, id, level = "viewer", published = false) {
    if (!uuid(id)) fail("NOT_FOUND", 404);
    const value = await storage("get", id);
    if (value === null) fail("NOT_FOUND", 404);
    const item = envelope(value);
    if (item.id !== id) fail("STORE_UNAVAILABLE", 503);
    if (!(published ? policy.published(p, item) : policy.object(p, item, level))) fail("NOT_FOUND", 404);
    return item;
  }
  const revision = (value) => {
    if (!uuid(value)) fail("EXPECTED_REVISION_REQUIRED");
  };
  const saved = (result) => {
    if (result === false) fail("CONFLICT", 409);
    if (result !== true) fail("STORE_UNAVAILABLE", 503);
  };
  const readerPrincipal = (value) => value === null ? null : policy.principal(value);
  const readerEnvelope = ({ id, publication }) => ({ id, ...jsonCopy(publication.snapshot) });
  function reviewedContent(content) {
    const instant = now();
    if (!(instant instanceof Date) || !Number.isFinite(instant.getTime())) fail("STORE_UNAVAILABLE", 503);
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(instant);
    const part = (type) => parts.find((item) => item.type === type).value;
    return { ...content, lastReviewed: `${part("year")}-${part("month")}-${part("day")}` };
  }
  const mediaMutations = new Map();
  async function withMediaLock(id, operation) {
    const previous = mediaMutations.get(id) || Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    mediaMutations.set(id, next);
    try { return await next; }
    finally { if (mediaMutations.get(id) === next) mediaMutations.delete(id); }
  }
  async function validatePublication(content, id) {
    const fields = publicationFields(content);
    if (fields.length) publicationInvalid(fields);
    const reference = centralMediaReference(content);
    if (reference) {
      const field = content.media.media ? "media.media." : "media.";
      let stored;
      try { stored = await media.get(id, reference.mediaId); }
      catch (error) {
        if (error.code === "ENOENT" || (error instanceof CoreError && error.status === 404)) publicationInvalid([field + "mediaId"]);
        fail("STORE_UNAVAILABLE", 503);
      }
      if (stored.metadata.contentType !== reference.contentType) publicationInvalid([field + "contentType"]);
    }
  }
  return Object.freeze({
    async create(principal, args) {
      const p = policy.principal(principal);
      const input = jsonCopy(args);
      if (
        !record(input) ||
        Object.keys(input).some(
          (key) => !["content", "ownerOrganization", "version", "published", "isPublic"].includes(key),
        )
      )
        fail();
      if ((input.version !== undefined && input.version !== 2) ||
          (input.published !== undefined && typeof input.published !== "boolean") ||
          (input.isPublic !== undefined && typeof input.isPublic !== "boolean") ||
          (input.published === true && input.version !== 2)) fail();
      const { content, ownerOrganization } = input;
      const ownerId = p.subject;
      const acl = policy.metadata(ownerId, [
        { orgId: policy.ownerOrganization(p, ownerOrganization), level: "creator" },
      ]);
      const id = randomUUID();
      const item = {
        id,
        revision: randomUUID(),
        ownerId,
        permissions: acl,
        content: contentCopy(content, id, true),
        publication: { version: 2, desiredPublic: input.isPublic === true, snapshot: null },
      };
      if (input.published === true) {
        item.content = reviewedContent(item.content);
        await validatePublication(item.content, id);
        item.publication.snapshot = { revision: item.revision, content: { ...item.content, published: true, isPublic: input.isPublic === true } };
      }
      saved(await storage("insertIfAbsent", jsonCopy(item)));
      return jsonCopy(item);
    },
    async list(principal) {
      const p = policy.principal(principal);
      const values = await storage("list");
      if (!Array.isArray(values)) fail("STORE_UNAVAILABLE", 503);
      return values
        .map(envelope)
        .filter((item) => policy.object(p, item, "viewer"));
    },
    async get(principal, id, level = "viewer") {
      return find(policy.principal(principal), id, level);
    },
    async listPublished(principal) {
      const p = readerPrincipal(principal);
      const values = await storage("list");
      if (!Array.isArray(values)) fail("STORE_UNAVAILABLE", 503);
      return values.map(envelope).filter((item) => policy.published(p, item)).map(readerEnvelope);
    },
    async getPublished(principal, id) {
      return readerEnvelope(await find(readerPrincipal(principal), id, "viewer", true));
    },
    // Resolve ownership only after the existing object/publication permission check.
    // The public reader envelope deliberately contains no organization or ACL.
    async designOrganization(principal, id, published = false) {
      const p = published ? readerPrincipal(principal) : policy.principal(principal);
      const item = await find(p, id, "viewer", published);
      return item.permissions[0].orgId;
    },
    async publication(principal, id, args) {
      return withMediaLock(id, async () => {
      const item = await find(policy.principal(principal), id, "editor");
      const input = jsonCopy(args);
      if (!record(input) || Object.keys(input).some((key) => !["expectedRevision", "published", "isPublic", "content", "version"].includes(key)) || input.version !== 2 ||
          typeof input.published !== "boolean" ||
          (Object.hasOwn(input, "isPublic") && typeof input.isPublic !== "boolean") ||
          (!input.published && Object.hasOwn(input, "content"))) fail();
      revision(input.expectedRevision);
      if (item.revision !== input.expectedRevision) fail("CONFLICT", 409);
      const content = input.published ? reviewedContent(contentCopy(input.content, id)) : item.content;
      if (input.published) await validatePublication(content, id);
      const nextRevision = randomUUID();
      const replacement = { ...item, revision: nextRevision, content,
        publication: { version: 2, desiredPublic: input.published ? input.isPublic === true : item.publication.desiredPublic,
          snapshot: input.published ? { revision: nextRevision, content: { ...content, published: true, isPublic: input.isPublic === true } } : null } };
      saved(await storage("compareAndSwap", id, input.expectedRevision, jsonCopy(replacement)));
      return jsonCopy(replacement);
      });
    },
    async removeMedia(principal, id, mediaId) {
      return withMediaLock(id, async () => {
        const item = await find(policy.principal(principal), id, "editor");
        if (centralMediaReference(item.publication.snapshot?.content || {})?.mediaId === mediaId) fail("MEDIA_IN_USE", 409);
        await media.remove(id, mediaId);
      });
    },
    async update(principal, id, content, expectedRevision, desiredPublic) {
      const p = policy.principal(principal);
      const item = await find(p, id, "editor");
      revision(expectedRevision);
      if (item.revision !== expectedRevision) fail("CONFLICT", 409);
      if (desiredPublic !== undefined && typeof desiredPublic !== "boolean") fail();
      const replacement = {
        ...item,
        revision: randomUUID(),
        content: contentCopy(content, id),
        publication: { ...item.publication, desiredPublic: desiredPublic ?? item.publication.desiredPublic },
      };
      saved(
        await storage(
          "compareAndSwap",
          id,
          expectedRevision,
          jsonCopy(replacement),
        ),
      );
      return jsonCopy(replacement);
    },
    async delete(principal, id, expectedRevision) {
      const p = policy.principal(principal);
      await find(p, id, "creator");
      revision(expectedRevision);
      saved(await storage("compareAndSwap", id, expectedRevision, null));
      return { id, deleted: true };
    },
  });
}
module.exports = { createTopicViewCore, CoreError };
