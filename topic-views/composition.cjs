"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { TrialStore } = require("./persistence/store.cjs");
const { createTopicViewCore } = require("./core.cjs");
const { createPolicy } = require("./policy.cjs");
const { createTopicViewHandler } = require("./http.cjs");
const { MediaStore, inspectPath } = require("./media.cjs");
const { fail } = require("./contract.cjs");
const { OrganizationDesignStore } = require("../organization-designs/store.cjs");
const { createOrganizationDesignCore } = require("../organization-designs/core.cjs");
const { createOrganizationDesignHandler } = require("../organization-designs/http.cjs");
const activeDirectories = new Set();
const directoryKey = (p) => process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
const isDirectoryActive = (p) => activeDirectories.has(directoryKey(p));
function required(env, name) {
  const value = env[name];
  if (typeof value !== "string" || !value || value.trim() !== value) throw Error(name + " is required");
  return value;
}
function positive(value, fallback, name) {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error(name + " must be a positive safe integer");
  return Number(value);
}
function config(env) {
  const dataDir = required(env, "TOPIC_VIEWS_DATA_DIR");
  if (!path.isAbsolute(dataDir)) throw Error("TOPIC_VIEWS_DATA_DIR must be absolute");
  const issuer = required(env, "TOPIC_VIEWS_JWT_ISSUER"), jwksUrl = required(env, "TOPIC_VIEWS_JWKS_URL");
  const audience = env.TOPIC_VIEWS_JWT_AUDIENCE || undefined, azp = env.TOPIC_VIEWS_JWT_AZP || undefined;
  if (!audience && !azp) throw Error("Audience or azp is required");
  for (const name of ["TOPIC_VIEWS_JWT_AUDIENCE", "TOPIC_VIEWS_JWT_AZP"])
    if (env[name]) required(env, name);
  for (const value of [issuer, jwksUrl]) {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash)
      throw Error("HTTP URL without credentials or fragment required");
  }
  const allowedOrigins = env.TOPIC_VIEWS_CORS_ORIGINS ? env.TOPIC_VIEWS_CORS_ORIGINS.split(",").map((v) => v.trim()) : [];
  for (const origin of allowedOrigins) {
    const url = new URL(origin);
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== origin) throw Error("Exact HTTP origins required");
  }
  const options = { dataDir, issuer, jwksUrl, audience, azp, allowedOrigins,
    globalAdminRole: required(env, "KOMMONITOR_ADMIN_ROLENAME"),
    maxBytes: positive(env.TOPIC_MEDIA_MAX_BYTES, 5242880, "TOPIC_MEDIA_MAX_BYTES"),
    maxPerView: positive(env.TOPIC_MEDIA_MAX_PER_VIEW, 50, "TOPIC_MEDIA_MAX_PER_VIEW") };
  createPolicy(options);
  return options;
}
async function createComposition(env) {
  const options = config(env);
  await fs.mkdir(options.dataDir, { recursive: true, mode: 0o700 });
  await inspectPath(options.dataDir, true);
  options.dataDir = await fs.realpath(options.dataDir);
  const key = directoryKey(options.dataDir);
  if (activeDirectories.has(key)) throw Error("Data directory already active");
  activeDirectories.add(key);
  let store, designStore;
  try {
    const { createJwtAuthenticator } = await import(pathToFileURL(path.join(__dirname, "authenticate.mjs")).href);
    const filename = path.join(options.dataDir, "views.db");
    try { await inspectPath(filename, false); } catch (e) { if (e.code !== "ENOENT") throw e; }
    store = new TrialStore(filename, { compactBeforeSuccess: true });
    const records = await store.list(); // A failed load prevents the listener from opening.
    const designFilename = path.join(options.dataDir, "organization-designs.db");
    try { await inspectPath(designFilename, false); } catch (e) { if (e.code !== "ENOENT") throw e; }
    designStore = new OrganizationDesignStore(designFilename);
    await designStore.ready();
    const mediaRoot = path.join(options.dataDir, "media");
    await fs.mkdir(mediaRoot, { recursive: true, mode: 0o700 });
    const media = new MediaStore(mediaRoot, options);
    const core = createTopicViewCore({ ...options, store, media });
    await media.validate(new Set(records.map((item) => item.id)), { cleanOrphans: true });
    let tail = Promise.resolve(), closed = false;
    // Serialize storage/media work, including recovery and publication, only
    // after authentication and bounded body reception have completed.
    function run(operation) {
      const job = tail.then(() => {
        if (closed) fail("STORE_UNAVAILABLE", 503);
        return operation();
      });
      tail = job.catch(() => {});
      return job;
    }
    const organizationDesigns = createOrganizationDesignCore({ ...options, store: designStore, topicViews: core });
    const authenticate = createJwtAuthenticator(options);
    const handleDesigns = createOrganizationDesignHandler({ ...options, core: organizationDesigns, run, authenticate });
    const handle = createTopicViewHandler({ ...options, core, media, organizationDesigns, run, authenticate });
    return {
      handler(req, res) {
        if (req.url.startsWith("/api/organization-designs")) return handleDesigns(req, res);
        if (!req.url.startsWith("/api/topic-views")) return Promise.resolve(false);
        return handle(req, res);
      },
      async close() {
        closed = true;
        await tail;
        try { await Promise.all([store.close(), designStore.close()]); } finally { activeDirectories.delete(key); }
      },
    };
  } catch (e) {
    if (designStore) await designStore.close().catch(() => {});
    if (store) await store.close().catch(() => {});
    activeDirectories.delete(key);
    throw e;
  }
}
module.exports = { createComposition, isDirectoryActive };
