/**
 * 前端宿主桥接：桌面端走 Tauri invoke/listen，安卓 WebView 走 __bailianAndroid。
 */
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";

export type UnlistenFn = () => void;

interface AndroidBridge {
  invoke: (requestJson: string) => string;
}

interface HostWindow extends Window {
  __bailianAndroid?: AndroidBridge;
  __bailianDispatch?: (event: string, payloadJson: string) => void;
}

const w = window as unknown as HostWindow;
type Handler = (event: { payload: any }) => void;
const listeners = new Map<string, Set<Handler>>();

function ensureDispatch(): void {
  if (w.__bailianDispatch) return;
  w.__bailianDispatch = (event: string, payloadJson: string) => {
    const set = listeners.get(event);
    if (!set) return;
    let payload: any = null;
    try {
      payload = JSON.parse(payloadJson);
    } catch (_) {
      payload = payloadJson;
    }
    for (const handler of Array.from(set)) {
      try {
        handler({ payload });
      } catch (_) {
        /* ignore */
      }
    }
  };
}

export async function invoke<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (w.__bailianAndroid && typeof w.__bailianAndroid.invoke === "function") {
    const raw = w.__bailianAndroid.invoke(JSON.stringify({ cmd, args: args || {} }));
    let parsed: any = null;
    try {
      parsed = JSON.parse(raw || "{}");
    } catch (_) {
      parsed = {};
    }
    if (parsed && parsed.error) throw new Error(String(parsed.error));
    return (parsed && Object.prototype.hasOwnProperty.call(parsed, "data")
      ? parsed.data
      : parsed) as T;
  }
  return tauriInvoke<T>(cmd, args);
}

export async function listen<T = unknown>(
  event: string,
  handler: (event: { payload: T }) => void,
): Promise<UnlistenFn> {
  if (w.__bailianAndroid || w.__bailianDispatch) {
    ensureDispatch();
    let set = listeners.get(event);
    if (!set) {
      set = new Set<Handler>();
      listeners.set(event, set);
    }
    const fn = handler as Handler;
    set.add(fn);
    return () => {
      const current = listeners.get(event);
      if (current) current.delete(fn);
    };
  }
  return tauriListen<T>(event, handler as any);
}
