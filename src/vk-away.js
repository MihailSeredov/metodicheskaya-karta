function parseHttpUrl(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return null;
  // oxlint-disable-next-line eslint/no-control-regex -- URL would silently strip some of these characters.
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  const url = new URL(value);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url : null;
}

export function vkAwayUrl(value) {
  let url = parseHttpUrl(value);
  for (let depth = 0; url && depth < 8; depth++) {
    const host = url.hostname.replace(/\.$/, "");
    const path = url.pathname.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    const alreadyWrapped = /^(?:(?:www|m)\.)?vk\.(?:ru|com)$/.test(host) && /^\/away\.php\/?$/i.test(path);
    if (!alreadyWrapped) return "https://vk.ru/away.php?to=" + encodeURIComponent(url.href);
    const destinations = url.searchParams.getAll("to");
    url = destinations.length === 1 ? parseHttpUrl(destinations[0]) : null;
  }
  return null;
}
