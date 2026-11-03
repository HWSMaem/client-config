"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const vm = require("node:vm");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const express = require("express");
const fileUpload = require("express-fileupload");
const base = "/api/topic-views";
const png = Buffer.from("89504e470d0a1a0a00000000", "hex");
let jose, privateKey, jwksServer, jwksUrl, scratch;
let jwksUnavailable = false;
const issuer = "https://issuer.example/realms/test";
const origin = "https://editor.example";

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + server.address().port;
}
async function stop(server) {
  await new Promise((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
}
before(async () => {
  jose = await import("jose");
  const pair = await jose.generateKeyPair("RS256");
  privateKey = pair.privateKey;
  const key = { ...await jose.exportJWK(pair.publicKey), kid: "local", alg: "RS256", use: "sig" };
  jwksServer = http.createServer((req, res) => {
    res.writeHead(jwksUnavailable ? 503 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ keys: [key] }));
  });
  jwksUrl = await listen(jwksServer) + "/keys";
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), "topic-views-test-"));
});
after(async () => {
  if (jwksServer) await stop(jwksServer);
  // Remove only the temporary directory created by this suite.
  if (scratch && path.dirname(scratch) === os.tmpdir() && path.basename(scratch).startsWith("topic-views-test-"))
    await fs.rm(scratch, { recursive: true, force: true });
});
async function token(sub = "alice", groups = ["/region/alpha"], roles = ["alpha.unit-resources-creator"], overrides = {}) {
  return new jose.SignJWT({ groups, realm_access: { roles }, typ: "Bearer", azp: "editor", ...overrides })
    .setProtectedHeader({ alg: "RS256", kid: "local" }).setSubject(sub)
    .setIssuer(issuer).setAudience("client-config").setIssuedAt().setExpirationTime("5m").sign(privateKey);
}
function environment(dataDir) {
  return { TOPIC_VIEWS_ENABLED: "true", TOPIC_VIEWS_DATA_DIR: dataDir, KOMMONITOR_ADMIN_ROLENAME: "kommonitor-creator",
    TOPIC_VIEWS_JWT_ISSUER: issuer, TOPIC_VIEWS_JWKS_URL: jwksUrl,
    TOPIC_VIEWS_JWT_AUDIENCE: "client-config", TOPIC_VIEWS_CORS_ORIGINS: origin,
    TOPIC_MEDIA_MAX_BYTES: "32", TOPIC_MEDIA_MAX_PER_VIEW: "2" };
}
function content() {
  return { schemaVersion: 1, published: false, topicField: "Test", question: "Q", teaser: "",
    leadIndicator: "", keyStatement: "", interpretation: "", caveat: "", owner: "Editorial",
    ownerMail: "", lastReviewed: "" };
}
function completeContent() {
  return { ...content(), teaser: "Anriss", leadIndicator: "Indikator", leadIndicatorId: "indicator-1",
    spatialLevel: "Stadtteile", keyStatement: "Befund {jahr}", owner: "Redaktion" };
}
async function publicationDraft(f, extra = {}) {
  const response = await f.request("", { method: "POST", body: { content: { ...completeContent(), ...extra } } });
  assert.equal(response.status, 201);
  return response.json();
}
async function publish(f, view, extra = {}, options = {}) {
  return f.request(`/${view.id}/publication`, { method: "POST",
    body: { version: 2, content: view.content, expectedRevision: view.revision, published: true, ...extra }, ...options });
}
async function fixture(t, options = {}) {
  const dataDir = options.dataDir || path.join(scratch, randomUUID());
  const env = { ...environment(dataDir), ...options.env };
  const composition = await require("../topic-views/composition.cjs").createComposition(env);
  const app = express();
  let parserCalls = 0;
  app.use((req, res, next) => composition.handler(req, res).then((handled) => { if (!handled) next(); }).catch(next));
  const parser = fileUpload();
  app.use((req, res, next) => { parserCalls++; parser(req, res, next); });
  app.get("/existing", (req, res) => res.send("unchanged"));
  const server = http.createServer(app);
  const url = await listen(server);
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await stop(server);
    await composition.close();
  }
  t.after(close);
  const bearer = await token();
  async function request(suffix = "", { method = "GET", jwt = bearer, body, type, headers = {} } = {}) {
    if (jwt) headers = { Authorization: "Bearer " + jwt, ...headers };
    if (body !== undefined && !Buffer.isBuffer(body) && typeof body !== "string") {
      body = JSON.stringify(body); type ||= "application/json";
    }
    if (type) headers["Content-Type"] = type;
    return fetch(url + base + suffix, { method, headers, body });
  }
  async function create(jwt) {
    const response = await request("", { method: "POST", body: { content: content() }, jwt });
    assert.equal(response.status, 201);
    return response.json();
  }
  return { dataDir, env, url, request, create, close, composition, parserCalls: () => parserCalls };
}

test("near-limit publication is rejected before persistence and leaves the store readable after reopen", async (t) => {
  const f = await fixture(t);
  const liveDraft = await publicationDraft(f);
  assert.equal((await publish(f, liveDraft, { isPublic: true })).status, 200);
  const existing = await (await f.request(`/${liveDraft.id}`)).json();
  const snapshot = await (await f.request(`/published/${liveDraft.id}`, { jwt: null })).json();
  const max = 1048576;
  // The request fits HTTP, but server identity/date and snapshot wrapper exceed
  // the persisted publication field. A successful write here used to poison list/open.
  const directBody = { content: { ...completeContent(), keyStatement: "" }, version: 2, published: true, isPublic: true };
  directBody.content.keyStatement = "x".repeat(max - Buffer.byteLength(JSON.stringify(directBody)));
  assert.equal(Buffer.byteLength(JSON.stringify(directBody)), max);
  let response = await f.request("", { method: "POST", body: directBody });
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: { code: "ENVELOPE_TOO_LARGE" } });

  // A draft may fit its field while the additional live snapshot wrapper does not.
  const large = { ...completeContent(), keyStatement: "" };
  large.keyStatement = "y".repeat(max - JSON.stringify({ ...large, id: randomUUID(), isPublic: false }).length - 20);
  response = await f.request("", { method: "POST", body: { content: large, version: 2 } });
  assert.equal(response.status, 201);
  const draft = await response.json();
  // Use the core boundary to avoid the distinct HTTP request-size limit for the
  // echoed id and expectedRevision in a large publication/update request.
  const principal = { subject: "alice", groups: ["alpha"], realmRoles: ["alpha.unit-resources-creator"] };
  const before = await (await f.request()).json();
  assert.equal(before.length, 2);
  await f.close();
  const { TrialStore } = require("../topic-views/persistence/store.cjs");
  const store = new TrialStore(path.join(f.dataDir, "views.db"));
  t.after(() => store.close());
  const core = require("../topic-views/core.cjs").createTopicViewCore({ store, globalAdminRole: "kommonitor-creator" });
  await assert.rejects(core.publication(principal, draft.id, { version: 2, content: draft.content,
    expectedRevision: draft.revision, published: true, isPublic: true }), { code: "ENVELOPE_TOO_LARGE", status: 413 });
  await assert.rejects(core.update(principal, existing.id,
    { ...existing.content, keyStatement: "z".repeat(max) }, existing.revision, true),
    { code: "ENVELOPE_TOO_LARGE", status: 413 });
  assert.deepEqual(await core.get(principal, existing.id), existing);
  assert.deepEqual(await core.getPublished(null, existing.id), snapshot);
  assert.deepEqual(await core.get(principal, draft.id), draft);
  assert.deepEqual(await core.list(principal), before);
  const oversized = { ...existing, id: randomUUID(), revision: randomUUID() };
  oversized.publication = { version: 2, desiredPublic: false, snapshot: null };
  oversized.content = { ...existing.content, id: oversized.id, keyStatement: "z".repeat(max) };
  await assert.rejects(store.insertIfAbsent(oversized), { code: "ENVELOPE_TOO_LARGE", status: 413 });
  assert.deepEqual(await core.list(principal), before);
  // The exact existing decode boundary stays usable, rather than reducing the
  // contract to an arbitrary smaller request limit.
  const boundary = { ...existing.content, keyStatement: "" };
  boundary.keyStatement = "b".repeat(max - JSON.stringify({ version: 2, desiredPublic: true,
    snapshot: { revision: randomUUID(), content: { ...boundary, published: true, isPublic: true } } }).length);
  const accepted = await core.publication(principal, existing.id, { version: 2, content: boundary,
    expectedRevision: existing.revision, published: true, isPublic: true });
  assert.equal(JSON.stringify(accepted.publication).length, max);
  assert.deepEqual(await core.get(principal, existing.id), accepted);
  const after = await core.list(principal);
  const acceptedSnapshot = await core.getPublished(null, existing.id);
  await store.close();
  const reopened = await fixture(t, { dataDir: f.dataDir });
  assert.deepEqual(await (await reopened.request()).json(), after);
  assert.deepEqual(await (await reopened.request(`/published/${existing.id}`, { jwt: null })).json(), acceptedSnapshot);
});

// Runs the actual entry source in an isolated test module. No dotenv or real helper is loaded.
async function entryApp(t, env, compose) {
  const app = express();
  let server, initialized = 0, composed, parserCalls = 0;
  const logs = [];
  const isolatedProcess = Object.assign(new EventEmitter(), { env: { KOMMONITOR_CONFIG_ROLES_POSTFIXES: "-test", KEYCLOAK_ENABLED: "false", ...env } });
  const fakeRequire = (name) => {
    if (name === "dotenv") return { config() {} };
    if (name === "kommonitor-keycloak-helper") return { initKeycloakHelper() {} };
    if (name === "express") return () => app;
    if (name === "express-fileupload") return () => {
      const parser = fileUpload();
      return (req, res, next) => { parserCalls++; parser(req, res, next); };
    };
    if (name === "./topic-views/shutdown.cjs") return require("../topic-views/shutdown.cjs");
    if (name === "./topic-views/composition.cjs") return { createComposition: async (value) => {
      composed = await compose(value); return composed;
    } };
    if (name === "@oas-tools/core") return { initialize: async () => {
      initialized++;
      const controller = require("../controllers/WebClientStartPage.js");
      app.get("/config/client-start-page", controller.getWebAppStartPage);
    } };
    if (name === "http") return { createServer: (value) => {
      server = http.createServer(value);
      const realListen = server.listen.bind(server);
      server.listen = (_port, callback) => realListen(0, "127.0.0.1", callback);
      return server;
    } };
    return require(name);
  };
  const source = await fs.readFile(path.join(__dirname, "../index.js"), "utf8");
  vm.compileFunction(source, ["require", "process", "__dirname", "console"], { filename: "isolated-index.js" })(
    fakeRequire, isolatedProcess,
    path.join(__dirname, ".."), { log: (...args) => logs.push(args.join(" ")), error: (...args) => logs.push(args.join(" ")) });
  for (let i = 0; i < 50 && !server?.listening; i++) await new Promise((r) => setTimeout(r, 10));
  t.after(async () => { if (server?.listening) await stop(server); if (composed) await composed.close(); });
  return { url: server?.listening ? "http://127.0.0.1:" + server.address().port : null,
    initialized: () => initialized, parserCalls: () => parserCalls, state: isolatedProcess, server: () => server, logs };
}

test("disabled entry retains 404 and the existing GET controller", async (t) => {
  const f = await entryApp(t, {}, () => assert.fail("disabled composition"));
  assert.ok(f.url);
  assert.equal((await fetch(f.url + base)).status, 404);
  // Nonexistent page tests the real controller without reading any deployment configuration.
  const response = await fetch(f.url + "/config/client-start-page?pageName=topic-views-test-missing.html");
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "Requested start page does not exist." });
});
test("enabled entry awaits composition before OAS initialization and listening", async (t) => {
  let release;
  const pending = new Promise((r) => { release = r; });
  const f = await entryApp(t, { TOPIC_VIEWS_ENABLED: "true" }, () => pending);
  assert.equal(f.initialized(), 0);
  const active = { handler: async (_req, res) => { res.end("topic"); return true; }, close: async () => {} };
  release(active);
  for (let i = 0; i < 50 && !f.initialized(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(f.initialized(), 1);
});
test("enabled entry keeps multipart and CORS ahead of the existing middleware", async (t) => {
  const f = await entryApp(t, environment(path.join(scratch, randomUUID())),
    require("../topic-views/composition.cjs").createComposition);
  assert.ok(f.url);
  const Authorization = "Bearer " + await token();
  const created = await fetch(f.url + base, { method: "POST", headers: { Authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ content: content() }) });
  assert.equal(created.status, 201);
  const view = await created.json();
  const response = await fetch(f.url + base + `/${view.id}/media`, { method: "POST", headers: {
    Authorization, Origin: origin, "Content-Type": "multipart/form-data; boundary=test" }, body: "--test--" });
  assert.equal(response.status, 415);
  assert.equal(response.headers.get("access-control-allow-origin"), origin);
  assert.equal(f.parserCalls(), 0);
});
test("enabled entry fails before OAS or listening when configuration is missing", async (t) => {
  const f = await entryApp(t, { TOPIC_VIEWS_ENABLED: "true" },
    require("../topic-views/composition.cjs").createComposition);
  assert.equal(f.url, null);
  assert.equal(f.initialized(), 0);
  assert.equal(f.state.exitCode, 1);
});
test("CRUD uses resource roles and permits organization members without roles", async (t) => {
  const f = await fixture(t);
  const alice = await f.create();
  const bobJwt = await token("bob", ["/beta"], ["beta.client-resources-creator"]);
  const bob = await f.create(bobJwt);
  assert.equal(alice.ownerId, "alice");
  assert.deepEqual(alice.permissions, [{ orgId: "alpha", level: "creator" }]);
  assert.deepEqual((await (await f.request()).json()).map((i) => i.id), [alice.id]);
  assert.deepEqual((await (await f.request("", { jwt: bobJwt })).json()).map((i) => i.id), [bob.id]);
  const member = await token("colleague", ["/region/alpha"], []);
  for (const jwt of [member, await token("manager", [], ["alpha.client-resources-creator"]), await token("admin", [], ["kommonitor-creator"])])
    assert.equal((await f.request("/" + alice.id, { jwt })).status, 200);
  const updated = await f.request("/" + alice.id, { method: "PUT", jwt: member,
    body: { expectedRevision: alice.revision, content: { ...alice.content, question: "Changed" } } });
  assert.equal(updated.status, 200);
  const saved = await updated.json();
  assert.notEqual(saved.revision, alice.revision);
  const deleted = await f.request("/" + alice.id, { method: "DELETE", jwt: member, body: { expectedRevision: saved.revision } });
  assert.equal(deleted.status, 200);
  assert.deepEqual(await deleted.json(), { id: alice.id, deleted: true });
});
test("foreign view and media access is concealed with 404", async (t) => {
  const f = await fixture(t), view = await f.create();
  const media = await (await f.request(`/${view.id}/media`, { method: "POST", body: png, type: "image/png" })).json();
  for (const jwt of [await token("bob", ["/beta"], ["beta.unit-resources-creator"]),
    await token("alice", [], []), await token("parent", [], ["region.client-resources-creator"])]) {
    for (const suffix of [`/${view.id}`, `/${view.id}/media`, `/${view.id}/media/${media.id}`])
      assert.equal((await f.request(suffix, { jwt })).status, 404);
    assert.equal((await f.request(`/${view.id}/media`, { jwt, method: "POST", body: png, type: "image/png" })).status, 404);
    assert.equal((await f.request(`/${view.id}/media/${media.id}`, { jwt, method: "DELETE" })).status, 404);
    for (const method of ["PUT", "DELETE"])
      assert.equal((await f.request(`/${view.id}`, { jwt, method, body: {
        ...(method === "PUT" ? { content: view.content } : {}), expectedRevision: view.revision } })).status, 404);
  }
});
for (const [name, subject, groups, realmRoles, allowed] of [
  ["members without roles", "member", ["alpha"], [], true],
  ["resource managers without membership", "manager", [], ["alpha.client-resources-creator"], true],
  ["creator subject alone", "alice", [], [], false],
]) {
  test("object policy for " + name, () => {
    const policy = require("../topic-views/policy.cjs").createPolicy({ globalAdminRole: "kommonitor-creator" });
    assert.equal(policy.object(policy.principal({ subject, groups, realmRoles }),
      { ownerId: "alice", permissions: [{ orgId: "alpha", level: "creator" }] }), allowed);
  });
}
for (const role of ["unit-resources-creator", "client-resources-creator"]) {
  test(role + " creates for the exact organization split at the last dot", async (t) => {
    const f = await fixture(t);
    const view = await f.create(await token("manager", ["/unrelated"], ["region.alpha." + role]));
    assert.deepEqual(view.permissions, [{ orgId: "region.alpha", level: "creator" }]);
    assert.equal((await f.request("/" + view.id, { jwt: await token("member", ["/path/region.alpha"], []) })).status, 200);
    assert.equal((await f.request("/" + view.id, { jwt: await token("foreign", ["/alpha"], []) })).status, 404);
  });
}
for (const [name, owner, status, code] of [
  ["requires a choice", undefined, 400, "OWNER_ORGANIZATION_REQUIRED"],
  ["accepts a managed organization", "beta", 201],
  ["rejects an unrelated membership", "gamma", 403, "FORBIDDEN"],
]) {
  test("multiple managed organizations " + name, async (t) => {
    const f = await fixture(t);
    const jwt = await token("manager", ["/gamma"], ["alpha.unit-resources-creator", "beta.client-resources-creator"]);
    const response = await f.request("", { method: "POST", jwt,
      body: { content: content(), ...(owner === undefined ? {} : { ownerOrganization: owner }) } });
    assert.equal(response.status, status);
    const body = await response.json();
    if (code) assert.equal(body.error.code, code);
    else assert.deepEqual(body.permissions, [{ orgId: "beta", level: "creator" }]);
  });
}
test("both resource roles for one organization count as one candidate", async (t) => {
  const f = await fixture(t);
  const view = await f.create(await token("manager", [], ["alpha.unit-resources-creator", "alpha.client-resources-creator"]));
  assert.deepEqual(view.permissions, [{ orgId: "alpha", level: "creator" }]);
});
test("membership alone cannot create with or without an owner choice", async (t) => {
  const f = await fixture(t), jwt = await token("member", ["/alpha"], []);
  for (const choice of [{}, { ownerOrganization: "alpha" }]) {
    const response = await f.request("", { method: "POST", jwt, body: { content: content(), ...choice } });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, "FORBIDDEN");
  }
});
test("owner organization must be a nonempty string", async (t) => {
  const f = await fixture(t);
  for (const ownerOrganization of [null, 7, [], {}, "", " alpha "]) {
    const response = await f.request("", { method: "POST", body: { content: content(), ownerOrganization } });
    assert.equal(response.status, 400);
  }
});
test("configured global administrator sees and changes every organization", async (t) => {
  const f = await fixture(t, { env: { KOMMONITOR_ADMIN_ROLENAME: "existing-admin" } });
  const alice = await f.create(), bob = await f.create(await token("bob", [], ["beta.client-resources-creator"]));
  const jwt = await token("admin", [], ["existing-admin"]);
  const listed = await f.request("", { jwt });
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).map((item) => item.id).sort(), [alice.id, bob.id].sort());
  const updated = await f.request("/" + alice.id, { method: "PUT", jwt,
    body: { content: { ...alice.content, question: "Admin change" }, expectedRevision: alice.revision } });
  assert.equal(updated.status, 200);
  assert.equal((await f.request("/" + bob.id, { method: "DELETE", jwt, body: { expectedRevision: bob.revision } })).status, 200);
  assert.equal((await f.request("/" + alice.id, { jwt: await token("old-admin", [], ["kommonitor-creator"]) })).status, 404);
});
for (const [name, groups, roles, owner, status, code] of [
  ["requires an explicit owner even with sole membership", ["/region/alpha"], [], undefined, 400, "OWNER_ORGANIZATION_REQUIRED"],
  ["requires a choice across memberships and managed organizations", ["/alpha"], ["beta.unit-resources-creator"], undefined, 400, "OWNER_ORGANIZATION_REQUIRED"],
  ["can choose a membership", ["/alpha"], ["beta.unit-resources-creator"], "alpha", 201],
  ["can choose a managed organization", ["/alpha"], ["beta.unit-resources-creator"], "beta", 201],
  ["can choose an organization without membership", ["/alpha"], [], "gamma", 201],
  ["requires an explicit owner without candidates", [], [], undefined, 400, "OWNER_ORGANIZATION_REQUIRED"],
  ["can choose any explicit organization without candidates", [], [], "gamma", 201],
  ["requires an explicit owner even with one resource role", [], ["alpha.unit-resources-creator"], undefined, 400, "OWNER_ORGANIZATION_REQUIRED"],
]) {
  test("global administrator creation " + name, async (t) => {
    const f = await fixture(t), jwt = await token("admin", groups, ["kommonitor-creator", ...roles]);
    const response = await f.request("", { method: "POST", jwt,
      body: { content: content(), ...(owner === undefined ? {} : { ownerOrganization: owner }) } });
    assert.equal(response.status, status);
    const body = await response.json();
    if (code) assert.equal(body.error.code, code);
    else assert.deepEqual(body.permissions, [{ orgId: owner || "alpha", level: "creator" }]);
  });
}
test("members and resource managers inherit media read and write rights", async (t) => {
  const f = await fixture(t), view = await f.create();
  for (const jwt of [await token("member", ["/parent/alpha"], []),
    await token("manager", [], ["alpha.client-resources-creator"]), await token("admin", [], ["kommonitor-creator"])]) {
    const suffix = `/${view.id}/media`;
    const upload = await f.request(suffix, { method: "POST", jwt, body: png, type: "image/png" });
    assert.equal(upload.status, 201);
    const media = await upload.json();
    assert.equal((await f.request(suffix, { jwt })).status, 200);
    assert.equal((await f.request(suffix + "/" + media.id, { jwt })).status, 200);
    assert.equal((await f.request(suffix + "/" + media.id, { method: "DELETE", jwt })).status, 204);
    const listed = await f.request("", { jwt });
    assert.equal(listed.status, 200);
    assert.deepEqual((await listed.json()).map((item) => item.id), [view.id]);
  }
});
for (const value of [undefined, "", " existing-admin "]) {
  test("enabled module rejects missing or invalid existing admin role " + JSON.stringify(value), async () => {
    const { createComposition } = require("../topic-views/composition.cjs");
    await assert.rejects(createComposition({ ...environment(path.join(scratch, randomUUID())), KOMMONITOR_ADMIN_ROLENAME: value }),
      /KOMMONITOR_ADMIN_ROLENAME/);
  });
}
test("stale and concurrent revisions return 409", async (t) => {
  const f = await fixture(t), view = await f.create();
  const results = await Promise.all([1, 2].map(() => f.request("/" + view.id, {
    method: "PUT", body: { content: view.content, expectedRevision: view.revision } })));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await f.request("/" + view.id, { method: "DELETE", body: { expectedRevision: view.revision } })).status, 409);
});
test("media upload, list, bytes, response headers and deletion", async (t) => {
  const f = await fixture(t), view = await f.create();
  const suffix = `/${view.id}/media`;
  const upload = await f.request(suffix, { method: "POST", body: png, type: "image/png" });
  assert.equal(upload.status, 201);
  const metadata = await upload.json();
  assert.deepEqual(Object.keys(metadata).sort(), ["contentType", "createdAt", "id", "size", "viewId"]);
  assert.equal(metadata.size, png.length);
  assert.equal(metadata.viewId, view.id);
  assert.equal(upload.headers.get("location"), base + suffix + "/" + metadata.id);
  assert.deepEqual(await (await f.request(suffix)).json(), { items: [metadata] });
  const get = await f.request(suffix + "/" + metadata.id);
  assert.equal(get.status, 200);
  for (const [key, value] of Object.entries({ "content-type": "image/png", "x-content-type-options": "nosniff",
    "cache-control": "private, no-store", "content-security-policy": "default-src 'none'", "content-disposition": "inline" }))
    assert.equal(get.headers.get(key), value);
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), png);
  assert.equal((await f.request(suffix + "/" + metadata.id, { method: "DELETE" })).status, 204);
  assert.equal((await f.request(suffix + "/" + metadata.id)).status, 404);
  assert.deepEqual(await (await f.request(suffix)).json(), { items: [] });
});
for (const [name, type, bytes] of [["SVG", "image/svg+xml", png], ["wrong magic", "image/png", Buffer.from("wrong")],
  ["parameters", "image/png; charset=utf-8", png]]) {
  test("media rejects " + name + " with 415", async (t) => {
    const f = await fixture(t), view = await f.create();
    assert.equal((await f.request(`/${view.id}/media`, { method: "POST", type, body: bytes })).status, 415);
  });
}
test("JPEG and WebP magic bytes are accepted", async (t) => {
  const f = await fixture(t), view = await f.create();
  for (const [type, hex] of [["image/jpeg", "ffd8ff00"], ["image/webp", "524946460400000057454250"]])
    assert.equal((await f.request(`/${view.id}/media`, { method: "POST", type, body: Buffer.from(hex, "hex") })).status, 201);
});
test("media byte limit checks both declared and actual chunked bytes", async (t) => {
  const f = await fixture(t), view = await f.create();
  assert.equal((await f.request(`/${view.id}/media`, { method: "POST", type: "image/png", body: Buffer.alloc(33) })).status, 413);
  const jwt = await token();
  const status = await new Promise((resolve, reject) => {
    const req = http.request(f.url + base + `/${view.id}/media`, { method: "POST", headers: {
      Authorization: "Bearer " + jwt, "Content-Type": "image/png", "Transfer-Encoding": "chunked" } }, (res) => {
      res.resume(); res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject); req.write(png); req.end(Buffer.alloc(30));
  });
  assert.equal(status, 413);
  assert.equal((await f.request(`/${view.id}/media`, { method: "POST", type: "image/png",
    body: Buffer.concat([png, Buffer.alloc(32 - png.length)]) })).status, 201);
});
test("media per-view limit is atomic", async (t) => {
  const f = await fixture(t), view = await f.create();
  const results = await Promise.all([1, 2, 3].map(() => f.request(`/${view.id}/media`, {
    method: "POST", type: "image/png", body: png })));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 201, 409]);
  assert.equal((await results.find((r) => r.status === 409).json()).code, "MEDIA_LIMIT");
});

// Call the real composition with a controlled stream so a pending upload is
// observed at the body reader, without depending on socket scheduling or sleeps.
function stalledUpload(composition, viewId, jwt) {
  const { PassThrough } = require("node:stream");
  const req = new PassThrough();
  req.url = `${base}/${viewId}/media`;
  req.method = "POST";
  req.headers = { authorization: "Bearer " + jwt, "content-type": "image/png" };
  req.rawHeaders = Object.entries(req.headers).flat();
  let ready;
  const reading = new Promise((resolve) => { ready = resolve; });
  req.on("newListener", (event) => { if (event === "data") ready(); });
  const res = { setHeader() {}, end(body) { this.body = body; } };
  const completed = composition.handler(req, res);
  return { req, res, reading, completed };
}

async function within(promise, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error(message)), 1000);
    })]);
  } finally { clearTimeout(timer); }
}

test("stalled media body leaves all read routes and other ready mutations available", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f);
  const image = await (await f.request(`/${draft.id}/media`, { method: "POST", body: png, type: "image/png" })).json();
  const live = await (await publish(f, draft, { isPublic: true, content: { ...draft.content,
    media: { kind: "central", mediaId: image.id, contentType: image.contentType, caption: "Bild", altText: "Alt" } } })).json();
  const stalled = stalledUpload(f.composition, draft.id, await token());
  try {
    await within(stalled.reading, "upload did not reach body reader");
    await within(Promise.all(["", `/${draft.id}`, `/${draft.id}/media`, `/${draft.id}/media/${image.id}`,
      "/published", `/published/${draft.id}`, `/published/${draft.id}/media/${image.id}`]
      .map(async (suffix) => {
        const response = await f.request(suffix);
        assert.equal(response.status, 200, suffix);
        await response.arrayBuffer();
      })), "stalled upload blocked reads");
    const updated = await within(f.request(`/${draft.id}`, { method: "PUT", body: {
      expectedRevision: live.revision, content: { ...live.content, question: "Ready edit" } } }), "stalled upload blocked ready mutation");
    assert.equal(updated.status, 200);
    stalled.req.end(png);
    await stalled.completed;
    assert.equal(stalled.res.statusCode, 201);
    assert.equal((await (await f.request(`/${draft.id}/media`)).json()).items.length, 2);
  } finally {
    if (!stalled.req.writableEnded) stalled.req.end(png);
    await stalled.completed;
  }
});

test("upload rechecks view existence after receiving the body and never recreates deleted media", async (t) => {
  const f = await fixture(t), view = await f.create();
  const stalled = stalledUpload(f.composition, view.id, await token());
  try {
    await within(stalled.reading, "upload did not reach body reader");
    const removed = await within(f.request(`/${view.id}`, { method: "DELETE", body: {
      expectedRevision: view.revision } }), "stalled upload blocked view deletion");
    assert.equal(removed.status, 200);
    stalled.req.end(png);
    await stalled.completed;
    assert.equal(stalled.res.statusCode, 404);
    await assert.rejects(fs.stat(path.join(f.dataDir, "media", view.id)), { code: "ENOENT" });
  } finally {
    if (!stalled.req.writableEnded) stalled.req.end(png);
    await stalled.completed;
  }
});

test("aborted bodies and rejected authentication settle without entering storage operations", async (t) => {
  const f = await fixture(t), view = await f.create();
  const aborted = stalledUpload(f.composition, view.id, await token());
  await within(aborted.reading, "upload did not reach body reader");
  aborted.req.emit("aborted");
  assert.equal(await within(aborted.completed, "aborted upload did not settle"), true);
  aborted.req.end();
  assert.equal(aborted.res.statusCode, 400);
  assert.equal(JSON.parse(aborted.res.body).code, "INVALID_BODY");
  const denied = stalledUpload(f.composition, view.id, await token("foreign", ["/beta"], []));
  assert.equal(await within(denied.completed, "foreign upload did not settle"), true);
  denied.req.end(png);
  assert.equal(denied.res.statusCode, 404);
  assert.equal((await f.request("", { jwt: "invalid" })).status, 401);
  const invalidJson = await f.request(`/${view.id}`, { method: "PUT", body: "{", type: "application/json" });
  assert.equal(invalidJson.status, 400);
  assert.equal((await invalidJson.json()).error.code, "INVALID_JSON");
  assert.deepEqual(await (await f.request(`/${view.id}`)).json(), view);
  assert.deepEqual((await (await f.request(`/${view.id}/media`)).json()).items, []);
});

test("upload completed after composition close cannot write to the closed store", async (t) => {
  const f = await fixture(t), view = await f.create();
  const stalled = stalledUpload(f.composition, view.id, await token());
  try {
    await within(stalled.reading, "upload did not reach body reader");
    await within(f.composition.close(), "composition close waited for unreceived upload bytes");
    stalled.req.end(png);
    assert.equal(await stalled.completed, true);
    assert.equal(stalled.res.statusCode, 503);
    assert.equal(JSON.parse(stalled.res.body).code, "STORE_UNAVAILABLE");
    await assert.rejects(fs.stat(path.join(f.dataDir, "media", view.id)), { code: "ENOENT" });
  } finally {
    if (!stalled.req.writableEnded) stalled.req.end(png);
    await stalled.completed;
  }
});
test("deleting a view removes its media directory", async (t) => {
  const f = await fixture(t), view = await f.create();
  await f.request(`/${view.id}/media`, { method: "POST", type: "image/png", body: png });
  assert.equal((await f.request(`/${view.id}`, { method: "DELETE", body: { expectedRevision: view.revision } })).status, 200);
  await assert.rejects(fs.stat(path.join(f.dataDir, "media", view.id)), { code: "ENOENT" });
  assert.equal((await f.request(`/${view.id}/media`)).status, 404);
});
test("restart preserves view revisions and media bytes", async (t) => {
  const f = await fixture(t), view = await f.create();
  const m = await (await f.request(`/${view.id}/media`, { method: "POST", type: "image/png", body: png })).json();
  await f.close();
  const restarted = await fixture(t, { dataDir: f.dataDir });
  assert.deepEqual(await (await restarted.request(`/${view.id}`)).json(), view);
  assert.deepEqual(Buffer.from(await (await restarted.request(`/${view.id}/media/${m.id}`)).arrayBuffer()), png);
});
test("offline backup and restore include views and media and reject corruption", async (t) => {
  const { backupOffline, restoreOffline } = require("../topic-views/backup.cjs");
  const f = await fixture(t), view = await f.create();
  const m = await (await f.request(`/${view.id}/media`, { method: "POST", type: "image/png", body: png })).json();
  const backup = path.join(scratch, randomUUID()), destination = path.join(scratch, randomUUID());
  await assert.rejects(backupOffline({ source: f.dataDir, destination: backup }), { code: "OFFLINE_REQUIRED" });
  await assert.rejects(backupOffline({ source: f.dataDir, destination: backup, offlineConfirmed: true }), { code: "ACTIVE_STORE" });
  await f.close();
  await backupOffline({ source: f.dataDir, destination: backup, offlineConfirmed: true });
  await assert.rejects(restoreOffline({ backup, destination: f.dataDir, offlineConfirmed: true }), { code: "DESTINATION_EXISTS" });
  await restoreOffline({ backup, destination, offlineConfirmed: true });
  const cli = promisify(execFile), cliBackup = path.join(scratch, randomUUID()), cliRestore = path.join(scratch, randomUUID());
  const runCli = (...args) => cli(process.execPath, [path.join(__dirname, "../topic-views/backup-cli.cjs"), ...args], { env: {} });
  assert.equal((await runCli("backup", f.dataDir, cliBackup, "--offline-confirmed")).stdout.trim(), "BACKUP_CREATED");
  assert.equal((await runCli("restore", cliBackup, cliRestore, "--offline-confirmed")).stdout.trim(), "RESTORE_CREATED");
  const cliRestored = await fixture(t, { dataDir: cliRestore });
  assert.deepEqual(await (await cliRestored.request(`/${view.id}`)).json(), view);
  assert.deepEqual(Buffer.from(await (await cliRestored.request(`/${view.id}/media/${m.id}`)).arrayBuffer()), png);
  await assert.rejects(runCli("backup", f.dataDir, path.join(scratch, randomUUID())), (e) => e.code === 1 && e.stderr.trim() === "OFFLINE_REQUIRED");
  const restored = await fixture(t, { dataDir: destination });
  assert.deepEqual(await (await restored.request(`/${view.id}`)).json(), view);
  assert.deepEqual(Buffer.from(await (await restored.request(`/${view.id}/media/${m.id}`)).arrayBuffer()), png);
  await fs.writeFile(path.join(backup, "media", view.id, m.id), Buffer.from("corrupt"));
  await assert.rejects(restoreOffline({ backup, destination: path.join(scratch, randomUUID()), offlineConfirmed: true }));
});
test("CORS permits only exact origins and restricted preflights", async (t) => {
  const f = await fixture(t), view = await f.create();
  for (const suffix of ["", `/${view.id}/media`]) {
    const allowed = await f.request(suffix, { headers: { Origin: origin } });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get("access-control-allow-origin"), origin);
    assert.equal(allowed.headers.get("access-control-allow-credentials"), null);
    for (const value of [origin + ".evil", origin + "/", "null"])
      assert.equal((await f.request(suffix, { headers: { Origin: value } })).status, 403);
    for (const header of ["Authorization, Content-Type", "X-Other"])
      assert.equal((await f.request(suffix, { method: "OPTIONS", jwt: null, headers: { Origin: origin,
        "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": header } })).status,
        header === "X-Other" ? 403 : 204);
  }
});
test("multipart requests bypass the existing upload parser entirely", async (t) => {
  const f = await fixture(t), view = await f.create();
  assert.equal((await f.request(`/${view.id}/media`, { method: "POST", type: "multipart/form-data; boundary=test",
    body: "--test\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.png\"\r\n\r\nbytes\r\n--test--" })).status, 415);
  assert.equal(f.parserCalls(), 0);
  assert.equal((await fetch(f.url + "/existing")).status, 200);
  assert.equal(f.parserCalls(), 1);
});
test("JWT validates signature, issuer, expiry and audience or azp independently", async (t) => {
  const f = await fixture(t);
  for (const jwt of [null, "bad"]) {
    assert.equal((await f.request("", { jwt })).status, 401);
  }
  for (const payload of [{ iss: "https://wrong.example" }, { exp: 1 }, { aud: "wrong" }]) {
    const jwt = await new jose.SignJWT({ sub: "alice", iss: issuer, aud: "client-config", exp: Math.floor(Date.now() / 1000) + 60,
      realm_access: { roles: ["alpha.unit-resources-creator"] }, groups: [], ...payload })
      .setProtectedHeader({ alg: "RS256", kid: "local" }).sign(privateKey);
    assert.equal((await f.request("", { jwt })).status, 401);
  }
  const good = await token();
  const parts = good.split(".");
  parts[2] = (parts[2][0] === "a" ? "b" : "a") + parts[2].slice(1);
  assert.equal((await f.request("", { jwt: parts.join(".") })).status, 401);
  const azp = await fixture(t, { env: { TOPIC_VIEWS_JWT_AUDIENCE: "", TOPIC_VIEWS_JWT_AZP: "editor" } });
  assert.equal((await azp.request()).status, 200);
  assert.equal((await azp.request("", { jwt: await token("alice", [], [], { azp: "wrong" }) })).status, 401);
});
test("auth dependency failure is 503 and does not disclose internals", async (t) => {
  const f = await fixture(t);
  jwksUnavailable = true;
  try {
    const response = await f.request();
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: { code: "AUTH_UNAVAILABLE" } });
  } finally { jwksUnavailable = false; }
});
test("enabled configuration fails fast on missing or invalid settings", async () => {
  const { createComposition } = require("../topic-views/composition.cjs");
  for (const env of [{}, { ...environment(path.join(scratch, randomUUID())), TOPIC_VIEWS_JWT_ISSUER: "" },
    { ...environment(path.join(scratch, randomUUID())), TOPIC_VIEWS_JWT_AUDIENCE: "" },
    { ...environment(path.join(scratch, randomUUID())), TOPIC_MEDIA_MAX_BYTES: "0" },
    { ...environment(path.join(scratch, randomUUID())), TOPIC_VIEWS_CORS_ORIGINS: origin + "/path" }])
    await assert.rejects(createComposition(env));
});

// Load only the media module with a filesystem fault double; real fixture data stays isolated.
async function faultMedia(root, overrides) {
  const source = await fs.readFile(path.join(__dirname, "../topic-views/media.cjs"), "utf8");
  const module = { exports: {} };
  vm.compileFunction(source, ["require", "module"], { filename: "fault-media.cjs" })((name) => {
    if (name === "node:fs/promises") return { ...fs, ...overrides };
    if (name === "./contract.cjs") return require("../topic-views/contract.cjs");
    return require(name);
  }, module);
  return new module.exports.MediaStore(root);
}
function ioFailure() { return Object.assign(Error("injected storage failure"), { code: "ENOSPC" }); }

test("failed second upload write leaves list and restart usable", async (t) => {
  const f = await fixture(t), view = await f.create();
  const root = path.join(f.dataDir, "media");
  let opens = 0;
  const media = await faultMedia(root, { open: async (...args) => {
    if (++opens === 2) throw ioFailure();
    return fs.open(...args);
  } });
  await assert.rejects(media.upload(view.id, "image/png", png), { code: "ENOSPC" });
  assert.deepEqual(await media.list(view.id), []);
  await f.close();
  const restarted = await fixture(t, { dataDir: f.dataDir });
  assert.deepEqual(await (await restarted.request("/" + view.id + "/media")).json(), { items: [] });
});

test("interrupted delete resumes on list and restart", async (t) => {
  const f = await fixture(t), view = await f.create();
  const metadata = await (await f.request("/" + view.id + "/media", { method: "POST", body: png, type: "image/png" })).json();
  const media = await faultMedia(path.join(f.dataDir, "media"), { unlink: async (file) => {
    if (path.basename(file) === metadata.id) throw ioFailure();
    return fs.unlink(file);
  } });
  await assert.rejects(media.remove(view.id, metadata.id), { code: "ENOSPC" });
  await f.close();
  const restarted = await fixture(t, { dataDir: f.dataDir });
  assert.deepEqual(await (await restarted.request("/" + view.id + "/media")).json(), { items: [] });
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  test("enabled entry drains requests and confirms store close for " + signal, async (t) => {
    let releaseRequest, releaseClose, entered = false, closeCalls = 0;
    const requestGate = new Promise((r) => { releaseRequest = r; });
    const closeGate = new Promise((r) => { releaseClose = r; });
    const active = { handler: async (_req, res) => {
      entered = true; await requestGate; res.end("drained"); return true;
    }, close: async () => { closeCalls++; await closeGate; } };
    const f = await entryApp(t, { TOPIC_VIEWS_ENABLED: "true" }, async () => active);
    try {
      const response = fetch(f.url + base, { headers: { Connection: "close" } });
      for (let i = 0; i < 50 && !entered; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(entered, true);
      assert.equal(f.state.listenerCount(signal), 1);
      f.state.emit(signal); f.state.emit(signal);
      assert.equal(f.server().listening, false);
      assert.equal(closeCalls, 0);
      releaseRequest();
      assert.equal(await (await response).text(), "drained");
      for (let i = 0; i < 50 && !closeCalls; i++) await new Promise((r) => setTimeout(r, 10));
      assert.equal(closeCalls, 1);
      assert.equal(f.state.exitCode, undefined);
      releaseClose();
      await f.state.listeners(signal)[0]();
      assert.deepEqual(f.logs, ["Topic views shutdown complete"]);
    } finally { releaseRequest(); releaseClose(); }
  });
}

for (const stage of ["bytes-staged", "metadata-staged", "bytes-published", "metadata-published"]) {
  test("startup recovers interrupted upload after " + stage + " and preserves valid media", async (t) => {
    const f = await fixture(t), view = await f.create();
    const suffix = "/" + view.id + "/media";
    const original = await (await f.request(suffix, { method: "POST", body: png, type: "image/png" })).json();
    let crashed = false, opens = 0, renames = 0;
    const crash = () => { crashed = true; throw ioFailure(); };
    const media = await faultMedia(path.join(f.dataDir, "media"), {
      open: async (...args) => {
        if (++opens === 2 && stage === "bytes-staged") crash();
        return fs.open(...args);
      },
      rename: async (...args) => {
        renames++;
        if ((renames === 1 && stage === "metadata-staged") || (renames === 2 && stage === "bytes-published")) crash();
        return fs.rename(...args);
      },
      rmdir: async (...args) => { if (stage === "metadata-published") crash(); return fs.rmdir(...args); },
      readdir: async (...args) => { if (crashed) throw ioFailure(); return fs.readdir(...args); },
    });
    await assert.rejects(media.upload(view.id, "image/png", png), { code: "ENOSPC" });
    assert.equal(crashed, true);
    assert.ok((await fs.readdir(path.join(f.dataDir, "media", view.id))).some((n) => n.startsWith(".upload-")));
    await f.close();
    const restarted = await fixture(t, { dataDir: f.dataDir });
    const listed = await (await restarted.request(suffix)).json();
    assert.equal(listed.items.length, stage === "metadata-published" ? 2 : 1);
    assert.ok(listed.items.some((m) => m.id === original.id));
    for (const item of listed.items)
      assert.deepEqual(Buffer.from(await (await restarted.request(suffix + "/" + item.id)).arrayBuffer()), png);
    assert.equal((await fs.readdir(path.join(f.dataDir, "media", view.id))).some((n) => n.startsWith(".")), false);
  });
}

for (const stage of ["metadata-rename", "bytes-removed"]) {
  test("startup resumes interrupted delete after " + stage + " without losing other media", async (t) => {
    const f = await fixture(t), view = await f.create(), suffix = "/" + view.id + "/media";
    const original = await (await f.request(suffix, { method: "POST", body: png, type: "image/png" })).json();
    const removed = await (await f.request(suffix, { method: "POST", body: png, type: "image/png" })).json();
    const media = await faultMedia(path.join(f.dataDir, "media"), {
      rename: async (...args) => { await fs.rename(...args); if (stage === "metadata-rename") throw ioFailure(); },
      unlink: async (file) => { await fs.unlink(file); if (stage === "bytes-removed" && path.basename(file) === removed.id) throw ioFailure(); },
    });
    await assert.rejects(media.remove(view.id, removed.id), { code: "ENOSPC" });
    await f.close();
    const restarted = await fixture(t, { dataDir: f.dataDir });
    assert.deepEqual(await (await restarted.request(suffix)).json(), { items: [original] });
    assert.equal((await restarted.request(suffix + "/" + removed.id)).status, 404);
    assert.deepEqual(Buffer.from(await (await restarted.request(suffix + "/" + original.id)).arrayBuffer()), png);
  });
}

async function sourceSnapshot(root) {
  const snapshot = [];
  async function walk(dir, relative = "") {
    for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        snapshot.push([name, "directory"]);
        await walk(path.join(dir, entry.name), name);
      } else snapshot.push([name, (await fs.readFile(path.join(dir, entry.name))).toString("hex")]);
    }
  }
  await walk(root);
  return snapshot;
}
for (const operation of ["upload", "delete"]) {
  test("offline backup rejects pending " + operation + " without changing its source", async (t) => {
    const { backupOffline, restoreOffline } = require("../topic-views/backup.cjs");
    const f = await fixture(t), view = await f.create(), root = path.join(f.dataDir, "media");
    const suffix = "/" + view.id + "/media";
    const original = await (await f.request(suffix, { method: "POST", body: png, type: "image/png" })).json();
    let crashed = false;
    const media = await faultMedia(root, operation === "upload" ? {
      rmdir: async () => { crashed = true; throw ioFailure(); },
      readdir: async (...args) => { if (crashed) throw ioFailure(); return fs.readdir(...args); },
    } : { rename: async (...args) => { await fs.rename(...args); throw ioFailure(); } });
    await assert.rejects(operation === "upload" ? media.upload(view.id, "image/png", png) : media.remove(view.id, original.id), { code: "ENOSPC" });
    await f.close();
    const backup = path.join(scratch, randomUUID()), restoredDir = path.join(scratch, randomUUID());
    const before = await sourceSnapshot(f.dataDir);
    await assert.rejects(backupOffline({ source: f.dataDir, destination: backup, offlineConfirmed: true }), { code: "BACKUP_IO" });
    assert.deepEqual(await sourceSnapshot(f.dataDir), before);
    await assert.rejects(fs.stat(backup), { code: "ENOENT" });
    // Recovery is an intentional service action, never part of source inspection.
    const recovered = await fixture(t, { dataDir: f.dataDir });
    const expected = await (await recovered.request(suffix)).json();
    assert.equal(expected.items.length, operation === "upload" ? 2 : 0);
    if (operation === "upload") assert.ok(expected.items.some((m) => m.id === original.id));
    await recovered.close();
    const clean = await sourceSnapshot(f.dataDir);
    await backupOffline({ source: f.dataDir, destination: backup, offlineConfirmed: true });
    assert.deepEqual(await sourceSnapshot(f.dataDir), clean);
    await restoreOffline({ backup, destination: restoredDir, offlineConfirmed: true });
    const restored = await fixture(t, { dataDir: restoredDir });
    assert.deepEqual(await (await restored.request(suffix)).json(), expected);
    for (const m of expected.items)
      assert.deepEqual(Buffer.from(await (await restored.request(suffix + "/" + m.id)).arrayBuffer()), png);
  });
}

test("entry SIGTERM confirms real store closure before offline backup", async (t) => {
  const dataDir = path.join(scratch, randomUUID());
  const f = await entryApp(t, environment(dataDir), require("../topic-views/composition.cjs").createComposition);
  const headers = { Authorization: "Bearer " + await token(), "Content-Type": "application/json" };
  const response = await fetch(f.url + base, { method: "POST", headers, body: JSON.stringify({ content: content() }) });
  assert.equal(response.status, 201);
  const view = await response.json();
  const uploaded = await fetch(f.url + base + "/" + view.id + "/media", {
    method: "POST", headers: { ...headers, "Content-Type": "image/png" }, body: png });
  assert.equal(uploaded.status, 201);
  await uploaded.json();
  await f.state.listeners("SIGTERM")[0]();
  assert.equal(f.server().listening, false);
  assert.deepEqual(f.logs, ["Topic views shutdown complete"]);
  const { backupOffline } = require("../topic-views/backup.cjs");
  const manifest = await backupOffline({ source: dataDir, destination: path.join(scratch, randomUUID()), offlineConfirmed: true });
  assert.equal(manifest.files.length, 4);
  assert.ok(manifest.files.some((entry) => entry.file === "organization-designs.db"));
});

test("failed shutdown has a failing exit status and never confirms success", async () => {
  const { installShutdown } = require("../topic-views/shutdown.cjs");
  const runtime = new EventEmitter(), logs = [];
  let closes = 0;
  const shutdown = installShutdown({ process: runtime, server: { close: (done) => done() },
    service: { close: async () => { closes++; throw ioFailure(); } },
    logger: { log: (s) => logs.push(s), error: (s) => logs.push(s) } });
  await Promise.all([shutdown(), shutdown()]);
  assert.equal(closes, 1);
  assert.equal(runtime.exitCode, 1);
  assert.deepEqual(logs, ["Topic views shutdown failed"]);
});

test("publication changes state only through a revision-bound explicit action", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f);
  assert.equal((await f.request(`/published/${draft.id}`, { jwt: null })).status, 404);
  const response = await publish(f, draft);
  assert.equal(response.status, 200);
  const saved = await response.json();
  assert.equal(saved.id, draft.id);
  assert.notEqual(saved.revision, draft.revision);
  assert.equal(saved.content.published, false);
  assert.equal(saved.publication.snapshot.content.published, true);
  assert.equal(saved.content.isPublic, false);
  assert.equal((await f.request(`/published/${draft.id}`, { jwt: null })).status, 404);
  assert.deepEqual(await (await f.request(`/published/${draft.id}`)).json(),
    { id: saved.id, ...saved.publication.snapshot });
  assert.deepEqual(await (await f.request(`/${draft.id}`)).json(), saved);
});

for (const field of ["topicField", "question", "teaser", "leadIndicator", "spatialLevel", "keyStatement", "owner"]) {
  test("publication rejects missing required " + field + " without changing the draft", async (t) => {
    const f = await fixture(t), draft = await publicationDraft(f,
      field === "leadIndicator" ? { leadIndicator: "", leadIndicatorId: "" } : { [field]: " " });
    const response = await publish(f, draft, { isPublic: true });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: { code: "PUBLICATION_INVALID", fields: [field] } });
    assert.deepEqual(await (await f.request(`/${draft.id}`)).json(), draft);
  });
}
for (const extra of [{ ownerMail: "ungueltig" }]) {
  test("publication rejects invalid optional contact/calendar field " + JSON.stringify(extra), async (t) => {
    const f = await fixture(t), draft = await publicationDraft(f, extra);
    const response = await publish(f, draft);
    assert.equal(response.status, 400);
    assert.deepEqual((await response.json()).error.fields, Object.keys(extra));
    assert.deepEqual(await (await f.request(`/${draft.id}`)).json(), draft);
  });
}

for (const [name, media, field] of [
  ["text alternative", { caption: "Bild", altText: " " }, "media.altText"],
  ["caption", { caption: " ", altText: "Beschreibung" }, "media.caption"],
  ["unsafe source", { source: "javascript:alert(1)", caption: "Bild", altText: "Beschreibung" }, "media.source"],
  ["missing video captions", { kind: "video", source: "/film.webm", caption: "Film", altText: "Beschreibung" }, "media.captionsFile"],
  ["unsafe video captions", { kind: "video", source: "/film.webm", captionsFile: "file:///captions.vtt", caption: "Film", altText: "Beschreibung" }, "media.captionsFile"],
  ["missing central bytes", { kind: "central", mediaId: "11111111-1111-4111-8111-111111111111", contentType: "image/png", caption: "Bild", altText: "Beschreibung" }, "media.mediaId"],
]) {
  test("publication rejects " + name, async (t) => {
    const f = await fixture(t), draft = await publicationDraft(f, { media });
    const response = await publish(f, draft);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: { code: "PUBLICATION_INVALID", fields: [field] } });
    assert.deepEqual(await (await f.request(`/${draft.id}`)).json(), draft);
  });
}

test("publication rejects an unknown statement placeholder", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f, { keyStatement: "Befund {unbekannt}" });
  const response = await publish(f, draft);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: { code: "PUBLICATION_INVALID", fields: ["keyStatement"] } });
});

test("publication validates the action body and preserves stored state", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f);
  for (const body of [ {}, { expectedRevision: draft.revision }, { expectedRevision: draft.revision, published: "true" },
    { expectedRevision: draft.revision, published: true, isPublic: "true" },
    { expectedRevision: draft.revision, published: false, isPublic: true },
    { expectedRevision: draft.revision, published: true, ownerId: "other" } ]) {
    assert.equal((await f.request(`/${draft.id}/publication`, { method: "POST", body })).status, 400);
    assert.deepEqual(await (await f.request(`/${draft.id}`)).json(), draft);
  }
});

test("publication reject stale and concurrent actions without replacing draft inputs", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f);
  const updated = await (await f.request(`/${draft.id}`, { method: "PUT", body: {
    expectedRevision: draft.revision, content: { ...draft.content, question: "Neuer Entwurf" } } })).json();
  assert.equal((await publish(f, draft, { isPublic: true })).status, 409);
  assert.deepEqual(await (await f.request(`/${draft.id}`)).json(), updated);
  const results = await Promise.all([publish(f, updated, { isPublic: true }), publish(f, updated, { isPublic: true })]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const saved = await results.find((r) => r.status === 200).json();
  assert.deepEqual(await (await f.request(`/${draft.id}`)).json(), saved);
  assert.equal((await f.request(`/${draft.id}/publication`, { method: "POST", body: {
    version: 2, expectedRevision: updated.revision, published: false } })).status, 409);
  assert.equal((await f.request(`/published/${draft.id}`, { jwt: null })).status, 200);
});

test("publication only exposes authorized reader envelopes and never CRUD rights", async (t) => {
  const f = await fixture(t), publicDraft = await publicationDraft(f), orgDraft = await publicationDraft(f), hidden = await publicationDraft(f);
  assert.equal((await publish(f, publicDraft, { isPublic: true })).status, 200);
  assert.equal((await publish(f, orgDraft)).status, 200);
  const foreign = await token("foreign", ["/beta"], ["beta.client-resources-creator"]);
  for (const jwt of [null, foreign]) {
    const listed = await (await f.request("/published", { jwt })).json();
    assert.deepEqual(listed.map((v) => v.id), [publicDraft.id]);
    assert.deepEqual(Object.keys(listed[0]).sort(), ["content", "id", "revision"]);
    assert.equal((await f.request(`/published/${publicDraft.id}`, { jwt })).status, 200);
    for (const id of [orgDraft.id, hidden.id, randomUUID()])
      assert.deepEqual(await (await f.request(`/published/${id}`, { jwt })).json(), { error: { code: "NOT_FOUND" } });
    assert.equal((await f.request(`/${publicDraft.id}`, { jwt })).status, jwt ? 404 : 401);
    for (const method of ["PUT", "DELETE"])
      assert.equal((await f.request(`/${publicDraft.id}`, { jwt, method, body: { expectedRevision: publicDraft.revision,
        ...(method === "PUT" ? { content: publicDraft.content } : {}) } })).status, jwt ? 404 : 401);
    assert.equal((await publish(f, publicDraft, {}, { jwt })).status, jwt ? 404 : 401);
  }
  for (const jwt of [await token("member", ["/alpha"], []), await token("manager", [], ["alpha.client-resources-creator"]),
    await token("admin", [], ["kommonitor-creator"])]) {
    const listed = await (await f.request("/published", { jwt })).json();
    assert.deepEqual(listed.map((v) => v.id).sort(), [publicDraft.id, orgDraft.id].sort());
  }
});

test("publication reader authentication failures never become anonymous sessions", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f);
  assert.equal((await publish(f, draft, { isPublic: true })).status, 200);
  const invalidTokens = ["invalid"];
  for (const overrides of [{ exp: 1 }, { aud: "wrong" }]) invalidTokens.push(await new jose.SignJWT({
    sub: "reader", iss: issuer, aud: "client-config", exp: Math.floor(Date.now() / 1000) + 60, ...overrides,
  }).setProtectedHeader({ alg: "RS256", kid: "local" }).sign(privateKey));
  for (const jwt of invalidTokens)
    for (const suffix of ["/published", `/published/${draft.id}`]) {
      const response = await f.request(suffix, { jwt });
      assert.equal(response.status, 401);
      assert.equal(response.headers.get("www-authenticate"), "Bearer");
    }
  assert.equal((await f.request("/published", { jwt: null, headers: { Authorization: "Basic invalid" } })).status, 401);
  const other = await fixture(t);
  jwksUnavailable = true;
  try { assert.equal((await other.request("/published")).status, 503); }
  finally { jwksUnavailable = false; }
});

test("publication ordinary save retains the released snapshot and republishing keeps the stable link", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f);
  const response = await publish(f, draft, { isPublic: true });
  assert.equal(response.status, 200);
  const published = await response.json();
  const badPut = await f.request(`/${draft.id}`, { method: "PUT", body: { expectedRevision: published.revision, content: published.publication.snapshot.content } });
  assert.equal(badPut.status, 400);
  assert.deepEqual(await badPut.json(), { error: { code: "DRAFT_REQUIRED" } });
  const saved = await (await f.request(`/${draft.id}`, { method: "PUT", body: { expectedRevision: published.revision,
    content: { ...published.content, published: false, isPublic: false, question: "Umbenannt" } } })).json();
  assert.equal(saved.id, published.id);
  assert.equal(saved.content.published, false);
  assert.deepEqual(await (await f.request(`/published/${draft.id}`, { jwt: null })).json(), { id: published.id, ...published.publication.snapshot });
  assert.equal((await (await f.request("/published", { jwt: null })).json()).length, 1);
  const republished = await publish(f, saved, { isPublic: true });
  assert.equal(republished.status, 200);
  const latest = await republished.json();
  const secondReader = await fetch(f.url + base + `/published/${draft.id}`);
  assert.equal(secondReader.status, 200);
  assert.equal((await secondReader.json()).content.question, "Umbenannt");
  const withdrawn = await f.request(`/${draft.id}/publication`, { method: "POST", body: { version: 2, expectedRevision: latest.revision, published: false } });
  assert.equal(withdrawn.status, 200);
  const final = await withdrawn.json();
  assert.equal(final.content.published, false);
  assert.equal(final.content.isPublic, false);
  assert.notEqual(final.revision, latest.revision);
  assert.equal((await f.request(`/published/${draft.id}`, { jwt: null })).status, 404);
});

test("publication only serves referenced permitted media and blocks published reference deletion", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f);
  const upload = async () => (await f.request(`/${draft.id}/media`, { method: "POST", body: png, type: "image/png" })).json();
  const used = await upload(), unused = await upload();
  const saved = await (await f.request(`/${draft.id}`, { method: "PUT", body: { expectedRevision: draft.revision,
    content: { ...draft.content, media: { kind: "central", mediaId: used.id, contentType: used.contentType, caption: "Bild", altText: "Beschreibung" } } } })).json();
  assert.equal((await publish(f, saved, { isPublic: true })).status, 200);
  const bytes = await f.request(`/published/${draft.id}/media/${used.id}`, { jwt: null });
  assert.equal(bytes.status, 200);
  assert.equal(bytes.headers.get("content-type"), "image/png");
  assert.equal(bytes.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), png);
  for (const id of [unused.id, randomUUID()])
    assert.equal((await f.request(`/published/${draft.id}/media/${id}`, { jwt: null })).status, 404);
  assert.equal((await f.request(`/${draft.id}/media/${used.id}`, { method: "DELETE" })).status, 409);
  assert.equal((await f.request(`/${draft.id}/media/${unused.id}`, { method: "DELETE" })).status, 204);
  const current = await (await f.request(`/${draft.id}`)).json();
  const removed = { ...current.content, published: false, isPublic: false };
  delete removed.media;
  const savedDraft = await (await f.request(`/${draft.id}`, { method: "PUT", body: { expectedRevision: current.revision, content: removed } })).json();
  assert.equal((await f.request(`/published/${draft.id}/media/${used.id}`, { jwt: null })).status, 200);
  assert.equal((await f.request(`/${draft.id}/media/${used.id}`)).status, 200);
  assert.equal((await f.request(`/${draft.id}/media/${used.id}`, { method: "DELETE" })).status, 409);
  assert.equal((await f.request(`/${draft.id}/publication`, { method: "POST", body: { version: 2, expectedRevision: savedDraft.revision, published: false } })).status, 200);
  assert.equal((await f.request(`/${draft.id}/media/${used.id}`, { method: "DELETE" })).status, 204);
});

test("publication organization media and mutations keep the existing write boundary", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f);
  const image = await (await f.request(`/${draft.id}/media`, { method: "POST", body: png, type: "image/png" })).json();
  const saved = await (await f.request(`/${draft.id}`, { method: "PUT", body: { expectedRevision: draft.revision,
    content: { ...draft.content, media: { kind: "central", mediaId: image.id, contentType: image.contentType, caption: "Bild", altText: "Beschreibung" } } } })).json();
  assert.equal((await publish(f, saved)).status, 200);
  for (const jwt of [null, await token("foreign", ["/beta"], [])]) {
    assert.equal((await f.request(`/published/${draft.id}/media/${image.id}`, { jwt })).status, 404);
    assert.equal((await f.request(`/${draft.id}/media`, { jwt, method: "POST", body: png, type: "image/png" })).status, jwt ? 404 : 401);
    assert.equal((await f.request(`/${draft.id}/media/${image.id}`, { jwt, method: "DELETE" })).status, jwt ? 404 : 401);
  }
  assert.equal((await f.request(`/published/${draft.id}/media/${image.id}`, { jwt: await token("member", ["/alpha"], []) })).status, 200);
});

test("publication rejects a media content type that differs from stored bytes", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f);
  const image = await (await f.request(`/${draft.id}/media`, { method: "POST", body: png, type: "image/png" })).json();
  const saved = await (await f.request(`/${draft.id}`, { method: "PUT", body: { expectedRevision: draft.revision,
    content: { ...draft.content, media: { kind: "central", mediaId: image.id, contentType: "image/jpeg", caption: "Bild", altText: "Beschreibung" } } } })).json();
  const response = await publish(f, saved);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: { code: "PUBLICATION_INVALID", fields: ["media.contentType"] } });
});

test("publication serializes media deletion against concurrent publication", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f);
  const image = await (await f.request(`/${draft.id}/media`, { method: "POST", body: png, type: "image/png" })).json();
  const saved = await (await f.request(`/${draft.id}`, { method: "PUT", body: { expectedRevision: draft.revision,
    content: { ...draft.content, media: { kind: "central", mediaId: image.id, contentType: image.contentType, caption: "Bild", altText: "Beschreibung" } } } })).json();
  const results = await Promise.all([publish(f, saved, { isPublic: true }), f.request(`/${draft.id}/media/${image.id}`, { method: "DELETE" })]);
  assert.ok([[200, 409], [400, 204]].some((expected) => expected.every((status, i) => results[i].status === status)));
  const read = await f.request(`/published/${draft.id}`, { jwt: null });
  if (read.status === 200) assert.equal((await f.request(`/published/${draft.id}/media/${image.id}`, { jwt: null })).status, 200);
  else assert.equal(read.status, 404);
});

test("publication reader routes enforce GET-only CORS and strict path boundaries", async (t) => {
  const f = await fixture(t);
  const response = await f.request("/published", { method: "OPTIONS", jwt: null, headers: { Origin: origin, "Access-Control-Request-Method": "GET" } });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-methods"), "GET");
  assert.equal((await f.request("/published", { method: "OPTIONS", jwt: null, headers: { Origin: origin, "Access-Control-Request-Method": "POST" } })).status, 403);
  assert.equal((await f.request("/published", { method: "POST", jwt: null })).status, 405);
  const draft = await publicationDraft(f);
  assert.equal((await f.request(`/${draft.id}/publication`, { method: "OPTIONS", jwt: null,
    headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type" } })).status, 204);
  for (const suffix of ["/published/", `/published/${draft.id}/media`, `/published/${draft.id}/publication`, `/published/${draft.id}/media/${randomUUID()}/extra`])
    assert.equal((await f.request(suffix, { jwt: null })).status, 404);
});

test("publication persists published revisions and media through isolated restart and backup restore", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f);
  const image = await (await f.request(`/${draft.id}/media`, { method: "POST", body: png, type: "image/png" })).json();
  const saved = await (await f.request(`/${draft.id}`, { method: "PUT", body: { expectedRevision: draft.revision,
    content: { ...draft.content, media: { kind: "central", mediaId: image.id, contentType: image.contentType, caption: "Bild", altText: "Beschreibung" } } } })).json();
  const response = await publish(f, saved, { isPublic: true });
  assert.equal(response.status, 200);
  const published = await response.json();
  await f.close();
  const { backupOffline, restoreOffline } = require("../topic-views/backup.cjs");
  const backup = path.join(scratch, randomUUID()), restored = path.join(scratch, randomUUID());
  await backupOffline({ source: f.dataDir, destination: backup, offlineConfirmed: true });
  await restoreOffline({ backup, destination: restored, offlineConfirmed: true });
  for (const dataDir of [f.dataDir, restored]) {
    const next = await fixture(t, { dataDir });
    assert.deepEqual(await (await next.request(`/${draft.id}`)).json(), published);
    assert.deepEqual(await (await next.request(`/published/${draft.id}`, { jwt: null })).json(),
      { id: published.id, ...published.publication.snapshot });
    assert.deepEqual(Buffer.from(await (await next.request(`/published/${draft.id}/media/${image.id}`, { jwt: null })).arrayBuffer()), png);
    await next.close();
  }
});

for (const source of [
  { kind: "regional-reference", indicatorId: "indicator-1", field: "regionalSum", label: "Gesamtstadt" },
  { kind: "regional-reference", indicatorId: "indicator-1", field: "regionalAverage", label: "Gesamtstadt" },
  { kind: "area", indicatorId: "indicator-1", spatialLevelId: "level-1", areaId: "area-1", label: "Gewähltes Gebiet" },
]) {
  test("publication source contract retains valid " + source.kind + " " + (source.field || "area"), async (t) => {
    const f = await fixture(t), draft = await publicationDraft(f, { timeSeriesSource: source });
    assert.deepEqual(draft.content.timeSeriesSource, source);
    assert.equal((await publish(f, draft, { isPublic: true })).status, 200);
    assert.deepEqual((await (await f.request(`/published/${draft.id}`, { jwt: null })).json()).content.timeSeriesSource, source);
  });
}
for (const [name, source] of [
  ["unknown kind", { kind: "guessed", indicatorId: "indicator-1", label: "Stadt" }],
  ["foreign indicator", { kind: "regional-reference", indicatorId: "other", field: "regionalSum", label: "Stadt" }],
  ["missing label", { kind: "regional-reference", indicatorId: "indicator-1", field: "regionalSum" }],
  ["unassignable values", { kind: "regional-reference", indicatorId: "indicator-1", field: "spatiallyUnassignable", label: "Stadt" }],
  ["missing area", { kind: "area", indicatorId: "indicator-1", spatialLevelId: "level-1", label: "Gebiet" }],
  ["unknown field", { kind: "regional-reference", indicatorId: "indicator-1", field: "regionalSum", label: "Stadt", guessed: true }],
]) {
  test("publication source contract rejects " + name, async (t) => {
    const f = await fixture(t);
    const response = await f.request("", { method: "POST", body: { content: { ...completeContent(), timeSeriesSource: source } } });
    assert.equal(response.status, 400);
  });
}

test("publication nested frontend media requires existing bytes", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f, { media: { kind: "image", caption: "Bild", altText: "Beschreibung",
    media: { kind: "central", mediaId: randomUUID(), contentType: "image/png" } } });
  const response = await publish(f, draft, { isPublic: true });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: { code: "PUBLICATION_INVALID", fields: ["media.media.mediaId"] } });
  assert.deepEqual(await (await f.request(`/${draft.id}`)).json(), draft);
});

test("publication nested frontend media rejects a mismatched stored content type", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f);
  const image = await (await f.request(`/${draft.id}/media`, { method: "POST", body: png, type: "image/png" })).json();
  const saved = await (await f.request(`/${draft.id}`, { method: "PUT", body: { expectedRevision: draft.revision,
    content: { ...draft.content, media: { caption: "Bild", altText: "Beschreibung",
      media: { kind: "central", mediaId: image.id, contentType: "image/jpeg" } } } } })).json();
  const response = await publish(f, saved);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: { code: "PUBLICATION_INVALID", fields: ["media.media.contentType"] } });
});

test("publication nested frontend media is readable and protected until explicit withdrawal", async (t) => {
  const f = await fixture(t), draft = await publicationDraft(f);
  const image = await (await f.request(`/${draft.id}/media`, { method: "POST", body: png, type: "image/png" })).json();
  const block = { kind: "image", caption: "Bild", altText: "Beschreibung",
    media: { kind: "central", mediaId: image.id, contentType: image.contentType } };
  const saved = await (await f.request(`/${draft.id}`, { method: "PUT", body: { expectedRevision: draft.revision,
    content: { ...draft.content, media: block } } })).json();
  const response = await publish(f, saved, { isPublic: true });
  assert.equal(response.status, 200);
  const published = await response.json();
  assert.deepEqual((await (await f.request(`/published/${draft.id}`, { jwt: null })).json()).content.media, block);
  assert.deepEqual(Buffer.from(await (await f.request(`/published/${draft.id}/media/${image.id}`, { jwt: null })).arrayBuffer()), png);
  assert.equal((await f.request(`/${draft.id}/media/${image.id}`, { method: "DELETE" })).status, 409);
  assert.equal((await f.request(`/${draft.id}/publication`, { method: "POST", body: { version: 2, expectedRevision: published.revision, published: false } })).status, 200);
  assert.equal((await f.request(`/published/${draft.id}/media/${image.id}`, { jwt: null })).status, 404);
  assert.equal((await f.request(`/${draft.id}/media/${image.id}`, { method: "DELETE" })).status, 204);
});

test("publication v2 creates and releases current input atomically, saves desired visibility and preserves both versions through backup", async (t) => {
  const f = await fixture(t);
  const created = await f.request("", { method: "POST", body: { version: 2, content: completeContent(), published: true, isPublic: true } });
  assert.equal(created.status, 201);
  const live = await created.json();
  assert.equal(live.content.published, false);
  const image = await (await f.request(`/${live.id}/media`, { method: "POST", body: png, type: "image/png" })).json();
  const release = await (await publish(f, live, { content: { ...live.content, media: { kind: "image", caption: "Bild", altText: "Alt", media: { kind: "central", mediaId: image.id, contentType: image.contentType } } }, isPublic: true })).json();
  const reader = await (await f.request(`/published/${live.id}`, { jwt: null })).json();
  const draft = await (await f.request(`/${live.id}`, { method: "PUT", body: { version: 2, expectedRevision: release.revision, content: { ...release.content, question: "Unfertig", media: undefined, teaser: "" }, isPublic: false } })).json();
  assert.equal(draft.publication.desiredPublic, false);
  assert.deepEqual(await (await f.request(`/published/${live.id}`, { jwt: null })).json(), reader);
  await f.close();
  const { backupOffline, restoreOffline } = require("../topic-views/backup.cjs");
  const backup = path.join(scratch, randomUUID()), destination = path.join(scratch, randomUUID());
  const manifest = await backupOffline({ source: f.dataDir, destination: backup, offlineConfirmed: true });
  assert.equal(manifest.version, 2);
  await restoreOffline({ backup, destination, offlineConfirmed: true });
  const restored = await fixture(t, { dataDir: destination });
  assert.deepEqual(await (await restored.request(`/${live.id}`)).json(), draft);
  assert.deepEqual(await (await restored.request(`/published/${live.id}`, { jwt: null })).json(), reader);
  assert.deepEqual(Buffer.from(await (await restored.request(`/published/${live.id}/media/${image.id}`, { jwt: null })).arrayBuffer()), png);
  assert.equal((await restored.request(`/${live.id}/media/${image.id}`, { method: "DELETE" })).status, 409);
  assert.equal((await publish(restored, draft, { isPublic: false })).status, 400);
});

test("publication v2 stored codec rejects unknown publication format instead of dropping snapshot", async (t) => {
  const f = await fixture(t);
  const live = await (await f.request("", { method: "POST", body: { version: 2, content: completeContent(), published: true, isPublic: true } })).json();
  await f.close();
  const filename = path.join(f.dataDir, "views.db");
  const doc = JSON.parse((await fs.readFile(filename, "utf8")).trim());
  const publication = JSON.parse(doc.publicationJson);
  publication.version = 3;
  doc.publicationJson = JSON.stringify(publication);
  await fs.writeFile(filename, JSON.stringify(doc) + "\n");
  const { TrialStore } = require("../topic-views/persistence/store.cjs");
  const store = new TrialStore(filename);
  await assert.rejects(store.get(live.id));
  await store.close().catch(() => {});
});

for (const [name, reference, kind] of [
  ["foreign kind", { kind: "external", mediaId: "11111111-1111-4111-8111-111111111111", contentType: "image/png" }, "image"],
  ["malformed identifier", { kind: "central", mediaId: "../foreign", contentType: "image/png" }, "image"],
  ["unknown type", { kind: "central", mediaId: "11111111-1111-4111-8111-111111111111", contentType: "text/html" }, "image"],
  ["extra reference field", { kind: "central", mediaId: "11111111-1111-4111-8111-111111111111", contentType: "image/png", source: "/other" }, "image"],
  ["video block", { kind: "central", mediaId: "11111111-1111-4111-8111-111111111111", contentType: "image/png" }, "video"],
]) {
  test("publication nested frontend media rejects " + name + " at draft input", async (t) => {
    const f = await fixture(t);
    const response = await f.request("", { method: "POST", body: { content: { ...completeContent(),
      media: { kind, caption: "Bild", altText: "Beschreibung", media: reference } } } });
    assert.equal(response.status, 400);
  });
}
