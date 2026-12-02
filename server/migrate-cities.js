const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");

const VERSION = 1;

function assertIntegrity(db) {
  if (db.pragma("integrity_check", { simple: true }) !== "ok" ||
      db.pragma("foreign_key_check").length) {
    throw new Error("SQLite integrity or foreign key check failed");
  }
}

function migrateCities(db) {
  const version = db.pragma("user_version", { simple: true });
  if (version > VERSION) throw new Error("Unsupported SQLite schema version");
  if (version === VERSION) {
    assertIntegrity(db);
    return false;
  }

  const foreignKeys = db.pragma("foreign_keys", { simple: true });
  db.pragma("foreign_keys = OFF");

  try {
    return db.transaction(() => {
      // Recheck under the write lock so concurrent invocations cannot both migrate.
      if (db.pragma("user_version", { simple: true }) === VERSION) return false;
      assertIntegrity(db);
      const objects = db.prepare(`
        SELECT sql FROM sqlite_schema
        WHERE tbl_name = 'cities' AND type IN ('index', 'trigger') AND sql IS NOT NULL
        ORDER BY type, name
      `).all();
      const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'cities'").get();
      const count = db.prepare("SELECT COUNT(*) AS count FROM cities").get().count;
      db.exec(`
        CREATE TABLE cities_v1 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL COLLATE NOCASE,
          x REAL NOT NULL,
          y REAL NOT NULL,
          created_by TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          geonames_id INTEGER CHECK(geonames_id > 0),
          region TEXT
        );
        INSERT INTO cities_v1 (id, name, x, y, created_by, created_at)
          SELECT id, name, x, y, created_by, created_at FROM cities;
      `);
      const mismatch = db.prepare(`
        SELECT id, name, x, y, created_by, created_at FROM cities
        EXCEPT SELECT id, name, x, y, created_by, created_at FROM cities_v1
      `).get();
      if (mismatch || db.prepare("SELECT COUNT(*) AS count FROM cities_v1").get().count !== count) {
        throw new Error("Cities changed during SQLite migration");
      }
      db.exec(`
        DROP TABLE cities;
        ALTER TABLE cities_v1 RENAME TO cities;
        CREATE UNIQUE INDEX cities_geonames_id_unique ON cities(geonames_id)
          WHERE geonames_id IS NOT NULL;
      `);
      for (const { sql } of objects) db.exec(sql);
      if (sequence) {
        db.prepare("DELETE FROM sqlite_sequence WHERE name = 'cities'").run();
        db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('cities', ?)").run(sequence.seq);
      }
      assertIntegrity(db);
      db.pragma("user_version = 1");
      return true;
    }).immediate();
  } finally {
    db.pragma(foreignKeys ? "foreign_keys = ON" : "foreign_keys = OFF");
  }
}

async function prepareCopy(source, backup, copy) {
  const paths = [source, backup, copy].map((file) => path.resolve(file));
  // Exclusive creation rejects existing destinations, including symlinks and hard links.
  const snapshot = new Database(paths[0], { readonly: true, fileMustExist: true });
  try {
    fs.closeSync(fs.openSync(paths[1], "wx"));
    await snapshot.backup(paths[1]);
  } finally {
    snapshot.close();
  }
  fs.copyFileSync(paths[1], paths[2], fs.constants.COPYFILE_EXCL);
  const db = new Database(paths[2], { fileMustExist: true });
  try {
    const applied = migrateCities(db);
    const repeated = migrateCities(db);
    return { applied, repeated, version: db.pragma("user_version", { simple: true }), integrity: "ok" };
  } finally {
    db.close();
  }
}

if (require.main === module) {
  const [source, backup, copy, ...extra] = process.argv.slice(2);
  if (!source || !backup || !copy || extra.length) {
    console.error("Usage: node server/migrate-cities.js SOURCE BACKUP COPY_TO_MIGRATE");
    process.exitCode = 1;
  } else {
    prepareCopy(source, backup, copy).then(console.log, (error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}

module.exports = { migrateCities, prepareCopy };
