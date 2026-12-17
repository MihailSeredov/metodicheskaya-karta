import assert from "node:assert/strict";
import { test } from "node:test";
import { createBridgeInitializer } from "./vk-initialization.js";

test("startup and concurrent consumers share one VK handshake", async () => {
  const calls = [];
  let respond;
  const initialize = createBridgeInitializer({
    send(method) {
      calls.push(method);
      return new Promise((resolve) => { respond = resolve; });
    },
  });
  const startup = initialize();
  assert.equal(initialize(), startup);
  await Promise.resolve();
  assert.deepEqual(calls, ["VKWebAppInit"]);
  respond({ result: true });
  await startup;
  assert.equal(initialize(), startup);
  assert.deepEqual(calls, ["VKWebAppInit"]);
});

test("concurrent consumers share one retry after a refused handshake", async () => {
  let attempts = 0;
  const initialize = createBridgeInitializer({
    async send() {
      return { result: ++attempts > 1 };
    },
  });
  await assert.rejects(initialize());
  const retry = initialize();
  assert.equal(initialize(), retry);
  await retry;
  assert.equal(attempts, 2);
});
