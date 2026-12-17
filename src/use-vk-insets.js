import { useEffect, useState } from "react";
import bridge from "@vkontakte/vk-bridge";
import { initializeBridge } from "./vk-initialization.js";

export function useVkInsets(insideVk, authAttempt) {
  const [insets, setInsets] = useState({});
  useEffect(() => {
    if (!insideVk) return;
    let active = true;
    let subscribed = false;
    const update = ({ detail: { type, data } }) => {
      if (!["VKWebAppUpdateConfig", "VKWebAppUpdateInsets", "VKWebAppGetConfigResult"].includes(type) || !data?.insets) return;
      const { insets: values } = data;
      setInsets(Object.fromEntries(["top", "right", "bottom", "left"].map((side) => {
        const value = values[side];
        return ["--vk-inset-" + side, Number.isFinite(value) && value >= 0 ? value + "px" : "0px"];
      })));
    };
    async function readInsets() {
      await initializeBridge();
      if (!active) return;
      bridge.subscribe(update);
      subscribed = true;
      const supported = await bridge.supportsAsync("VKWebAppGetConfig");
      if (active && supported) await bridge.send("VKWebAppGetConfig");
    }

    void readInsets().catch(() => {});
    return () => {
      active = false;
      if (subscribed) bridge.unsubscribe(update);
    };
  }, [insideVk, authAttempt]);
  return insets;
}
