import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const RUNTIME_PYTHON = join(REPO, "runtime", "python");

const dirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function pythonEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PYTHONPATH: RUNTIME_PYTHON,
    PYTHONDONTWRITEBYTECODE: "1",
    PIP_NO_INDEX: "1",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PIP_NO_CACHE_DIR: "1",
  };
}

function probePython(command: string): { executable: string; versionKey: string } | null {
  const probe = String.raw`
import json, sys, pip
key = [
    sys.implementation.name,
    sys.version_info[0], sys.version_info[1], sys.version_info[2],
    getattr(sys.implementation, "cache_tag", ""),
]
print(json.dumps({"executable": sys.executable, "versionKey": key}))
`;
  const result = spawnSync(command, ["-c", probe], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  if (result.status !== 0 || !result.stdout?.trim()) return null;
  try {
    return JSON.parse(result.stdout.trim()) as { executable: string; versionKey: string };
  } catch {
    return null;
  }
}

function discoverPythons(): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const candidate of ["python3", "python", "python3.12", "python3.13", "python3.14", "python3.11"]) {
    const info = probePython(candidate);
    const key = info ? JSON.stringify(info.versionKey) : "";
    if (!info || seen.has(key)) continue;
    seen.add(key);
    found.push(info.executable);
  }
  return found;
}

const PYTHONS = discoverPythons();
if (PYTHONS.length === 0) throw new Error("未找到带 pip 的 Python 3 解释器");
const PYTHON = PYTHONS[0]!;

const WHEEL_MAKER = String.raw`
import base64, hashlib, json, os, re, sys, zipfile
spec = json.load(sys.stdin)
dist = re.sub(r"[-_.]+", "_", spec["name"])
version = spec["version"]
dist_info = f"{dist}-{version}.dist-info"
module = spec["module"]
entries = {
    f"{module}/__init__.py": f'VALUE = {json.dumps(spec["value"])}\n'.encode("utf-8"),
    f"{dist_info}/METADATA": f'Metadata-Version: 2.1\nName: {spec["name"]}\nVersion: {version}\n\n'.encode("utf-8"),
    f"{dist_info}/WHEEL": b"Wheel-Version: 1.0\nGenerator: asg-test\nRoot-Is-Purelib: true\nTag: py3-none-any\n\n",
}
record = []
for path, data in entries.items():
    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")
    record.append(f"{path},sha256={digest},{len(data)}")
record.append(f"{dist_info}/RECORD,,")
entries[f"{dist_info}/RECORD"] = ("\n".join(record) + "\n").encode("utf-8")
out = os.path.join(spec["wheelhouse"], f"{dist}-{version}-py3-none-any.whl")
with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as archive:
    for path, data in entries.items():
        archive.writestr(path, data)
print(out)
`;

function buildWheel(spec: {
  wheelhouse: string;
  name: string;
  version: string;
  module: string;
  value: string;
}): void {
  mkdirSync(spec.wheelhouse, { recursive: true });
  const result = spawnSync(PYTHON, ["-c", WHEEL_MAKER], {
    input: JSON.stringify(spec),
    encoding: "utf8",
    timeout: 20_000,
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`生成测试 wheel 失败：${result.stderr || result.error}`);
  }
}

interface PyOptions {
  python?: string;
  args?: string[];
  timeout?: number;
  cwd?: string;
}

function runPy(code: string, options: PyOptions = {}): SpawnSyncReturns<string> {
  return spawnSync(options.python ?? PYTHON, ["-c", code, ...(options.args ?? [])], {
    cwd: options.cwd ?? REPO,
    env: pythonEnv(),
    encoding: "utf8",
    timeout: options.timeout ?? 60_000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function runPyOk(code: string, options: PyOptions = {}): string {
  const result = runPy(code, options);
  expect(
    result.status,
    `${result.error ?? ""}\nexit=${result.status}\nstdout:\n${result.stdout ?? ""}\nstderr:\n${result.stderr ?? ""}`,
  ).toBe(0);
  return (result.stdout ?? "").trim();
}

function runPrepare<T>(code: string, args: string[], options: PyOptions = {}): T {
  return JSON.parse(runPyOk(code, { ...options, args })) as T;
}

function expectUnder(base: string, target: string): void {
  const rel = relative(realpathSync(base), realpathSync(target));
  expect(rel, `${target} 应位于 ${base} 下`).not.toBe("");
  expect(isAbsolute(rel)).toBe(false);
  expect(rel.startsWith("..")).toBe(false);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("runtime/python/packages.py prepare_packages", () => {
  it("真实 wheel 跨 wheelhouse 来源隔离缓存", { timeout: 60_000 }, () => {
    const root = makeDir("asg-pkgs-source-root-");
    const firstWheelhouse = makeDir("asg-pkgs-source-a-");
    const secondWheelhouse = makeDir("asg-pkgs-source-b-");
    buildWheel({
      wheelhouse: firstWheelhouse,
      name: "asg-source",
      version: "1.0.0",
      module: "asg_source",
      value: "source-a",
    });
    buildWheel({
      wheelhouse: secondWheelhouse,
      name: "asg-source",
      version: "1.0.0",
      module: "asg_source",
      value: "source-b",
    });
    const data = runPrepare<{
      first: string;
      second: string;
      third: string;
      firstValue: string;
      secondValue: string;
    }>(
      String.raw`
import json, pathlib, sys
from packages import prepare_packages
root, first_wheelhouse, second_wheelhouse = sys.argv[1:4]
first = prepare_packages(["asg-source==1.0.0"], root, first_wheelhouse)
second = prepare_packages(["asg-source==1.0.0"], root, second_wheelhouse)
third = prepare_packages(["asg-source==1.0.0"], root, first_wheelhouse)
def value(path):
    return pathlib.Path(path, "asg_source", "__init__.py").read_text(encoding="utf-8").strip()
print(json.dumps({
    "first": first, "second": second, "third": third,
    "firstValue": value(first), "secondValue": value(second),
}))
`,
      [root, firstWheelhouse, secondWheelhouse],
    );

    expect(resolve(data.second)).not.toBe(resolve(data.first));
    expect(resolve(data.third)).toBe(resolve(data.first));
    expect(data.firstValue).toContain("source-a");
    expect(data.secondValue).toContain("source-b");
    expectUnder(join(root, "data", "python"), data.first);
    expectUnder(join(root, "data", "python"), data.second);
  });

  it("并发首次安装相同请求得到同一完整包目录", { timeout: 120_000 }, () => {
    const root = makeDir("asg-pkgs-race-root-");
    const wheelhouse = makeDir("asg-pkgs-race-wheels-");
    const work = makeDir("asg-pkgs-race-work-");
    buildWheel({
      wheelhouse,
      name: "asg-race",
      version: "1.0.0",
      module: "asg_race",
      value: "race-ok",
    });
    const worker = String.raw`
import json, pathlib, sys, time
from packages import prepare_packages
root, wheelhouse, ready, go = sys.argv[1:5]
pathlib.Path(ready).write_text("ready", encoding="utf-8")
while not pathlib.Path(go).exists():
    time.sleep(0.005)
target = prepare_packages(["asg-race==1.0.0"], root, wheelhouse)
content = pathlib.Path(target, "asg_race", "__init__.py").read_text(encoding="utf-8").strip()
print(json.dumps({"path": target, "content": content}))
`;
    const orchestrator = String.raw`
import json, pathlib, subprocess, sys, time
worker_code = ${JSON.stringify(worker)}
root, wheelhouse, work = sys.argv[1:4]
work = pathlib.Path(work)
worker = work / "worker.py"
worker.write_text(worker_code, encoding="utf-8")
go = work / "go"
procs = []
for index in range(2):
    ready = work / f"ready-{index}"
    proc = subprocess.Popen(
        [sys.executable, str(worker), root, wheelhouse, str(ready), str(go)],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    procs.append((proc, ready))
deadline = time.monotonic() + 30
while not all(ready.exists() for _, ready in procs):
    for proc, _ in procs:
        if proc.poll() is not None:
            out, err = proc.communicate()
            raise SystemExit(f"worker exited early: {proc.returncode}\n{out}\n{err}")
    if time.monotonic() > deadline:
        raise SystemExit("waiting for workers timed out")
    time.sleep(0.01)
go.write_text("go", encoding="utf-8")
results = []
for proc, _ in procs:
    out, err = proc.communicate(timeout=60)
    if proc.returncode != 0:
        raise SystemExit(f"worker failed: {proc.returncode}\n{out}\n{err}")
    results.append(json.loads(out.strip().splitlines()[-1]))
print(json.dumps(results))
`;
    const results = runPrepare<Array<{ path: string; content: string }>>(
      orchestrator,
      [root, wheelhouse, work],
      { timeout: 120_000 },
    );

    expect(results).toHaveLength(2);
    expect(results[0]!.content).toContain("race-ok");
    expect(results[1]!.content).toContain("race-ok");
    expect(resolve(results[0]!.path)).toBe(resolve(results[1]!.path));
    expectUnder(join(root, "data", "python"), results[0]!.path);
  });

  it.skipIf(PYTHONS.length < 2)("不同 Python 版本使用不同缓存目录", { timeout: 60_000 }, () => {
    const root = makeDir("asg-pkgs-interp-root-");
    const wheelhouse = makeDir("asg-pkgs-interp-wheels-");
    buildWheel({
      wheelhouse,
      name: "asg-interp",
      version: "1.0.0",
      module: "asg_interp",
      value: "interp-ok",
    });
    const code = String.raw`
import json, pathlib, sys
from packages import prepare_packages
root, wheelhouse = sys.argv[1:3]
target = prepare_packages(["asg-interp==1.0.0"], root, wheelhouse)
value = pathlib.Path(target, "asg_interp", "__init__.py").read_text(encoding="utf-8").strip()
print(json.dumps({"path": target, "value": value}))
`;
    const first = runPrepare<{ path: string; value: string }>(code, [root, wheelhouse], {
      python: PYTHONS[0]!,
    });
    const second = runPrepare<{ path: string; value: string }>(code, [root, wheelhouse], {
      python: PYTHONS[1]!,
    });

    expect(resolve(second.path)).not.toBe(resolve(first.path));
    expect(first.value).toContain("interp-ok");
    expect(second.value).toContain("interp-ok");
    expectUnder(join(root, "data", "python"), first.path);
    expectUnder(join(root, "data", "python"), second.path);
  });

  it("相对 wheelhouse 路径在调用 pip 前被拒绝", { timeout: 30_000 }, () => {
    const work = makeDir("asg-pkgs-relative-");
    const root = join(work, "root");
    mkdirSync(root, { recursive: true });
    mkdirSync(join(work, "wheels"), { recursive: true });
    const data = runPrepare<{ rejected: boolean }>(
      String.raw`
import json, subprocess, sys
from unittest import mock
root, wheelhouse = sys.argv[1:3]
calls = []
def forbidden(*args, **kwargs):
    calls.append(args[0] if args else kwargs.get("args", []))
    raise AssertionError("relative wheelhouse must not call pip")
with mock.patch.object(subprocess, "run", forbidden), \
     mock.patch.object(subprocess, "Popen", forbidden):
    from packages import prepare_packages
    rejected = False
    try:
        prepare_packages(["asg-rel==1.0.0"], root, wheelhouse)
    except Exception:
        rejected = True
assert calls == [], calls
assert rejected, "relative wheelhouse was not rejected"
print(json.dumps({"rejected": rejected}))
`,
      [root, "wheels"],
      { cwd: work },
    );

    expect(data.rejected).toBe(true);
  });

  it("Requires-Dist 直接外部 URL 时不主动联网访问回环服务", { timeout: 20_000 }, () => {
    const root = makeDir("asg-pkgs-url-root-");
    const wheelhouse = makeDir("asg-pkgs-url-wheels-");
    const data = runPrepare<{ requests: string[]; error: string | null }>(
      String.raw`
import base64, hashlib, http.server, json, pathlib, socketserver, sys, threading, zipfile
from packages import prepare_packages
root, wheelhouse = sys.argv[1:3]
requests = []
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        requests.append(self.path)
        body = b"not a wheel"
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass
server = socketserver.TCPServer(("127.0.0.1", 0), Handler)
port = server.server_address[1]
threading.Thread(target=server.serve_forever, daemon=True).start()
try:
    version = "1.0.0"
    dist = "asg_direct"
    dist_info = f"{dist}-{version}.dist-info"
    url = f"http://127.0.0.1:{port}/asg_evil-1.0.0-py3-none-any.whl"
    files = {
        "asg_direct/__init__.py": b'VALUE = "direct"\n',
        f"{dist_info}/METADATA": (
            "Metadata-Version: 2.1\n"
            "Name: asg-direct\n"
            f"Version: {version}\n"
            f"Requires-Dist: asg-evil @ {url}\n\n"
        ).encode("utf-8"),
        f"{dist_info}/WHEEL": b"Wheel-Version: 1.0\nGenerator: asg-test\nRoot-Is-Purelib: true\nTag: py3-none-any\n\n",
    }
    record = []
    for name, data in files.items():
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")
        record.append(f"{name},sha256={digest},{len(data)}")
    record.append(f"{dist_info}/RECORD,,")
    files[f"{dist_info}/RECORD"] = ("\n".join(record) + "\n").encode("utf-8")
    target = pathlib.Path(wheelhouse) / f"{dist}-{version}-py3-none-any.whl"
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    try:
        prepare_packages(["asg-direct==1.0.0"], root, wheelhouse)
        error = None
    except Exception as exc:
        error = type(exc).__name__
finally:
    server.shutdown()
    server.server_close()
print(json.dumps({"requests": requests, "error": error}))
`,
      [root, wheelhouse],
      { timeout: 15_000 },
    );

    expect(data.requests).toEqual([]);
  });
});
