"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { deflateSync } = require("node:zlib");
const { randomUUID, randomBytes } = require("node:crypto");
const { load } = require("js-yaml");
const { designCopy, crc32 } = require("../organization-designs/validation.cjs");
const { OrganizationDesignStore } = require("../organization-designs/store.cjs");
const { createOrganizationDesignCore } = require("../organization-designs/core.cjs");
const { createComposition } = require("../topic-views/composition.cjs");
const { backupOffline, restoreOffline } = require("../topic-views/backup.cjs");
const tokens = { primary: "#337ab7", primaryText: "#20547e", surface: "#ffffff", background: "#f5f7f8", text: "#17242d", mutedText: "#5c6c77", border: "#d9e1e5", strongBorder: "#b9c2cc", accent: "#f58f22", softSurface: "#eaf3f7", insightSurface: "#fff7e9" };
const design = (extra = {}) => ({ name: "Stadt", subtitle: "Kommunale Daten", font: "system", tokens: { ...tokens }, logo: "", ...extra });
const principal = (roles = [], groups = []) => ({ subject: "synthetic", realmRoles: roles, groups });
const admin = principal(["global-admin"]), writer = principal(["alpha.unit-users-creator"]);
let scratch, jose, privateKey, jwksServer, jwksUrl;
async function listen(server) { await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)); return "http://127.0.0.1:" + server.address().port; }
async function stop(server) { await new Promise((resolve, reject) => server.close((e) => e ? reject(e) : resolve())); }
before(async () => {
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), "organization-design-test-"));
  jose = await import("jose");
  const pair = await jose.generateKeyPair("RS256"); privateKey = pair.privateKey;
  const key = { ...await jose.exportJWK(pair.publicKey), kid: "test", alg: "RS256", use: "sig" };
  jwksServer = http.createServer((req, res) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ keys: [key] })); });
  jwksUrl = await listen(jwksServer) + "/keys";
});
after(async () => {
  if (jwksServer) await stop(jwksServer);
  if (scratch && path.dirname(scratch) === os.tmpdir() && path.basename(scratch).startsWith("organization-design-test-")) await fs.rm(scratch, { recursive: true });
});
async function fixture(t, dataDir = path.join(scratch, randomUUID())) {
  const service = await createComposition({ TOPIC_VIEWS_DATA_DIR: dataDir, TOPIC_VIEWS_JWT_ISSUER: "https://issuer.example", TOPIC_VIEWS_JWKS_URL: jwksUrl, TOPIC_VIEWS_JWT_AUDIENCE: "design-test", TOPIC_VIEWS_CORS_ORIGINS: "https://editor.example", KOMMONITOR_ADMIN_ROLENAME: "global-admin" });
  let fallthrough = 0;
  const server = http.createServer((req, res) => service.handler(req, res).then((handled) => { if (!handled) { fallthrough++; res.statusCode = 404; res.end(); } }).catch(() => { res.statusCode = 500; res.end(); }));
  const url = await listen(server);
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await stop(server); await service.close(); };
  t.after(close);
  async function request(target, { p = writer, method = "GET", body, headers = {} } = {}) {
    if (p) {
      const jwt = await new jose.SignJWT({ realm_access: { roles: p.realmRoles }, groups: p.groups }).setProtectedHeader({ alg: "RS256", kid: "test" }).setSubject(p.subject).setIssuer("https://issuer.example").setAudience("design-test").setIssuedAt().setExpirationTime("5m").sign(privateKey);
      headers = { Authorization: "Bearer " + jwt, ...headers };
    }
    if (body !== undefined) { body = JSON.stringify(body); headers["Content-Type"] ||= "application/json"; }
    return fetch(url + target, { method, body, headers });
  }
  return { request, dataDir, close, fallthrough: () => fallthrough };
}
const base = "/api/organization-designs";
function chunk(type, data) { const bytes = Buffer.alloc(data.length + 12); bytes.writeUInt32BE(data.length); bytes.write(type, 4); data.copy(bytes, 8); bytes.writeUInt32BE(crc32(bytes.subarray(4, bytes.length - 4)), bytes.length - 4); return bytes; }
function png({ width = 1, height = 1, depth = 8, color = 6, interlace = 0, pixels, compressed, extra = [] } = {}) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4); ihdr[8] = depth; ihdr[9] = color; ihdr[12] = interlace;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), ...extra, chunk("IDAT", compressed || deflateSync(pixels || Buffer.alloc((width * (color === 2 ? 3 : 4) + 1) * height))), chunk("IEND", Buffer.alloc(0))]);
}
const uri = (bytes) => "data:image/png;base64," + bytes.toString("base64");

test("OpenAPI path samples expose the same methods as the optional API handlers", async (t) => {
  const f = await fixture(t);
  const spec = load(await fs.readFile(path.join(__dirname, "../api/oas-file.yaml"), "utf8"));
  const paths = Object.keys(spec.paths).filter((target) => target.startsWith("/api/"));
  const topic = "/api/topic-views";
  const reader = topic + "/published";
  const samples = [
    topic, topic + "/{id}", topic + "/{id}/publication", topic + "/{id}/design",
    topic + "/{id}/media", topic + "/{id}/media/{mediaId}",
    reader, reader + "/{id}", reader + "/{id}/design", reader + "/{id}/media/{mediaId}",
    base, base + "/{organization}",
  ];
  assert.deepEqual(paths.sort(), samples.sort());
  for (const target of samples) {
    const item = spec.paths[target];
    assert.deepEqual(item.servers.map(({ url }) => url), ["/"], target);
    const methods = Object.keys(item).filter((key) => /^(get|put|post|delete|options|head|patch|trace)$/.test(key));
    const url = target.replace(/{id}|{mediaId}/g, () => randomUUID()).replace("{organization}", "alpha");
    // Both handlers report the route's supported methods without touching storage.
    const response = await f.request(url, { method: "PATCH" });
    assert.equal(response.status, 405, target);
    const allowed = response.headers.get("Allow").split(", ").sort();
    assert.deepEqual(methods.map((method) => method.toUpperCase()).sort(), allowed, target);
    assert.deepEqual(item.options.parameters.find((parameter) => parameter.name === "Access-Control-Request-Method").schema.enum.sort(),
      allowed.filter((method) => method !== "OPTIONS"), target);
  }
});

test("index exposes only explicit users administration roles and global admin flag", async (t) => {
  const f = await fixture(t);
  const response = await f.request(base, { p: principal(["beta.client-users-creator", "alpha.unit-users-creator", "alpha.client-users-creator", "other.unit-resources-creator", "suffix.unit-users-creator-extra"], ["member"]) });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { organizations: ["alpha", "beta"], globalAdmin: false });
  assert.deepEqual(await (await f.request(base, { p: admin })).json(), { organizations: [], globalAdmin: true });
  assert.equal((await f.request(base, { p: null })).status, 401);
});

test("organization name boundary on design routes is 1024 UTF-16 code units", async (t) => {
  const f = await fixture(t);
  const accepted = base + "/" + "a".repeat(1024);
  const rejected = base + "/" + "a".repeat(1025);
  const body = { expectedRevision: null, design: design() };
  const saved = await f.request(accepted, { p: admin, method: "PUT", body });
  assert.equal(saved.status, 200);
  assert.deepEqual(await (await f.request(accepted, { p: admin })).json(), await saved.json());
  for (const method of ["GET", "PUT"]) {
    const response = await f.request(rejected, { p: admin, method, body: method === "PUT" ? body : undefined });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: { code: "INVALID_TARGET" } });
  }
});

for (const length of [1024, 1025]) {
  for (const explicit of [true, false]) {
    test(`organization name boundary on topic views at ${length} with ${explicit ? "explicit" : "inferred"} owner`, async (t) => {
      const f = await fixture(t);
      const ownerOrganization = "a".repeat(length);
      const content = { schemaVersion: 1, published: false, topicField: "Test", question: "Frage", teaser: "", leadIndicator: "", keyStatement: "", interpretation: "", caveat: "", owner: "Redaktion", ownerMail: "", lastReviewed: "" };
      const target = "/api/topic-views";
      const p = explicit ? admin : principal([ownerOrganization + ".unit-resources-creator"]);
      const body = explicit ? { content, ownerOrganization } : { content };
      const rejectedStatus = explicit ? 400 : 403;
      const rejectedCode = explicit ? "INVALID_INPUT" : "FORBIDDEN";
      const response = await f.request(target, { p, method: "POST", body });
      assert.equal(response.status, length === 1024 ? 201 : rejectedStatus);
      const view = await response.json();
      if (length === 1024) {
        assert.deepEqual(view.permissions, [{ orgId: ownerOrganization, level: "creator" }]);
        const resolved = await f.request(`${target}/${view.id}/design`, { p });
        assert.equal(resolved.status, 200);
        assert.deepEqual(await resolved.json(), { revision: null, design: null });
      } else {
        assert.deepEqual(view, { error: { code: rejectedCode } });
      }
    });
  }
}

test("exact organization membership and role grants never inherit from parents", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await (await f.request(base + "/alpha")).json(), { revision: null, design: null });
  for (const p of [principal([], ["alpha"]), principal(["alpha.unit-resources-creator"]), principal(["alpha.client-resources-creator"]), principal(["alpha.client-users-creator"]), admin]) assert.equal((await f.request(base + "/alpha", { p })).status, 200);
  for (const p of [principal([], ["beta"]), principal(["beta.unit-users-creator"]), principal(["parent.unit-users-creator"]), principal(["alpha.unit-users-creator-extra"])]) assert.equal((await f.request(base + "/alpha", { p })).status, 403);
  for (const p of [principal([], ["alpha"]), principal(["alpha.unit-resources-creator"]), principal(["alpha.client-resources-creator"]), principal(["beta.unit-users-creator"])]) {
    for (const method of ["PUT", "DELETE"]) assert.equal((await f.request(base + "/alpha", { p, method, body: { expectedRevision: null, ...(method === "PUT" ? { design: design() } : {}) } })).status, 403);
  }
  assert.equal((await f.request(base + "/parent.child", { p: principal(["parent.unit-users-creator"]) })).status, 403);
  assert.equal((await f.request(base + "/fremd", { p: admin, method: "PUT", body: { expectedRevision: null, design: design() } })).status, 200);
});

test("concurrent writes conflict atomically, reset retains revision and survives a real reopen", async (t) => {
  const f = await fixture(t);
  const writes = await Promise.all(["Erste", "Zweite"].map((name) => f.request(base + "/alpha", { method: "PUT", body: { expectedRevision: null, design: design({ name, logo: uri(png()) }) } })));
  assert.deepEqual(writes.map((r) => r.status).sort(), [200, 409]);
  const saved = await writes.find((r) => r.status === 200).json();
  await f.close();
  const reopened = await fixture(t, f.dataDir);
  assert.deepEqual(await (await reopened.request(base + "/alpha")).json(), saved);
  assert.equal((await reopened.request(base + "/alpha", { method: "DELETE", body: { expectedRevision: null } })).status, 409);
  const resetResponse = await reopened.request(base + "/alpha", { method: "DELETE", body: { expectedRevision: saved.revision } });
  assert.equal(resetResponse.status, 200);
  const reset = await resetResponse.json();
  assert.equal(typeof reset.revision, "string"); assert.notEqual(reset.revision, saved.revision); assert.equal(reset.design, null);
  await reopened.close();
  const again = await fixture(t, f.dataDir);
  assert.deepEqual(await (await again.request(base + "/alpha")).json(), reset);
  for (const expectedRevision of [null, saved.revision]) assert.equal((await again.request(base + "/alpha", { method: "PUT", body: { expectedRevision, design: design() } })).status, 409);
  assert.equal((await again.request(base + "/alpha", { method: "PUT", body: { expectedRevision: reset.revision, design: design({ subtitle: "" }) } })).status, 200);
});

test("store CAS remains atomic without HTTP serialization and refuses malformed revisions", async (t) => {
  const filename = path.join(scratch, randomUUID() + ".db"), store = new OrganizationDesignStore(filename);
  t.after(() => store.close());
  await store.ready();
  const core = createOrganizationDesignCore({ store, globalAdminRole: "global-admin" });
  const result = await Promise.allSettled([1, 2].map(() => core.write(writer, "alpha", { expectedRevision: null, design: design() })));
  assert.equal(result.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(result.find((r) => r.status === "rejected").reason.status, 409);
  for (const expectedRevision of [undefined, "", "old", 2]) await assert.rejects(core.write(writer, "alpha", { expectedRevision, design: design() }));
  assert.equal((await core.get(writer, "alpha")).design.name, "Stadt");
});

test("design resolution uses existing public/protected permissions and leaves reader envelopes unchanged", async (t) => {
  const f = await fixture(t);
  const saved = await (await f.request(base + "/alpha", { method: "PUT", body: { expectedRevision: null, design: design() } })).json();
  const editor = principal(["alpha.unit-resources-creator"], ["alpha"]);
  const content = { schemaVersion: 1, published: false, topicField: "Test", question: "Frage", teaser: "Anriss", leadIndicator: "Indikator", spatialLevel: "Stadtteile", keyStatement: "Aussage", interpretation: "", caveat: "", owner: "Redaktion", ownerMail: "", lastReviewed: "" };
  const response = await f.request("/api/topic-views", { p: editor, method: "POST", body: { version: 2, published: true, isPublic: true, content } });
  assert.equal(response.status, 201);
  const view = await response.json(), protectedPath = `/api/topic-views/${view.id}/design`, publicPath = `/api/topic-views/published/${view.id}/design`;
  assert.deepEqual(await (await f.request(publicPath, { p: null })).json(), saved);
  assert.deepEqual(await (await f.request(protectedPath, { p: editor })).json(), saved);
  assert.equal((await f.request(protectedPath, { p: null })).status, 401);
  assert.equal((await f.request(protectedPath, { p: principal([], ["beta"]) })).status, 404);
  const reader = await (await f.request(`/api/topic-views/published/${view.id}`, { p: null })).json();
  assert.deepEqual(Object.keys(reader).sort(), ["content", "id", "revision"]);
  assert.equal((await f.request(publicPath, { method: "PUT", body: {} })).status, 405);
  const restricted = await (await f.request(`/api/topic-views/${view.id}/publication`, { p: editor, method: "POST", body: { version: 2, expectedRevision: view.revision, published: true, isPublic: false, content: view.content } })).json();
  assert.equal((await f.request(publicPath, { p: null })).status, 404);
  assert.deepEqual(await (await f.request(publicPath, { p: editor })).json(), saved);
  assert.equal((await f.request(publicPath, { p: principal([], ["beta"]) })).status, 404);
  await f.request(`/api/topic-views/${view.id}/publication`, { p: editor, method: "POST", body: { version: 2, expectedRevision: restricted.revision, published: false } });
  assert.equal((await f.request(publicPath, { p: null })).status, 404);
  assert.deepEqual(await (await f.request(protectedPath, { p: editor })).json(), saved);
});

test("bounded JSON, exact CORS, authenticated targets and strict request contracts", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request(base + "/alpha", { headers: { Origin: "https://foreign.example" } })).status, 403);
  assert.equal((await f.request(base + "/alpha", { p: null, method: "OPTIONS", headers: { Origin: "https://editor.example", "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "authorization, content-type" } })).status, 204);
  for (const target of [base + "/", base + "/alpha?x=1", base + "/%61lpha", base + "/a/b", base + "/%broken"]) assert.equal((await f.request(target)).status, 400);
  for (const body of [{ design: design() }, { expectedRevision: null }, { expectedRevision: null, design: design(), owner: "beta" }]) assert.equal((await f.request(base + "/alpha", { method: "PUT", body })).status, 400);
  assert.equal((await f.request(base + "/alpha", { method: "PUT", body: { expectedRevision: null, design: design() }, headers: { "Content-Type": "text/plain" } })).status, 415);
  assert.equal((await f.request(base + "/alpha", { method: "PUT", body: { expectedRevision: null, design: design({ logo: "x".repeat(1048576) }) } })).status, 413);
  assert.equal(f.fallthrough(), 0);
  const encodedOrg = encodeURIComponent("Stadt Süd");
  const encodedSaved = await f.request(base + "/" + encodedOrg, { p: admin, method: "PUT", body: { expectedRevision: null, design: design() } });
  assert.equal(encodedSaved.status, 200);
  assert.equal((await f.request(base + "/" + encodedOrg, { p: principal([], ["Stadt Süd"]) })).status, 200);
});

test("strict design schema, text lengths, fonts and every contrast family reject invalid input", () => {
  assert.deepEqual(designCopy(design()), design());
  assert.equal(designCopy(design({ subtitle: "" })).subtitle, "");
  for (const override of [{ name: " " }, { name: "x".repeat(101) }, { subtitle: "x".repeat(161) }, { name: "<svg>" }, { subtitle: "a\nb" }, { font: "custom" }, { maps: {} }, { tokens: { ...tokens, unknown: "#ffffff" } }, { tokens: { ...tokens, accent: "red" } }]) assert.throws(() => designCopy(design(override)));
  for (const [key, value] of [["text", "#ffffff"], ["mutedText", "#ffffff"], ["primaryText", "#ffffff"], ["primary", "#ffffff"], ["surface", "#000000"], ["background", "#000000"], ["softSurface", "#000000"], ["insightSurface", "#000000"]]) assert.throws(() => designCopy(design({ tokens: { ...tokens, [key]: value } })), { code: "INVALID_CONTRAST" });
});

test("PNG validation accepts bounded RGB/RGBA scanlines and rejects executable, malformed and compressed payloads", () => {
  for (const color of [2, 6]) assert.equal(designCopy(design({ logo: uri(png({ color })) })).logo, uri(png({ color })));
  for (let filter = 0; filter <= 4; filter++) assert.doesNotThrow(() => designCopy(design({ logo: uri(png({ pixels: Buffer.from([filter, 0, 0, 0, 0]) })) })));
  const largePixels = randomBytes((128 * 4 + 1) * 256);
  for (let row = 0; row < 256; row++) largePixels[row * (128 * 4 + 1)] = row % 5;
  assert.doesNotThrow(() => designCopy(design({ logo: uri(png({ width: 128, height: 256, pixels: largePixels })) })));
  const brokenCrc = png(); brokenCrc[brokenCrc.length - 1] ^= 1;
  const invalid = ["https://example/logo.png", "/logo.png", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,!!!!", uri(Buffer.from("not png")), uri(brokenCrc), uri(png().subarray(0, -1)), uri(Buffer.concat([png(), Buffer.from([0])])), uri(png({ width: 1025 })), uri(png({ depth: 16 })), uri(png({ color: 3 })), uri(png({ interlace: 1 })), uri(png({ extra: [chunk("tEXt", Buffer.from("script"))] })), uri(png({ pixels: Buffer.from([5, 0, 0, 0, 0]) })), uri(png({ pixels: Buffer.alloc(4) })), uri(png({ pixels: Buffer.alloc(6) })), uri(png({ compressed: Buffer.from("invalid") })), uri(png({ compressed: Buffer.concat([deflateSync(Buffer.alloc(5)), Buffer.from([0])]) })), uri(png({ compressed: deflateSync(Buffer.alloc(8 * 1024 * 1024)) })), uri(Buffer.alloc(262145))];
  for (const logo of invalid) assert.throws(() => designCopy(design({ logo })), { code: "INVALID_LOGO" });
});

test("offline backup restores design logos and reset tombstones, legacy backup stays supported", async (t) => {
  const f = await fixture(t), logoDesign = design({ logo: uri(png()) });
  const saved = await (await f.request(base + "/alpha", { method: "PUT", body: { expectedRevision: null, design: logoDesign } })).json();
  const reset = await (await f.request(base + "/reset", { p: admin, method: "DELETE", body: { expectedRevision: null } })).json();
  await f.close();
  const backup = path.join(scratch, randomUUID()), destination = path.join(scratch, randomUUID());
  const manifest = await backupOffline({ source: f.dataDir, destination: backup, offlineConfirmed: true });
  assert.ok(manifest.files.some((entry) => entry.file === "organization-designs.db"));
  await restoreOffline({ backup, destination, offlineConfirmed: true });
  const restored = await fixture(t, destination);
  assert.deepEqual(await (await restored.request(base + "/alpha")).json(), saved);
  assert.deepEqual(await (await restored.request(base + "/reset", { p: admin })).json(), reset);
  await restored.close();
  const legacy = path.join(scratch, randomUUID()); await fs.mkdir(legacy); await fs.mkdir(path.join(legacy, "media")); await fs.writeFile(path.join(legacy, "views.db"), "");
  const legacyBackup = path.join(scratch, randomUUID()), legacyTarget = path.join(scratch, randomUUID());
  const legacyManifest = await backupOffline({ source: legacy, destination: legacyBackup, offlineConfirmed: true });
  assert.equal(legacyManifest.files.length, 1);
  await restoreOffline({ backup: legacyBackup, destination: legacyTarget, offlineConfirmed: true });
  const legacyService = await fixture(t, legacyTarget);
  assert.deepEqual(await (await legacyService.request(base + "/alpha")).json(), { revision: null, design: null });
});
