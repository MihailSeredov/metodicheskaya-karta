const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHmac, randomBytes } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");
const jwt = require("jsonwebtoken");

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
  const response = await fetch(url + route, {
    method,
    headers: {
      ...headers,
      ...(body && { "Content-Type": "application/json" }),
      ...(token && { Authorization: "Bearer " + token }),
    },
    body: body && JSON.stringify(body),
  });
  assert.equal(response.status, expected, method + " " + route);
  return response;
}

async function signIn(id = userId) {
  const response = await request("/auth/vk", 200, {
    method: "POST",
    body: { launchParams: signedLaunch({ vk_user_id: id }), vkUserId: adminId, isAdmin: true },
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
      ADMIN_VK_IDS: adminId,
      CORS_ORIGINS: appOrigin,
      TRUSTED_PROXIES: "",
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
    await request("/auth/vk", 401, { method: "POST", body: { launchParams } });
  }
  for (const vk_ts of [seconds() - 301, seconds() + 90]) {
    const response = await request("/auth/vk", 401, {
      method: "POST", body: { launchParams: signedLaunch({ vk_ts }) },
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
      body: "{}",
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
