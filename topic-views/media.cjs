"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { uuid, fail, CoreError } = require("./contract.cjs");
const types = ["image/png", "image/jpeg", "image/webp"];
function matches(bytes, type) {
  if (type === "image/png")
    return (
      bytes.length >= 8 &&
      bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    );
  if (type === "image/jpeg")
    return (
      bytes.length >= 3 &&
      bytes[0] === 255 &&
      bytes[1] === 216 &&
      bytes[2] === 255
    );
  if (type === "image/webp")
    return (
      bytes.length >= 12 &&
      bytes.toString("ascii", 0, 4) === "RIFF" &&
      bytes.toString("ascii", 8, 12) === "WEBP"
    );
  return false;
}
async function boundedBody(req, limit) {
  const length = req.headers["content-length"];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > limit))
    fail("BODY_TOO_LARGE", 413);
  return new Promise((resolve, reject) => {
    let size = 0,
      chunks = [];
    const cleanup = () => {
      for (const [e, f] of [
        ["data", data],
        ["end", end],
        ["error", error],
        ["aborted", error],
      ])
        req.removeListener(e, f);
    };
    const error = () => {
      cleanup();
      reject(new CoreError("INVALID_BODY", 400));
    };
    const end = () => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const data = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        chunks = [];
        cleanup();
        req.resume();
        reject(new CoreError("BODY_TOO_LARGE", 413));
      } else chunks.push(chunk);
    };
    req.on("data", data);
    req.on("end", end);
    req.on("error", error);
    req.on("aborted", error);
  });
}
async function inspectPath(filename, directory) {
  const absolute = path.resolve(filename),
    root = path.parse(absolute).root;
  let current = root;
  for (const part of absolute
    .slice(root.length)
    .split(path.sep)
    .filter(Boolean)) {
    current = path.join(current, part);
    const s = await fs.lstat(current);
    if (
      s.isSymbolicLink() ||
      (current === absolute && !directory
        ? !s.isFile() || s.nlink !== 1
        : !s.isDirectory())
    )
      throw Error("Unsafe storage path");
  }
}
async function writeNew(filename, bytes) {
  const h = await fs.open(filename, "wx", 0o600);
  try {
    await h.writeFile(bytes);
    await h.sync();
  } finally {
    await h.close();
  }
}
function metadataValid(m, viewId, id) {
  return (
    m &&
    Object.keys(m).sort().join(",") ===
      "contentType,createdAt,id,size,viewId" &&
    m.id === id &&
    m.viewId === viewId &&
    uuid(id) &&
    types.includes(m.contentType) &&
    Number.isSafeInteger(m.size) &&
    m.size > 0 &&
    typeof m.createdAt === "string" &&
    !Number.isNaN(Date.parse(m.createdAt)) &&
    new Date(m.createdAt).toISOString() === m.createdAt
  );
}
async function fileExists(filename) {
  try {
    await inspectPath(filename, false);
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}
async function unlinkFile(filename) {
  if (await fileExists(filename)) await fs.unlink(filename);
}
class MediaStore {
  constructor(root, { maxBytes = 5242880, maxPerView = 50, recoverPending = true } = {}) {
    this.root = path.resolve(root);
    this.maxBytes = maxBytes;
    this.maxPerView = maxPerView;
    this.recoverPending = recoverPending;
  }
  location(viewId, leaf) {
    if (
      !uuid(viewId) ||
      viewId !== viewId.toLowerCase() ||
      (leaf !== undefined && (!uuid(leaf) || leaf !== leaf.toLowerCase()))
    )
      fail("NOT_FOUND", 404);
    const p = path.resolve(this.root, viewId, ...(leaf ? [leaf] : []));
    if (!p.startsWith(this.root + path.sep)) throw Error("Unsafe path");
    return p;
  }
  // A marker survives each multi-file transition. Final metadata publishes an
  // upload; a renamed metadata sidecar commits a deletion. The single-owner
  // composition queue excludes readers/writers while recovery is in progress.
  async recover(viewId) {
    const dir = this.location(viewId);
    await inspectPath(dir, true);
    for (const name of await fs.readdir(dir)) {
      if (name.startsWith(".upload-") && uuid(name.slice(8))) {
        if (!this.recoverPending) throw Error("Pending media operation requires recovery");
        const id = name.slice(8), staging = path.join(dir, name);
        await inspectPath(staging, true);
        const pending = await fs.readdir(staging);
        if (pending.some((n) => n !== id && n !== id + ".json"))
          throw Error("Invalid upload staging");
        const file = this.location(viewId, id);
        if (await fileExists(file + ".json")) await this.read(viewId, id);
        else await unlinkFile(file);
        for (const n of pending) await unlinkFile(path.join(staging, n));
        await fs.rmdir(staging);
      } else if (name.startsWith(".delete-") && name.endsWith(".json") && uuid(name.slice(8, -5))) {
        if (!this.recoverPending) throw Error("Pending media operation requires recovery");
        const id = name.slice(8, -5), marker = path.join(dir, name);
        await inspectPath(marker, false);
        if ((await fs.stat(marker)).size > 4096 ||
            !metadataValid(JSON.parse(await fs.readFile(marker, "utf8")), viewId, id) ||
            await fileExists(this.location(viewId, id) + ".json"))
          throw Error("Invalid deletion marker");
        await unlinkFile(this.location(viewId, id));
        await fs.unlink(marker);
      }
    }
  }
  async list(viewId) {
    const dir = this.location(viewId);
    try {
      await inspectPath(dir, true);
    } catch (e) {
      if (e.code === "ENOENT") return [];
      throw e;
    }
    await this.recover(viewId);
    const names = await fs.readdir(dir);
    const items = [];
    for (const name of names) {
      if (!uuid(name)) continue;
      const m = await this.read(viewId, name);
      items.push(m.metadata);
    }
    const expected = new Set(items.flatMap((m) => [m.id, m.id + ".json"]));
    if (names.some((n) => !expected.has(n)))
      throw Error("Incomplete media state");
    return items.sort((a, b) => a.id.localeCompare(b.id));
  }
  async get(viewId, id) {
    this.location(viewId, id);
    await this.recover(viewId);
    return this.read(viewId, id);
  }
  async read(viewId, id) {
    const file = this.location(viewId, id);
    await inspectPath(file, false);
    await inspectPath(file + ".json", false);
    const stat = await fs.stat(file + ".json");
    if (stat.size > 4096) throw Error("Invalid metadata");
    const metadata = JSON.parse(await fs.readFile(file + ".json", "utf8"));
    if (!metadataValid(metadata, viewId, id)) throw Error("Invalid metadata");
    const bytes = await fs.readFile(file);
    if (bytes.length !== metadata.size || !matches(bytes, metadata.contentType))
      throw Error("Invalid media bytes");
    return { metadata, bytes };
  }
  async upload(viewId, type, bytes) {
    if (!types.includes(type) || !matches(bytes, type))
      fail("UNSUPPORTED_MEDIA_TYPE", 415);
    if (bytes.length > this.maxBytes) fail("BODY_TOO_LARGE", 413);
    if ((await this.list(viewId)).length >= this.maxPerView)
      fail("MEDIA_LIMIT", 409);
    const dir = this.location(viewId);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await inspectPath(dir, true);
    const id = randomUUID(),
      file = this.location(viewId, id),
      metadata = {
        id,
        viewId,
        contentType: type,
        size: bytes.length,
        createdAt: new Date().toISOString(),
      };
    const staging = path.join(dir, ".upload-" + id);
    await fs.mkdir(staging, { mode: 0o700 });
    try {
      await writeNew(path.join(staging, id), bytes);
      await writeNew(path.join(staging, id + ".json"), JSON.stringify(metadata));
      await fs.rename(path.join(staging, id), file);
      await fs.rename(path.join(staging, id + ".json"), file + ".json");
      await fs.rmdir(staging);
    } catch (e) {
      // If cleanup also fails, the marker is retried by the next access/startup.
      await this.recover(viewId).catch(() => {});
      throw e;
    }
    return metadata;
  }
  async remove(viewId, id) {
    await this.get(viewId, id);
    const file = this.location(viewId, id);
    await fs.rename(file + ".json", path.join(this.location(viewId), ".delete-" + id + ".json"));
    await this.recover(viewId);
  }
  async removeView(viewId) {
    const items = await this.list(viewId);
    for (const m of items) await this.remove(viewId, m.id);
    try {
      await fs.rmdir(this.location(viewId));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  async validate(viewIds, { cleanOrphans = false } = {}) {
    await inspectPath(this.root, true);
    const dirs = await fs.readdir(this.root);
    for (const id of dirs) {
      if (!uuid(id)) throw Error("Invalid media directory");
      await this.list(id);
      if (!viewIds.has(id)) {
        if (!cleanOrphans) throw Error("Orphan media");
        await this.removeView(id);
      }
    }
  }
}
module.exports = {
  MediaStore,
  boundedBody,
  types,
  inspectPath,
  writeNew,
};
