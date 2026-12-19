import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extensionsDir, loadExtensions, type LoadedExtensions } from "../../src/extensions/loader.js";
import { createSilentLogger } from "./logger.js";

const FIXTURE_ROOT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "object-chain",
);

export interface ObjectChainRoot {
  root: string;
  logPath: string;
}

export interface ObjectChainCall {
  stage: "resolve" | "search";
  plugin: string;
  address?: string;
  version?: string | null;
  query?: string;
  categories?: string[];
  scope?: Record<string, unknown> | null;
  hasScope?: boolean;
  optionsKeys?: string[];
  signal?: AbortSignal;
}

function fixtureExtensionConfig(logPath: string): Record<string, { config: { logPath: string } }> {
  const config: Record<string, { config: { logPath: string } }> = {};
  for (const id of ["chain-a", "chain-b", "chain-nosearch"]) {
    config[id] = { config: { logPath } };
  }
  return config;
}

export function createObjectChainRoot(
  ids: readonly string[] = ["chain-a", "chain-b"],
): ObjectChainRoot {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asg-object-chain-"));
  const logPath = path.join(root, "calls.jsonl");
  fs.writeFileSync(logPath, "", "utf8");
  for (const id of ids) {
    const target = path.join(extensionsDir(root), id);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(path.join(FIXTURE_ROOT, id), target, { recursive: true });
  }
  return { root, logPath };
}

export async function loadObjectChainExtensions(
  env: ObjectChainRoot,
): Promise<LoadedExtensions> {
  return loadExtensions(env.root, {
    logger: createSilentLogger(),
    extensionConfig: fixtureExtensionConfig(env.logPath),
  });
}

export function removeObjectChainRoot(env: ObjectChainRoot): void {
  fs.rmSync(env.root, { recursive: true, force: true });
}

export function clearObjectChainCalls(env: ObjectChainRoot): void {
  fs.writeFileSync(env.logPath, "", "utf8");
}

export function readObjectChainCalls(env: ObjectChainRoot): ObjectChainCall[] {
  const text = fs.readFileSync(env.logPath, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as ObjectChainCall);
}

export function callsByStage(
  env: ObjectChainRoot,
  stage: ObjectChainCall["stage"],
): ObjectChainCall[] {
  return readObjectChainCalls(env).filter((call) => call.stage === stage);
}
