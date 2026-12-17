import { useEffect, useState } from "react";
import bridge from "@vkontakte/vk-bridge";

export function useVkInsets() {
  const [insets, setInsets] = useState({});
  useEffect(() => {
    const update = ({ detail: { type, data } }) => {
      if (!["VKWebAppUpdateConfig", "VKWebAppUpdateInsets", "VKWebAppGetConfigResult"].includes(type) || !data?.insets) return;
      const { insets: values } = data;
      setInsets(Object.fromEntries(["top", "right", "bottom", "left"].map((side) => {
        const value = values[side];
        return ["--vk-inset-" + side, Number.isFinite(value) && value >= 0 ? value + "px" : "0px"];
      })));
    };
    if (!bridge.isEmbedded()) return;
    bridge.subscribe(update);
    if (bridge.supports("VKWebAppGetConfig")) bridge.send("VKWebAppGetConfig").catch(() => {});
    return () => bridge.unsubscribe(update);
  }, []);
  return insets;
}
