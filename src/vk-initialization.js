import bridge from "@vkontakte/vk-bridge";

export function createBridgeInitializer(client) {
  let initialization;

  return function initializeBridge() {
    if (!initialization) {
      let timeout;
      const deadline = new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("ВКонтакте не ответил на запрос инициализации.")), 10_000);
      });
      const handshake = Promise.resolve().then(() => client.send("VKWebAppInit"));
      initialization = Promise.race([handshake, deadline])
        .then(({ result }) => {
          if (!result) throw new Error("Не удалось инициализировать VK Bridge.");
        })
        .catch((error) => {
          initialization = undefined;
          throw error;
        })
        .finally(() => clearTimeout(timeout));
    }
    return initialization;
  };
}

export const initializeBridge = createBridgeInitializer(bridge);
