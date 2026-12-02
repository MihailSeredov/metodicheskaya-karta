const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");
const { normalizePlaceName, projectPlace } = require("./place-projection");

function openPlaces(file = process.env.GEONAMES_DB || path.join(__dirname, "geonames.local", "places.sqlite")) {
  if (!fs.existsSync(file)) return null;
  const db = new Database(file, { readonly: true, fileMustExist: true });
  const byId = db.prepare("SELECT id, name, region, district, latitude, longitude FROM places WHERE id = ?");
  const aliases = db.prepare("SELECT name_key FROM aliases WHERE id = ?");
  const search = db.prepare(`
    WITH matches AS (
      SELECT id, MIN(CASE WHEN name_key = ? THEN 1 - canonical ELSE 2 END) AS rank
      FROM aliases WHERE name_key >= ? AND name_key < ? GROUP BY id
    )
    SELECT p.id, p.name, p.region, p.district, p.latitude, p.longitude
    FROM matches m JOIN places p USING (id)
    ORDER BY m.rank, p.population DESC, p.name, p.region, p.id LIMIT 10
  `);

  function project(record) {
    return record && { ...record, ...projectPlace(record.latitude, record.longitude) };
  }

  return {
    byId: (id) => project(byId.get(id)),
    aliases: (id) => aliases.all(id).map(({ name_key }) => name_key),
    search(value) {
      const key = normalizePlaceName(value);
      return search.all(key, key, key + "\uffff").map(project);
    },
    close: () => db.close(),
  };
}

module.exports = { openPlaces };
