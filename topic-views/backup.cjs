"use strict";
// Offline only. Exclusion of other processes is the operator's responsibility.
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { TextDecoder } = require("node:util");
const { TrialStore } = require("./persistence/store.cjs");
const { MediaStore, inspectPath, writeNew } = require("./media.cjs");
const { normalizeEnvelope, uuid } = require("./contract.cjs");
const { createPolicy } = require("./policy.cjs");
const { isDirectoryActive } = require("./composition.cjs");
const { decodeDesignRecord } = require("../organization-designs/store.cjs");
class BackupError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = (code) => { throw new BackupError(code); };
const key = (p) => process.platform === "win32" ? p.toLowerCase() : p;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
function explicitPath(value) {
  if (typeof value !== "string" || !path.isAbsolute(value)) fail("INVALID_PATH");
  return path.resolve(value);
}
async function newDestination(destination, source) {
  const parent = path.dirname(destination);
  await inspectPath(parent, true);
  const canonical = path.join(await fs.realpath(parent), path.basename(destination));
  if (key(canonical) === key(source) || key(canonical).startsWith(key(source) + path.sep)) fail("INVALID_PATH");
  try { await fs.lstat(destination); } catch (e) { if (e.code === "ENOENT") return; throw e; }
  fail("DESTINATION_EXISTS");
}
async function validateViews(bytes, parent) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const ids = new Set();
  if (text && !text.endsWith("\n")) fail("INVALID_BACKUP");
  for (const line of text ? text.slice(0, -1).split("\n") : []) {
    const doc = JSON.parse(line);
    if (!uuid(doc._id) || ids.has(doc._id)) fail("INVALID_BACKUP");
    ids.add(doc._id);
  }
  // NeDB can rewrite on load. Open only this disposable validation copy.
  const staging = await fs.mkdtemp(path.join(parent, ".topic-verify-"));
  const filename = path.join(staging, "views.db");
  let store;
  try {
    await writeNew(filename, bytes);
    store = new TrialStore(filename);
    const records = await store.list();
    if (records.length !== ids.size) fail("INVALID_BACKUP");
    const policy = createPolicy({ globalAdminRole: "kommonitor-creator" });
    for (const item of records) {
      normalizeEnvelope(item);
      policy.metadata(item.ownerId, item.permissions);
    }
    await store.close();
    store = null;
    return ids;
  } finally {
    if (store) await store.close().catch(() => {});
    for (const file of [filename, filename + "~"])
      await fs.unlink(file).catch((e) => { if (e.code !== "ENOENT") throw e; });
    await fs.rmdir(staging);
  }
}
async function inventory(root, parent) {
  await inspectPath(root, true);
  const data = path.join(root, "views.db");
  await inspectPath(data, false);
  const bytes = await fs.readFile(data);
  const ids = await validateViews(bytes, parent);
  const files = [{ file: "views.db", bytes: bytes.length, sha256: hash(bytes) }];
  const designFile = path.join(root, "organization-designs.db");
  try {
    await inspectPath(designFile, false);
    const designBytes = await fs.readFile(designFile);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(designBytes), seen = new Set();
    if (text && !text.endsWith("\n")) fail("INVALID_BACKUP");
    for (const line of text ? text.slice(0, -1).split("\n") : []) {
      const doc = JSON.parse(line);
      decodeDesignRecord(doc);
      if (seen.has(doc._id)) fail("INVALID_BACKUP");
      seen.add(doc._id);
    }
    files.push({ file: "organization-designs.db", bytes: designBytes.length, sha256: hash(designBytes) });
  } catch (e) { if (e.code !== "ENOENT") throw e; }
  const mediaRoot = path.join(root, "media");
  // Backup/restore inspect source bytes only, including read-only mounts.
  // Pending operations require an intentional service restart before backup.
  const media = new MediaStore(mediaRoot, { recoverPending: false });
  await media.validate(ids);
  for (const viewId of (await fs.readdir(mediaRoot)).sort())
    for (const item of await media.list(viewId))
      for (const suffix of ["", ".json"]) {
        const name = `media/${viewId}/${item.id}${suffix}`;
        const body = await fs.readFile(path.join(root, name));
        files.push({ file: name, bytes: body.length, sha256: hash(body) });
      }
  return files.sort((a, b) => a.file.localeCompare(b.file));
}
async function copyFiles(source, destination, files) {
  await fs.mkdir(destination, { mode: 0o700 }); // Existing targets are never overwritten.
  await fs.mkdir(path.join(destination, "media"), { mode: 0o700 });
  for (const entry of files) {
    const target = path.join(destination, entry.file);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const bytes = await fs.readFile(path.join(source, entry.file));
    if (bytes.length !== entry.bytes || hash(bytes) !== entry.sha256) fail("INVALID_BACKUP");
    await writeNew(target, bytes);
  }
}
async function offline(action, confirmed) {
  try {
    if (confirmed !== true) fail("OFFLINE_REQUIRED");
    return await action();
  } catch (e) {
    if (e instanceof BackupError) throw e;
    fail(e.code === "EEXIST" ? "DESTINATION_EXISTS" : "BACKUP_IO");
  }
}
async function backupOffline({ source, destination, offlineConfirmed } = {}) {
  return offline(async () => {
    source = explicitPath(source); destination = explicitPath(destination);
    await inspectPath(source, true);
    source = await fs.realpath(source);
    if (isDirectoryActive(source)) fail("ACTIVE_STORE");
    await newDestination(destination, source);
    const files = await inventory(source, path.dirname(destination));
    const manifest = { format: "kommonitor-topic-views-with-media", version: 2, createdAt: new Date().toISOString(), files };
    await copyFiles(source, destination, files);
    await writeNew(path.join(destination, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    return manifest;
  }, offlineConfirmed);
}
async function restoreOffline({ backup, destination, offlineConfirmed } = {}) {
  return offline(async () => {
    backup = explicitPath(backup); destination = explicitPath(destination);
    await inspectPath(backup, true);
    backup = await fs.realpath(backup);
    await newDestination(destination, backup);
    const filename = path.join(backup, "manifest.json");
    await inspectPath(filename, false);
    if ((await fs.stat(filename)).size > 16777216) fail("INVALID_BACKUP");
    const manifest = JSON.parse(await fs.readFile(filename, "utf8"));
    if (!manifest || manifest.format !== "kommonitor-topic-views-with-media" || ![1, 2].includes(manifest.version) || !Array.isArray(manifest.files))
      fail("INVALID_BACKUP");
    const files = await inventory(backup, path.dirname(destination));
    if (JSON.stringify(files) !== JSON.stringify(manifest.files)) fail("INVALID_BACKUP");
    await copyFiles(backup, destination, files);
    return { files: files.length };
  }, offlineConfirmed);
}
module.exports = { backupOffline, restoreOffline, BackupError };
