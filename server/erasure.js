const { createHmac } = require("node:crypto");
const { realpathSync } = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");

const storage = process.env.ERASURE_LEDGER_FILE;
const secret = process.env.ERASURE_HMAC_KEY;
const ledgerRequired = process.env.NODE_ENV === "production";
const identifiers = [
  ["admins", "vk_user_id"], ["blocked_users", "vk_user_id"], ["consent_grants", "vk_user_id"],
  ["deletion_requests", "vk_user_id"], ["cities", "created_by"], ["materials", "created_by"],
  ["material_submissions", "user_id"], ["material_reports", "reporter_id"], ["material_reports", "material_author_id"],
];

function digest(value) {
  return createHmac("sha256", secret).update(value).digest("hex");
}

function checkConfig() {
  if (!storage || !path.isAbsolute(storage) || !/^[0-9a-f]{64}$/i.test(secret || "")) {
    throw new Error("Укажите отдельный абсолютный путь реестра удаления и ключ ERASURE_HMAC_KEY из 64 hex-символов.");
  }
}

function initializeLedger() {
  checkConfig();
  const { openSync, closeSync } = require("node:fs");
  closeSync(openSync(storage, "wx", 0o600));
  const db = new Database(storage, { fileMustExist: true });
  try {
    db.transaction(() => {
      db.exec(`CREATE TABLE metadata (key_check TEXT NOT NULL, revision INTEGER NOT NULL, bootstrapped INTEGER NOT NULL);
        CREATE TABLE erasures (subject TEXT PRIMARY KEY NOT NULL);
        CREATE TABLE access_state (subject TEXT PRIMARY KEY NOT NULL, held_at INTEGER, withdrawn_at INTEGER, blocked INTEGER);`);
      db.prepare("INSERT INTO metadata VALUES (?, 0, 0)").run(digest("erasure-ledger-key"));
    }).immediate();
  } finally {
    db.close();
  }
}

function validateLedger(db, schema = "main") {
  if (db.prepare(`SELECT key_check FROM ${schema}.metadata`).get()?.key_check !== digest("erasure-ledger-key")) {
    throw new Error("Ключ реестра удаления не соответствует сохранённому реестру.");
  }
}

function hasReceiptTable(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'erasure_applied'").get());
}

function receipts(db) {
  return new Set(hasReceiptTable(db) ? db.prepare("SELECT subject FROM erasure_applied").pluck().all() : []);
}

function revision(db) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'erasure_access_applied'").get();
  return exists ? db.prepare("SELECT revision FROM erasure_access_applied WHERE id = 1").get()?.revision ?? 0 : 0;
}

function checkReadOnlyErasure(db) {
  const applied = receipts(db);
  if (!ledgerRequired && !storage && !secret && applied.size === 0 && revision(db) === 0) return;
  checkConfig();
  const ledger = new Database(storage, { readonly: true, fileMustExist: true });
  try {
    validateLedger(ledger);
    const subjects = ledger.prepare("SELECT subject FROM erasures").pluck().all();
    const state = ledger.prepare("SELECT revision, bootstrapped FROM metadata").get();
    if (subjects.length !== applied.size || subjects.some((subject) => !applied.has(subject)) ||
        !state.bootstrapped || revision(db) !== state.revision) {
      throw new Error("Копия SQLite не сверена с реестром удаления. Резервный режим закрыт.");
    }
  } finally {
    ledger.close();
  }
}

function setupErasure(db) {
  if (!ledgerRequired && !storage && !secret && receipts(db).size === 0 && revision(db) === 0) {
    return { enabled: false, isErased: () => false };
  }
  checkConfig();
  if (realpathSync(storage) === realpathSync(db.name)) throw new Error("Реестр удаления должен быть отдельной базой.");
  db.prepare("ATTACH DATABASE ? AS ledger").run(storage);
  validateLedger(db, "ledger");
  for (const schema of ["main", "ledger"]) {
    if (db.pragma(`${schema}.journal_mode`, { simple: true }) !== "delete") {
      throw new Error("Для атомарного удаления обеим базам нужен SQLite journal_mode=delete.");
    }
    db.pragma(`${schema}.synchronous = FULL`);
  }
  db.pragma("main.secure_delete = ON");
  db.exec(`CREATE TABLE IF NOT EXISTS erasure_applied (subject TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE IF NOT EXISTS erasure_access_applied (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);`);
  const checkpoint = db.prepare(`INSERT INTO erasure_access_applied VALUES (1, (SELECT revision FROM ledger.metadata))
    ON CONFLICT(id) DO UPDATE SET revision = excluded.revision`);
  const increment = db.prepare("UPDATE ledger.metadata SET revision = revision + 1");
  const access = db.prepare("SELECT held_at, withdrawn_at, blocked FROM ledger.access_state WHERE subject = ?");
  const hold = db.prepare(`INSERT INTO ledger.access_state(subject, held_at) VALUES (?, ?)
    ON CONFLICT(subject) DO UPDATE SET held_at = excluded.held_at`);
  const withdrawal = db.prepare(`INSERT INTO ledger.access_state(subject, withdrawn_at) VALUES (?, ?)
    ON CONFLICT(subject) DO UPDATE SET withdrawn_at = MAX(COALESCE(withdrawn_at, 0), excluded.withdrawn_at)`);
  const moderation = db.prepare(`INSERT INTO ledger.access_state(subject, blocked) VALUES (?, ?)
    ON CONFLICT(subject) DO UPDATE SET blocked = excluded.blocked`);
  const dropAccess = db.prepare("DELETE FROM ledger.access_state WHERE subject = ?");
  const restoreHold = db.prepare(`INSERT INTO deletion_requests (vk_user_id, started_at) VALUES (?, ?)
    ON CONFLICT(vk_user_id) DO UPDATE SET started_at = COALESCE(started_at, excluded.started_at)`);
  const restoreWithdrawal = db.prepare(`UPDATE consent_grants SET withdrawn_at = ?
    WHERE vk_user_id = ? AND accepted_at <= ? AND withdrawn_at IS NULL`);
  const restoreBlock = db.prepare("INSERT OR IGNORE INTO blocked_users (vk_user_id) VALUES (?)");
  const removeBlock = db.prepare("DELETE FROM blocked_users WHERE vk_user_id = ?");
  const pending = db.prepare("SELECT subject FROM ledger.erasures EXCEPT SELECT subject FROM erasure_applied");
  const missing = db.prepare("SELECT subject FROM erasure_applied EXCEPT SELECT subject FROM ledger.erasures");
  const register = db.prepare("INSERT OR IGNORE INTO ledger.erasures VALUES (?)");
  const confirm = db.prepare("INSERT OR IGNORE INTO erasure_applied VALUES (?)");
  const erased = db.prepare("SELECT 1 FROM ledger.erasures WHERE subject = ?");
  const revokeFields = identifiers.filter(([table]) => ["admins", "blocked_users", "consent_grants", "material_submissions"].includes(table))
    .map(([table, column]) => db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`));
  const removeMaterials = db.prepare("DELETE FROM materials WHERE created_by = ?");
  const scrubReports = db.prepare(`
    UPDATE material_reports SET material_title = 'Материал удалён'
    WHERE material_author_id = ? OR material_id IN (SELECT id FROM materials WHERE created_by = ?)
  `);
  const neutralizeCities = db.prepare("UPDATE cities SET created_by = 'erased' WHERE created_by = ?");
  const neutralizeAuthor = db.prepare("UPDATE material_reports SET material_author_id = 'erased' WHERE material_author_id = ?");
  const neutralizeReporter = db.prepare("UPDATE material_reports SET reporter_id = 'erased-report-' || id WHERE reporter_id = ?");
  const closeRequest = db.prepare(`
    UPDATE deletion_requests
    SET vk_user_id = 'erased-request-' || id, completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP)
    WHERE vk_user_id = ?
  `);
  function apply(userId) {
    scrubReports.run(userId, userId);
    removeMaterials.run(userId);
    neutralizeCities.run(userId);
    neutralizeAuthor.run(userId);
    neutralizeReporter.run(userId);
    for (const remove of revokeFields) remove.run(userId);
    closeRequest.run(userId);
  }
  db.transaction(() => {
    if (missing.get()) throw new Error("Реестр удаления отстаёт от базы приложения.");
    const metadata = db.prepare("SELECT revision, bootstrapped FROM ledger.metadata").get();
    if (!metadata.bootstrapped && revision(db) === 0) {
      for (const row of db.prepare("SELECT vk_user_id, started_at FROM deletion_requests WHERE started_at IS NOT NULL AND completed_at IS NULL").all()) {
        const time = Date.parse(row.started_at);
        if (!Number.isFinite(time)) throw new Error("Некорректная дата приостановки доступа.");
        hold.run(digest(row.vk_user_id), time);
      }
      for (const row of db.prepare(`SELECT vk_user_id, MAX(MAX(withdrawn_at, last_launch_at * 1000)) AS time
        FROM consent_grants WHERE withdrawn_at IS NOT NULL GROUP BY vk_user_id`).all()) {
        withdrawal.run(digest(row.vk_user_id), row.time);
      }
      for (const id of db.prepare("SELECT vk_user_id FROM blocked_users").pluck().all()) moderation.run(digest(id), 1);
      db.prepare("UPDATE ledger.metadata SET bootstrapped = 1, revision = revision + 1").run();
      checkpoint.run();
      return;
    }
    const storedRevision = metadata.revision;
    if (revision(db) > storedRevision) throw new Error("Реестр ограничений отстаёт от базы приложения.");
    const subjects = new Set(pending.pluck().all());
    if (subjects.size === 0 && revision(db) === storedRevision) return;
    const candidates = db.prepare(identifiers.map(([table, column]) => `SELECT ${column} AS id FROM ${table}`).join(" UNION ")).pluck().all();
    for (const userId of candidates) {
      const subject = digest(userId);
      if (subjects.has(subject)) {
        apply(userId);
        continue;
      }
      const state = access.get(subject);
      if (!state) continue;
      if (state.held_at) restoreHold.run(userId, new Date(state.held_at).toISOString());
      if (state.withdrawn_at) restoreWithdrawal.run(state.withdrawn_at, userId, state.withdrawn_at);
      if (state.blocked === 1) restoreBlock.run(userId);
      if (state.blocked === 0) removeBlock.run(userId);
    }
    for (const subject of subjects) confirm.run(subject);
    checkpoint.run();
  }).immediate();

  function record(statement, userId, value) {
    statement.run(digest(userId), value);
    increment.run();
    checkpoint.run();
  }

  return {
    enabled: true,
    isErased: (userId) => Boolean(erased.get(digest(userId))),
    isHeld: (userId) => Boolean(access.get(digest(userId))?.held_at),
    lastWithdrawal: (userId) => access.get(digest(userId))?.withdrawn_at ?? 0,
    isBlocked: (userId) => access.get(digest(userId))?.blocked === 1,
    recordHold: (userId) => record(hold, userId, Date.now()),
    recordWithdrawal: (userId, time) => record(withdrawal, userId, time),
    recordBlock: (userId, blocked) => record(moderation, userId, Number(blocked)),
    // Called inside an immediate transaction spanning both databases.
    complete(userId) {
      const subject = digest(userId);
      register.run(subject);
      apply(userId);
      dropAccess.run(subject);
      confirm.run(subject);
    },
  };
}

if (require.main === module) {
  if (process.argv[2] !== "--init") throw new Error("Для создания нового пустого реестра используйте --init.");
  initializeLedger();
}

module.exports = { setupErasure, checkReadOnlyErasure, initializeLedger };
