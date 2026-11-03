"use strict";
const { createPolicy } = require("../topic-views/policy.cjs");
const { CoreError, fail } = require("../topic-views/contract.cjs");
const { organization, exact, designCopy } = require("./validation.cjs");
const writerSuffixes = ["unit-users-creator", "client-users-creator"];
const readerSuffixes = [...writerSuffixes, "unit-resources-creator", "client-resources-creator"];
function createOrganizationDesignCore({ store, globalAdminRole, topicViews }) {
  const policy = createPolicy({ globalAdminRole });
  const admin = (p) => p.realmRoles.includes(globalAdminRole);
  const role = (p, org, suffixes) => suffixes.some((suffix) => p.realmRoles.includes(`${org}.${suffix}`));
  async function storage(method, ...args) {
    try { return await store[method](...args); }
    catch (e) { if (e instanceof CoreError) throw e; fail("STORE_UNAVAILABLE", 503); }
  }
  function authorize(principal, org, write = false) {
    const p = policy.principal(principal);
    if (!organization(org)) fail();
    if (!admin(p) && !role(p, org, write ? writerSuffixes : readerSuffixes) && (write || !p.groups.includes(org))) fail("FORBIDDEN", 403);
  }
  return Object.freeze({
    list(principal) {
      const p = policy.principal(principal);
      const organizations = [...new Set(p.realmRoles.flatMap((r) => {
        const dot = r.lastIndexOf("."), org = r.slice(0, dot);
        return dot > 0 && organization(org) && writerSuffixes.includes(r.slice(dot + 1)) ? [org] : [];
      }))].sort();
      return { organizations, globalAdmin: admin(p) };
    },
    async get(principal, org) { authorize(principal, org); return storage("get", org); },
    async write(principal, org, body, reset = false) {
      authorize(principal, org, true);
      if (!exact(body, reset ? ["expectedRevision"] : ["expectedRevision", "design"])) fail();
      return storage("replace", org, body.expectedRevision, reset ? null : designCopy(body.design));
    },
    async forView(principal, id, published = false) {
      const org = await topicViews.designOrganization(principal, id, published);
      return storage("get", org);
    },
  });
}
module.exports = { createOrganizationDesignCore };
