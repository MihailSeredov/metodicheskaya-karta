const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");
const { normalizePlaceName, projectPlace } = require("./place-projection");

const allowedFeatures = new Set(["PPL", "PPLC", "PPLA", "PPLA2", "PPLA3", "PPLA4", "PPLA5", "PPLL", "PPLF"]);
const cyrillic = /\p{Script=Cyrillic}/u;

function importPlaces(placesFile, namesFile, target) {
  const byId = new Map();
  const regions = new Map();
  const districts = new Map();

  for (const line of fs.readFileSync(placesFile, "utf8").split(/\r?\n/)) {
    const [id, name, , aliases, latitude, longitude, featureClass, code, country, , admin1, admin2, , , population] = line.split("\t");
    if (country !== "RU") continue;

    const area = code === "ADM1" ? regions : code === "ADM2" ? districts : null;
    if (!area && (featureClass !== "P" || !allowedFeatures.has(code))) continue;
    const record = { id: Number(id), name, aliases, latitude: Number(latitude), longitude: Number(longitude), admin1, admin2, population: Number(population) };
    byId.set(id, record);
    if (area) area.set(code === "ADM1" ? admin1 : admin1 + "." + admin2, record);
  }

  for (const line of fs.readFileSync(namesFile, "utf8").split(/\r?\n/)) {
    const [, id, language, name, preferred, short, colloquial, historic, , end] = line.split("\t");
    const record = byId.get(id);
    if (!record || language !== "ru" || historic === "1" || end || !cyrillic.test(name)) continue;
    (record.russian ??= []).push({ name, priority: preferred === "1" ? 0 : short === "1" || colloquial === "1" ? 2 : 1 });
  }

  function displayName(record) {
    if (!record) return null;
    const russian = record.russian?.sort((a, b) => a.priority - b.priority);
    return russian?.[0]?.name || (cyrillic.test(record.name) ? record.name : record.aliases.split(",").find((name) => cyrillic.test(name))) || record.name;
  }

  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  fs.closeSync(fs.openSync(target, "wx"));
  const db = new Database(target);
  try {
    db.pragma("foreign_keys = ON");
    db.exec(`
      CREATE TABLE places (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        region TEXT NOT NULL,
        district TEXT,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        population INTEGER NOT NULL
      );
      CREATE TABLE aliases (
        name_key TEXT NOT NULL,
        id INTEGER NOT NULL REFERENCES places(id),
        canonical INTEGER NOT NULL,
        PRIMARY KEY (name_key, id)
      ) WITHOUT ROWID;
    `);
    db.exec("CREATE INDEX aliases_place ON aliases(id)");
    const place = db.prepare("INSERT INTO places VALUES (?, ?, ?, ?, ?, ?, ?)");
    const alias = db.prepare("INSERT OR IGNORE INTO aliases VALUES (?, ?, ?)");
    let russian = 0;
    const total = db.transaction(() => {
      let count = 0;
      for (const record of byId.values()) {
        if (regions.get(record.admin1) === record || districts.get(record.admin1 + "." + record.admin2) === record) continue;
        const region = displayName(regions.get(record.admin1));
        if (!region || !Number.isFinite(record.latitude) || !Number.isFinite(record.longitude)) continue;
        const { x, y } = projectPlace(record.latitude, record.longitude);
        if (x < 0 || x > 960 || y < 0 || y > 410) continue;
        const name = displayName(record);
        const district = displayName(districts.get(record.admin1 + "." + record.admin2));
        place.run(record.id, name, region, district, record.latitude, record.longitude, record.population);
        const names = [name, record.name, ...(record.russian || []).map((item) => item.name), ...record.aliases.split(",").filter((item) => cyrillic.test(item))];
        if (names.some((item) => cyrillic.test(item))) russian++;
        const key = normalizePlaceName(name);
        for (const variant of names) {
          const normalized = normalizePlaceName(variant);
          if (normalized) alias.run(normalized, record.id, Number(normalized === key));
        }
        count++;
      }
      return count;
    })();
    if (!total || db.pragma("integrity_check", { simple: true }) !== "ok" || db.pragma("foreign_key_check").length) {
      throw new Error("GeoNames import validation failed");
    }
    return { places: total, russian, bytes: fs.statSync(target).size };
  } finally {
    db.close();
  }
}

if (require.main === module) {
  const [places, names, output] = process.argv.slice(2);
  if (!places || !names || !output) throw new Error("Usage: node server/import-geonames.js PLACES.txt ALTERNATE_NAMES.txt OUTPUT.sqlite");
  console.log(importPlaces(places, names, output));
}

module.exports = { importPlaces };
