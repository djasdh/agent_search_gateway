/** 加载时读取已包装的元数据；仓库发现只查宿主内存，不再调用插件。 */
import {
  isFetchProviderAvailable,
  isSearchSourceAvailable,
  type CapabilityTool,
} from "../capabilities/catalog.js";
import { describeExtensionEngine } from "../engines/source-catalog.js";
import { normalizeCategory } from "../search/categories.js";
import type { LoadExtensionsOptions, StagedExports } from "./loader.js";

export interface AdapterAvailability {
  available: "full" | "partial" | "none";
  availableCapabilities: ReadonlySet<string>;
}

export function adapterCapabilityKey(tool: CapabilityTool, sourceId: string, key: string): string {
  const name = tool === "search" ? normalizeCategory(key) : key.trim();
  return `${tool}\u0000${sourceId}\u0000${name}`;
}

export function adapterAvailability(
  { engine, fetch, object }: StagedExports,
  { reverseImage, logger }: LoadExtensionsOptions,
): AdapterAvailability {
  const availableCapabilities = new Set<string>();
  let unavailable = false;
  function record(tool: CapabilityTool, sourceId: string, keys: string[], ready: boolean) {
    if (!ready) {
      unavailable ||= keys.length > 0;
      return;
    }
    for (const key of keys) availableCapabilities.add(adapterCapabilityKey(tool, sourceId, key));
  }
  if (engine) {
    const source = describeExtensionEngine(engine, {
      config: { search: { reverse_image: reverseImage } }, secrets: {}, logger,
    });
    record("search", engine.id, source.capabilities.map((c) => c.category), isSearchSourceAvailable(source));
  }
  if (fetch) {
    record("fetch", fetch.id, fetch.capabilities.map((c) => c.name), isFetchProviderAvailable(fetch));
  }
  if (object) {
    record("object", object.pluginId, object.objects.map((c) => c.type), object.available !== false);
  }
  const available = !availableCapabilities.size ? "none" : unavailable ? "partial" : "full";
  return { available, availableCapabilities };
}
