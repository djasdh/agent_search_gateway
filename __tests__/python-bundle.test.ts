// @ts-expect-error 纯 JS 安装脚本没有类型声明
import { bundlePython } from "../scripts/install/bundle-python.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = process.cwd();
const dirs: string[] = [];

const OFFICIAL_ASSETS = {
  "linux-x64": {
    name: "cpython-3.12.16+20261215-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz",
    sha256: "482ab7e324d42b0701f9ae88a8a86e9591b84a9a89d69e91d760796474609aad",
  },
  "linux-arm64": {
    name: "cpython-3.12.16+20261215-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz",
    sha256: "377068f63325422b75679c9c1b3f9a73d5630ea545b289cfe4bc6b969dfd1c20",
  },
  "win32-x64": {
    name: "cpython-3.12.16+20261215-x86_64-pc-windows-msvc-install_only_stripped.tar.gz",
    sha256: "51ce1061f62891598a63d3adefd55d4e6381ac82f2d2dbc7fe352511789831da",
  },
} as const;

const RELEASE_BASE =
  "https://github.com/astral-sh/python-build-standalone/releases/download/20261215";

function tmp(prefix = "python-bundle-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeArchive(): { archive: string; sha256: string } {
  const base = tmp("python-bundle-fixture-");
  const stage = join(base, "stage");
  const files: Record<string, string> = {
    "python/bin/python3": "#!/usr/bin/env python3\n# bundle fixture\n",
    "python/lib/python3.12/LICENSE.txt": "Python Software Foundation License\n",
    "python/lib/python3.12/site-packages/vendor/LICENSE.txt": "Vendor License\n",
  };
  for (const [relative, content] of Object.entries(files)) {
    const full = join(stage, relative);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  const archive = join(base, "python.tar.gz");
  const tar = spawnSync("tar", ["-czf", archive, "-C", stage, "python"], { encoding: "utf8" });
  if (tar.status !== 0) throw new Error(`tar 失败: ${tar.stderr}`);
  const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
  return { archive, sha256 };
}

function pinsFor(platform: string, url: string, sha256: string) {
  return {
    version: "3.12.16",
    release: "20261215",
    assets: { [platform]: { url, sha256 } },
  };
}

function stubDownload(archive: string, seen: string[] = []) {
  return async (url: string, archivePath: string): Promise<void> => {
    seen.push(url);
    mkdirSync(dirname(archivePath), { recursive: true });
    copyFileSync(archive, archivePath);
  };
}

function stubFlakyDownload(
  archive: string,
  failures: number,
  seen: string[],
  existedBefore: boolean[] = [],
) {
  return async (url: string, archivePath: string): Promise<void> => {
    seen.push(url);
    existedBefore.push(existsSync(archivePath));
    mkdirSync(dirname(archivePath), { recursive: true });
    if (seen.length <= failures) {
      writeFileSync(archivePath, "partial");
      throw new Error(`临时下载失败 #${seen.length}`);
    }
    copyFileSync(archive, archivePath);
  };
}

function recordSleeps() {
  const delays: number[] = [];
  const sleep = async (ms: number): Promise<void> => {
    delays.push(ms);
  };
  return { delays, sleep };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Python 运行时打包", () => {
  it("正式三个平台 pins 使用官方资产名与固定摘要", () => {
    const pins = JSON.parse(readFileSync(join(ROOT, "runtime/pins.json"), "utf8")).python;
    expect(pins).toMatchObject({ version: "3.12.16", release: "20261215" });
    expect(Object.keys(pins.assets).sort()).toEqual(Object.keys(OFFICIAL_ASSETS).sort());

    for (const [platform, official] of Object.entries(OFFICIAL_ASSETS)) {
      const asset = pins.assets[platform];
      expect(asset.url).toBe(`${RELEASE_BASE}/${encodeURIComponent(official.name)}`);
      expect(asset.sha256).toBe(official.sha256);
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("摘要不匹配时报错、不解压且不重试", async () => {
    const { archive } = makeArchive();
    const base = tmp();
    const destination = join(base, "interpreter");
    const url = "https://example.invalid/cpython.tar.gz";
    const seen: string[] = [];
    const { delays, sleep } = recordSleeps();

    await expect(
      bundlePython({
        platform: "linux-x64",
        destination,
        pins: pinsFor("linux-x64", url, "0".repeat(64)),
        download: stubDownload(archive, seen),
        sleep,
      }),
    ).rejects.toThrow(/sha-?256|摘要|哈希|校验|digest/i);

    expect(seen).toEqual([url]);
    expect(delays).toEqual([]);
    expect(existsSync(destination) ? readdirSync(destination) : []).toEqual([]);
  });

  it("下载临时异常后重试成功", async () => {
    const { archive, sha256 } = makeArchive();
    const base = tmp();
    const destination = join(base, "interpreter");
    const url = "https://example.invalid/cpython.tar.gz";
    const seen: string[] = [];
    const { delays, sleep } = recordSleeps();

    await bundlePython({
      platform: "linux-x64",
      destination,
      pins: pinsFor("linux-x64", url, sha256),
      download: stubFlakyDownload(archive, 2, seen),
      sleep,
    });

    expect(seen).toEqual([url, url, url]);
    expect(delays).toEqual([1000, 2000]);
    expect(readFileSync(join(destination, "bin", "python3"), "utf8")).toContain("#!/usr/bin/env python3");
  });

  it("下载持续失败时最多尝试 4 次并按退避延迟等待", async () => {
    const { archive, sha256 } = makeArchive();
    const base = tmp();
    const destination = join(base, "interpreter");
    const url = "https://example.invalid/cpython.tar.gz";
    const seen: string[] = [];
    const { delays, sleep } = recordSleeps();

    await expect(
      bundlePython({
        platform: "linux-x64",
        destination,
        pins: pinsFor("linux-x64", url, sha256),
        download: stubFlakyDownload(archive, 4, seen),
        sleep,
      }),
    ).rejects.toThrow(/临时下载失败/);

    expect(seen).toEqual([url, url, url, url]);
    expect(delays).toEqual([1000, 2000, 4000]);
  });

  it("重试前删除上一次下载的残留文件", async () => {
    const { archive, sha256 } = makeArchive();
    const base = tmp();
    const destination = join(base, "interpreter");
    const url = "https://example.invalid/cpython.tar.gz";
    const seen: string[] = [];
    const existedBefore: boolean[] = [];

    await bundlePython({
      platform: "linux-x64",
      destination,
      pins: pinsFor("linux-x64", url, sha256),
      download: stubFlakyDownload(archive, 1, seen, existedBefore),
      sleep: async () => {},
    });

    expect(seen).toEqual([url, url]);
    expect(existedBefore).toEqual([false, false]);
  });

  it("摘要正确时解压到 destination 并保留许可文件", async () => {
    const { archive, sha256 } = makeArchive();
    const base = tmp();
    const destination = join(base, "runtime", "python", "interpreter");
    const url = `${RELEASE_BASE}/cpython-3.12.16%2B20261215-x86_64-unknown-linux-gnu-install_only_stripped.tar.gz`;
    const seen: string[] = [];

    await bundlePython({
      platform: "linux-x64",
      destination,
      pins: pinsFor("linux-x64", url, sha256),
      download: stubDownload(archive, seen),
    });

    expect(seen).toEqual([url]);
    expect(readFileSync(join(destination, "bin", "python3"), "utf8")).toContain("#!/usr/bin/env python3");
    expect(readFileSync(join(destination, "lib", "python3.12", "LICENSE.txt"), "utf8")).toBe(
      "Python Software Foundation License\n",
    );
    expect(
      readFileSync(
        join(destination, "lib", "python3.12", "site-packages", "vendor", "LICENSE.txt"),
        "utf8",
      ),
    ).toBe("Vendor License\n");
    expect(existsSync(join(destination, "python"))).toBe(false);
  });
});
