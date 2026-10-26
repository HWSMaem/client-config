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
} = require("./contract.cjs");
const { createPolicy } = require("./policy.cjs");

/** No default store or auth. Only a trusted server adapter may call create. */
function createTopicViewCore({
  store,
  globalAdminRole,
  media,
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
    try {
      return await store[method](...args);
    } catch {
      fail("STORE_UNAVAILABLE", 503);
    }
  }
  function envelope(value) {
    try {
      const item = jsonCopy(value);
      if (
        !record(item) ||
        Object.keys(item).length !== 5 ||
        !uuid(item.id) ||
        !uuid(item.revision)
      )
        fail();
      item.permissions = policy.metadata(item.ownerId, item.permissions);
      item.content = contentCopy(item.content, item.id, false, true);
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
  const readerEnvelope = ({ id, revision, content }) => ({ id, revision, content });
  return Object.freeze({
    async create(principal, args) {
      const p = policy.principal(principal);
      const input = jsonCopy(args);
      if (
        !record(input) ||
        Object.keys(input).some(
          (key) => !["content", "ownerOrganization"].includes(key),
        )
      )
        fail();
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
      };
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
    async publication(principal, id, args) {
      const item = await find(policy.principal(principal), id, "editor");
      const input = jsonCopy(args);
      if (!record(input) || Object.keys(input).some((key) => !["expectedRevision", "published", "isPublic"].includes(key)) ||
          typeof input.published !== "boolean" ||
          (Object.hasOwn(input, "isPublic") && (typeof input.isPublic !== "boolean" || (!input.published && input.isPublic)))) fail();
      revision(input.expectedRevision);
      if (item.revision !== input.expectedRevision) fail("CONFLICT", 409);
      if (input.published) {
        const fields = publicationFields(item.content);
        if (fields.length) publicationInvalid(fields);
        const reference = centralMediaReference(item.content);
        if (reference) {
          const field = item.content.media.media ? "media.media." : "media.";
          let stored;
          try { stored = await media.get(id, reference.mediaId); }
          catch (error) {
            if (error.code === "ENOENT" || (error instanceof CoreError && error.status === 404))
              publicationInvalid([field + "mediaId"]);
            fail("STORE_UNAVAILABLE", 503);
          }
          if (stored.metadata.contentType !== reference.contentType) publicationInvalid([field + "contentType"]);
        }
      }
      const replacement = { ...item, revision: randomUUID(), content: {
        ...item.content, published: input.published, isPublic: input.published && input.isPublic === true,
      } };
      saved(await storage("compareAndSwap", id, input.expectedRevision, jsonCopy(replacement)));
      return jsonCopy(replacement);
    },
    async update(principal, id, content, expectedRevision) {
      const p = policy.principal(principal);
      const item = await find(p, id, "editor");
      revision(expectedRevision);
      if (item.revision !== expectedRevision) fail("CONFLICT", 409);
      const replacement = {
        ...item,
        revision: randomUUID(),
        content: contentCopy(content, id),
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
