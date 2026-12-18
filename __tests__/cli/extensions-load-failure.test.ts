import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Reporter } from "../../src/cli/output.js";
import { resetExternalEngineProvidersForTests } from "../../src/engines/registry.js";

const { loadExtensionsMock } = vi.hoisted(() => ({
  loadExtensionsMock: vi.fn(),
}));

// 仅替身整体加载入口，验证 CLI 不会把整体加载失败吞掉后继续用内置目录。
vi.mock("../../src/extensions/loader.js", () => ({
  loadExtensions: loadExtensionsMock,
}));

import {
  run as enginesRun,
  setRestartForTests,
} from "../../src/cli/commands/engines.js";
import {
  run as categoriesRun,
  setCategoriesRestartForTests,
} from "../../src/cli/commands/categories.js";

const tempDirs: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "asg-cli-ext-load-failure-"));
  tempDirs.push(root);
  fs.writeFileSync(
    path.join(root, "gateway.yaml"),
    [
      "gateway:",
      "  port: 3000",
      "search:",
      "  routing:",
      "    categories: {}",
      "",
    ].join("\n"),
    "utf8",
  );
  return root;
}

function fakeReporter(): Reporter {
  return {
    mode: "jsonl",
    event: vi.fn(),
    info: vi.fn(),
    line: vi.fn(),
    result: vi.fn(),
  } as unknown as Reporter;
}

beforeEach(() => {
  loadExtensionsMock.mockReset();
  setRestartForTests(async () => {});
  setCategoriesRestartForTests(async () => {});
});

afterEach(() => {
  resetExternalEngineProvidersForTests();
  setRestartForTests(null);
  setCategoriesRestartForTests(null);
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("CLI 扩展整体加载失败", () => {
  it("engines list 拒绝失败，不静默回退内置引擎", async () => {
    loadExtensionsMock.mockRejectedValue(new Error("loader-overall-boom"));
    const root = tempRoot();

    await expect(
      enginesRun({ root, reporter: fakeReporter(), rest: ["list"] }),
    ).rejects.toThrow("loader-overall-boom");
  });

  it("categories list 拒绝失败，不静默回退内置源与类别", async () => {
    loadExtensionsMock.mockRejectedValue(new Error("loader-overall-boom"));
    const root = tempRoot();

    await expect(
      categoriesRun({ root, reporter: fakeReporter(), rest: ["list"] }),
    ).rejects.toThrow("loader-overall-boom");
  });
});
