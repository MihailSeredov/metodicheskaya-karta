export async function materialSubmissionKey(userId, fields, memory) {
  const { cityId, title, author, url, description } = fields;
  const payload = JSON.stringify([userId, cityId, title.trim(), author.trim(), url.trim(), description.trim()]);
  try {
    const seedKey = "material-submission-seed";
    const seed = sessionStorage.getItem(seedKey) || crypto.randomUUID();
    sessionStorage.setItem(seedKey, seed);
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed + payload));
    const fingerprint = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const storageKey = "material-submission:" + fingerprint;
    const key = sessionStorage.getItem(storageKey) || crypto.randomUUID();
    sessionStorage.setItem(storageKey, key);
    return {
      key,
      clear() {
        try {
          sessionStorage.removeItem(storageKey);
        } catch {
          // A storage policy change cannot undo a successful publication.
        }
      },
    };
  } catch {
    if (!memory.has(payload)) memory.set(payload, crypto.randomUUID());
    return { key: memory.get(payload), clear: () => memory.delete(payload) };
  }
}
