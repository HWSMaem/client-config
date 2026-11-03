"use strict";
const Datastore = require("@seald-io/nedb");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { uuid, fail, jsonCopy } = require("../topic-views/contract.cjs");
const { designCopy, organization, exact } = require("./validation.cjs");
const owned = new Set();
const id = (org) => createHash("sha256").update(org).digest("hex");
function decode(doc) {
  if (!exact(doc, ["_id", "organization", "revision", "designJson"]) || !organization(doc.organization) || doc._id !== id(doc.organization) || !uuid(doc.revision) || typeof doc.designJson !== "string" || doc.designJson.length > 400000) throw Error("Invalid stored organization design");
  const design = JSON.parse(doc.designJson);
  return { revision: doc.revision, design: design === null ? null : designCopy(design) };
}
class OrganizationDesignStore {
  #db; #ready; #tail = Promise.resolve(); #failure; #closed = false; #key;
  constructor(filename) {
    this.#key = path.resolve(filename);
    if (process.platform === "win32") this.#key = this.#key.toLowerCase();
    if (owned.has(this.#key)) throw Error("File already owned in this process");
    owned.add(this.#key);
    this.#db = new Datastore({ filename: path.resolve(filename), corruptAlertThreshold: 0 });
    this.#ready = this.#db.loadDatabaseAsync().then(async () => { for (const doc of await this.#db.findAsync({})) decode(doc); }).catch((error) => { this.#failure = error; throw error; });
    this.#ready.catch(() => {});
  }
  #run(operation) {
    if (this.#closed) return Promise.reject(Error("Store closed"));
    const result = this.#tail.then(async () => {
      await this.#ready;
      if (this.#failure) throw this.#failure;
      try { return await operation(); }
      catch (error) { if (error.status !== 409) this.#failure = error; throw error; }
    });
    this.#tail = result.catch(() => {});
    return result;
  }
  ready() { return this.#ready; }
  get(org) {
    if (!organization(org)) fail();
    return this.#run(async () => { const doc = await this.#db.findOneAsync({ _id: id(org) }); return doc === null ? { revision: null, design: null } : decode(doc); });
  }
  replace(org, expectedRevision, design) {
    if (!organization(org) || (expectedRevision !== null && !uuid(expectedRevision))) fail("EXPECTED_REVISION_REQUIRED");
    const safe = design === null ? null : designCopy(design);
    return this.#run(async () => {
      const current = await this.#db.findOneAsync({ _id: id(org) });
      if ((current === null ? null : decode(current).revision) !== expectedRevision) fail("CONFLICT", 409);
      const next = { _id: id(org), organization: org, revision: randomUUID(), designJson: JSON.stringify(safe) };
      if (current === null) await this.#db.insertAsync(next);
      else if ((await this.#db.updateAsync({ _id: next._id, revision: expectedRevision }, next, { multi: false })).numAffected !== 1) throw Error("Organization design update failed");
      await this.#db.compactDatafileAsync();
      return jsonCopy({ revision: next.revision, design: safe });
    });
  }
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    try { await this.#tail; await this.#ready; if (this.#failure) throw this.#failure; await this.#db.compactDatafileAsync(); }
    finally { this.#db.stopAutocompaction(); owned.delete(this.#key); }
  }
}
module.exports = { OrganizationDesignStore, decodeDesignRecord: decode };
