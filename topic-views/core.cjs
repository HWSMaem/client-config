"use strict";
const { randomUUID } = require("node:crypto");
const {
  CoreError,
  fail,
  record,
  jsonCopy,
  contentCopy,
  uuid,
} = require("./contract.cjs");
const { createPolicy } = require("./policy.cjs");

/** No default store or auth. Only a trusted server adapter may call create. */
function createTopicViewCore({
  store,
  globalAdminRole,
  editorRoles,
}) {
  if (
    !store ||
    ["get", "list", "insertIfAbsent", "compareAndSwap"].some(
      (key) => typeof store[key] !== "function",
    )
  )
    fail("INVALID_STORE");
  const policy = createPolicy({ globalAdminRole, editorRoles });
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
      item.content = contentCopy(item.content, item.id);
      return item;
    } catch {
      fail("STORE_UNAVAILABLE", 503);
    }
  }
  async function find(p, id, level = "viewer") {
    if (!uuid(id)) fail("NOT_FOUND", 404);
    const value = await storage("get", id);
    if (value === null) fail("NOT_FOUND", 404);
    const item = envelope(value);
    if (item.id !== id) fail("STORE_UNAVAILABLE", 503);
    if (!policy.object(p, item, level)) fail("NOT_FOUND", 404);
    return item;
  }
  const revision = (value) => {
    if (!uuid(value)) fail("EXPECTED_REVISION_REQUIRED");
  };
  const saved = (result) => {
    if (result === false) fail("CONFLICT", 409);
    if (result !== true) fail("STORE_UNAVAILABLE", 503);
  };
  return Object.freeze({
    async create(principal, args) {
      const p = policy.principal(principal);
      const input = jsonCopy(args);
      if (
        !record(input) ||
        Object.keys(input).some(
          (key) => !["content", "ownerId", "permissions"].includes(key),
        )
      )
        fail();
      const { content, ownerId, permissions = [] } = input;
      const acl = policy.metadata(ownerId, permissions);
      if (
        ownerId !== p.subject ||
        JSON.stringify(acl) !==
          JSON.stringify(p.groups.map((orgId) => ({ orgId, level: "creator" })))
      )
        fail();
      if (!policy.manages(p, ownerId)) fail("FORBIDDEN", 403);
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
    async get(principal, id) {
      return find(policy.principal(principal), id);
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
