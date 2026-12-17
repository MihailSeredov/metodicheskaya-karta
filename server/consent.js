const { createHash, randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");

const documentKeys = ["agreement", "privacy", "consent"];

function readDocuments(file) {
  if (!file) return null;
  const config = JSON.parse(readFileSync(file, "utf8"));
  const documents = documentKeys.map((key) => {
    const { version, text } = config[key] || {};
    if (typeof version !== "string" || !/^[a-zA-Z0-9._-]{1,60}$/.test(version) ||
        typeof text !== "string" || !text.trim() || text.length > 100_000) {
      throw new Error("Каждому правовому документу нужны версия и текст.");
    }
    return { key, version, text };
  });
  // Changing the acceptance conditions supersedes grants issued to the earlier document set.
  const manifest = { documents, minimumAge: 18 };
  const id = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  return { id, ...manifest };
}

function setupConsent(db, file) {
  const pack = readDocuments(file);
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS legal_document_sets (
        id TEXT PRIMARY KEY NOT NULL,
        documents_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS consent_grants (
        id TEXT PRIMARY KEY NOT NULL,
        vk_user_id TEXT NOT NULL,
        document_set_id TEXT NOT NULL REFERENCES legal_document_sets(id),
        accepted_at INTEGER NOT NULL,
        last_launch_at INTEGER NOT NULL,
        withdrawn_at INTEGER,
        superseded_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS consent_grants_user ON consent_grants(vk_user_id, document_set_id, withdrawn_at);
      CREATE TABLE IF NOT EXISTS active_legal_document_set (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        document_set_id TEXT NOT NULL REFERENCES legal_document_sets(id)
      );
    `);
    if (pack) {
      db.prepare("INSERT OR IGNORE INTO legal_document_sets VALUES (?, ?)")
        .run(pack.id, JSON.stringify({ documents: pack.documents, minimumAge: pack.minimumAge }));
      db.prepare(`INSERT INTO active_legal_document_set VALUES (1, ?)
        ON CONFLICT(singleton) DO UPDATE SET document_set_id = excluded.document_set_id`).run(pack.id);
      db.prepare(`UPDATE consent_grants SET superseded_at = ?
        WHERE document_set_id != ? AND superseded_at IS NULL AND withdrawn_at IS NULL`).run(Date.now(), pack.id);
    }
  }).immediate();

  const active = db.prepare(`
    SELECT id FROM consent_grants WHERE vk_user_id = ? AND document_set_id = ?
      AND withdrawn_at IS NULL AND superseded_at IS NULL
  `);
  const lastWithdrawal = db.prepare(`SELECT MAX(MAX(withdrawn_at, last_launch_at * 1000)) AS time
    FROM consent_grants WHERE vk_user_id = ? AND withdrawn_at IS NOT NULL`);
  const insert = db.prepare(`INSERT INTO consent_grants (id, vk_user_id, document_set_id, accepted_at, last_launch_at)
    VALUES (?, ?, ?, ?, ?)`);
  const trackLaunch = db.prepare("UPDATE consent_grants SET last_launch_at = MAX(last_launch_at, ?) WHERE id = ?");
  const withdraw = db.prepare("UPDATE consent_grants SET withdrawn_at = ? WHERE vk_user_id = ? AND withdrawn_at IS NULL");
  const activePack = db.prepare("SELECT document_set_id FROM active_legal_document_set WHERE singleton = 1");
  const renewable = db.prepare(`
    SELECT last_launch_at FROM consent_grants WHERE vk_user_id = ? AND id = ?
      AND superseded_at IS NOT NULL AND withdrawn_at IS NULL
  `);
  const isCurrent = () => Boolean(pack && activePack.get()?.document_set_id === pack.id);
  function grant(userId, launchTimestamp) {
    const existing = active.get(userId, pack.id);
    if (existing) {
      trackLaunch.run(launchTimestamp, existing.id);
      return existing.id;
    }
    const id = randomUUID();
    insert.run(id, userId, pack.id, Date.now(), launchTimestamp);
    return id;
  }
  const accept = db.transaction((userId, launchTimestamp) => {
    if (!isCurrent()) return null;
    const { time } = lastWithdrawal.get(userId);
    if (time !== null && launchTimestamp <= Math.floor(time / 1000)) return null;
    return grant(userId, launchTimestamp);
  });
  const renew = db.transaction((userId, grantId) => {
    if (!isCurrent()) return null;
    const old = renewable.get(userId, grantId);
    return old ? grant(userId, old.last_launch_at) : null;
  });

  return {
    pack,
    isCurrent,
    matches(decision) {
      return Boolean(isCurrent() && decision?.documentSetId === pack.id && decision.ageConfirmed === true &&
        documentKeys.every((key) => decision[key] === true));
    },
    isActive(userId, grantId) {
      return Boolean(isCurrent() && typeof grantId === "string" && active.get(userId, pack.id)?.id === grantId);
    },
    isRenewable: (userId, grantId) => Boolean(isCurrent() && typeof grantId === "string" && renewable.get(userId, grantId)),
    renewGrant: (userId, grantId) => renew.immediate(userId, grantId),
    issueGrant: (userId, launchTimestamp) => accept.immediate(userId, launchTimestamp),
    withdraw: (userId, time) => withdraw.run(time, userId),
  };
}

module.exports = { setupConsent };
