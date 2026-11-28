
require("dotenv").config({ quiet: true });

const express = require("express");
const cors = require("cors");
const Database = require("better-sqlite3");
const jwt = require("jsonwebtoken");
const crypto = require("node:crypto");
const querystring = require("node:querystring");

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
  allowedHeaders: ["Authorization", "Content-Type"],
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
const adminIds = commaSeparated(process.env.ADMIN_VK_IDS).filter(validVkId);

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

  return { userId };
}

const selectAdmin = db.prepare("SELECT 1 FROM admins WHERE vk_user_id = ?");

function getUser(vkUserId) {
  return { vkUserId, isAdmin: Boolean(selectAdmin.get(vkUserId)) };
}

function authenticate(req, res, next) {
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

  req.user = getUser(payload.vkUserId);
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user.isAdmin) {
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

// Обмен подписанных параметров VK на короткую серверную сессию.
app.post("/api/auth/vk", limitLogin, parseJson, (req, res) => {
  res.set("Cache-Control", "no-store");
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

  const token = jwt.sign({ vkUserId: launch.userId }, SESSION_SECRET, {
    algorithm: SESSION_ALGORITHM,
    issuer: SESSION_ISSUER,
    expiresIn: SESSION_SECONDS,
  });

  res.json({ token, user: getUser(launch.userId), expiresIn: SESSION_SECONDS });
});

app.get("/api/me", authenticate, (req, res) => {
  res.json({ user: req.user });
});

// Публичный просмотр городов.
app.get("/api/cities", (req, res) => {
  res.json(
    db.prepare("SELECT id, name, x, y FROM cities ORDER BY name").all()
  );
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

const findCity = db.prepare("SELECT id, name, x, y FROM cities WHERE id = ?");

// Добавлять город может пользователь с действительной сессией VK.
app.post("/api/cities", limitWritesByIp, authenticate, limitWritesByUser, parseJson, (req, res) => {
  if (!validCity(req.body)) {
    return res.status(400).json({ error: "Проверьте название и координаты города" });
  }

  const { name, x, y } = req.body;

  try {
    const result = db.prepare(`
      INSERT INTO cities (name, x, y, created_by)
      VALUES (?, ?, ?, ?)
    `).run(name.trim(), x, y, req.user.vkUserId);

    res.status(201).json(
      findCity.get(result.lastInsertRowid)
    );
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return res.status(409).json({ error: "Такой город уже существует" });
    }
    throw error;
  }
});

app.put("/api/cities/:id", limitWritesByIp, authenticate, limitWritesByUser, requireAdmin, parseJson, (req, res) => {
  const id = parseRowId(req.params.id);
  if (id === null || !hasOnlyFields(req.body, ["name", "x", "y"]) || !validCity(req.body)) {
    return res.status(400).json({ error: "Проверьте идентификатор, название и координаты города" });
  }

  const { name, x, y } = req.body;
  try {
    const city = db.prepare(`
      UPDATE cities SET name = ?, x = ?, y = ? WHERE id = ?
      RETURNING id, name, x, y
    `).get(name.trim(), x, y, id);
    if (!city) return res.status(404).json({ error: "Город не найден" });
    res.json(city);
  } catch (error) {
    if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return res.status(409).json({ error: "Такой город уже существует" });
    }
    throw error;
  }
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
    ${cityId ? "WHERE m.city_id = ?" : ""}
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
app.post("/api/materials", limitWritesByIp, authenticate, limitWritesByUser, parseJson, (req, res) => {
  const fields = parseMaterial(req.body);
  if (!fields) {
    return res.status(400).json({ error: "Проверьте поля материала" });
  }
  if (!findCity.get(fields[0])) {
    return res.status(400).json({ error: "Сначала добавьте город" });
  }

  const result = db.prepare(`
    INSERT INTO materials (city_id, title, author, url, description, created_by)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(...fields, req.user.vkUserId);

  res.status(201).json(
    db.prepare("SELECT id, city_id, title, author, url, description, created_at FROM materials WHERE id = ?")
      .get(result.lastInsertRowid)
  );
});

app.put("/api/materials/:id", limitWritesByIp, authenticate, limitWritesByUser, requireAdmin, parseJson, (req, res) => {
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

app.post("/api/admins", limitWritesByIp, authenticate, limitWritesByUser, requireAdmin, parseJson, (req, res) => {
  const suppliedId = req.body?.vkUserId;
  const id = typeof suppliedId === "number" && Number.isSafeInteger(suppliedId)
    ? String(suppliedId)
    : suppliedId;

  if (!validVkId(id)) {
    return res.status(400).json({ error: "Укажите числовой VK ID" });
  }

  const result = insertAdmin.run(id);
  if (!result.changes) {
    return res.status(409).json({ error: "Этот пользователь уже администратор" });
  }
  const admin = db.prepare("SELECT vk_user_id AS vkUserId, created_at AS createdAt FROM admins WHERE vk_user_id = ?").get(id);
  res.status(201).json({ ok: true, admin });
});

const deleteAdmin = db.transaction((id, actorId) => {
  if (!selectAdmin.get(actorId)) return 403;
  if (!selectAdmin.get(id)) return 404;
  if (adminCount.get().count <= 1) return 400;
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
