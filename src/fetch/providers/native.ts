/**
 * 原生商业抓取 Provider 装配：Tavily Extract 与 Firecrawl v2 Scrape。
 *
 * 只读取独立开关/超时与共享厂商 API Key；不涉及回退、额度存储或注册。
 */

import type { Secrets, Settings } from "../../settings/index.js";
import { nativeApiKey } from "../../sources/credentials.js";
import { fetchFirecrawl } from "../native/firecrawl.js";
import {
  missingApiKeyFailure,
  type NativeFetchCallOptions,
  type NativeFetchProvider,
  type NativeFetchResult,
  type NativeFetchVendor,
} from "../native/shared.js";
import { fetchTavily } from "../native/tavily.js";

export type { NativeFetchProvider, NativeFetchResult } from "../native/shared.js";

function createNativeFetchProvider(
  vendor: NativeFetchVendor,
  displayName: string,
  settings: Settings,
  secrets: Secrets,
  call: (options: NativeFetchCallOptions) => Promise<NativeFetchResult>,
): NativeFetchProvider {
  const config = settings.fetch[vendor];
  const maxBytes = settings.fetch.max_bytes;
  return {
    id: `native:${vendor}`,
    displayName,
    enabled: config.enabled,
    available: nativeApiKey(secrets, vendor).length > 0,
    timeoutMs: config.timeout_ms,
    async fetch(url: URL, signal: AbortSignal): Promise<NativeFetchResult> {
      const apiKey = nativeApiKey(secrets, vendor);
      if (!apiKey) return missingApiKeyFailure(vendor, displayName);
      return await call({
        url,
        apiKey,
        signal,
        timeoutMs: config.timeout_ms,
        maxBytes,
        started: Date.now(),
      });
    },
  };
}

export function nativeFetchProviders(settings: Settings, secrets: Secrets): NativeFetchProvider[] {
  return [
    createNativeFetchProvider("tavily", "Tavily", settings, secrets, fetchTavily),
    createNativeFetchProvider("firecrawl", "Firecrawl", settings, secrets, fetchFirecrawl),
  ];
}
