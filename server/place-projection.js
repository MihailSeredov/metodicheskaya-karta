const radians = Math.PI / 180;
const n = (Math.sin(52 * radians) + Math.sin(70 * radians)) / 2;
const c = Math.cos(52 * radians) ** 2 + 2 * n * Math.sin(52 * radians);

// Same Albers projection, bounds and uniform scale as src/assets/russia-outline.js.
function projectPlace(latitude, longitude) {
  const delta = ((longitude - 100 + 540) % 360) - 180;
  const theta = delta * radians * n;
  const rho = Math.sqrt(c - 2 * n * Math.sin(latitude * radians)) / n;
  const scale = 547.4542501040254;
  const x = (rho * Math.sin(theta) + 0.7099179821623502) * scale + 129.08284199523268;
  const y = (rho * Math.cos(theta) - 0.09685817092427769) * scale + 16;
  return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 };
}

function normalizePlaceName(value) {
  return value.normalize("NFC").trim().toLowerCase().replaceAll("ё", "е").replace(/\s+/g, " ");
}

module.exports = { projectPlace, normalizePlaceName };
