function migrateDeletionRequests(db) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS deletion_requests (
        id INTEGER PRIMARY KEY,
        vk_user_id TEXT NOT NULL UNIQUE,
        requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        started_at TEXT
      );
      CREATE INDEX IF NOT EXISTS deletion_requests_queue ON deletion_requests(started_at, id);
    `);
    if (!db.pragma("table_info(deletion_requests)").some(({ name }) => name === "completed_at")) {
      db.exec("ALTER TABLE deletion_requests ADD COLUMN completed_at TEXT");
    }
  }).immediate();
}

function registerDeletionRequests(app, db, middleware) {
  const { authenticate, authenticateSession, requireAdmin, limitWritesByIp, limitWritesByUser,
    parseRowId, activeAdminCount, isActiveAdmin, erasure, parseJson } = middleware;
  const columns = `id, requested_at AS requestedAt, started_at AS startedAt,
    completed_at AS completedAt,
    CASE WHEN completed_at IS NOT NULL THEN 'completed' WHEN started_at IS NULL THEN 'pending' ELSE 'in_progress' END AS status`;
  const findOwn = db.prepare(`SELECT ${columns} FROM deletion_requests WHERE vk_user_id = ?`);
  const insert = db.prepare(`
    INSERT INTO deletion_requests (vk_user_id) VALUES (?) ON CONFLICT(vk_user_id) DO NOTHING
  `);
  const find = db.prepare("SELECT vk_user_id, started_at, completed_at FROM deletion_requests WHERE id = ?");
  const start = db.prepare("UPDATE deletion_requests SET started_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?");

  app.get("/api/privacy/deletion-request", authenticate, (req, res) => {
    res.json({ request: findOwn.get(req.user.vkUserId) ?? null });
  });

  const submit = db.transaction((userId) => {
    const result = insert.run(userId);
    return { created: Boolean(result.changes), request: findOwn.get(userId) };
  });

  // A moderation ban does not remove access to the user's own privacy request.
  app.post("/api/privacy/deletion-request", limitWritesByIp, authenticateSession, limitWritesByUser, (req, res) => {
    if (Object.keys(req.query).length || req.headers["transfer-encoding"] ||
        (req.headers["content-length"] && req.headers["content-length"] !== "0")) {
      return res.status(400).json({ error: "Запрос на удаление не принимает идентификаторы или другие данные." });
    }
    const { created, request } = submit.immediate(req.user.vkUserId);
    res.status(created ? 201 : 200).json({ request });
  });

  app.get("/api/admin/deletion-requests", authenticate, requireAdmin, (req, res) => {
    const after = req.query.after === undefined ? 0 : parseRowId(req.query.after);
    if (after === null) return res.status(400).json({ error: "Неверная страница заявок." });
    const requests = db.prepare(`
      SELECT ${columns}, CASE WHEN completed_at IS NULL THEN vk_user_id END AS vkUserId FROM deletion_requests
      WHERE id > ? ORDER BY id LIMIT 51
    `).all(after);
    const hasMore = requests.length > 50;
    res.json({ requests: requests.slice(0, 50), next: hasMore ? requests[49].id : null, completionEnabled: erasure.enabled });
  });

  const begin = db.transaction((id, actorId) => {
    if (!isActiveAdmin(actorId)) return 403;
    const request = find.get(id);
    if (!request) return 404;
    if (request.started_at) return 200;
    if (isActiveAdmin(request.vk_user_id) && activeAdminCount.get().count <= 1) return 409;
    start.run(id);
    erasure.recordHold?.(request.vk_user_id);
    return 200;
  });

  const complete = db.transaction((id, actorId) => {
    if (!isActiveAdmin(actorId)) return 403;
    const request = find.get(id);
    if (!request) return 404;
    if (request.completed_at) return 200;
    if (!request.started_at) return 409;
    erasure.complete(request.vk_user_id);
    return 200;
  });
  app.post("/api/admin/deletion-requests/:id/complete", limitWritesByIp, authenticate, limitWritesByUser,
    parseJson, requireAdmin, (req, res) => {
      if (!erasure.enabled) return res.status(503).json({ error: "Исполнение закрыто до подключения реестра удаления." });
      const id = parseRowId(req.params.id);
      if (id === null || req.body?.confirmed !== true) return res.status(400).json({ error: "Подтвердите проверку и исполнение." });
      const status = complete.immediate(id, req.user.vkUserId);
      if (status !== 200) return res.status(status).json({ error: "Заявка недоступна для исполнения." });
      res.json({ ok: true, requestId: id });
    });

  app.post("/api/admin/deletion-requests/:id/start", limitWritesByIp, authenticate, limitWritesByUser, requireAdmin, (req, res) => {
    const id = parseRowId(req.params.id);
    if (id === null) return res.status(400).json({ error: "Неверный номер заявки." });
    const status = begin.immediate(id, req.user.vkUserId);
    if (status === 403) return res.status(403).json({ code: "ADMIN_REQUIRED", error: "Требуются права администратора." });
    if (status === 404) return res.status(404).json({ error: "Заявка не найдена." });
    if (status === 409) return res.status(409).json({ error: "Сначала передайте сопровождение другому действующему администратору." });
    res.json({ ok: true, requestId: id });
  });
}

module.exports = { migrateDeletionRequests, registerDeletionRequests };
