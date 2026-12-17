
require("dotenv").config({ quiet: true });

const express = require("express");
const cors = require("cors");
const Database = require("better-sqlite3");
const jwt = require("jsonwebtoken");
const crypto = require("node:crypto");
const querystring = require("node:querystring");
const { openPlaces } = require("./geonames");
const { normalizePlaceName } = require("./place-projection");
const { migrateModeration, registerModeration } = require("./moderation");
const { migrateDeletionRequests, registerDeletionRequests } = require("./deletion-requests");
const { setupConsent } = require("./consent");
const { setupMaterialSubmissions } = require("./material-submissions");
const { setupErasure } = require("./erasure");

const app = express();
const PORT = Number(process.env.PORT) || 3001;

const { VK_APP_ID, VK_PROTECTED_KEY, SESSION_SECRET } = process.env;
const SESSION_ISSUER = "methodicheskaya-karta";
const SESSION_ALGORITHM = "HS256";
const SESSION_SECONDS = 8 * 60 * 60;
const VK_LAUNCH_MAX_AGE_SECONDS = 300;
const VK_CLOCK_SKEW_SECONDS = 30;

function validVkId(value) {
  return typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value);
}

function commaSeparated(value) {
  return (value || "").split(",").map((item) => item.trim()).filter(Boolean);
}

if (!validVkId(VK_APP_ID) || !VK_PROTECTED_KEY ||
    !SESSION_SECRET || Buffer.byteLength(SESSION_SECRET) < 32 ||
    SESSION_SECRET === VK_PROTECTED_KEY) {
  throw new Error("Укажите VK_APP_ID, VK_PROTECTED_KEY и отдельный SESSION_SECRET длиной не менее 32 байт.");
}

const allowedOrigins = commaSeparated(process.env.CORS_ORIGINS);
for (const origin of allowedOrigins) {
  const url = URL.canParse(origin) ? new URL(origin) : null;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.origin !== origin) {
    throw new Error("CORS_ORIGINS должен содержать точные HTTP(S) origin через запятую.");
  }
}

const trustedProxies = commaSeparated(process.env.TRUSTED_PROXIES);
if (trustedProxies.length) app.set("trust proxy", trustedProxies);
app.disable("x-powered-by");
app.set("json escape", true);
app.use(cors({
  origin: allowedOrigins,
  methods: ["GET", "POST", "PUT", "DELETE"],
  allowedHeaders: ["Authorization", "Content-Type", "Idempotency-Key"],
  exposedHeaders: ["Retry-After"],
}));
app.use("/api", (req, res, next) => {
  res.set("X-Content-Type-Options", "nosniff");
  next();
});

function rateLimit(limit, keyFor) {
  const entries = new Map();
  const windowMs = 60_000;
  let resetAt = 0;

  return (req, res, next) => {
    const now = Date.now();
    if (now >= resetAt) {
      entries.clear();
      resetAt = now + windowMs;
    }
    const key = keyFor(req);
    const count = entries.get(key) || 0;
    if (count >= limit || (!count && entries.size >= 10_000)) {
      res.set("Retry-After", String(Math.ceil((resetAt - now) / 1000)));
      return res.status(429).json({ error: "Слишком много запросов. Повторите позже." });
    }
    entries.set(key, count + 1);
    next();
  };
}

const limitLogin = rateLimit(15, (req) => req.ip);
const limitWritesByIp = rateLimit(120, (req) => req.ip);
const limitWritesByUser = rateLimit(30, (req) => req.user.vkUserId);
const parseJson = express.json({ limit: "50kb" });

const db = new Database("methodicheskaya-map.db");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS admins (
    vk_user_id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS cities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    x REAL NOT NULL,
    y REAL NOT NULL,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS materials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    city_id INTEGER NOT NULL REFERENCES cities(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    url TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

// Первоначальные администраторы задаются в .env.
migrateModeration(db);
migrateDeletionRequests(db);
const consent = setupConsent(db, process.env.LEGAL_DOCUMENTS_FILE);
const saveMaterial = setupMaterialSubmissions(db, db.prepare("SELECT 1 FROM cities WHERE id = ?"));
const erasure = setupErasure(db);
const adminIds = commaSeparated(process.env.ADMIN_VK_IDS).filter((id) => validVkId(id) && !erasure.isErased(id));

const insertAdmin = db.prepare(
  "INSERT OR IGNORE INTO admins (vk_user_id) VALUES (?)"
);

const adminCount = db.prepare("SELECT COUNT(*) AS count FROM admins");
const seedAdmins = db.transaction(() => {
  if (adminCount.get().count) return;
  for (const id of adminIds) insertAdmin.run(id);
});
seedAdmins.immediate();

// Проверяем подпись параметров запуска VK Mini Apps.
function verifyLaunchParams(rawParams) {
  if (typeof rawParams !== "string" || rawParams.length > 20000) {
    return null;
  }

  const params = new URLSearchParams(rawParams);
  const sign = params.get("sign");
  if (params.getAll("sign").length !== 1 || !/^[A-Za-z0-9_-]{43}$/.test(sign || "")) {
    return null;
  }

  const signed = new URLSearchParams();
  for (const [key, value] of params) {
    if (!key.startsWith("vk_")) continue;
    if (signed.has(key)) return null;
    signed.append(key, value);
  }

  const userId = signed.get("vk_user_id");
  const timestamp = signed.get("vk_ts");
  if (signed.get("vk_app_id") !== VK_APP_ID || !validVkId(userId) ||
      !/^[1-9][0-9]{0,15}$/.test(timestamp || "")) {
    return null;
  }

  const expected = crypto.createHmac("sha256", VK_PROTECTED_KEY)
    .update(querystring.stringify(Object.fromEntries(
      [...signed].sort(([a], [b]) => a.localeCompare(b, "en")),
    )))
    .digest("base64url");
  if (!crypto.timingSafeEqual(Buffer.from(sign), Buffer.from(expected))) return null;

  const age = Math.floor(Date.now() / 1000) - Number(timestamp);
  if (age > VK_LAUNCH_MAX_AGE_SECONDS || age < -VK_CLOCK_SKEW_SECONDS) {
    return { expired: true };
  }

  return { userId, timestamp: Number(timestamp) };
}

const selectAdmin = db.prepare("SELECT 1 FROM admins WHERE vk_user_id = ?");
const selectBlock = db.prepare("SELECT 1 FROM blocked_users WHERE vk_user_id = ?");
const deletionHold = db.prepare("SELECT 1 FROM deletion_requests WHERE vk_user_id = ? AND started_at IS NOT NULL");
const selectDeletionHold = { get: (id) => erasure.isErased(id) || erasure.isHeld?.(id) || deletionHold.get(id) };
const activeAdminCount = db.prepare(`
  SELECT COUNT(*) AS count FROM admins
  WHERE NOT EXISTS (SELECT 1 FROM blocked_users WHERE vk_user_id = admins.vk_user_id)
  AND NOT EXISTS (SELECT 1 FROM deletion_requests WHERE vk_user_id = admins.vk_user_id AND started_at IS NOT NULL)
`);

function isActiveAdmin(id) {
  return Boolean(selectAdmin.get(id) && !isBlocked(id) && !selectDeletionHold.get(id));
}

function isBlocked(id) {
  return Boolean(selectBlock.get(id) || erasure.isBlocked?.(id));
}

function getUser(vkUserId) {
  const blocked = isBlocked(vkUserId);
  return { vkUserId, isAdmin: Boolean(!blocked && selectAdmin.get(vkUserId)), ...(blocked && { blocked }) };
}

function rejectDeletionHold(res) {
  return res.status(401).json({
    code: "DELETION_IN_PROGRESS",
    error: "Запрос на удаление данных принят в работу. Вход приостановлен. За статусом можно обратиться в поддержку.",
  });
}

function requireUnblocked(req, res, next) {
  if (selectDeletionHold.get(req.user.vkUserId)) return rejectDeletionHold(res);
  if (!consent.isActive(req.user.vkUserId, req.grantId)) return rejectSessionConsent(res, req.user.vkUserId, req.grantId);
  if (isBlocked(req.user.vkUserId)) {
    return res.status(403).json({ code: "USER_BLOCKED", error: "Изменения недоступны: пользователь заблокирован." });
  }
  next();
}

function rejectConsent(res, status = 401, code = "CONSENT_REQUIRED") {
  return res.status(status).json({
    code, error: "Для входа подтвердите действующую редакцию документов и согласие.",
  });
}

function rejectSessionConsent(res, vkUserId, grantId) {
  return rejectConsent(res, 401, consent.isRenewable(vkUserId, grantId) ? "CONSENT_UPDATED" : "CONSENT_REQUIRED");
}

function readSession(req, res, next) {
  res.set("Cache-Control", "no-store");
  const token = /^Bearer ([^\s]+)$/i.exec(req.get("Authorization") || "")?.[1];
  let payload;

  try {
    payload = jwt.verify(token, SESSION_SECRET, {
      algorithms: [SESSION_ALGORITHM],
      issuer: SESSION_ISSUER,
      maxAge: SESSION_SECONDS,
    });
  } catch (error) {
    if (error.name === "TokenExpiredError") {
      return res.status(401).json({ code: "SESSION_EXPIRED", error: "Сессия завершилась. Откройте приложение заново через ВКонтакте." });
    }
    return res.status(401).json({ error: "Войдите через ВКонтакте" });
  }

  if (!validVkId(payload.vkUserId) || !Number.isInteger(payload.iat) ||
      !Number.isInteger(payload.exp) || payload.exp <= payload.iat ||
      payload.exp - payload.iat > SESSION_SECONDS ||
      payload.iat > Math.floor(Date.now() / 1000)) {
    return res.status(401).json({ error: "Недействительная сессия" });
  }

  if (selectDeletionHold.get(payload.vkUserId)) return rejectDeletionHold(res);
  req.session = payload;
  next();
}

function authenticateSession(req, res, next) {
  readSession(req, res, () => {
    const payload = req.session;
    if (!consent.isActive(payload.vkUserId, payload.grantId)) {
      return rejectSessionConsent(res, payload.vkUserId, payload.grantId);
    }
    req.grantId = payload.grantId;
    req.user = getUser(payload.vkUserId);
    next();
  });
}

function authenticate(req, res, next) {
  if (req.method === "GET" || req.method === "HEAD") return authenticateSession(req, res, next);
  return authenticateSession(req, res, () => requireUnblocked(req, res, next));
}

function requireAdmin(req, res, next) {
  if (!isActiveAdmin(req.user.vkUserId)) {
    return res.status(403).json({ code: "ADMIN_REQUIRED", error: "Требуются права администратора" });
  }
  next();
}

function validHttpUrl(value) {
  // oxlint-disable-next-line eslint/no-control-regex -- URL parsing strips some control characters.
  if (typeof value !== "string" || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) {
    return false;
  }

  const url = URL.canParse(value.trim()) ? new URL(value.trim()) : null;
  return Boolean(url && ["http:", "https:"].includes(url.protocol) &&
    !url.username && !url.password);
}

function parseRowId(value) {
  if (typeof value === "string" && /^[1-9][0-9]*$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

app.get("/api/health", (req, res) => {
  res.json({ ok: true, service: "methodicheskaya-karta" });
});

app.get("/api/legal/documents", (_req, res) => {
  res.set("Cache-Control", "no-store");
  if (!consent.isCurrent()) return res.status(503).json({ error: "Документы пока недоступны." });
  res.json(consent.pack);
});

// Обмен подписанных параметров VK на короткую серверную сессию.
app.post("/api/auth/vk", limitLogin, parseJson, (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!consent.matches(req.body?.decision)) return rejectConsent(res, 409);
  const launch = verifyLaunchParams(req.body?.launchParams);

  if (!launch) {
    return res.status(401).json({
      error: "Не удалось проверить подпись VK. Откройте приложение через ВКонтакте.",
    });
  }

  if (launch.expired) {
    return res.status(401).json({
      code: "VK_LAUNCH_EXPIRED",
      error: "Срок действия параметров запуска истёк. Откройте приложение заново через ВКонтакте.",
    });
  }

  if (selectDeletionHold.get(launch.userId)) return rejectDeletionHold(res);
  if (launch.timestamp <= Math.floor((erasure.lastWithdrawal?.(launch.userId) ?? 0) / 1000)) {
    return res.status(401).json({ error: "Откройте витрину заново через ВКонтакте после отзыва согласия." });
  }
  const grantId = consent.issueGrant(launch.userId, launch.timestamp);
  if (!grantId) {
    return res.status(401).json({ error: "Откройте витрину заново через ВКонтакте после отзыва согласия." });
  }
  return sendSession(res, launch.userId, grantId);
});

function sendSession(res, vkUserId, grantId, previousExpiry) {
  const iat = Math.floor(Date.now() / 1000);
  const exp = previousExpiry ?? iat + SESSION_SECONDS;
  if (exp <= iat) return res.status(401).json({ code: "SESSION_EXPIRED", error: "Сессия завершилась." });
  const token = jwt.sign({ vkUserId, grantId, iat, exp }, SESSION_SECRET, {
    algorithm: SESSION_ALGORITHM,
    issuer: SESSION_ISSUER,
  });

  return res.json({ token, user: getUser(vkUserId), expiresIn: exp - iat });
}

app.post("/api/auth/reaccept", limitLogin, parseJson, readSession, (req, res) => {
  if (!consent.matches(req.body?.decision)) return rejectConsent(res, 409);
  const { vkUserId, grantId, exp } = req.session;
  const renewed = consent.renewGrant(vkUserId, grantId);
  if (!renewed) return rejectConsent(res);
  return sendSession(res, vkUserId, renewed, exp);
});

const withdrawConsent = db.transaction((userId) => {
  const time = Date.now();
  consent.withdraw(userId, time);
  erasure.recordWithdrawal?.(userId, time);
});
app.post("/api/privacy/withdraw-consent", limitWritesByIp, authenticateSession, limitWritesByUser, (req, res) => {
  withdrawConsent.immediate(req.user.vkUserId);
  res.json({ ok: true });
});

app.get("/api/me", authenticate, (req, res) => {
  res.json({ user: req.user });
});


const geoSchema = db.pragma("user_version", { simple: true }) === 1;
const places = openPlaces();
const cityColumns = "id, name, x, y" + (geoSchema ? ", geonames_id AS geonamesId, region" : "");
const listCities = db.prepare("SELECT " + cityColumns + " FROM cities ORDER BY name, id");
const findCity = db.prepare("SELECT " + cityColumns + " FROM cities WHERE id = ?");

app.get("/api/cities", (req, res) => res.json(listCities.all()));

app.get("/api/places", authenticate, (req, res) => {
  const { q } = req.query;
  if (typeof q !== "string" || q.length > 100 || normalizePlaceName(q).length < 2) {
    return res.status(400).json({ error: "Введите от 2 до 100 символов для поиска" });
  }
  if (!places) return res.status(503).json({ error: "Справочник населённых пунктов недоступен" });
  res.json(places.search(q));
});

function validCity(body) {
  const { name, x, y } = body || {};
  return typeof name === "string" && Boolean(name.trim()) &&
    name.trim().length <= 100 &&
    Number.isFinite(x) && Number.isFinite(y) &&
    x >= 0 && x <= 960 && y >= 0 && y <= 410;
}

function hasOnlyFields(body, fields) {
  return body && !Array.isArray(body) && Object.keys(body).every((key) => fields.includes(key));
}

function cityFailure(status, error, code) {
  return { status, body: { error, code } };
}

const manualFields = ["name", "x", "y"];
const geoFields = ["geonamesId", "confirmExistingName"];
const existingByGeoId = geoSchema ? db.prepare("SELECT id FROM cities WHERE geonames_id = ?") : null;
const manualCities = geoSchema ? db.prepare("SELECT id, name FROM cities WHERE geonames_id IS NULL") : null;

const saveCity = db.transaction((body, id, actor) => {
  const current = id === null ? null : findCity.get(id);
  if (id !== null && !current) return cityFailure(404, "Город не найден");

  let fields;
  let metadata = current?.geonamesId ? { id: current.geonamesId, region: current.region } : null;
  if (Object.hasOwn(body || {}, "geonamesId")) {
    if (!hasOnlyFields(body, geoFields) || !Number.isSafeInteger(body.geonamesId) ||
        body.geonamesId <= 0 || (body.confirmExistingName !== undefined && typeof body.confirmExistingName !== "boolean")) {
      return cityFailure(400, "Неверные данные населённого пункта");
    }
    if (!geoSchema || !places) return cityFailure(503, "Сохранение из GeoNames пока недоступно");
    const place = places.byId(body.geonamesId);
    if (!place) return cityFailure(404, "Населённый пункт не найден");
    const linked = existingByGeoId.get(place.id);
    if (linked && linked.id !== id) return cityFailure(409, "Этот населённый пункт уже добавлен", "PLACE_EXISTS");
    const aliases = new Set(places.aliases(place.id));
    const possibleMatch = manualCities.all().some((city) =>
      city.id !== id && aliases.has(normalizePlaceName(city.name)),
    );
    if (possibleMatch && !body.confirmExistingName) {
      return cityFailure(409, "Есть запись с таким названием, добавленная вручную. Проверьте, относится ли она к этому населённому пункту.", "POSSIBLE_MANUAL_MATCH");
    }
    fields = [place.name, place.x, place.y];
    metadata = place;
  } else {
    if (!hasOnlyFields(body, manualFields) || !validCity(body)) {
      return cityFailure(400, "Проверьте название и координаты города");
    }
    fields = [body.name.trim(), body.x, body.y];
    if (manualCities && !metadata && manualCities.all().some((city) =>
      city.id !== id && normalizePlaceName(city.name) === normalizePlaceName(fields[0]),
    )) {
      return cityFailure(409, "Город с таким названием уже добавлен вручную");
    }
  }

  if (id === null) {
    const columns = geoSchema ? "name, x, y, created_by, geonames_id, region" : "name, x, y, created_by";
    const values = geoSchema ? "?, ?, ?, ?, ?, ?" : "?, ?, ?, ?";
    const params = [...fields, actor];
    if (geoSchema) params.push(metadata?.id ?? null, metadata?.region ?? null);
    const result = db.prepare("INSERT INTO cities (" + columns + ") VALUES (" + values + ")").run(...params);
    return { status: 201, body: findCity.get(result.lastInsertRowid) };
  }

  const fieldsSql = "name = ?, x = ?, y = ?" + (geoSchema ? ", geonames_id = ?, region = ?" : "");
  if (geoSchema) fields.push(metadata?.id ?? null, metadata?.region ?? null);
  db.prepare("UPDATE cities SET " + fieldsSql + " WHERE id = ?").run(...fields, id);
  return { status: 200, body: findCity.get(id) };
});

function sendCity(req, res, id) {
  try {
    const result = saveCity.immediate(req.body, id, req.user.vkUserId);
    return res.status(result.status).json(result.body);
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return res.status(409).json({ error: "Такой населённый пункт уже существует" });
    }
    throw error;
  }
}

app.post("/api/cities", limitWritesByIp, authenticate, limitWritesByUser, parseJson, requireUnblocked, (req, res) => {
  sendCity(req, res, null);
});

app.put("/api/cities/:id", limitWritesByIp, authenticate, limitWritesByUser, parseJson, requireUnblocked, requireAdmin, (req, res) => {
  const id = parseRowId(req.params.id);
  if (id === null) return res.status(400).json({ error: "Неверный идентификатор города" });
  sendCity(req, res, id);
});

const deleteCity = db.transaction((id, expectedCount) => {
  if (!findCity.get(id)) return 404;
  if (expectedCount !== undefined &&
      db.prepare("SELECT COUNT(*) AS count FROM materials WHERE city_id = ?").get(id).count !== expectedCount) {
    return 409;
  }
  db.prepare("DELETE FROM cities WHERE id = ?").run(id);
  return 200;
});

// Удалять город и его материалы может только администратор.
app.delete("/api/cities/:id", limitWritesByIp, authenticate, limitWritesByUser, requireAdmin, (req, res) => {
  const id = parseRowId(req.params.id);
  if (id === null) return res.status(400).json({ error: "Неверный идентификатор" });

  const rawCount = req.query.expectedMaterialCount;
  const expectedCount = rawCount === undefined ? undefined
    : typeof rawCount === "string" && /^(0|[1-9][0-9]*)$/.test(rawCount) ? Number(rawCount) : NaN;
  if (expectedCount !== undefined && !Number.isSafeInteger(expectedCount)) {
    return res.status(400).json({ error: "Неверное количество связанных материалов" });
  }

  const status = deleteCity.immediate(id, expectedCount);
  if (status === 409) {
    return res.status(409).json({
      code: "MATERIAL_COUNT_CHANGED",
      error: "Количество материалов изменилось. Проверьте обновлённый список и подтвердите удаление снова.",
    });
  }
  if (status === 404) {
    return res.status(404).json({ error: "Город не найден" });
  }

  res.json({ ok: true });
});

// Публичный просмотр материалов.
app.get("/api/materials", (req, res) => {
  const filter = req.query.cityId;
  const cityId = parseRowId(filter);
  if (filter !== undefined && cityId === null) {
    return res.status(400).json({ error: "Неверный идентификатор города" });
  }

  const query = `
    SELECT m.id, m.city_id AS cityId, c.name AS city,
           m.title, m.author, m.url, m.description, m.created_at AS createdAt
    FROM materials m
    JOIN cities c ON c.id = m.city_id
    WHERE NOT EXISTS (
      SELECT 1 FROM deletion_requests d WHERE d.vk_user_id = m.created_by AND d.started_at IS NOT NULL
    ) ${cityId ? "AND m.city_id = ?" : ""}
    ORDER BY m.created_at DESC
  `;

  res.json(
    cityId
      ? db.prepare(query).all(cityId)
      : db.prepare(query).all()
  );
});

function parseMaterial(body) {
  const { title, author, url, description = "" } = body || {};
  const cityId = parseRowId(body?.cityId);
  if (cityId === null ||
      typeof title !== "string" || !title.trim() || title.length > 200 ||
      typeof author !== "string" || !author.trim() || author.length > 150 ||
      !validHttpUrl(url) ||
      typeof description !== "string" || description.length > 3000) {
    return null;
  }
  return [cityId, title.trim(), author.trim(), url.trim(), description.trim()];
}

// Добавлять материал может пользователь с действительной сессией VK.
app.post("/api/materials", limitWritesByIp, authenticate, limitWritesByUser, parseJson, requireUnblocked, (req, res) => {
  if (req.body?.publicationRightsConfirmed !== true) {
    return res.status(400).json({ code: "PUBLICATION_RIGHTS_REQUIRED", error: "Подтвердите права на материал и основания для публикации сведений об авторе." });
  }
  const fields = parseMaterial(req.body);
  if (!fields) {
    return res.status(400).json({ error: "Проверьте поля материала" });
  }
  const requestId = req.get("Idempotency-Key");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId || "")) {
    return res.status(400).json({ error: "Укажите корректный номер отправки материала." });
  }
  const { status, material, error } = saveMaterial.immediate(req.user.vkUserId, requestId.toLowerCase(), fields);
  res.status(status).json(material ?? { error });
});

app.put("/api/materials/:id", limitWritesByIp, authenticate, limitWritesByUser, parseJson, requireUnblocked, requireAdmin, (req, res) => {
  const id = parseRowId(req.params.id);
  const fields = parseMaterial(req.body);
  if (id === null || !fields || typeof req.body.description !== "string" ||
      !hasOnlyFields(req.body, ["cityId", "title", "author", "url", "description"])) {
    return res.status(400).json({ error: "Проверьте идентификатор и поля материала" });
  }

  try {
    const material = db.prepare(`
      UPDATE materials SET city_id = ?, title = ?, author = ?, url = ?, description = ?
      WHERE id = ? RETURNING id, city_id AS cityId, title, author, url,
        description, created_at AS createdAt
    `).get(...fields, id);
    if (!material) return res.status(404).json({ error: "Материал не найден" });
    res.json(material);
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_FOREIGNKEY") {
      return res.status(400).json({ error: "Выбранный город не существует" });
    }
    throw error;
  }
});

// Удаление материала доступно только администраторам.
app.delete("/api/materials/:id", limitWritesByIp, authenticate, limitWritesByUser, requireAdmin, (req, res) => {
  const id = parseRowId(req.params.id);
  if (id === null) return res.status(400).json({ error: "Неверный идентификатор" });

  const result = db.prepare("DELETE FROM materials WHERE id = ?").run(id);

  if (!result.changes) {
    return res.status(404).json({ error: "Материал не найден" });
  }

  res.json({ ok: true });
});

// Управление списком администраторов.
app.get("/api/admins", authenticate, requireAdmin, (req, res) => {
  res.json(db.prepare(
    "SELECT vk_user_id AS vkUserId, created_at AS createdAt FROM admins ORDER BY created_at"
  ).all());
});

app.post("/api/admins", limitWritesByIp, authenticate, limitWritesByUser, parseJson, requireUnblocked, requireAdmin, (req, res) => {
  const suppliedId = req.body?.vkUserId;
  const id = typeof suppliedId === "number" && Number.isSafeInteger(suppliedId)
    ? String(suppliedId)
    : suppliedId;

  if (!validVkId(id)) {
    return res.status(400).json({ error: "Укажите числовой VK ID" });
  }

  if (erasure.isErased(id) || erasure.isHeld?.(id)) return res.status(409).json({ error: "Доступ пользователя прекращён." });
  const result = insertAdmin.run(id);
  if (!result.changes) {
    return res.status(409).json({ error: "Этот пользователь уже администратор" });
  }
  const admin = db.prepare("SELECT vk_user_id AS vkUserId, created_at AS createdAt FROM admins WHERE vk_user_id = ?").get(id);
  res.status(201).json({ ok: true, admin });
});

const deleteAdmin = db.transaction((id, actorId) => {
  if (!isActiveAdmin(actorId)) return 403;
  if (!selectAdmin.get(id)) return 404;
  if (isActiveAdmin(id) && activeAdminCount.get().count <= 1) return 400;
  db.prepare("DELETE FROM admins WHERE vk_user_id = ?").run(id);
  return 200;
});

app.delete("/api/admins/:vkUserId", limitWritesByIp, authenticate, limitWritesByUser, requireAdmin, (req, res) => {
  const id = req.params.vkUserId;

  if (!validVkId(id)) {
    return res.status(400).json({ error: "Неверный VK ID" });
  }

  const status = deleteAdmin.immediate(id, req.user.vkUserId);
  if (status === 403) {
    return res.status(403).json({ code: "ADMIN_REQUIRED", error: "Требуются права администратора" });
  }
  if (status === 404) return res.status(404).json({ error: "Администратор не найден" });
  if (status === 400) {
    return res.status(400).json({ error: "Нельзя удалить последнего администратора" });
  }

  res.json({ ok: true });
});

registerModeration(app, db, {
  authenticate, requireAdmin, requireUnblocked, limitWritesByIp, limitWritesByUser, parseJson,
  parseRowId, validVkId, rateLimit, isActiveAdmin, activeAdminCount, erasure,
});
registerDeletionRequests(app, db, {
  authenticate, authenticateSession, requireAdmin, limitWritesByIp, limitWritesByUser, parseRowId, activeAdminCount, isActiveAdmin,
  erasure, parseJson,
});

app.use((error, req, res, _next) => {
  if (error.status >= 400 && error.status < 500) {
    return res.status(error.status).json({ error: "Некорректный запрос" });
  }
  console.error("Ошибка API", { method: req.method, type: error.name });
  res.status(500).json({ error: "Внутренняя ошибка сервера" });
});

app.listen(PORT, () => {
  console.log(`Сервер запущен: http://localhost:${PORT}`);
});
