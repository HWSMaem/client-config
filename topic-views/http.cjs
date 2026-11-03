"use strict";
const { TextDecoder } = require("node:util");
const { CoreError, fail, record, uuid, centralMediaReference } = require("./contract.cjs");
const { boundedBody, types } = require("./media.cjs");
const base = "/api/topic-views";
function singleHeader(req, name) {
  const count = req.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === name).length;
  return count > 1 ? null : req.headers[name];
}
function send(res, status, body) {
  res.statusCode = status;
  if (body !== undefined) res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(body === undefined ? undefined : JSON.stringify(body));
}
async function readJson(req, allowed) {
  if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(singleHeader(req, "content-type") || ""))
    fail("UNSUPPORTED_MEDIA_TYPE", 415);
  const bytes = await boundedBody(req, 1048576);
  let text, body;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { fail("INVALID_UTF8"); }
  try { body = JSON.parse(text); } catch { fail("INVALID_JSON"); }
  if (!record(body) || Object.keys(body).some((key) => !allowed.includes(key))) fail("INVALID_INPUT");
  return body;
}
function createTopicViewHandler({ core, media, organizationDesigns, authenticate, allowedOrigins, run = (operation) => operation() }) {
  return async (req, res) => {
    const raw = req.url;
    if (!raw.startsWith(base) || (raw.length > base.length && !["/", "?", "#", "%", "\\"].includes(raw[base.length]))) return false;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Vary", "Origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    let isMedia = false;
    try {
      if (/[?%#\\]/.test(raw) || raw.includes("//") || raw.split("/").some((p) => p === "." || p === "..")) fail("INVALID_TARGET");
      const parts = raw.slice(base.length).split("/").slice(1);
      const reader = parts[0] === "published";
      const [viewId, segment, mediaId] = reader ? parts.slice(1) : parts;
      isMedia = segment === "media";
      const design = segment === "design";
      const publication = !reader && segment === "publication";
      if (reader ? !(parts.length === 1 || (uuid(viewId) && (parts.length === 2 ||
          (parts.length === 3 && design) || (parts.length === 4 && isMedia && uuid(mediaId))))) :
          ((parts.length && !uuid(viewId)) || (parts.length > 1 && !isMedia && !publication && !design) || parts.length > 3 ||
          (design && parts.length !== 2) ||
          (isMedia && parts.length === 3 && !uuid(mediaId)) || (publication && parts.length !== 2))) fail("NOT_FOUND", 404);
      const methods = reader || design ? ["GET", "OPTIONS"] : publication ? ["POST", "OPTIONS"] : isMedia
        ? (mediaId ? ["GET", "DELETE", "OPTIONS"] : ["GET", "POST", "OPTIONS"])
        : (viewId ? ["GET", "PUT", "DELETE", "OPTIONS"] : ["GET", "POST", "OPTIONS"]);
      const origin = singleHeader(req, "origin");
      if (origin !== undefined) {
        if (!allowedOrigins.includes(origin)) fail("ORIGIN_FORBIDDEN", 403);
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Access-Control-Expose-Headers", "Location");
      }
      if (req.method === "OPTIONS") {
        const method = singleHeader(req, "access-control-request-method");
        const value = singleHeader(req, "access-control-request-headers");
        const headers = typeof value === "string" ? value.toLowerCase().split(",").map((v) => v.trim()) : [];
        if (!origin || !methods.includes(method) || method === "OPTIONS" || value === null ||
            headers.some((h) => !["authorization", "content-type"].includes(h)) || new Set(headers).size !== headers.length)
          fail("PREFLIGHT_FORBIDDEN", 403);
        if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] || 0)) fail("UNEXPECTED_BODY");
        res.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
        res.setHeader("Access-Control-Allow-Methods", method);
        res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
        send(res, 204);
        return true;
      }
      const authorization = singleHeader(req, "authorization");
      let principal = null;
      if (!reader || authorization !== undefined) {
        const match = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i.exec(authorization || "");
        if (!match) fail("UNAUTHORIZED", 401);
        try { principal = await authenticate(match[1]); } catch { fail("AUTH_UNAVAILABLE", 503); }
        if (!principal) fail("UNAUTHORIZED", 401);
      }
      if (!methods.includes(req.method)) {
        res.setHeader("Allow", methods.join(", "));
        fail("METHOD_NOT_ALLOWED", 405);
      }
      if (["if-match", "if-none-match", "if-unmodified-since", "if-modified-since"].some((h) => req.headers[h] !== undefined))
        fail("UNSUPPORTED_CONDITION");
      if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") fail("UNSUPPORTED_MEDIA_TYPE", 415);
      if ((req.method === "GET" || (isMedia && req.method === "DELETE")) &&
          (req.headers["transfer-encoding"] || Number(req.headers["content-length"] || 0))) fail("UNEXPECTED_BODY");
      let body, bytes, type;
      if (isMedia && req.method === "POST") {
        // Reject unauthorized uploads before reading bytes. The queued operation
        // repeats this check because the view can be deleted during reception.
        await core.get(principal, viewId, "editor");
        type = singleHeader(req, "content-type");
        if (!types.includes(type)) fail("UNSUPPORTED_MEDIA_TYPE", 415);
        bytes = await boundedBody(req, media.maxBytes);
      } else if (publication) {
        body = await readJson(req, ["expectedRevision", "published", "isPublic", "content", "version"]);
      } else if (!reader && !isMedia && req.method !== "GET") {
        const allowed = req.method === "POST" ? ["content", "ownerOrganization", "version", "published", "isPublic"] : req.method === "PUT" ? ["content", "expectedRevision", "version", "isPublic"] : ["expectedRevision"];
        body = await readJson(req, allowed);
        if (Object.hasOwn(body, "version") && body.version !== 2) fail();
      }
      await run(async () => {
      if (design) {
        if (!organizationDesigns) fail("NOT_FOUND", 404);
        send(res, 200, await organizationDesigns.forView(principal, viewId, reader));
      } else if (isMedia) {
        // Public reads never authorize access to the protected media collection or mutations.
        const item = reader ? await core.getPublished(principal, viewId) :
          await core.get(principal, viewId, req.method === "GET" ? "viewer" : "editor");
        const reference = centralMediaReference(item.content);
        const referenced = reference?.mediaId === mediaId;
        if (reader && !referenced) fail("NOT_FOUND", 404);
        if (req.method === "POST") {
          const metadata = await media.upload(viewId, type, bytes);
          res.setHeader("Location", `${base}/${viewId}/media/${metadata.id}`);
          send(res, 201, metadata);
        } else if (req.method === "GET" && !mediaId) send(res, 200, { items: await media.list(viewId) });
        else if (req.method === "GET") {
          const { bytes, metadata } = await media.get(viewId, mediaId);
          res.setHeader("Content-Type", metadata.contentType);
          res.setHeader("Content-Length", bytes.length);
          res.setHeader("Cache-Control", "private, no-store");
          res.setHeader("Content-Security-Policy", "default-src 'none'");
          res.setHeader("Content-Disposition", "inline");
          res.statusCode = 200;
          res.end(bytes);
        } else {
          await core.removeMedia(principal, viewId, mediaId); send(res, 204);
        }
      } else if (publication) {
        send(res, 200, await core.publication(principal, viewId, body));
      } else if (req.method === "GET") send(res, 200, reader
        ? (viewId ? await core.getPublished(principal, viewId) : await core.listPublished(principal))
        : (viewId ? await core.get(principal, viewId) : await core.list(principal)));
      else {
        if (req.method === "POST") {
          const item = await core.create(principal, body);
          res.setHeader("Location", `${base}/${item.id}`);
          send(res, 201, item);
        } else if (req.method === "PUT") send(res, 200, await core.update(principal, viewId, body.content, body.expectedRevision, body.isPublic));
        else {
          const result = await core.delete(principal, viewId, body.expectedRevision);
          await media.removeView(viewId);
          send(res, 200, result);
        }
      }
      });
    } catch (error) {
      const missing = isMedia && error.code === "ENOENT";
      const known = error instanceof CoreError;
      const status = missing ? 404 : known ? error.status : 503;
      const code = missing ? "NOT_FOUND" : known ? error.code : "STORE_UNAVAILABLE";
      if (status === 401) res.setHeader("WWW-Authenticate", "Bearer");
      send(res, status, isMedia ? { code, message: status === 503 ? "Service unavailable" : "Request rejected" }
        : { error: { code, ...(known && code === "PUBLICATION_INVALID" ? { fields: error.fields } : {}) } });
    }
    // Rejected uploads must never fall through to Express' global multipart parser.
    if (!req.complete) req.resume();
    return true;
  };
}
module.exports = { createTopicViewHandler, singleHeader, send, readJson };
