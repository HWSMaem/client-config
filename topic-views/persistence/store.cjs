"use strict";
// One instance and one process own a file. No filesystem lock.
const Datastore = require("@seald-io/nedb");
const path = require("node:path");
const { jsonCopy, uuid, record, normalizeEnvelope, envelopeSize, MAX_STORED_JSON_LENGTH } = require("../contract.cjs");
const owned = new Set();
const fileKey = (filename) =>
  process.platform === "win32"
    ? path.resolve(filename).toLowerCase()
    : path.resolve(filename);
const token = (value) => {
  if (!uuid(value)) throw new Error("Invalid UUID");
  return value;
};
function encode(value) {
  const item = jsonCopy(value);
  if (
    !record(item) ||
    !["content,id,ownerId,permissions,revision", "content,id,ownerId,permissions,publication,revision"].includes(Object.keys(item).sort().join(",")) ||
    typeof item.ownerId !== "string" ||
    !Array.isArray(item.permissions) ||
    !record(item.content) ||
    item.content.id !== item.id
  )
    throw new Error("Invalid envelope");
  if (Object.hasOwn(item, "publication")) normalizeEnvelope(item);
  envelopeSize(item);
  return {
    _id: token(item.id),
    revision: token(item.revision),
    ownerId: item.ownerId,
    permissions: item.permissions,
    contentJson: JSON.stringify(item.content),
    ...(Object.hasOwn(item, "publication") ? { publicationJson: JSON.stringify(item.publication) } : {}),
  };
}
function decode(doc) {
  if (doc === null) return null;
  if (
    !record(doc) ||
    !["_id,contentJson,ownerId,permissions,revision", "_id,contentJson,ownerId,permissions,publicationJson,revision"].includes(Object.keys(doc).sort().join(",")) ||
    typeof doc.contentJson !== "string" || doc.contentJson.length > MAX_STORED_JSON_LENGTH ||
    (Object.hasOwn(doc, "publicationJson") && (typeof doc.publicationJson !== "string" || doc.publicationJson.length > MAX_STORED_JSON_LENGTH))
  )
    throw new Error("Invalid stored envelope");
  const item = {
    id: doc._id,
    revision: doc.revision,
    ownerId: doc.ownerId,
    permissions: doc.permissions,
    content: JSON.parse(doc.contentJson),
    ...(Object.hasOwn(doc, "publicationJson") ? { publication: JSON.parse(doc.publicationJson) } : {}),
  };
  encode(item);
  return jsonCopy(item);
}
class TrialStore {
  #db;
  #ready;
  #tail = Promise.resolve();
  #failure;
  #closed = false;
  #key;
  #compactBeforeSuccess;
  constructor(filename, { compactBeforeSuccess = false } = {}) {
    if (typeof compactBeforeSuccess !== "boolean")
      throw new Error("Boolean compactBeforeSuccess required");
    this.#compactBeforeSuccess = compactBeforeSuccess;
    this.#key = fileKey(filename);
    if (owned.has(this.#key))
      throw new Error("File already owned in this process");
    owned.add(this.#key);
    this.#db = new Datastore({
      filename: path.resolve(filename),
      corruptAlertThreshold: 0,
    });
    this.#ready = this.#db
      .loadDatabaseAsync()
      .then(async () => {
        for (const doc of await this.#db.findAsync({})) decode(doc);
      })
      .catch((error) => {
        this.#failure = error;
        throw error;
      });
    // Allow lazy construction without an unhandled rejection; methods still reject.
    this.#ready.catch(() => {});
  }
  #run(operation) {
    if (this.#closed) return Promise.reject(new Error("Store closed"));
    const result = this.#tail.then(async () => {
      await this.#ready;
      if (this.#failure) throw this.#failure;
      try {
        return await operation();
      } catch (error) {
        this.#failure = error;
        throw error;
      }
    });
    this.#tail = result.catch(() => {});
    return result;
  }
  async get(id) {
    token(id);
    return this.#run(async () =>
      decode(await this.#db.findOneAsync({ _id: id })),
    );
  }
  async list() {
    return this.#run(async () => (await this.#db.findAsync({})).map(decode));
  }
  async insertIfAbsent(item) {
    const doc = encode(item);
    return this.#run(async () => {
      try {
        await this.#db.insertAsync(doc);
      } catch (error) {
        if (error.errorType === "uniqueViolated") return false;
        throw error;
      }
      if (this.#compactBeforeSuccess) await this.#db.compactDatafileAsync();
      return true;
    });
  }
  async compareAndSwap(id, expectedRevision, replacement) {
    token(id);
    token(expectedRevision);
    const doc = replacement === null ? null : encode(replacement);
    if (doc && (doc._id !== id || doc.revision === expectedRevision))
      throw new Error("Invalid replacement identity/revision");
    return this.#run(async () => {
      const query = { _id: id, revision: expectedRevision };
      const changed =
        doc === null
          ? (await this.#db.removeAsync(query, { multi: false })) === 1
          : (
              await this.#db.updateAsync(query, doc, {
                multi: false,
                upsert: false,
              })
            ).numAffected === 1;
      if (changed && this.#compactBeforeSuccess)
        await this.#db.compactDatafileAsync();
      return changed;
    });
  }
  // Application close, NeDB has no close API or long-lived file handle.
  // Block new calls, await queued operations, compact successfully, release ownership.
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      await this.#tail;
      await this.#ready;
      if (this.#failure) throw this.#failure;
      await this.#db.compactDatafileAsync();
    } finally {
      this.#db.stopAutocompaction();
      owned.delete(this.#key);
    }
  }
}
module.exports = { TrialStore };
