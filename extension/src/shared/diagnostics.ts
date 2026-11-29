// Background-only bounded offline diagnostics. Never persist credentials or observation values.

export interface DiagnosticBridge {
  baseUrl: string;
  token: string;
  diagnostic: (batch: unknown) => Promise<unknown>;
}

interface DiagnosticItem {
  at: number;
  batch: unknown;
}

interface DiagnosticRecord {
  owner: string;
  items: DiagnosticItem[];
}

const KEY = "browserDiagnosticQueue";
const DAY = 24 * 60 * 60 * 1000;
let pending: Promise<void> = Promise.resolve();

async function identity(bridge: { baseUrl: string; token: string }): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${bridge.baseUrl}:${bridge.token}`));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function clearDiagnosticQueue(): Promise<void> {
  if (globalThis.chrome?.storage?.local) await chrome.storage.local.remove(KEY);
}

export function queueDiagnostic(bridge: { baseUrl: string; token: string }, batch: unknown): Promise<void> {
  pending = pending
    .then(async () => {
      if (!globalThis.chrome?.storage?.local || !globalThis.crypto?.subtle) return;
      const owner = await identity(bridge);
      const saved = (await chrome.storage.local.get(KEY))[KEY] as DiagnosticRecord | undefined;
      const items: DiagnosticItem[] =
        saved?.owner === owner ? saved.items.filter((r) => Date.now() - r.at < DAY) : [];
      items.push({ at: Date.now(), batch });
      while (JSON.stringify(items).length > 10_000_000 && items.length) items.shift();
      await chrome.storage.local.set({ [KEY]: { owner, items } });
    })
    .catch(() => {});
  return pending;
}

export function flushDiagnostics(bridge: DiagnosticBridge): Promise<void> {
  pending = pending
    .then(async () => {
      if (!globalThis.chrome?.storage?.local || !globalThis.crypto?.subtle) return;
      const saved = (await chrome.storage.local.get(KEY))[KEY] as DiagnosticRecord | undefined;
      if (!saved) return;
      if (saved.owner !== (await identity(bridge))) {
        await clearDiagnosticQueue();
        return;
      }
      const items = saved.items.filter((r) => Date.now() - r.at < DAY);
      while (items.length && items[0]) {
        try {
          await bridge.diagnostic(items[0].batch);
        } catch (error: unknown) {
          const err = error as { status?: number; message?: string };
          // 401/403: revoked credentials. 503 "diagnostics are disabled": the platform has
          // collection turned off, so drop the queue instead of retrying it on every agent step.
          const disabled = err.status === 503 && /diagnostics are disabled/i.test(String(err.message || ""));
          if (err.status === 401 || err.status === 403 || disabled) {
            await clearDiagnosticQueue();
            return;
          }
          if (!err.status || err.status >= 500) break;
        }
        items.shift();
      }
      await chrome.storage.local.set({ [KEY]: { owner: saved.owner, items } });
    })
    .catch(() => {});
  return pending;
}
