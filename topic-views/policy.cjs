"use strict";
const { fail, record, jsonCopy, organization } = require("./contract.cjs");
const text = (v) => typeof v === "string" && v.length > 0 && v.trim() === v;
// ownerId is the creator subject; permissions hold exactly one owner organization.
// The envelope shape stays compatible with the original HTTP/fetch contract.
function createPolicy({ globalAdminRole } = {}) {
  if (!text(globalAdminRole)) fail("INVALID_POLICY");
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
  function managedOrganizations(p) {
    return p.realmRoles.flatMap((role) => {
      const dot = role.lastIndexOf(".");
      const orgId = role.slice(0, dot);
      return dot > 0 && text(orgId) &&
        ["unit-resources-creator", "client-resources-creator"].includes(role.slice(dot + 1))
        ? [orgId] : [];
    });
  }
  function ownerOrganization(p, requested) {
    if (requested !== undefined && !organization(requested)) fail();
    if (admin(p)) {
      if (requested === undefined) fail("OWNER_ORGANIZATION_REQUIRED");
      return requested;
    }
    const candidates = [...new Set(managedOrganizations(p).filter(organization))];
    if (!candidates.length) fail("FORBIDDEN", 403);
    if (requested !== undefined) {
      if (!candidates.includes(requested)) fail("FORBIDDEN", 403);
      return requested;
    }
    if (candidates.length !== 1) fail("OWNER_ORGANIZATION_REQUIRED");
    return candidates[0];
  }
  function metadata(ownerId, permissions) {
    if (!text(ownerId) || !Array.isArray(permissions) || permissions.length !== 1)
      fail("INVALID_PERMISSIONS");
    const copy = jsonCopy(permissions);
    for (const p of copy) {
      if (
        !record(p) ||
        Object.keys(p).sort().join(",") !== "level,orgId" ||
        !text(p.orgId) ||
        p.level !== "creator"
      )
        fail("INVALID_PERMISSIONS");
    }
    return copy;
  }
  function object(p, item, level = "viewer") {
    if (!p || !["viewer", "editor", "creator"].includes(level)) return false;
    return admin(p) || item.permissions.some((a) =>
      p.groups.includes(a.orgId) || managedOrganizations(p).includes(a.orgId));
  }
  return {
    principal,
    metadata,
    ownerOrganization,
    object,
    // Public publication grants only this reader permission, never an object ACL.
    published: (p, item) => !!item.publication.snapshot &&
      (item.publication.snapshot.content.isPublic === true || object(p, item, "viewer")),
  };
}
module.exports = { createPolicy };
