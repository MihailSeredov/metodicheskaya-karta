const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { createHmac, randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const jwt = require("jsonwebtoken");
const Database = require("better-sqlite3");
const { migrateModeration } = require("./moderation");
const { migrateDeletionRequests } = require("./deletion-requests");
const { setupConsent } = require("./consent");
const { openReadOnlyApi } = require("./rollback-readonly");
const { setupMaterialSubmissions } = require("./material-submissions");

const appId = "510001";
const adminId = "510002";
const userId = "510003";
const vkKey = randomBytes(32).toString("hex");
const sessionKey = randomBytes(32).toString("hex");
const issuer = "methodicheskaya-karta";
const appOrigin = "https://mini-app.example";
let server;
let serverClosed;
let workdir;
let url;
let documentsFile = path.join(__dirname, "test-legal-documents.json");
let decision;
let ledgerEnv = {};

const seconds = () => Math.floor(Date.now() / 1000);

function signedLaunch(overrides = {}) {
  const fields = {
    vk_user_id: userId,
    vk_ts: seconds(),
    vk_app_id: appId,
    vk_access_token_settings: "",
    vk_ref: "test + & =",
    ...overrides,
  };
  const canonical = Object.keys(fields).filter((key) => fields[key] !== undefined).sort()
    .map((key) => `${key}=${encodeURIComponent(fields[key])}`).join("&");
  const sign = createHmac("sha256", vkKey).update(canonical).digest("base64url");
  return canonical.split("&").reverse().join("&") + "&sign=" + sign + "&source=test";
}

async function request(route, expected, { method = "GET", body, token, headers } = {}) {
  const creatingMaterial = route === "/materials" && method === "POST";
  const response = await fetch(url + route, {
    method,
    headers: {
      ...(creatingMaterial && { "Idempotency-Key": randomUUID() }),
      ...headers,
      ...(body && { "Content-Type": "application/json" }),
      ...(token && { Authorization: "Bearer " + token }),
    },
    body: body && JSON.stringify(creatingMaterial ? { publicationRightsConfirmed: true, ...body } : body),
  });
  assert.equal(response.status, expected, method + " " + route);
  return response;
}

async function signIn(id = userId) {
  const response = await request("/auth/vk", 200, {
    method: "POST",
    body: { launchParams: signedLaunch({ vk_user_id: id }), decision, vkUserId: adminId, isAdmin: true },
  });
  assert.equal(response.headers.get("cache-control"), "no-store");
  return response.json();
}

async function startServer() {
  const reservation = net.createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  workdir ??= await fs.mkdtemp(path.join(os.tmpdir(), "method-map-auth-"));
  const address = `http://127.0.0.1:${port}/api`;
  const child = spawn(process.execPath, [path.join(__dirname, "index.js")], {
    cwd: workdir,
    env: {
      ...process.env,
      PORT: String(port),
      VK_APP_ID: appId,
      VK_PROTECTED_KEY: vkKey,
      SESSION_SECRET: sessionKey,
      LEGAL_DOCUMENTS_FILE: documentsFile,
      ADMIN_VK_IDS: adminId,
      CORS_ORIGINS: appOrigin,
      TRUSTED_PROXIES: "",
      ...ledgerEnv,
    },
    stdio: "ignore",
  });
  const closed = once(child, "close");
  try {
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        const response = await fetch(address + "/health");
        assert.equal(response.status, 200);
        assert.equal((await response.json()).ok, true);
        return { address, child, closed };
      } catch (error) {
        if (error.name !== "TypeError" || child.exitCode !== null) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    assert.fail("Test API did not start");
  } catch (error) {
    child.kill();
    await closed;
    throw error;
  }
}

async function restartServer() {
  if (server) {
    server.kill();
    await serverClosed;
  }
  const instance = await startServer();
  url = instance.address;
  server = instance.child;
  serverClosed = instance.closed;
  const { id } = await (await request("/legal/documents", 200)).json();
  decision = { documentSetId: id, agreement: true, privacy: true, consent: true, ageConfirmed: true };
}

before(restartServer);

after(async () => {
  if (server) {
    server.kill();
    await serverClosed;
  }
  if (workdir) {
    for (const entry of await fs.readdir(workdir)) {
      await fs.unlink(path.join(workdir, entry));
    }
    await fs.rmdir(workdir);
  }
});

test("valid VK signature issues a scoped, time-limited session", async () => {
  const { token, user, expiresIn } = await signIn();
  assert.deepEqual(user, { vkUserId: userId, isAdmin: false });
  const { header, payload } = jwt.verify(token, sessionKey, { complete: true, issuer, algorithms: ["HS256"] });
  assert.equal(header.alg, "HS256");
  assert.equal(expiresIn, 28800);
  assert.equal(payload.exp - payload.iat, expiresIn);
  const response = await request("/me", 200, { token });
  assert.deepEqual((await response.json()).user, user);
});

test("rejects invalid, ambiguous, and stale VK launch parameters", async () => {
  for (const launchParams of [
    signedLaunch({ vk_app_id: "510004" }),
    signedLaunch({ vk_ts: undefined }),
    signedLaunch() + "&vk_user_id=" + userId,
    signedLaunch() + "&sign=invalid",
    signedLaunch().replace("vk_user_id=" + userId, "vk_user_id=" + adminId),
  ]) {
    await request("/auth/vk", 401, { method: "POST", body: { launchParams, decision } });
  }
  for (const vk_ts of [seconds() - 301, seconds() + 90]) {
    const response = await request("/auth/vk", 401, {
      method: "POST", body: { launchParams: signedLaunch({ vk_ts }), decision },
    });
    assert.equal((await response.json()).code, "VK_LAUNCH_EXPIRED");
  }
});

test("rejects expired sessions, incorrect issuer, and unapproved algorithms", async () => {
  const expired = jwt.sign({ vkUserId: userId }, sessionKey, { issuer, expiresIn: -1 });
  const response = await request("/me", 401, { token: expired });
  assert.equal((await response.json()).code, "SESSION_EXPIRED");
  for (const options of [
    { issuer: "another-api", expiresIn: 60 },
    { issuer, expiresIn: 60, algorithm: "HS384" },
    { issuer },
    { issuer, expiresIn: 30000 },
  ]) {
    await request("/me", 401, { token: jwt.sign({ vkUserId: userId }, sessionKey, options) });
  }
});

test("keeps reading public and derives privileges from the database", async () => {
  await request("/cities", 200);
  await request("/materials", 200);
  const cityDraft = { name: "Test city", x: 100, y: 120 };
  await request("/cities", 401, { method: "POST", body: cityDraft });
  await request("/materials", 401, { method: "POST", body: { cityId: 1 } });
  const { token } = await signIn();
  const city = await (await request("/cities", 201, { method: "POST", body: cityDraft, token })).json();
  await request("/materials?cityId=0", 400);
  await request("/materials?cityId=1&cityId=2", 400);
  const draft = { cityId: city.id, title: "Test", author: "Author", url: "https://example.com" };
  for (const invalid of [{ cityId: [city.id] }, { url: "ftp://example.com" }]) {
    await request("/materials", 400, { method: "POST", body: { ...draft, ...invalid }, token });
  }
  const material = await (await request("/materials", 201, { method: "POST", body: draft, token })).json();
  assert.equal(material.city_id, city.id);
  assert.equal(material.created_by, undefined);
  const materials = await (await request("/materials?cityId=" + city.id, 200)).json();
  assert.equal(materials[0].id, material.id);
  await request("/admins", 403, { token });
  await request("/admins", 403, { method: "POST", body: { vkUserId: userId }, token });
  await request("/admins/" + adminId, 403, { method: "DELETE", token });
  await request("/cities/" + city.id, 403, { method: "DELETE", token });
  await request("/materials/" + material.id, 403, { method: "DELETE", token });

  const admin = await signIn(adminId);
  assert.equal(admin.user.isAdmin, true);
  await request("/admins", 200, { token: admin.token });
  await request("/admins/" + adminId, 400, { method: "DELETE", token: admin.token });
  await request("/admins", 201, { method: "POST", body: { vkUserId: userId }, token: admin.token });
  await request("/admins", 200, { token });
  await request("/admins/" + userId, 200, { method: "DELETE", token: admin.token });
  await request("/admins", 403, { token });
  await request("/materials/" + material.id, 200, { method: "DELETE", token: admin.token });
  await request("/cities/" + city.id, 200, { method: "DELETE", token: admin.token });
});

test("CORS only grants the configured origin and allows bearer preflight", async () => {
  const response = await request("/cities", 204, {
    method: "OPTIONS",
    headers: {
      Origin: appOrigin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  });
  assert.equal(response.headers.get("access-control-allow-origin"), appOrigin);
  assert.match(response.headers.get("access-control-allow-headers"), /Authorization/i);
  assert.match(response.headers.get("access-control-allow-methods"), /PUT/);
  const other = await request("/cities", 200, { headers: { Origin: "https://other.example" } });
  assert.equal(other.headers.get("access-control-allow-origin"), null);
  assert.equal(other.headers.get("x-content-type-options"), "nosniff");
});

test("limits writes per user and login/write requests per IP", async () => {
  const { token } = await signIn("510005");
  for (let count = 0; count < 30; count++) {
    await request("/cities", 400, { method: "POST", body: {}, token });
  }
  const write = await request("/cities", 429, { method: "POST", body: {}, token });
  assert.match(write.headers.get("retry-after"), /^[1-9][0-9]*$/);
  let response;
  for (let count = 0; count < 16; count++) {
    response = await fetch(url + "/auth/vk", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ decision }),
    });
    if (response.status === 429) break;
    assert.equal(response.status, 401);
  }
  assert.equal(response.status, 429);
  assert.match(response.headers.get("retry-after"), /^[1-9][0-9]*$/);

  for (let count = 0; count <= 120; count++) {
    response = await fetch(url + "/cities", { method: "POST" });
    if (response.status === 429) break;
    assert.equal(response.status, 401);
  }
  assert.equal(response.status, 429);
  assert.match(response.headers.get("retry-after"), /^[1-9][0-9]*$/);
  await request("/materials", 200);
});

test("administrator updates catalog, preserves links and data across restart, and deletes with a count check", async () => {
  await restartServer();
  const { token } = await signIn(adminId);
  const ordinary = (await signIn()).token;
  const cityDraft = { name: "Admin test city", x: 10, y: 20 };
  const otherCityDraft = { name: "Destination city", x: 30, y: 40 };
  const createCity = async (body) => (await request("/cities", 201, { token, body, method: "POST" })).json();
  const city = await createCity(cityDraft);
  const destination = await createCity(otherCityDraft);
  const cityRoute = "/cities/" + city.id;

  const draft = { cityId: city.id, title: "Original", author: "First author", url: "https://example.com/original", description: "" };
  const createMaterial = async (body) => (await request("/materials", 201, { token, body, method: "POST" })).json();
  const material = await createMaterial(draft);
  const materialRoute = "/materials/" + material.id;

  for (const [route, body] of [[cityRoute, cityDraft], [materialRoute, draft]]) {
    await request(route, 401, { method: "PUT", body });
    await request(route, 403, { method: "PUT", body, token: ordinary });
  }
  const put = (route, status, body) => request(route, status, { token, body, method: "PUT" });
  await put("/cities/0", 400, cityDraft);
  await put("/cities/900000001", 404, cityDraft);
  await put(cityRoute, 400, { ...cityDraft, x: "10" });
  await put(cityRoute, 400, { ...cityDraft, y: 411 });
  await put(cityRoute, 400, { ...cityDraft, created_by: adminId });
  await put(cityRoute, 409, otherCityDraft);
  const rename = { name: "Renamed city", x: 0, y: 410 };
  const savedCity = await (await put(cityRoute, 200, rename)).json();
  assert.deepEqual(savedCity, { id: city.id, ...rename });

  const list = async (cityId) => (await request("/materials?cityId=" + cityId, 200)).json();
  assert.equal((await list(city.id))[0].city, rename.name);
  await put("/materials/900000001", 404, draft);
  await put(materialRoute, 400, { ...draft, url: "ftp://example.com" });
  await put(materialRoute, 400, { ...draft, cityId: 900000001 });
  await put(materialRoute, 400, { ...draft, description: 1 });
  const edited = {
    cityId: destination.id, title: "Edited publication", author: "New author",
    url: "https://example.com/edited", description: "New description",
  };
  const updated = await (await put(materialRoute, 200, edited)).json();
  assert.deepEqual(updated, { id: material.id, ...edited, createdAt: material.created_at });
  assert.deepEqual(await list(city.id), []);

  await restartServer();
  const cities = await (await request("/cities", 200)).json();
  assert.deepEqual(cities.find(({ id }) => id === city.id), savedCity);
  assert.deepEqual(await list(destination.id), [{ ...updated, city: destination.name }]);
  await request(cityRoute, 200, { method: "DELETE", token });

  const destinationRoute = "/cities/" + destination.id;
  await request(destinationRoute + "?expectedMaterialCount=invalid", 400, { method: "DELETE", token });
  await request(destinationRoute + "?expectedMaterialCount=0", 409, { method: "DELETE", token });
  assert.equal((await list(destination.id)).length, 1);
  await request(materialRoute, 200, { method: "DELETE", token });
  await request(materialRoute, 404, { method: "DELETE", token });
  await createMaterial({ ...draft, cityId: destination.id });
  await request(destinationRoute + "?expectedMaterialCount=1", 200, { method: "DELETE", token });
  assert.deepEqual(await list(destination.id), []);
  await request(destinationRoute, 404, { method: "DELETE", token });
});

test("moderation validates reports, rate limits, resolves them and preserves history", async () => {
  await restartServer();
  const { token } = await signIn();
  const admin = (await signIn(adminId)).token;
  const second = (await signIn("510004")).token;
  const city = await (await request("/cities", 201, { token, method: "POST",
    body: { name: "Город модерации", x: 50, y: 50 } })).json();
  const create = async () => (await request("/materials", 201, { token, method: "POST",
    body: { cityId: city.id, title: "Тест жалоб", author: "Тест", url: "https://example.test/", description: "Описание" } })).json();
  const material = await create();
  const route = `/materials/${material.id}/reports`;
  const submit = (route, status, token, body) => request(route, status, { token, method: "POST", body });
  await submit(route, 401, undefined, { reason: "spam" });
  await submit(route, 400, token, { reason: "constructor" });
  await submit(route, 400, token, { reason: "spam", reporterId: adminId });
  await submit("/materials/999999/reports", 404, token, { reason: "spam" });
  const parallel = await Promise.all([1, 2].map(() => fetch(url + route, {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ reason: "spam" }),
  })));
  assert.deepEqual(parallel.map((response) => response.status).sort(), [201, 409]);
  const rate = await submit(route, 429, token, { reason: "spam" });
  assert.ok(Number(rate.headers.get("retry-after")) > 0);
  await submit(route, 201, second, { reason: "privacy" });
  await request("/moderation/reports", 403, { token });
  const read = async () => (await request("/moderation/reports", 200, { token: admin })).json();
  const { pending } = await read();
  assert.deepEqual(pending.map(({ reason, status }) => [reason, status]), [["spam", "pending"], ["privacy", "pending"]]);
  assert.equal(pending[0].authorId, userId);
  assert.equal(pending[0].materialId, material.id);
  assert.equal(pending[0].city, city.name);
  assert.equal(pending[0].materialAuthor, "Тест");
  assert.equal(pending[0].materialUrl, "https://example.test/");
  assert.ok(Number.isFinite(Date.parse(pending[0].materialCreatedAt)));
  assert.ok(Number.isFinite(Date.parse(pending[0].createdAt)));
  assert.equal(Object.hasOwn(pending[0], "reporterId"), false);
  const dismiss = `/moderation/reports/${pending[0].id}/dismiss`;
  await request(dismiss, 403, { token, method: "POST" });
  await request(dismiss, 200, { token: admin, method: "POST" });
  await request(dismiss, 409, { token: admin, method: "POST" });
  const remove = `/moderation/reports/${pending[1].id}/remove`;
  assert.equal((await (await request(remove, 200, { token: admin, method: "POST" })).json()).materialId, material.id);
  assert.deepEqual(await (await request(`/materials?cityId=${city.id}`, 200)).json(), []);
  await restartServer();
  const another = await create();
  await submit(`/materials/${another.id}/reports`, 201, second, { reason: "abuse" });
  await request(`/cities/${city.id}?expectedMaterialCount=1`, 200, { token: admin, method: "DELETE" });
  const queue = await read();
  assert.equal(queue.pending.length, 0);
  assert.deepEqual(queue.resolved.map(({ status }) => status), ["removed", "removed", "dismissed"]);
  assert.ok(queue.resolved.every(({ title, materialAuthor, materialUrl }) =>
    title === "Тест жалоб" && materialAuthor === null && materialUrl === null));
});

test("blocking affects existing and new sessions and protects the last active administrator", async () => {
  await restartServer();
  const admin = (await signIn(adminId)).token;
  const { token } = await signIn();
  const block = (id, action, bearer, status) => request(`/moderation/blocks/${id}/${action}`, status, { token: bearer, method: "PUT" });
  const draft = { name: "Город проверки блокировки", x: 40, y: 40 };
  await block(adminId, "block", admin, 409);
  await block(userId, "block", token, 403);
  await block("invalid", "block", admin, 400);
  await block(userId, "block", admin, 200);
  await restartServer();
  const blocked = await request("/cities", 403, { token, method: "POST", body: draft });
  assert.equal((await blocked.json()).code, "USER_BLOCKED");
  const fresh = await signIn();
  assert.equal(fresh.user.blocked, true);
  await request("/materials", 403, { token: fresh.token, method: "POST", body: {} });
  await request("/materials", 200);
  await request("/admins", 201, { token: admin, method: "POST", body: { vkUserId: userId } });
  await request(`/admins/${adminId}`, 400, { token: admin, method: "DELETE" });
  await block(userId, "unblock", admin, 200);
  const city = await (await request("/cities", 201, { token, method: "POST", body: draft })).json();
  await block(adminId, "block", token, 200);
  await request(`/cities/${city.id}`, 403, { token: admin, method: "DELETE" });
  await block(userId, "block", token, 409);
  await request(`/admins/${userId}`, 400, { token, method: "DELETE" });
  await block(adminId, "unblock", token, 200);
  await request(`/admins/${userId}`, 200, { token: admin, method: "DELETE" });
  await request(`/cities/${city.id}`, 200, { token: admin, method: "DELETE" });
});

test("additive moderation migration preserves a pre-upgrade SQLite backup and its copy", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "method-map-migration-"));
  const original = path.join(directory, "original.db");
  const target = path.join(directory, "copy.db");
  try {
    const source = new Database(original);
    try {
      source.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA user_version = 1;
        CREATE TABLE admins (vk_user_id TEXT PRIMARY KEY);
        CREATE TABLE cities (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, geonames_id INTEGER, x REAL, y REAL);
        CREATE TABLE materials (id INTEGER PRIMARY KEY AUTOINCREMENT, city_id INTEGER REFERENCES cities(id) ON DELETE CASCADE,
          title TEXT, created_by TEXT);
        INSERT INTO admins VALUES ('891');
        INSERT INTO cities VALUES (17, 'Пермь', 511196, 44.2, 55.8);
        INSERT INTO materials VALUES (29, 17, 'Разработка занятия', '892');
      `);
      await source.backup(target);
    } finally {
      source.close();
    }
    const baseline = await fs.readFile(original);
    const copy = new Database(target);
    try {
      const read = () => ["admins", "cities", "materials", "sqlite_sequence"].map((table) => copy.prepare("SELECT * FROM " + table).all());
      const before = read();
      migrateModeration(copy);
      migrateModeration(copy);
      assert.deepEqual(read(), before);
      assert.deepEqual(copy.pragma("integrity_check"), [{ integrity_check: "ok" }]);
      assert.deepEqual(copy.pragma("foreign_key_check"), []);
      assert.equal(copy.pragma("user_version", { simple: true }), 1);
      assert.equal(copy.prepare("SELECT COUNT(*) AS count FROM material_reports").get().count, 0);
    } finally {
      copy.close();
    }
    assert.deepEqual(await fs.readFile(original), baseline);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("privacy requests are bound to the session, idempotent and available after a moderation ban", async () => {
  await restartServer();
  const account = "511050";
  const other = "511051";
  const owner = (await signIn(account)).token;
  const stranger = (await signIn(other)).token;
  const admin = (await signIn(adminId)).token;
  const route = "/privacy/deletion-request";
  await request(route, 401, { method: "POST" });
  await request(route, 400, { method: "POST", token: owner, body: { vkUserId: other } });
  await request(route + "?vkUserId=" + other, 400, { method: "POST", token: owner });
  await request(`/moderation/blocks/${account}/block`, 200, { method: "PUT", token: admin });
  const options = { method: "POST", headers: { Authorization: "Bearer " + owner } };
  const submissions = await Promise.all([fetch(url + route, options), fetch(url + route, options)]);
  assert.deepEqual(submissions.map((response) => response.status).sort(), [200, 201]);
  const [first, second] = await Promise.all(submissions.map((response) => response.json()));
  assert.deepEqual(first, second);
  assert.equal(first.request.status, "pending");
  assert.ok(Number.isFinite(Date.parse(first.request.requestedAt)));
  assert.deepEqual(await (await request(route, 200, { token: stranger })).json(), { request: null });
  assert.equal(Object.hasOwn(first.request, "vkUserId"), false);
  await request("/admin/deletion-requests", 403, { token: stranger });
  await request(`/admin/deletion-requests/${first.request.id}/start`, 403, { method: "POST", token: stranger });
  const { requests } = await (await request("/admin/deletion-requests", 200, { token: admin })).json();
  assert.equal(requests.find((record) => record.id === first.request.id).vkUserId, account);
  assert.equal(requests.some((record) => record.vkUserId === other), false);
});

test("starting deletion revokes access across restarts without deleting records and protects the last admin", async () => {
  await restartServer();
  const account = "511052";
  const owner = (await signIn(account)).token;
  const admin = (await signIn(adminId)).token;
  const route = "/privacy/deletion-request";
  const city = await (await request("/cities", 201, { token: owner, method: "POST",
    body: { name: "Проверка сохранности", x: 25, y: 30 } })).json();
  const material = await (await request("/materials", 201, { token: owner, method: "POST",
    body: { cityId: city.id, title: "Сохранённый материал", author: "Тест", url: "https://example.test/", description: "Данные сохраняются" } })).json();
  const ownRequest = async (token) => (await (await request(route, 201, { token, method: "POST" })).json()).request;
  const adminRequest = await ownRequest(admin);
  const start = (id, status, token = admin) => request(`/admin/deletion-requests/${id}/start`, status, { token, method: "POST" });
  await start(adminRequest.id, 409);
  await request("/admins", 201, { token: admin, method: "POST", body: { vkUserId: account } });
  const target = await ownRequest(owner);
  await start(target.id, 200);
  await start(target.id, 200);
  await start(adminRequest.id, 409);
  await request(`/admins/${adminId}`, 400, { method: "DELETE", token: admin });
  await request(`/moderation/blocks/${adminId}/block`, 409, { method: "PUT", token: admin });
  await restartServer();
  for (const [endpoint, method, body] of [["/me", "GET"], [route, "GET"], [route, "POST"],
    ["/cities", "POST", { name: "Не сохранится", x: 1, y: 1 }],
    [`/materials/${material.id}`, "DELETE"]]) {
    const result = await request(endpoint, 401, { method, token: owner, body });
    assert.equal((await result.json()).code, "DELETION_IN_PROGRESS");
  }
  const newLogin = await request("/auth/vk", 401, {
    method: "POST", body: { launchParams: signedLaunch({ vk_user_id: account }), decision },
  });
  assert.equal((await newLogin.json()).code, "DELETION_IN_PROGRESS");
  const list = await (await request(`/materials?cityId=${city.id}`, 200)).json();
  assert.deepEqual(list, []);
  await request(`/admin/deletion-requests/${target.id}/complete`, 503, { token: admin, method: "POST", body: { confirmed: true } });
  const { requests } = await (await request("/admin/deletion-requests", 200, { token: admin })).json();
  assert.equal(requests.find((entry) => entry.id === target.id).status, "in_progress");
  await request(`/admins/${account}`, 200, { method: "DELETE", token: admin });
  await request(`/cities/${city.id}?expectedMaterialCount=1`, 200, { method: "DELETE", token: admin });
});

test("privacy migration preserves the moderation schema and rows on a test backup", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "method-map-deletion-"));
  const original = path.join(directory, "original.db");
  const target = path.join(directory, "copy.db");
  try {
    const source = new Database(original);
    try {
      source.exec(`
        PRAGMA user_version = 1;
        CREATE TABLE materials (id INTEGER PRIMARY KEY, title TEXT, created_by TEXT);
        INSERT INTO materials VALUES (29, 'Публикация', '892');
      `);
      migrateModeration(source);
      source.prepare("INSERT INTO material_reports (material_id, material_title, material_author_id, reporter_id, reason) VALUES (29, 'Публикация', '892', '893', 'spam')").run();
      source.prepare("INSERT INTO blocked_users (vk_user_id) VALUES ('894')").run();
      await source.backup(target);
    } finally {
      source.close();
    }
    const baseline = await fs.readFile(original);
    const copy = new Database(target);
    try {
      const read = () => ["materials", "material_reports", "blocked_users"].map((table) => copy.prepare("SELECT * FROM " + table).all());
      const before = read();
      migrateDeletionRequests(copy);
      copy.prepare("INSERT INTO deletion_requests (vk_user_id) VALUES ('892')").run();
      const request = copy.prepare("SELECT * FROM deletion_requests").get();
      migrateDeletionRequests(copy);
      assert.deepEqual(copy.prepare("SELECT * FROM deletion_requests").get(), request);
      assert.deepEqual(read(), before);
      assert.equal(copy.pragma("user_version", { simple: true }), 1);
      assert.deepEqual(copy.pragma("integrity_check"), [{ integrity_check: "ok" }]);
      assert.deepEqual(copy.pragma("foreign_key_check"), []);
    } finally {
      copy.close();
    }
    assert.deepEqual(await fs.readFile(original), baseline);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("legal acceptance is required and bound to the signed account and exact versions", async () => {
  await restartServer();
  const account = "511060";
  const launchParams = signedLaunch({ vk_user_id: account });
  const login = (status, payload) => request("/auth/vk", status, { method: "POST", body: payload });
  await login(409, { launchParams });
  await login(409, { launchParams, decision: { ...decision, consent: false } });
  for (const ageConfirmed of [undefined, false, "true", 1]) {
    await login(409, { launchParams, decision: { ...decision, ageConfirmed } });
  }
  await login(409, { launchParams, decision: { ...decision, agreement: "true" } });
  await login(409, { launchParams, decision: { ...decision, documentSetId: "incorrect" } });
  await request("/cities", 200);
  const rejected = new Database(path.join(workdir, "methodicheskaya-map.db"), { readonly: true });
  assert.equal(rejected.prepare("SELECT COUNT(*) AS count FROM consent_grants WHERE vk_user_id = ?").get(account).count, 0);
  rejected.close();
  const legacyToken = jwt.sign({ vkUserId: account }, sessionKey, { issuer, expiresIn: 60 });
  await request("/me", 401, { token: legacyToken });
  const { token } = await (await login(200, { launchParams, decision })).json();
  const repeat = await signIn(account);
  assert.equal(jwt.decode(repeat.token).grantId, jwt.decode(token).grantId);
  const wrongAccount = jwt.sign({ vkUserId: "511099", grantId: jwt.decode(token).grantId }, sessionKey, { issuer, expiresIn: 60 });
  await request("/me", 401, { token: wrongAccount });

  const oldDecision = decision;
  const original = documentsFile;
  const newer = path.join(workdir, "updated-documents.json");
  const changed = JSON.parse(await fs.readFile(original, "utf8"));
  changed.privacy.version = "test-2";
  await fs.writeFile(newer, JSON.stringify(changed));
  try {
    documentsFile = newer;
    await restartServer();
    assert.notEqual(decision.documentSetId, oldDecision.documentSetId);
    await login(409, { launchParams, decision: oldDecision });
    const obsolete = await request("/me", 401, { token });
    assert.equal((await obsolete.json()).code, "CONSENT_UPDATED");
    const renew = (body, status, bearer = token) => request("/auth/reaccept", status, { token: bearer, method: "POST", body });
    await renew({ decision: oldDecision }, 409);
    await renew({ decision: { ...decision, ageConfirmed: false } }, 409);
    await renew({ decision }, 401, legacyToken);
    const updated = await (await renew({ decision }, 200)).json();
    assert.notEqual(jwt.decode(updated.token).grantId, jwt.decode(token).grantId);
    assert.equal(jwt.decode(updated.token).exp, jwt.decode(token).exp);
    await request("/me", 200, { token: updated.token });
    await request("/me", 401, { token });
  } finally {
    documentsFile = original;
    await restartServer();
  }
  await request("/me", 401, { token });
});

test("withdrawal revokes all sessions and requires a fresh VK launch for re-consent", async () => {
  await restartServer();
  const account = "511061";
  const launchParams = signedLaunch({ vk_user_id: account });
  const { token } = await signIn(account);
  const second = await signIn(account);
  await request("/privacy/withdraw-consent", 200, { method: "POST", token });
  await restartServer();
  await request("/privacy/deletion-request", 401, { method: "POST", token: second.token });
  await request("/materials", 401, { method: "POST", token, body: {} });
  await request("/auth/vk", 401, { method: "POST", body: { launchParams, decision } });
  await request("/auth/reaccept", 401, { token, method: "POST", body: { decision } });
  const freshLaunch = signedLaunch({ vk_user_id: account, vk_ts: seconds() + 1 });
  const fresh = await (await request("/auth/vk", 200, {
    method: "POST", body: { launchParams: freshLaunch, decision },
  })).json();
  await request("/me", 401, { token });
  await request("/privacy/deletion-request", 201, { method: "POST", token: fresh.token });
});

test("legal migration preserves existing records on a backup and works without approved documents", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "map-consent-migration-"));
  const source = path.join(dir, "source.db");
  const target = path.join(dir, "target.db");
  try {
    const original = new Database(source);
    original.exec("PRAGMA user_version=1; CREATE TABLE materials (id INTEGER PRIMARY KEY, title TEXT); INSERT INTO materials VALUES (17, 'Тест')");
    migrateModeration(original);
    migrateDeletionRequests(original);
    original.prepare("INSERT INTO deletion_requests (vk_user_id) VALUES ('12')").run();
    await original.backup(target);
    original.close();
    const originalBytes = await fs.readFile(source);
    const copy = new Database(target);
    try {
      assert.equal(setupConsent(copy, "").pack, null);
      setupConsent(copy, documentsFile);
      setupConsent(copy, documentsFile);
      assert.equal(copy.prepare("SELECT count(*) AS count FROM legal_document_sets").get().count, 1);
      assert.equal(copy.prepare("SELECT count(*) AS count FROM consent_grants").get().count, 0);
      assert.equal(copy.prepare("SELECT id FROM materials").get().id, 17);
      assert.equal(copy.prepare("SELECT vk_user_id FROM deletion_requests").get().vk_user_id, "12");
      assert.equal(copy.pragma("user_version", { simple: true }), 1);
      assert.deepEqual(copy.pragma("integrity_check"), [{ integrity_check: "ok" }]);
      assert.deepEqual(copy.pragma("foreign_key_check"), []);
    } finally {
      copy.close();
    }
    assert.deepEqual(await fs.readFile(source), originalBytes);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("publishing requires true attestation, records it once, and makes the material immediately public", async () => {
  await restartServer();
  const { token } = await signIn("511085");
  const city = await (await request("/cities", 201, { token, method: "POST",
    body: { name: "Проверка прав публикации", x: 25, y: 30 } })).json();
  const draft = { cityId: city.id, title: "Тест подтверждения прав", author: "Тест", url: "https://example.test/" };
  const key = randomUUID();
  const publish = (body) => fetch(url + "/materials", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify(body),
  });
  for (const value of [undefined, false, "true", 1]) {
    const invalid = await publish({ ...draft, publicationRightsConfirmed: value });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, "PUBLICATION_RIGHTS_REQUIRED");
  }
  const accepted = await publish({ ...draft, publicationRightsConfirmed: true });
  assert.equal(accepted.status, 201);
  const { id } = await accepted.json();
  assert.equal((await publish({ ...draft, publicationRightsConfirmed: true })).status, 200);
  const publicRows = await (await request(`/materials?cityId=${city.id}`, 200)).json();
  assert.deepEqual(publicRows.map((row) => row.id), [id]);
  assert.equal(publicRows[0].rights_confirmed_at, undefined);
  const db = new Database(path.join(workdir, "methodicheskaya-map.db"), { readonly: true });
  try {
    assert.match(db.prepare("SELECT rights_confirmed_at FROM materials WHERE id = ?").pluck().get(id), /^\d{4}-.*Z$/);
  } finally { db.close(); }
});

test("publication attestation migration preserves a pre-existing public row without marking it confirmed", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`PRAGMA user_version=1;
      CREATE TABLE materials (id INTEGER PRIMARY KEY, city_id INTEGER, title TEXT, author TEXT,
        url TEXT, description TEXT, created_at TEXT, created_by TEXT);
      INSERT INTO materials VALUES (74, 3, 'Existing', 'Test', 'https://example.test', '', '2026-12-17', '123');`);
    const before = db.prepare("SELECT * FROM materials").get();
    const findCity = db.prepare("SELECT 1 WHERE ? = 3");
    setupMaterialSubmissions(db, findCity);
    setupMaterialSubmissions(db, findCity);
    assert.deepEqual(db.prepare("SELECT * FROM materials").get(), { ...before, rights_confirmed_at: null });
    assert.equal(db.pragma("user_version", { simple: true }), 1);
    assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
  } finally { db.close(); }
});

test("material submissions are idempotent after lost responses, restarts and deletion", async () => {
  await restartServer();
  const { token } = await signIn("511075");
  const admin = (await signIn(adminId)).token;
  const city = await (await request("/cities", 201, { token, method: "POST",
    body: { name: "Макет каталога", x: 30, y: 30 } })).json();
  const draft = { cityId: city.id, title: "Одинаковое название", author: "Тест", url: "https://example.test/" };
  const key = randomUUID();
  const send = (status, body = draft, value = key) => request("/materials", status, {
    method: "POST", body, token, headers: { "Idempotency-Key": value },
  });
  await send(400, draft, "invalid");
  const parallel = await Promise.all(Array.from({ length: 2 }, () => fetch(url + "/materials", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ ...draft, publicationRightsConfirmed: true }),
  })));
  assert.deepEqual(parallel.map(({ status }) => status).sort(), [200, 201]);
  const [first, second] = await Promise.all(parallel.map((response) => response.json()));
  assert.equal(first.id, second.id);
  await send(409, { ...draft, url: "https://example.test/other" });
  const another = await (await send(201, { ...draft, url: "https://example.test/other" }, randomUUID())).json();
  assert.notEqual(another.id, first.id);
  await restartServer();
  assert.equal((await (await send(200)).json()).id, first.id);
  await request(`/materials/${first.id}`, 200, { token: admin, method: "DELETE" });
  await send(410);
});

test("isolated read-only rollback preserves the latest DB and denies both revoked and valid sessions", async () => {
  await restartServer();
  const author = (await signIn("511076")).token;
  const reviewer = (await signIn("511077")).token;
  const admin = (await signIn(adminId)).token;
  const city = await (await request("/cities", 201, { token: author, method: "POST",
    body: { name: "Город проверки отката", x: 33, y: 44 } })).json();
  const material = await (await request("/materials", 201, { token: author, method: "POST",
    body: { cityId: city.id, title: "После обновления", author: "Тест", url: "https://example.test/" } })).json();
  await request(`/materials/${material.id}/reports`, 201, { token: reviewer, method: "POST", body: { reason: "spam" } });
  await request("/privacy/deletion-request", 201, { token: reviewer, method: "POST" });
  await request("/privacy/withdraw-consent", 200, { token: author, method: "POST" });
  server.kill();
  await serverClosed;
  server = null;
  const dbPath = path.join(workdir, "methodicheskaya-map.db");
  const before = await fs.readFile(dbPath);
  const fallback = openReadOnlyApi(dbPath);
  const listener = fallback.app.listen(0, "127.0.0.1");
  try {
    await once(listener, "listening");
    const root = `http://127.0.0.1:${listener.address().port}/api`;
    for (const [route, method, bearer] of [["/auth/vk", "POST", author], ["/auth/reaccept", "POST", author],
      ["/me", "GET", author], ["/moderation/reports", "GET", admin],
      ["/materials", "POST", admin], ["/privacy/deletion-request", "GET", reviewer]]) {
      const response = await fetch(root + route, { method, headers: { Authorization: "Bearer " + bearer } });
      assert.equal(response.status, 503);
    }
    const catalog = await (await fetch(root + "/materials?cityId=" + city.id)).json();
    assert.deepEqual(catalog.map(({ id }) => id), [material.id]);
  } finally {
    await new Promise((resolve) => listener.close(resolve));
    fallback.close();
  }
  assert.deepEqual(await fs.readFile(dbPath), before);
  await restartServer();
  await request("/me", 401, { token: author });
  const status = await (await request("/privacy/deletion-request", 200, { token: reviewer })).json();
  assert.equal(status.request.status, "pending");
  const reports = await (await request("/moderation/reports", 200, { token: admin })).json();
  assert.ok(reports.pending.some((report) => report.materialId === material.id));
});

test("administrator management handles conflicts, revocation, restart, and concurrent removals", async () => {
  await restartServer();
  const { token } = await signIn(adminId);
  const second = (await signIn()).token;
  const add = (vkUserId, status) => request("/admins", status, { method: "POST", body: { vkUserId }, token });
  const remove = (id, bearer, address = url) => fetch(address + "/admins/" + id, {
    method: "DELETE",
    headers: { Authorization: "Bearer " + bearer },
  });

  await add("not-a-number", 400);
  const response = await add(userId, 201);
  assert.equal((await response.json()).admin.vkUserId, userId);
  await add(userId, 409);
  assert.equal((await remove("510099", token)).status, 404);
  await request("/admins", 200, { token: second });
  assert.equal((await remove(userId, token)).status, 200);
  const denied = await request("/admins", 403, { token: second });
  assert.equal((await denied.json()).code, "ADMIN_REQUIRED");
  const user = await (await request("/me", 200, { token: second })).json();
  assert.equal(user.user.isAdmin, false);
  await request("/cities/900000001", 403, { method: "PUT", body: { name: "City", x: 0, y: 0 }, token: second });
  assert.equal((await remove(adminId, token)).status, 400);

  await add(userId, 201);
  await restartServer();
  const beforeDelete = await (await request("/admins", 200, { token: second })).json();
  assert.equal(beforeDelete.length, 2);
  const peer = await startServer();
  let results;
  try {
    results = await Promise.all([remove(adminId, token), remove(userId, second, peer.address)]);
  } finally {
    peer.child.kill();
    await peer.closed;
  }
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 400]);
  const survivingToken = results[0].status === 400 ? token : second;
  const removedToken = survivingToken === token ? second : token;
  await restartServer();
  const remaining = await (await request("/admins", 200, { token: survivingToken })).json();
  assert.equal(remaining.length, 1);
  await request("/admins", 403, { token: removedToken });
});

test("erasure preserves unrelated records and replays erasure and restrictions before serving an older copy", async () => {
  const ledger = path.join(workdir, "external-ledger.db");
  ledgerEnv = { ERASURE_LEDGER_FILE: ledger, ERASURE_HMAC_KEY: randomBytes(32).toString("hex") };
  const init = spawnSync(process.execPath, [path.join(__dirname, "erasure.js"), "--init"], {
    env: { ...process.env, ...ledgerEnv }, encoding: "utf8",
  });
  assert.equal(init.status, 0, init.stderr);
  await restartServer();
  const operatorId = (await signIn(adminId)).user.isAdmin ? adminId : userId;
  const admin = (await signIn(operatorId)).token;
  const subject = "511090";
  const owner = (await signIn(subject)).token;
  const revoked = (await signIn("511091")).token;
  const neighbour = (await signIn("511092")).token;
  const held = (await signIn("511093")).token;
  const city = await (await request("/cities", 201, { token: owner, method: "POST",
    body: { name: "Город для теста исполнения", x: 30, y: 30 } })).json();
  const material = async (token, title) => (await (await request("/materials", 201, { token, method: "POST",
    body: { cityId: city.id, title, author: "Тест", url: "https://example.test/" } })).json());
  const own = await material(owner, "Собственная публикация");
  const other = await material(neighbour, "Чужая публикация");
  await request(`/materials/${own.id}/reports`, 201, { token: neighbour, method: "POST", body: { reason: "spam" } });
  const { request: item } = await (await request("/privacy/deletion-request", 201, { token: owner, method: "POST" })).json();
  const { request: holdItem } = await (await request("/privacy/deletion-request", 201, { token: held, method: "POST" })).json();
  const route = `/admin/deletion-requests/${item.id}`;
  const complete = (expected, token = admin, confirmed = true) => request(route + "/complete", expected,
    { token, method: "POST", body: { confirmed } });
  await complete(403, neighbour);
  await complete(409);
  const filename = path.join(workdir, "methodicheskaya-map.db");
  const snapshot = path.join(workdir, "before-erasure.db");
  const source = new Database(filename, { readonly: true });
  try { await source.backup(snapshot); } finally { source.close(); }
  await request("/privacy/withdraw-consent", 200, { token: revoked, method: "POST" });
  await request(`/admin/deletion-requests/${holdItem.id}/start`, 200, { token: admin, method: "POST" });
  await request("/moderation/blocks/511092/block", 200, { token: admin, method: "PUT" });
  await request(route + "/start", 200, { token: admin, method: "POST" });
  const list = async () => (await (await request(`/materials?cityId=${city.id}`, 200)).json()).map(({ id }) => id);
  assert.deepEqual(await list(), [other.id]);
  await complete(400, admin, false);
  await complete(200);
  await complete(200);
  await request("/me", 401, { token: owner });
  await request("/auth/vk", 401, { method: "POST", body: { decision, launchParams: signedLaunch({ vk_user_id: subject }) } });
  const fallback = spawnSync(process.execPath, ["-e", "require('./rollback-readonly').openReadOnlyApi(process.argv[1]).close()", snapshot],
    { cwd: __dirname, encoding: "utf8", env: { ...process.env, ...ledgerEnv } });
  assert.match(fallback.stderr, /Резервный режим закрыт/);
  server.kill();
  await serverClosed;
  server = null;
  await fs.copyFile(snapshot, filename);
  await restartServer();
  assert.deepEqual(await list(), [other.id]);
  await request("/me", 401, { token: revoked });
  await request("/me", 401, { token: owner });
  await request("/me", 401, { token: held });
  await request("/cities", 403, { token: neighbour, method: "POST", body: { name: "Закрытая запись", x: 1, y: 1 } });
  assert.ok((await (await request("/cities", 200)).json()).some(({ id }) => id === city.id));
  const reports = await (await request("/moderation/reports", 200, { token: admin })).json();
  assert.ok(reports.resolved.some((report) => report.materialId === own.id && report.authorId === "erased"));
  const requests = await (await request("/admin/deletion-requests", 200, { token: admin })).json();
  assert.ok(requests.requests.some((row) => row.id === item.id && row.status === "completed" && row.vkUserId === null));
  const db = new Database(filename, { readonly: true });
  try {
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    assert.deepEqual(db.pragma("integrity_check"), [{ integrity_check: "ok" }]);
  } finally { db.close(); }
});
