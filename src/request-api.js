const REQUEST_TIMEOUT_MS = 15_000;

export async function requestApi(path, { body, token, signal, idempotencyKey, method = body ? "POST" : "GET" } = {}) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    cancel();
  }, REQUEST_TIMEOUT_MS);
  const isRead = method === "GET" || method === "HEAD";
  let response;
  let data;

  try {
    response = await fetch(path, {
      method,
      headers: {
        ...(body && { "Content-Type": "application/json" }),
        ...(token && { Authorization: "Bearer " + token }),
        ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      referrerPolicy: "no-referrer",
    });
    const text = await response.text();
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  } catch (failure) {
    if (signal?.aborted) throw failure;
    const message = timedOut ? "Сервер не ответил вовремя." : "Не удалось связаться с сервером.";
    const error = new Error(isRead ? message : message + " Проверьте результат перед повторной отправкой.");
    error.code = timedOut ? "REQUEST_TIMEOUT" : "NETWORK_ERROR";
    throw error;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
  }

  if (!response.ok) {
    const error = new Error(data?.error || "Ошибка API (HTTP " + response.status + ").");
    error.status = response.status;
    error.code = data?.code;
    throw error;
  }
  if (!data) throw new Error("Сервер вернул некорректный ответ.");
  return data;
}
