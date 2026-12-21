/**
 * `asg engines status`：只读汇总受配额管理的搜索/原生抓取源启用、可用性、用量与恢复时间。
 * 搜索源复用 buildSourceCatalog，抓取源复用 nativeFetchProviders；不输出账户哈希或密钥。
 */

import { existsSync } from "node:fs";
import type { CommandResult } from "../context.js";
import { CliError, EXIT } from "../errors.js";
import type { Reporter } from "../output.js";
import { rootPaths } from "../root.js";
import { buildSourceCatalog } from "../../engines/source-catalog.js";
import { nativeFetchProviders } from "../../fetch/providers/native.js";
import { searchServiceDepsFromSettings } from "../../search/runtime-service.js";
import { loadSettingsFrom } from "../../settings/load.js";
import type { Secrets, Settings } from "../../settings/index.js";
import { sourcePolicy, sourcePolicyOverridden } from "../../sources/policy.js";
import { sourceStatePath } from "../../sources/runtime.js";
import {
  createSourceState,
  nextPeriodStart,
  type SourcePeriod,
  type SourceState,
  type SourceStatus,
} from "../../sources/state.js";
import { loadCliExtensions } from "./categories.js";

export interface SourceStatusRow {
  side: "search" | "fetch";
  id: string;
  enabled: boolean;
  available: boolean;
  used: number;
  limit: number;
  unit: string;
  period: SourcePeriod;
  reset_at: number | null;
  retry_at?: number;
  reason?: string;
  quota_source: "default" | "override";
}

export interface SourceStatusSnapshot {
  persistent: boolean;
  shared: boolean;
  scope: "installation" | "process";
  sources: SourceStatusRow[];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusOptionalFields(
  status: SourceStatus,
): Pick<SourceStatusRow, "retry_at" | "reason"> {
  const fields: Pick<SourceStatusRow, "retry_at" | "reason"> = {};
  if (typeof status.retryAt === "number") fields.retry_at = status.retryAt;
  if (typeof status.reason === "string") fields.reason = status.reason;
  return fields;
}

function statusRow(
  settings: Settings,
  secrets: Secrets,
  state: SourceState,
  input: {
    side: "search" | "fetch";
    id: string;
    enabled: boolean;
    available: boolean;
  },
  now: number,
): SourceStatusRow {
  const policy = sourcePolicy(settings, secrets, input.side, input.id);
  const status = state.status(policy);
  const override = sourcePolicyOverridden(settings, input.side, input.id);
  return {
    side: input.side,
    id: input.id,
    enabled: input.enabled,
    available: input.enabled && input.available && status.available,
    used: status.used,
    limit: policy.limit,
    unit: policy.unit,
    period: policy.period,
    reset_at: nextPeriodStart(policy.period, now) ?? null,
    ...statusOptionalFields(status),
    quota_source: override ? "override" : "default",
  };
}

function searchRows(
  settings: Settings,
  secrets: Secrets,
  state: SourceState,
  now: number,
): SourceStatusRow[] {
  const deps = searchServiceDepsFromSettings(settings, secrets);
  const catalog = buildSourceCatalog({
    config: {
      search: deps.search,
      request: {},
      fetch: { max_bytes: deps.fetch?.max_bytes },
    },
    secrets: { search: deps.secrets.search },
  });
  return catalog.sources.map((source) =>
    statusRow(
      settings,
      secrets,
      state,
      {
        side: "search",
        id: source.id,
        enabled: source.enabled,
        available: source.available,
      },
      now,
    ),
  );
}

function fetchRows(
  settings: Settings,
  secrets: Secrets,
  state: SourceState,
  now: number,
): SourceStatusRow[] {
  return nativeFetchProviders(settings, secrets).map((provider) =>
    statusRow(
      settings,
      secrets,
      state,
      {
        side: "fetch",
        id: provider.id,
        enabled: provider.enabled,
        available: provider.available,
      },
      now,
    ),
  );
}

function isoTime(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  return new Date(value).toISOString();
}

export function renderSourceStatuses(snapshot: SourceStatusSnapshot): string {
  const lines: string[] = [];
  if (!snapshot.persistent) {
    lines.push(
      "注意：source_state.persistent=false，仅展示当前 CLI 进程内存状态，不与其他宿主共享，也不包含其他宿主用量。",
    );
  }
  const header = ["SIDE", "ID", "ENABLED", "AVAILABLE", "USED", "LIMIT", "UNIT", "PERIOD", "RESET", "QUOTA"];
  const body = snapshot.sources.map((row) => [
    row.side,
    row.id,
    row.enabled ? "yes" : "no",
    row.available ? "yes" : "no",
    String(row.used),
    String(row.limit),
    row.unit,
    row.period,
    isoTime(row.retry_at ?? row.reset_at),
    row.quota_source,
  ]);
  const widths = header.map((title, index) =>
    Math.max(title.length, ...body.map((cells) => cells[index]!.length)),
  );
  const format = (cells: string[]): string =>
    cells.map((cell, index) => cell.padEnd(widths[index]!)).join("  ").trimEnd();
  lines.push(format(header), ...body.map(format));
  return lines.join("\n");
}

export async function collectSourceStatuses(
  root: string,
  reporter: Reporter,
): Promise<SourceStatusSnapshot> {
  const paths = rootPaths(root);
  if (!existsSync(paths.config)) {
    throw new CliError("NOT_INSTALLED", EXIT.MISSING, `未找到 gateway.yaml：${paths.config}`);
  }
  let loaded: ReturnType<typeof loadSettingsFrom>;
  try {
    loaded = loadSettingsFrom(paths.config, paths.secrets);
  } catch (error) {
    throw new CliError("CONFIG_INVALID", EXIT.INVALID, errorText(error));
  }
  await loadCliExtensions(root, reporter);
  const persistent = loaded.settings.source_state.persistent;
  const file = sourceStatePath(root);
  const state =
    persistent && existsSync(file)
      ? createSourceState({ path: file })
      : createSourceState();
  try {
    const now = Date.now();
    return {
      persistent,
      shared: persistent,
      scope: persistent ? "installation" : "process",
      sources: [
        ...searchRows(loaded.settings, loaded.secrets, state, now),
        ...fetchRows(loaded.settings, loaded.secrets, state, now),
      ],
    };
  } catch (error) {
    throw new CliError("UNEXPECTED", EXIT.FAIL, `读取来源状态失败：${errorText(error)}`);
  } finally {
    state.close();
  }
}

export async function runSourceStatus(
  root: string,
  reporter: Reporter,
  args: string[],
): Promise<CommandResult> {
  if (args.length > 0) {
    throw new CliError("UNEXPECTED", EXIT.USAGE, "用法: asg engines status");
  }
  const snapshot = await collectSourceStatuses(root, reporter);
  return { data: snapshot, human: renderSourceStatuses(snapshot) };
}
