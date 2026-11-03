"use strict";
const { CoreError, fail } = require("../topic-views/contract.cjs");
const { singleHeader, send, readJson } = require("../topic-views/http.cjs");
const { organization } = require("./validation.cjs");
const base = "/api/organization-designs";
function createOrganizationDesignHandler({ core, authenticate, allowedOrigins, run = (operation) => operation() }) {
  return async (req, res) => {
    const raw = req.url;
    if (!raw.startsWith(base) || (raw.length > base.length && !["/", "?", "#", "%", "\\"].includes(raw[base.length]))) return false;
    res.setHeader("Cache-Control", "no-store"); res.setHeader("Vary", "Origin"); res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      let org;
      if (raw !== base) {
        const segment = raw.slice(base.length + 1);
        if (raw[base.length] !== "/" || !segment || /[/?#\\]/.test(segment)) fail("INVALID_TARGET");
        try { org = decodeURIComponent(segment); } catch { fail("INVALID_TARGET"); }
        if (!organization(org) || encodeURIComponent(org) !== segment) fail("INVALID_TARGET");
      }
      const methods = org === undefined ? ["GET", "OPTIONS"] : ["GET", "PUT", "DELETE", "OPTIONS"];
      const origin = singleHeader(req, "origin");
      if (origin !== undefined) {
        if (!allowedOrigins.includes(origin)) fail("ORIGIN_FORBIDDEN", 403);
        res.setHeader("Access-Control-Allow-Origin", origin);
      }
      if (req.method === "OPTIONS") {
        const method = singleHeader(req, "access-control-request-method"), value = singleHeader(req, "access-control-request-headers");
        const headers = typeof value === "string" ? value.toLowerCase().split(",").map((v) => v.trim()) : [];
        if (!origin || !methods.includes(method) || method === "OPTIONS" || value === null || headers.some((h) => !["authorization", "content-type"].includes(h)) || new Set(headers).size !== headers.length) fail("PREFLIGHT_FORBIDDEN", 403);
        if (req.headers["transfer-encoding"] || Number(req.headers["content-length"] || 0)) fail("UNEXPECTED_BODY");
        res.setHeader("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
        res.setHeader("Access-Control-Allow-Methods", method); res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
        send(res, 204); return true;
      }
      const match = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i.exec(singleHeader(req, "authorization") || "");
      if (!match) fail("UNAUTHORIZED", 401);
      let principal;
      try { principal = await authenticate(match[1]); } catch { fail("AUTH_UNAVAILABLE", 503); }
      if (!principal) fail("UNAUTHORIZED", 401);
      if (!methods.includes(req.method)) { res.setHeader("Allow", methods.join(", ")); fail("METHOD_NOT_ALLOWED", 405); }
      if (["if-match", "if-none-match", "if-unmodified-since", "if-modified-since"].some((h) => req.headers[h] !== undefined)) fail("UNSUPPORTED_CONDITION");
      if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity") fail("UNSUPPORTED_MEDIA_TYPE", 415);
      if (req.method === "GET" && (req.headers["transfer-encoding"] || Number(req.headers["content-length"] || 0))) fail("UNEXPECTED_BODY");
      const body = req.method === "GET" ? undefined : await readJson(req, req.method === "PUT" ? ["expectedRevision", "design"] : ["expectedRevision"]);
      await run(async () => send(res, 200, req.method === "GET" ? (org === undefined ? core.list(principal) : await core.get(principal, org)) : await core.write(principal, org, body, req.method === "DELETE")));
    } catch (error) {
      const known = error instanceof CoreError, status = known ? error.status : 503;
      if (status === 401) res.setHeader("WWW-Authenticate", "Bearer");
      send(res, status, { error: { code: known ? error.code : "STORE_UNAVAILABLE" } });
    }
    if (!req.complete) req.resume();
    return true;
  };
}
module.exports = { createOrganizationDesignHandler };
