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

before(async () => {
  const reservation = net.createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  workdir = await fs.mkdtemp(path.join(os.tmpdir(), "method-map-auth-"));
  url = `http://127.0.0.1:${port}/api`;
  server = spawn(process.execPath, [path.join(__dirname, "index.js")], {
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
  serverClosed = once(server, "close");
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await request("/health", 200);
      assert.equal((await response.json()).ok, true);
      return;
    } catch (error) {
      if (error.name !== "TypeError" || server.exitCode !== null) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  assert.fail("Test API did not start");
});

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
