const { createHash } = require("node:crypto");

function setupMaterialSubmissions(db, findCity) {
  db.transaction(() => {
    if (!db.pragma("table_info(materials)").some(({ name }) => name === "rights_confirmed_at")) {
      db.exec("ALTER TABLE materials ADD COLUMN rights_confirmed_at TEXT");
    }
    db.exec(`
    CREATE TABLE IF NOT EXISTS material_submissions (
      user_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      material_id INTEGER NOT NULL,
      PRIMARY KEY (user_id, request_id)
    );
    `);
  }).immediate();
  const prior = db.prepare("SELECT payload_hash, material_id FROM material_submissions WHERE user_id = ? AND request_id = ?");
  const remember = db.prepare("INSERT INTO material_submissions VALUES (?, ?, ?, ?)");
  const read = db.prepare("SELECT id, city_id, title, author, url, description, created_at FROM materials WHERE id = ?");
  const create = db.prepare(`
    INSERT INTO materials (city_id, title, author, url, description, created_by, rights_confirmed_at)
    VALUES (?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  `);
  return db.transaction((userId, requestId, fields) => {
    const hash = createHash("sha256").update(JSON.stringify(fields)).digest("hex");
    const existing = prior.get(userId, requestId);
    if (existing) {
      if (existing.payload_hash !== hash) return { status: 409, error: "Номер отправки уже связан с другим запросом." };
      const material = read.get(existing.material_id);
      return material ? { status: 200, material } : { status: 410, error: "Материал из этой отправки удалён." };
    }

    if (!findCity.get(fields[0])) return { status: 400, error: "Сначала добавьте город" };
    const id = create.run(...fields, userId).lastInsertRowid;
    remember.run(userId, requestId, hash, id);
    return { status: 201, material: read.get(id) };
  });
}

module.exports = { setupMaterialSubmissions };
