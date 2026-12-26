import { AlbertsonsAdapter } from "./albertsons.js";
import type { StoreAdapter } from "./types.js";

const adapters: StoreAdapter[] = [new AlbertsonsAdapter()];

export function listAdapters(): StoreAdapter[] {
  return [...adapters];
}

export function getAdapter(id: string): StoreAdapter {
  const found = adapters.find((a) => a.id === id.toLowerCase());
  if (!found) {
    throw new Error(`Unknown store adapter "${id}". Available: ${adapters.map((a) => a.id).join(", ")}`);
  }
  return found;
}

export function resolveAdapterForBanner(banner: string): StoreAdapter {
  for (const adapter of adapters) {
    try {
      adapter.resolveBanner(banner);
      return adapter;
    } catch {
      // Try next adapter
    }
  }
  throw new Error(`No store adapter supports banner "${banner}".`);
}

export { AlbertsonsAdapter, ALBERTSONS_BANNERS, resolveAlbertsonsBanner } from "./albertsons.js";
export * from "./types.js";
