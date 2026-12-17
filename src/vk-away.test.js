import assert from "node:assert/strict";
import { test } from "node:test";
import { vkAwayUrl } from "./vk-away.js";

test("VK Away preserves the destination query, Unicode and fragment", () => {
  const destination = "https://пример.рф/урок?q=А+Б&x=%26%3D%23&count=2#часть";
  const link = new URL(vkAwayUrl(destination));
  assert.equal(link.origin, "https://vk.ru");
  assert.equal(link.pathname, "/away.php");
  assert.deepEqual([...link.searchParams], [["to", new URL(destination).href]]);
});

test("VK Away normalizes existing wrappers and rejects ambiguous or unsafe URLs", () => {
  const destination = "http://example.test/lesson?q=a%26b";
  const canonical = vkAwayUrl(destination);
  const wrapped = "https://www.vk.com/%61way.php?to=" + encodeURIComponent(canonical);
  assert.equal(vkAwayUrl(canonical), canonical);
  assert.equal(vkAwayUrl(wrapped), canonical);
  for (const bad of ["/relative", "javascript:alert(0)", "data:text/html,test", "https://u:p@example.test/",
    "https://ex\nample.test", "https://vk.ru/away.php?to=javascript%3Aalert%280%29",
    "https://vk.ru/away.php?to=https%3A%2F%2Fexample.test&to=https%3A%2F%2Fother.test"]) {
    assert.equal(vkAwayUrl(bad), null);
  }
});
