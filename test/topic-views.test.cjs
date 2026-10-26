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

// Runs the actual entry source in an isolated test module. No dotenv or real helper is loaded.
async function entryApp(t, env, compose) {
  const app = express();
  let server, initialized = 0, composed, parserCalls = 0;
  const isolatedProcess = { env: { KOMMONITOR_CONFIG_ROLES_POSTFIXES: "-test", KEYCLOAK_ENABLED: "false", ...env } };
  const fakeRequire = (name) => {
    if (name === "dotenv") return { config() {} };
    if (name === "kommonitor-keycloak-helper") return { initKeycloakHelper() {} };
    if (name === "express") return () => app;
    if (name === "express-fileupload") return () => {
      const parser = fileUpload();
      return (req, res, next) => { parserCalls++; parser(req, res, next); };
    };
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
    path.join(__dirname, ".."), console);
  for (let i = 0; i < 50 && !server?.listening; i++) await new Promise((r) => setTimeout(r, 10));
  t.after(async () => { if (server?.listening) await stop(server); if (composed) await composed.close(); });
  return { url: server?.listening ? "http://127.0.0.1:" + server.address().port : null,
    initialized: () => initialized, parserCalls: () => parserCalls, state: isolatedProcess };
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
  ["uses its sole membership", ["/region/alpha"], [], undefined, 201],
  ["requires a choice across memberships and managed organizations", ["/alpha"], ["beta.unit-resources-creator"], undefined, 400, "OWNER_ORGANIZATION_REQUIRED"],
  ["can choose a membership", ["/alpha"], ["beta.unit-resources-creator"], "alpha", 201],
  ["can choose a managed organization", ["/alpha"], ["beta.unit-resources-creator"], "beta", 201],
  ["rejects a foreign choice", ["/alpha"], [], "gamma", 403, "FORBIDDEN"],
  ["cannot create without candidates", [], [], undefined, 403, "FORBIDDEN"],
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
