"use strict";
const { fail, record, jsonCopy } = require("./contract.cjs");
const text = (v) => typeof v === "string" && v.length > 0 && v.trim() === v;
const defaults = [
  "kommonitor-creator",
  "kommonitor-publisher",
  "kommonitor-editor",
];
// ownerId is the creator subject; permissions freeze all creator organizations.
// The envelope shape stays compatible with the original HTTP/fetch contract.
function createPolicy({ globalAdminRole, editorRoles = defaults } = {}) {
  if (
    !text(globalAdminRole) ||
    !Array.isArray(editorRoles) ||
    !editorRoles.length ||
    !editorRoles.every(text)
  )
    fail("INVALID_POLICY");
  function principal(value) {
    const p = jsonCopy(value);
    if (
      !record(p) ||
      Object.keys(p).sort().join(",") !== "groups,realmRoles,subject" ||
      !text(p.subject) ||
      !Array.isArray(p.realmRoles) ||
      !p.realmRoles.every(text) ||
      !Array.isArray(p.groups) ||
      !p.groups.every(text)
    )
      fail("FORBIDDEN", 403);
    return p;
  }
  const admin = (p) => p.realmRoles.includes(globalAdminRole);
  const editor = (p) => p.realmRoles.some((r) => editorRoles.includes(r));
  function metadata(ownerId, permissions) {
    if (!text(ownerId) || !Array.isArray(permissions))
      fail("INVALID_PERMISSIONS");
    const copy = jsonCopy(permissions),
      seen = new Set();
    for (const p of copy) {
      if (
        !record(p) ||
        Object.keys(p).sort().join(",") !== "level,orgId" ||
        !text(p.orgId) ||
        p.level !== "creator" ||
        seen.has(p.orgId)
      )
        fail("INVALID_PERMISSIONS");
      seen.add(p.orgId);
    }
    return copy;
  }
  return {
    principal,
    metadata,
    manages: editor,
    object: (p, item) =>
      admin(p) ||
      (editor(p) &&
        (p.subject === item.ownerId ||
          item.permissions.some((a) => p.groups.includes(a.orgId)))),
  };
}
module.exports = { createPolicy };
