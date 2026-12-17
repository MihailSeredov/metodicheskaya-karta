const reasons = require("./report-reasons.json");

function migrateModeration(db) {
  // Keep the GeoNames schema version and retain report history after catalog deletions.
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS blocked_users (
        vk_user_id TEXT NOT NULL PRIMARY KEY,
        blocked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE TABLE IF NOT EXISTS material_reports (
        id INTEGER PRIMARY KEY,
        material_id INTEGER NOT NULL,
        material_title TEXT NOT NULL,
        material_author_id TEXT NOT NULL,
        reporter_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'dismissed', 'removed')),
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE (material_id, reporter_id)
      );
      CREATE INDEX IF NOT EXISTS material_reports_queue ON material_reports(status, id);
      CREATE TRIGGER IF NOT EXISTS moderation_after_material_delete
      AFTER DELETE ON materials
      BEGIN
        UPDATE material_reports SET status = 'removed'
        WHERE material_id = OLD.id AND status = 'pending';
      END;
    `);
  }).immediate();
}

function registerModeration(app, db, middleware) {
  const { authenticate, requireAdmin, requireUnblocked, limitWritesByIp, limitWritesByUser, parseJson,
    parseRowId, validVkId, rateLimit, isActiveAdmin, activeAdminCount, erasure } = middleware;
  const limitReportByIp = rateLimit(30, (req) => req.ip);
  const limitReportByUser = rateLimit(5, (req) => req.user.vkUserId);
  const material = db.prepare("SELECT title, created_by FROM materials WHERE id = ?");
  const insertReport = db.prepare(`
    INSERT INTO material_reports (material_id, material_title, material_author_id, reporter_id, reason)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT(material_id, reporter_id) DO NOTHING
  `);
  const report = db.prepare("SELECT material_id, status FROM material_reports WHERE id = ?");
  const dismiss = db.prepare("UPDATE material_reports SET status = 'dismissed' WHERE id = ?");
  const removeMaterial = db.prepare("DELETE FROM materials WHERE id = ?");
  const selectBlock = db.prepare("SELECT 1 FROM blocked_users WHERE vk_user_id = ?");
  const insertBlock = db.prepare("INSERT INTO blocked_users (vk_user_id) VALUES (?)");
  const removeBlock = db.prepare("DELETE FROM blocked_users WHERE vk_user_id = ?");
  const moderatorWrite = [limitWritesByIp, authenticate, limitWritesByUser, requireAdmin];

  const submit = db.transaction((id, reporter, reason) => {
    const record = material.get(id);
    if (!record) return 404;
    return insertReport.run(id, record.title, record.created_by, reporter, reason).changes ? 201 : 409;
  });

  app.post("/api/materials/:id/reports", limitReportByIp, authenticate, limitReportByUser, parseJson, requireUnblocked, (req, res) => {
    const id = parseRowId(req.params.id);
    const reason = req.body?.reason;
    if (id === null || typeof reason !== "string" || !Object.hasOwn(reasons, reason) ||
        Object.keys(req.body).length !== 1) {
      return res.status(400).json({ error: "Выберите причину жалобы." });
    }

    const status = submit.immediate(id, req.user.vkUserId, reason);
    if (status === 404) return res.status(404).json({ error: "Материал уже недоступен." });
    if (status === 409) return res.status(409).json({ code: "REPORT_EXISTS", error: "Вы уже отправили жалобу на этот материал." });
    res.status(201).json({ ok: true });
  });

  const reportDetails = `
    SELECT r.id, r.material_id AS materialId, COALESCE(m.title, r.material_title) AS title,
      r.material_author_id AS authorId, r.reason, r.status, r.created_at AS createdAt,
      c.name AS city, m.author AS materialAuthor, m.url AS materialUrl,
      strftime('%Y-%m-%dT%H:%M:%fZ', m.created_at) AS materialCreatedAt
    FROM material_reports r
    LEFT JOIN materials m ON m.id = r.material_id
    LEFT JOIN cities c ON c.id = m.city_id
  `;
  const pendingReports = db.prepare(reportDetails + " WHERE r.status = 'pending' ORDER BY r.id LIMIT 100");
  const resolvedReports = db.prepare(reportDetails + " WHERE r.status != 'pending' ORDER BY r.id DESC LIMIT 100");
  app.get("/api/moderation/reports", authenticate, requireAdmin, (_req, res) => {
    res.json({ pending: pendingReports.all(), resolved: resolvedReports.all() });
  });

  const resolve = db.transaction((id, action, actor) => {
    if (!isActiveAdmin(actor)) return { status: 403 };
    const record = report.get(id);
    if (!record) return { status: 404 };
    if (record.status !== "pending") return { status: 409 };
    if (action === "dismiss") {
      dismiss.run(id);
      return { status: 200 };
    }
    removeMaterial.run(record.material_id);
    return { status: 200, materialId: record.material_id };
  });

  app.post("/api/moderation/reports/:id/:action", ...moderatorWrite, (req, res) => {
    const id = parseRowId(req.params.id);
    const { action } = req.params;
    if (id === null || !["dismiss", "remove"].includes(action)) {
      return res.status(400).json({ error: "Неверное действие с жалобой." });
    }
    const { status, materialId } = resolve.immediate(id, action, req.user.vkUserId);
    if (status === 403) return res.status(403).json({ code: "ADMIN_REQUIRED", error: "Требуются права администратора." });
    if (status === 404) return res.status(404).json({ error: "Жалоба не найдена." });
    if (status === 409) return res.status(409).json({ error: "Жалоба уже рассмотрена. Обновите список." });
    res.json({ ok: true, materialId });
  });

  const updateBlock = db.transaction((id, actor, blocked) => {
    if (!isActiveAdmin(actor)) return 403;
    if (erasure.isErased(id)) return 409;
    if (!blocked) {
      removeBlock.run(id);
      erasure.recordBlock?.(id, false);
      return 200;
    }
    if (selectBlock.get(id)) return 200;
    if (isActiveAdmin(id) && activeAdminCount.get().count <= 1) return 409;
    insertBlock.run(id);
    erasure.recordBlock?.(id, true);
    return 200;
  });

  app.get("/api/moderation/blocks/:id", authenticate, requireAdmin, (req, res) => {
    if (!validVkId(req.params.id)) return res.status(400).json({ error: "Укажите числовой VK ID." });
    res.json({ blocked: Boolean(selectBlock.get(req.params.id)) });
  });

  app.put("/api/moderation/blocks/:id/:action", ...moderatorWrite, (req, res) => {
    const { id, action } = req.params;
    if (!validVkId(id) || !["block", "unblock"].includes(action)) {
      return res.status(400).json({ error: "Укажите числовой VK ID и действие." });
    }
    const blocked = action === "block";
    const status = updateBlock.immediate(id, req.user.vkUserId, blocked);
    if (status === 403) return res.status(403).json({ code: "ADMIN_REQUIRED", error: "Требуются права администратора." });
    if (status === 409) return res.status(409).json({ error: "Нельзя заблокировать последнего действующего администратора." });
    res.json({ ok: true, blocked });
  });
}

module.exports = { migrateModeration, registerModeration };
