const express = require("express");
const Database = require("better-sqlite3");
const { checkReadOnlyErasure } = require("./erasure");

function openReadOnlyApi(databaseFile) {
  const db = new Database(databaseFile, { readonly: true, fileMustExist: true });
  try {
    db.pragma("query_only = ON");
    checkReadOnlyErasure(db);
    const geo = db.pragma("user_version", { simple: true }) === 1;
    const cities = db.prepare(`
      SELECT id, name, x, y ${geo ? ", geonames_id AS geonamesId, region" : ""}
      FROM cities ORDER BY name, id
    `);
    const materials = `
      SELECT m.id, m.city_id AS cityId, c.name AS city, m.title, m.author,
        m.url, m.description, m.created_at AS createdAt
      FROM materials m JOIN cities c ON c.id = m.city_id
    `;
    const hasDeletionHold = db.pragma("table_info(deletion_requests)").some(({ name }) => name === "started_at");
    const visible = hasDeletionHold ? ` WHERE NOT EXISTS (
      SELECT 1 FROM deletion_requests d WHERE d.vk_user_id = m.created_by AND d.started_at IS NOT NULL
    )` : " WHERE 1=1";
    const allMaterials = db.prepare(materials + visible + " ORDER BY m.created_at DESC");
    const cityMaterials = db.prepare(materials + visible + " AND m.city_id = ? ORDER BY m.created_at DESC");
    const app = express();
    app.disable("x-powered-by");
    app.set("json escape", true);
    app.use((req, res, next) => {
      res.set({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      if (req.method === "GET" || req.method === "HEAD") return next();
      res.status(503).json({ code: "READ_ONLY_ROLLBACK", error: "Временно доступен только просмотр каталога." });
    });
    app.get("/api/health", (_req, res) => res.json({ ok: true, mode: "read-only" }));
    app.get("/api/cities", (_req, res) => res.json(cities.all()));
    app.get("/api/materials", (req, res) => {
      const filter = req.query.cityId;
      if (filter === undefined) return res.json(allMaterials.all());
      const id = typeof filter === "string" && /^[1-9][0-9]*$/.test(filter) ? Number(filter) : null;
      if (!Number.isSafeInteger(id)) return res.status(400).json({ error: "Неверный идентификатор города." });
      res.json(cityMaterials.all(id));
    });
    app.use((_req, res) => {
      res.status(503).json({ code: "READ_ONLY_ROLLBACK", error: "Временно доступен только просмотр каталога." });
    });
    app.use((_error, _req, res, _next) => {
      res.status(503).json({ error: "Каталог временно недоступен." });
    });
    return { app, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

if (require.main === module) {
  const [databaseFile, portText] = process.argv.slice(2);
  const port = Number(portText);
  if (!databaseFile || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Укажите файл SQLite и отдельный локальный порт.");
  }
  const { app, close } = openReadOnlyApi(databaseFile);
  const server = app.listen(port, "127.0.0.1");
  server.once("close", close);
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close());
}

module.exports = { openReadOnlyApi };
