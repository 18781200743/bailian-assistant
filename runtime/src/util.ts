/** 通用工具：build 识别、字段映射读取、错误文本。 */

const w = window as unknown as Window & {
  __bailianMapping?: { builds?: Record<string, unknown> };
};

let fixedBuild = "";

/** 从资源时序里识别客户端 build（mainScripts/index.<build>.js）。 */
export function detectBuild(useCache = false): string {
  if (useCache && fixedBuild) return fixedBuild;
  try {
    const entries = performance.getEntriesByType("resource");
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const name = entries[i].name || "";
      const match = /mainScripts\/index\.([0-9a-z]+)\.js/i.exec(name);
      if (match && match[1]) {
        fixedBuild = match[1];
        return fixedBuild;
      }
    }
  } catch (_) {
    /* ignore */
  }
  return fixedBuild;
}

export function mappingForBuild(build: string): Record<string, any> | null {
  const builds = w.__bailianMapping?.builds;
  if (!builds) return null;
  const entry = builds[build];
  return entry && typeof entry === "object" ? (entry as Record<string, any>) : null;
}

export function msgOf(cause: unknown): string {
  if (cause && typeof cause === "object" && "message" in cause) {
    return String((cause as { message?: unknown }).message || cause);
  }
  return String(cause);
}
