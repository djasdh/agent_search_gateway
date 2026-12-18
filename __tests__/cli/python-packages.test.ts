import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const TSX_CLI = join(REPO, "node_modules", "tsx", "dist", "cli.mjs");
const CLI_ENTRY = join(REPO, "src", "cli", "asg.ts");

const TEST_TIMEOUT = 60_000;
const COMMAND_TIMEOUT = 45_000;

interface ToyPackage {
  dist: string;
  module: string;
}

const TOY: ToyPackage = { dist: "asg-toy", module: "asg_toy" };
const EXTRA: ToyPackage = { dist: "asg-extra", module: "asg_extra" };
const FOO: ToyPackage = { dist: "asg-foo", module: "asg_foo" };
const BAR: ToyPackage = { dist: "asg-bar", module: "asg_bar" };

const WHEEL_BUILDER = [
  "import base64, hashlib, json, pathlib, sys, zipfile",
  "out_dir, dist, version, module, raw_requires = sys.argv[1:6]",
  "requires = json.loads(raw_requires)",
  'norm = dist.lower().replace("-", "_").replace(".", "_")',
  'dist_info = f"{norm}-{version}.dist-info"',
  'metadata = f"Metadata-Version: 2.1\\nName: {dist}\\nVersion: {version}\\n"',
  "metadata += ''.join(f'Requires-Dist: {dep}\\n' for dep in requires)",
  "files = {",
  '    f"{module}/__init__.py": f\'VERSION = "{version}"\\n\'.encode("utf-8"),',
  '    f"{dist_info}/METADATA": metadata.encode("utf-8"),',
  '    f"{dist_info}/WHEEL": b"Wheel-Version: 1.0\\nGenerator: asg-test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n",',
  "}",
  "record = []",
  "for name, data in files.items():",
  '    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")',
  '    record.append(f"{name},sha256={digest},{len(data)}")',
  'record.append(f"{dist_info}/RECORD,,")',
  'files[f"{dist_info}/RECORD"] = ("\\n".join(record) + "\\n").encode("utf-8")',
  "target = pathlib.Path(out_dir)",
  "target.mkdir(parents=True, exist_ok=True)",
  'with zipfile.ZipFile(target / f"{norm}-{version}-py3-none-any.whl", "w", zipfile.ZIP_DEFLATED) as wheel:',
  "    for name, data in files.items():",
  "        wheel.writestr(name, data)",
].join("\n");

const dirs: string[] = [];

function probePython3(command: string): boolean {
  const probe = spawnSync(command, ["-c", "import sys; print(sys.version_info[0])"], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  return probe.status === 0 && probe.stdout.trim() === "3";
}

function detectPython(): string {
  for (const candidate of ["python3", "python"]) {
    if (probePython3(candidate)) return candidate;
  }
  throw new Error("未找到 Python 3");
}

const PYTHON = detectPython();

function wheelName(dist: string, version: string): string {
  return `${dist.toLowerCase().replace(/[-.]/g, "_")}-${version}-py3-none-any.whl`;
}

function createWheel(
  wheelhouse: string,
  pkg: ToyPackage,
  version: string,
  requires: string[] = [],
): string {
  mkdirSync(wheelhouse, { recursive: true });
  const result = spawnSync(
    PYTHON,
    [
      "-c",
      WHEEL_BUILDER,
      wheelhouse,
      pkg.dist,
      version,
      pkg.module,
      JSON.stringify(requires),
    ],
    { encoding: "utf8", timeout: 10_000, windowsHide: true },
  );
  if (result.status !== 0) throw new Error(`生成 wheel 失败：${result.stderr}`);
  return join(wheelhouse, wheelName(pkg.dist, version));
}

interface Workspace {
  parent: string;
  root: string;
  work: string;
  wheelhouse: string;
  home: string;
  cache: string;
  tmp: string;
}

function makeWorkspace(): Workspace {
  const parent = mkdtempSync(join(resolve(tmpdir()), "asg-python-packages-"));
  dirs.push(parent);
  const workspace: Workspace = {
    parent,
    root: join(parent, "root"),
    work: join(parent, "work"),
    wheelhouse: join(parent, "wheelhouse"),
    home: join(parent, "home"),
    cache: join(parent, "cache"),
    tmp: join(parent, "tmp"),
  };
  const dirsToCreate = [
    workspace.root,
    workspace.work,
    workspace.wheelhouse,
    workspace.home,
    workspace.cache,
    workspace.tmp,
  ];
  for (const dir of dirsToCreate) mkdirSync(dir, { recursive: true });
  return workspace;
}

function runAsg(options: {
  workspace: Workspace;
  args: string[];
  json?: boolean;
  env?: Record<string, string>;
}): { status: number | null; stdout: string; stderr: string } {
  const { workspace } = options;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ASG_PYTHON: PYTHON,
    ASG_PYTHON_WHEELHOUSE: workspace.wheelhouse,
    HOME: workspace.home,
    USERPROFILE: workspace.home,
    XDG_CACHE_HOME: workspace.cache,
    TMPDIR: workspace.tmp,
    TMP: workspace.tmp,
    TEMP: workspace.tmp,
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    ...options.env,
  };
  const result = spawnSync(
    process.execPath,
    [
      TSX_CLI,
      CLI_ENTRY,
      "--root",
      workspace.root,
      ...(options.json ? ["--json"] : []),
      "python",
      ...options.args,
    ],
    {
      cwd: workspace.work,
      env,
      encoding: "utf8",
      timeout: COMMAND_TIMEOUT,
      windowsHide: true,
    },
  );
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function withArgs(requirements: string[], code: string): string[] {
  return [...requirements.flatMap((item) => ["--with", item]), "-c", code];
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("asg python --with 本地 wheel 依赖", () => {
  it("一次传入多个 --with 时同时安装有版本与无版本包", { timeout: TEST_TIMEOUT }, () => {
    const workspace = makeWorkspace();
    createWheel(workspace.wheelhouse, TOY, "1.0.0");
    createWheel(workspace.wheelhouse, EXTRA, "1.0.0");

    const result = runAsg({
      workspace,
      args: withArgs(
        ["asg-toy==1.0.0", "asg-extra"],
        [
          "import asg_toy, asg_extra",
          "print('toy=' + asg_toy.VERSION)",
          "print('extra=' + asg_extra.VERSION)",
        ].join("\n"),
      ),
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("toy=1.0.0");
    expect(result.stdout).toContain("extra=1.0.0");
  });

  it("仅 --with foo 时从本地 wheel 目录自动安装并导入传递依赖 bar", { timeout: TEST_TIMEOUT }, () => {
    const workspace = makeWorkspace();
    createWheel(workspace.wheelhouse, BAR, "1.0.0");
    createWheel(workspace.wheelhouse, FOO, "1.0.0", ["asg-bar==1.0.0"]);

    const result = runAsg({
      workspace,
      args: withArgs(
        ["asg-foo==1.0.0"],
        [
          "import asg_bar, asg_foo",
          "print('foo=' + asg_foo.VERSION + ',bar=' + asg_bar.VERSION)",
        ].join("\n"),
      ),
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("foo=1.0.0,bar=1.0.0");
  });

  it("删除 wheel 后同一 --with 仍从缓存复用", { timeout: TEST_TIMEOUT }, () => {
    const workspace = makeWorkspace();
    const wheel = createWheel(workspace.wheelhouse, TOY, "1.0.0");
    const args = withArgs(
      ["asg-toy==1.0.0"],
      "import asg_toy; print('version=' + asg_toy.VERSION)",
    );

    const first = runAsg({ workspace, args });
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("version=1.0.0");

    rmSync(wheel);
    expect(existsSync(wheel)).toBe(false);

    const second = runAsg({ workspace, args });
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("version=1.0.0");
  });

  it("同一包的互斥版本在一次调用中被拒绝且不执行脚本", { timeout: TEST_TIMEOUT }, () => {
    const workspace = makeWorkspace();
    createWheel(workspace.wheelhouse, TOY, "1.0.0");
    createWheel(workspace.wheelhouse, TOY, "2.0.0");
    const marker = join(workspace.work, "conflict-ran.txt");

    const result = runAsg({
      workspace,
      args: withArgs(
        ["asg-toy==1.0.0", "asg-toy==2.0.0"],
        "import pathlib\npathlib.Path('conflict-ran.txt').write_text('ran', encoding='utf-8')\nprint('ran')",
      ),
    });

    expect(result.status).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("不同 --with 版本与无 --with 运行环境相互隔离", { timeout: TEST_TIMEOUT }, () => {
    const workspace = makeWorkspace();
    createWheel(workspace.wheelhouse, TOY, "1.0.0");
    createWheel(workspace.wheelhouse, TOY, "2.0.0");
    const code = "import asg_toy; print('version=' + asg_toy.VERSION)";

    const first = runAsg({ workspace, args: withArgs(["asg-toy==1.0.0"], code) });
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain("version=1.0.0");

    const second = runAsg({ workspace, args: withArgs(["asg-toy==2.0.0"], code) });
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("version=2.0.0");

    const bare = runAsg({
      workspace,
      args: [
        "-c",
        [
          "try:",
          "    import asg_toy",
          "except ModuleNotFoundError:",
          "    print('isolated')",
          "else:",
          "    raise AssertionError('无 --with 时不应看到已缓存包')",
        ].join("\n"),
      ],
    });
    expect(bare.status, bare.stderr).toBe(0);
    expect(bare.stdout).toContain("isolated");
  });

  it("缺包时不执行脚本，恢复 wheel 后重试成功", { timeout: TEST_TIMEOUT }, () => {
    const workspace = makeWorkspace();
    const wheel = createWheel(workspace.wheelhouse, TOY, "1.0.0");
    const parked = join(workspace.parent, wheelName(TOY.dist, "1.0.0"));
    renameSync(wheel, parked);
    const marker = join(workspace.work, "ran.txt");
    const args = withArgs(
      ["asg-toy==1.0.0"],
      [
        "import pathlib",
        "pathlib.Path('ran.txt').write_text('ran', encoding='utf-8')",
        "import asg_toy",
        "print('ran=' + asg_toy.VERSION)",
      ].join("\n"),
    );

    const missing = runAsg({ workspace, args });
    expect(missing.status).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(missing.stdout).not.toContain("ran=");

    renameSync(parked, wheel);
    const retried = runAsg({ workspace, args });
    expect(retried.status, retried.stderr).toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(retried.stdout).toContain("ran=1.0.0");
  });

  it("拒绝 --with 选项注入且不执行脚本", { timeout: TEST_TIMEOUT }, () => {
    const workspace = makeWorkspace();
    createWheel(workspace.wheelhouse, TOY, "1.0.0");
    const requirements = join(workspace.parent, "injected-requirements.txt");
    writeFileSync(requirements, "asg-toy==1.0.0\n", "utf8");
    const marker = join(workspace.work, "injected-ran.txt");
    const code = "import pathlib\npathlib.Path('injected-ran.txt').write_text('ran', encoding='utf-8')\nprint('injected')";
    const cases = [
      ["--with", "asg-toy==1.0.0", "--with", "--no-index", "-c", code],
      ["--with", "asg-toy==1.0.0", "--with", `-r${requirements}`, "-c", code],
      ["--with=--no-index", "--with", "asg-toy==1.0.0", "-c", code],
    ];

    for (const args of cases) {
      const result = runAsg({ workspace, args });
      expect(result.status, result.stderr).not.toBe(0);
      expect(existsSync(marker)).toBe(false);
    }
  });

  it("ASG_PYTHON_WHEELHOUSE 为可解析相对路径时 CLI 拒绝且不执行脚本", { timeout: TEST_TIMEOUT }, () => {
    const workspace = makeWorkspace();
    createWheel(workspace.wheelhouse, TOY, "1.0.0");
    const relativeWheelhouse = relative(workspace.work, workspace.wheelhouse);
    expect(isAbsolute(relativeWheelhouse)).toBe(false);
    expect(existsSync(resolve(workspace.work, relativeWheelhouse))).toBe(true);
    const marker = join(workspace.work, "relative-ran.txt");

    const result = runAsg({
      workspace,
      env: { ASG_PYTHON_WHEELHOUSE: relativeWheelhouse },
      args: withArgs(
        ["asg-toy==1.0.0"],
        [
          "import pathlib",
          "pathlib.Path('relative-ran.txt').write_text('ran', encoding='utf-8')",
          "print('relative-ran')",
        ].join("\n"),
      ),
    });

    expect(result.status).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(result.stdout).not.toContain("relative-ran");
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).toMatch(/ASG_PYTHON_WHEELHOUSE|wheelhouse.*(?:绝对|absolute)|absolute/i);
  });

  it("--json 下 stdout 是单个可解析 JSON 且包含脚本输出", { timeout: TEST_TIMEOUT }, () => {
    const workspace = makeWorkspace();
    createWheel(workspace.wheelhouse, TOY, "1.0.0");
    createWheel(workspace.wheelhouse, EXTRA, "1.0.0");

    const result = runAsg({
      workspace,
      json: true,
      args: withArgs(
        ["asg-toy==1.0.0", "asg-extra"],
        [
          "import asg_toy, asg_extra",
          "print('json-ok=' + asg_toy.VERSION + '/' + asg_extra.VERSION)",
        ].join("\n"),
      ),
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    const payload = JSON.parse(result.stdout) as {
      schema_version?: unknown;
      ok?: unknown;
      command?: unknown;
      data?: { exit_code?: unknown; stdout?: unknown };
    };
    expect(payload.schema_version).toBe(1);
    expect(payload.command).toBe("python");
    expect(payload.ok).toBe(true);
    expect(payload.data?.exit_code).toBe(0);
    expect(payload.data?.stdout).toContain("json-ok=1.0.0/1.0.0");
  });
});
