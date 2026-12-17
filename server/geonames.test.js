const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const Database = require("better-sqlite3");
const jwt = require("jsonwebtoken");
const { migrateCities, prepareCopy } = require("./migrate-cities");
const { projectPlace, normalizePlaceName } = require("./place-projection");
const { openPlaces } = require("./geonames");
const { importPlaces } = require("./import-geonames");

const cities = [
  [524901, "Москва", 55.75204, 37.61781, 231.6, 171.7],
  [498817, "Санкт-Петербург", 59.93863, 30.31413, 245.4, 118.9],
  [1508291, "Челябинск", 55.1611, 61.42877, 320.1, 263.7],
  [1486209, "Екатеринбург", 56.85733, 60.61529, 325.5, 247.7],
  [554234, "Калининград", 54.70639, 20.51102, 178.5, 95.5],
  [491422, "Сочи", 43.59699, 39.72477, 147.3, 251.6],
  [1496747, "Новосибирск", 55.02259, 82.93175, 425.8, 312.3],
  [2013159, "Якутск", 62.03114, 129.72288, 644.9, 227.5],
  [2013348, "Владивосток", 43.10562, 131.87353, 736.9, 383.5],
  [2127202, "Анадырь", 64.73424, 177.5103, 763.8, 67.6],
];

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "method-map-geo-"));
  t.after(() => {
    for (const entry of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, entry));
    fs.rmdirSync(dir);
  });
  return dir;
}

function legacyDb(file) {
  const db = new Database(file);
  db.exec(`
    CREATE TABLE admins (vk_user_id TEXT PRIMARY KEY, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE cities (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      x REAL NOT NULL, y REAL NOT NULL, created_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE materials (
      id INTEGER PRIMARY KEY AUTOINCREMENT, city_id INTEGER NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
      title TEXT NOT NULL, author TEXT NOT NULL, url TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX cities_test_coords ON cities (x, y);
    INSERT INTO admins (vk_user_id) VALUES ('510002');
    INSERT INTO cities (id, name, x, y, created_by) VALUES (8, 'Берёзовка', 101.25, 202, '510002');
    INSERT INTO materials (id, city_id, title, author, url, created_by)
      VALUES (17, 8, 'Test material', 'Test author', 'https://example.com', '510002');
    INSERT INTO cities (id, name, x, y, created_by) VALUES (90, 'Deleted', 100, 200, '510002');
    DELETE FROM cities WHERE id = 90;
  `);
  return db;
}

function createCatalog(dir) {
  const rows = [];
  const names = [];
  function append(id, label, latitude, longitude, className, code, region, district, population) {
    rows.push([id, label, label, "", latitude, longitude, className, code, "RU", "", region, district, "", "", population].join("\t"));
  }
  append(51, "Первый регион", 52, 40, "A", "ADM1", "01", "", 0);
  append(52, "Второй регион", 52, 40, "A", "ADM1", "02", "", 0);
  append(53, "Первый район", 52, 40, "A", "ADM2", "01", "101", 0);
  for (const [id, name, lat, lon] of cities) append(id, name, lat, lon, "P", "PPL", "01", "101", 100);
  append(991, "Beryozovka", 54, 51, "P", "PPL", "01", "101", 1);
  append(992, "Березовка", 54, 91, "P", "PPL", "02", "", 2);
  append(993, "Берёзовка Северная", 54, 52, "P", "PPL", "01", "", 300);
  names.push([1, 991, "ru", "Берёзовка", "1"].join("\t"));
  for (let index = 0; index < 12; index++) append(1001 + index, "Берег " + index, 54, 53, "P", "PPL", "01", "", 100);
  append(994, "Берёзовка Заброшенная", 54, 52, "P", "PPLQ", "01", "", 300);
  const raw = path.join(dir, "places.txt");
  const alt = path.join(dir, "names.txt");
  const output = path.join(dir, "places.sqlite");
  fs.writeFileSync(raw, rows.join("\n"));
  fs.writeFileSync(alt, names.join("\n"));
  const imported = importPlaces(raw, alt, output);
  assert.equal(imported.places, 25);
  return output;
}

test("Albers regression coordinates match all ten GeoNames cities and wrap the date line", () => {
  for (const [, name, latitude, longitude, x, y] of cities) {
    assert.deepEqual(projectPlace(latitude, longitude), { x, y }, name);
  }
  assert.deepEqual(projectPlace(71, -179), projectPlace(71, 181));
});

test("GeoNames search normalizes case and yo, ranks exact results, preserves homonyms and limits results", (t) => {
  const directory = tempDir(t);
  const catalog = openPlaces(createCatalog(directory));
  try {
    assert.equal(normalizePlaceName("  БЕРЁЗОВКА "), "березовка");
    const result = catalog.search("БЕРЕЗОВКА");
    assert.deepEqual(result.map(({ id }) => id), [992, 991, 993]);
    assert.equal(result[1].district, "Первый район");
    assert.notEqual(result[0].region, result[1].region);
    assert.equal(catalog.search("Бе").length, 10);
    assert.deepEqual(catalog.search("Несуществующий пункт"), []);
    for (const [id, name, , , x, y] of cities) {
      const found = catalog.search(name)[0];
      assert.deepEqual([found.id, found.x, found.y], [id, x, y], name);
    }
  } finally {
    catalog.close();
  }
});

test("copy migration preserves rows, indexes, foreign keys and sequence, and can be repeated", async (t) => {
  const dir = tempDir(t);
  const source = path.join(dir, "source.sqlite");
  const backup = path.join(dir, "backup.sqlite");
  const copy = path.join(dir, "copy.sqlite");
  legacyDb(source).close();
  assert.deepEqual(await prepareCopy(source, backup, copy), { applied: true, repeated: false, version: 1, integrity: "ok" });
  const old = new Database(backup, { readonly: true });
  const working = new Database(source, { readonly: true });
  const migrated = new Database(copy);
  try {
    assert.equal(working.pragma("user_version", { simple: true }), 0);
    const data = (db, sql) => db.prepare(sql).all();
    for (const sql of [
      "SELECT id, name, x, y, created_by, created_at FROM cities ORDER BY id",
      "SELECT * FROM materials ORDER BY id",
      "SELECT * FROM admins ORDER BY vk_user_id",
    ]) assert.deepEqual(data(old, sql), data(migrated, sql));
    assert.deepEqual(migrated.pragma("table_info(cities)").slice(0, 6), old.pragma("table_info(cities)"));
    assert.deepEqual(migrated.pragma("foreign_key_list(materials)"), old.pragma("foreign_key_list(materials)"));
    assert.deepEqual(migrated.pragma("foreign_key_check"), []);
    assert.ok(migrated.pragma("index_list(cities)").some(({ name }) => name === "cities_test_coords"));
    const insert = migrated.prepare("INSERT INTO cities (name,x,y,created_by,geonames_id) VALUES ('Берёзовка', 1, 1, '510002', ?)");
    assert.equal(insert.run(991).lastInsertRowid, 91);
    assert.throws(() => insert.run(991), { code: "SQLITE_CONSTRAINT_UNIQUE" });
    assert.doesNotThrow(() => insert.run(992));
    assert.equal(migrateCities(migrated), false);
  } finally {
    migrated.close();
    working.close();
    old.close();
  }
});

test("migrated API validates GeoNames IDs, warns for manual matches and keeps existing user rights", async (t) => {
  const dir = tempDir(t);
  const catalog = createCatalog(dir);
  const db = legacyDb(path.join(dir, "methodicheskaya-map.db"));
  migrateCities(db);
  db.close();
  const reservation = net.createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  const secret = randomBytes(32).toString("hex");
  const documentsFile = path.join(__dirname, "test-legal-documents.json");
  const migrated = new Database(path.join(dir, "methodicheskaya-map.db"));
  const consent = require("./consent").setupConsent(migrated, documentsFile);
  const grants = new Map(["510002", "510003"].map((id) => [id, consent.issueGrant(id, Math.floor(Date.now() / 1000))]));
  migrated.close();
  const child = spawn(process.execPath, [path.join(__dirname, "index.js")], {
    cwd: dir,
    env: { ...process.env, PORT: String(port), VK_APP_ID: "123", VK_PROTECTED_KEY: "geo-test-key",
      SESSION_SECRET: secret, ADMIN_VK_IDS: "", CORS_ORIGINS: "", TRUSTED_PROXIES: "", GEONAMES_DB: catalog,
      LEGAL_DOCUMENTS_FILE: documentsFile },
    stdio: "ignore",
  });
  const closed = once(child, "close");
  const token = (vkUserId) => jwt.sign({ vkUserId, grantId: grants.get(vkUserId) }, secret,
    { issuer: "methodicheskaya-karta", expiresIn: 60 });
  const administrator = token("510002");
  const member = token("510003");
  async function api(route, status, { method = "GET", body, jwtToken } = {}) {
    const response = await fetch("http://127.0.0.1:" + port + "/api" + route, {
      method,
      headers: { ...(body && { "Content-Type": "application/json" }), ...(jwtToken && { Authorization: "Bearer " + jwtToken }) },
      body: body && JSON.stringify(body),
    });
    assert.equal(response.status, status, method + " " + route);
    return response.json();
  }
  try {
    for (let i = 0;; i++) {
      try { await api("/health", 200); break; } catch (error) {
        if (i >= 30 || error.name !== "TypeError" || child.exitCode !== null) throw error;
        await new Promise((resolve) => setTimeout(resolve, 75));
      }
    }
    await api("/places?q=Be", 401);
    await api("/places?q=x", 400, { jwtToken: member });
    assert.equal((await api("/places?q=" + encodeURIComponent("берёзовка"), 200, { jwtToken: member }))[0].id, 992);
    const post = (body, status) => api("/cities", status, { method: "POST", body, jwtToken: member });
    await post({ geonamesId: 991, x: 0 }, 400);
    await post({ geonamesId: 100000000 }, 404);
    assert.equal((await post({ geonamesId: 991 }, 409)).code, "POSSIBLE_MANUAL_MATCH");
    const first = await post({ geonamesId: 991, confirmExistingName: true }, 201);
    assert.equal((await post({ geonamesId: 991 }, 409)).code, "PLACE_EXISTS");
    const other = await post({ geonamesId: 992, confirmExistingName: true }, 201);
    assert.notEqual(first.region, other.region);
    await api("/cities/8", 403, { method: "PUT", body: { geonamesId: 524901 }, jwtToken: member });
    const existing = (await api("/cities", 200)).find(({ id }) => id === 8);
    assert.deepEqual([existing.x, existing.y], [101.25, 202]);
    const corrected = await api("/cities/8", 200, { method: "PUT", body: { geonamesId: 524901 }, jwtToken: administrator });
    assert.deepEqual([corrected.id, corrected.x, corrected.y], [8, 231.6, 171.7]);
    assert.equal((await api("/materials?cityId=8", 200))[0].id, 17);
  } finally {
    child.kill();
    await closed;
  }
});
