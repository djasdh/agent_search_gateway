"""运行本地 Python 脚本，并通过隔离的标准流与宿主进行双向控制。"""

import base64, codecs, json, os, re, site, sys, sysconfig, threading, types

sys.dont_write_bytecode = True
MAX_CONTROL_BYTES = 1024 * 1024
MAX_OUTPUT_BYTES = 1024 * 1024
READ_CHUNK = 32768


_CATEGORIES = frozenset((
    "invalid_request", "authentication", "permission_denied", "rate_limited",
    "quota_exhausted", "timeout", "cancelled", "network", "unsupported",
    "unavailable", "protocol_error", "invalid_response", "unknown",
))
_UPSTREAM_CODE_RE = re.compile(r"^[A-Za-z0-9._:\-\[\]]{1,64}$")
_STAGE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,31}$")


def _meta_bool(value):
    return value if isinstance(value, bool) else None


def _meta_int(value, minimum, maximum):
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if minimum <= value <= maximum else None


def _meta_category(value):
    return value if isinstance(value, str) and value in _CATEGORIES else None


def _meta_upstream_code(value):
    if not isinstance(value, str):
        return None
    return value if _UPSTREAM_CODE_RE.fullmatch(value) else None


def _meta_stage(value):
    if not isinstance(value, str):
        return None
    return value if _STAGE_RE.fullmatch(value) else None


def _meta_text(value, max_length=128):
    if not isinstance(value, str):
        return None
    cleaned = "".join(
        " " if ord(char) < 32 or ord(char) == 127 else char for char in value
    ).strip()
    if not cleaned:
        return None
    return cleaned[:max_length]


class AsgError(RuntimeError):
    """带稳定错误码与安全诊断字段的主机调用异常（RuntimeError 子类）。"""

    def __init__(self, message, code, metadata=None):
        super().__init__(message)
        self.code = code
        meta = metadata if isinstance(metadata, dict) else {}
        self.category = _meta_category(meta.get("category"))
        self.status = _meta_int(meta.get("status"), 100, 599)
        self.retryable = _meta_bool(meta.get("retryable"))
        self.retry_after_ms = _meta_int(meta.get("retryAfterMs"), 0, 2**53 - 1)
        self.upstream_code = _meta_upstream_code(meta.get("upstreamCode"))
        self.network_stage = _meta_stage(meta.get("networkStage"))
        self.stage = _meta_text(meta.get("stage"))
        self.file = _meta_text(meta.get("file"))
        self.repository = _meta_text(meta.get("repository"))
        self.adapter_id = _meta_text(meta.get("adapterId"))
        self.completed_files = _meta_int(meta.get("completedFiles"), 0, 2**53 - 1)
        self.total_files = _meta_int(meta.get("totalFiles"), 0, 2**53 - 1)
        self.timeout_ms = _meta_int(meta.get("timeoutMs"), 0, 2**53 - 1)
        self.elapsed_ms = _meta_int(meta.get("elapsedMs"), 0, 2**53 - 1)
        self.attempts = _meta_int(meta.get("attempts"), 1, 2**53 - 1)


def _write_all(fd, data):
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        if written <= 0:
            raise OSError("写入控制通道失败")
        view = view[written:]


def _init_packages(message):
    raw = message.get("packages")
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise AsgError("主机 packages 配置格式错误", None)
    requirements = raw.get("requirements")
    root = raw.get("root")
    wheelhouse = raw.get("wheelhouse")
    valid = (
        isinstance(requirements, list)
        and all(isinstance(item, str) and item for item in requirements)
        and isinstance(root, str) and bool(root)
        and (wheelhouse is None or isinstance(wheelhouse, str))
    )
    if not valid:
        raise AsgError("主机 packages 配置格式错误", None)
    return requirements, root, wheelhouse or None


def _encode(message):
    try:
        raw = json.dumps(message, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except (TypeError, ValueError) as exc:
        raise AsgError(f"参数无法序列化为 JSON：{exc}", None) from exc
    if len(raw) + 1 > MAX_CONTROL_BYTES:
        raise AsgError("控制消息超过大小上限", None)
    return raw + b"\n"


class _Bridge:
    def __init__(self, in_fd, out_fd):
        self._in = os.fdopen(in_fd, "rb")
        self._out = out_fd
        self._write_lock = threading.Lock()
        self._call_lock = threading.RLock()
        self._next_id = 1

    def _read_object(self):
        line = self._in.readline(MAX_CONTROL_BYTES + 1)
        if not line or len(line) > MAX_CONTROL_BYTES or not line.endswith(b"\n"):
            reason = "控制通道已关闭" if not line else "控制消息超过大小上限"
            raise AsgError(reason, None)
        try:
            value = json.loads(line)
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise AsgError(f"主机控制消息无法解析：{exc}", None) from exc
        if not isinstance(value, dict):
            raise AsgError("主机控制消息必须是 JSON 对象", None)
        return value

    def send(self, message):
        line = _encode(message)
        with self._write_lock:
            _write_all(self._out, line)

    def read_init(self):
        message = self._read_object()
        code = message.get("code")
        if message.get("type") != "init" or not isinstance(code, str):
            raise AsgError("主机初始化消息格式错误", None)
        return code, _init_packages(message)

    def call(self, method, params):
        with self._call_lock:
            call_id = self._next_id
            self._next_id += 1
            self.send({"type": "call", "id": call_id, "method": method, "params": params})
            reply = self._read_object()
            if reply.get("type") != "reply" or reply.get("id") != call_id:
                raise AsgError("主机响应协议错误", None)
            if reply.get("ok") is True:
                return reply.get("result")
            code = reply.get("code")
            message = str(reply.get("error", "主机调用失败"))
            if isinstance(code, str) and code:
                raise AsgError(message, code, reply)
            raise RuntimeError(message)


class _OutputPump(threading.Thread):
    def __init__(self, read_fd, bridge):
        super().__init__(name="asg-stdout", daemon=True)
        self._read_fd, self._bridge, self._sent = read_fd, bridge, 0
        self._total_bytes = 0
        self._total_chars = 0

    def run(self):
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        try:
            while chunk := os.read(self._read_fd, READ_CHUNK):
                self._total_bytes += len(chunk)
                self._total_chars += len(decoder.decode(chunk))
                remaining = MAX_OUTPUT_BYTES - self._sent
                if remaining <= 0:
                    continue
                part = chunk[:remaining]
                self._sent += len(part)
                data = base64.b64encode(part).decode("ascii")
                self._bridge.send({"type": "out", "data": data})
            self._total_chars += len(decoder.decode(b"", True))
        except Exception:
            pass
        finally:
            try:
                self._bridge.send(
                    {
                        "type": "out_end",
                        "stream": "stdout",
                        "total_bytes": self._total_bytes,
                        "total_chars": self._total_chars,
                    }
                )
            except Exception:
                pass
            try:
                os.close(self._read_fd)
            except OSError:
                pass


def _isolate_stdio():
    protocol_in, protocol_out = os.dup(0), os.dup(1)
    stdout_read, stdout_write = os.pipe()
    devnull = os.open(os.devnull, os.O_RDONLY)
    try:
        os.dup2(stdout_write, 1)
        os.dup2(devnull, 0)
    finally:
        os.close(stdout_write)
        os.close(devnull)
    return protocol_in, protocol_out, stdout_read


def _configure_streams():
    specs = (
        ("stdout", {"encoding": "utf-8", "errors": "backslashreplace", "newline": "\n"}),
        ("stderr", {"encoding": "utf-8", "errors": "backslashreplace", "newline": "\n"}),
        ("stdin", {"encoding": "utf-8", "errors": "replace"}),
    )
    for name, options in specs:
        stream = getattr(sys, name, None)
        if stream is not None and hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(**options)
            except Exception:
                pass


def _finish_stdout(pump):
    for stream in (getattr(sys, "stdout", None), getattr(sys, "stderr", None)):
        try:
            if stream is not None:
                stream.flush()
        except Exception:
            pass
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 1)
    pump.join()


def _execute(code, bridge):
    module = types.ModuleType("_asg_bootstrap")
    module.call = bridge.call
    module.AsgError = AsgError
    sys.modules["_asg_bootstrap"] = module
    import asg

    namespace = {"__name__": "__main__", "__file__": "<asg-python>", "__package__": None}
    for name in asg.__all__:
        namespace[name] = getattr(asg, name)
    namespace["AsgError"] = AsgError
    bridge.send({"type": "ready"})
    exec(compile(code, "<asg-python>", "exec"), namespace, namespace)


def _path_keys(paths):
    return {
        os.path.normcase(os.path.realpath(path))
        for path in paths
        if isinstance(path, str) and path
    }


def _package_insert_index():
    config = sysconfig.get_paths()
    stdlib = _path_keys((config.get("stdlib"), config.get("platstdlib")))
    sites = _path_keys(
        (
            config.get("purelib"),
            config.get("platlib"),
            site.getusersitepackages(),
            *site.getsitepackages(),
        )
    )
    entries = [
        os.path.normcase(os.path.realpath(entry)) if entry else ""
        for entry in sys.path
    ]
    last_stdlib = max(
        (index for index, entry in enumerate(entries) if entry in stdlib),
        default=-1,
    )
    for index, entry in enumerate(entries):
        if index > last_stdlib and entry in sites:
            return index
    return len(entries)


def _setup_packages(packages):
    from packages import prepare_packages

    requirements, root, wheelhouse = packages
    directory = prepare_packages(requirements, root, wheelhouse)
    if not isinstance(directory, str) or not directory:
        raise AsgError("依赖安装模块未返回包目录", None)
    sys.path.insert(max(1, _package_insert_index()), directory)


def _main():
    protocol_in, protocol_out, stdout_read = _isolate_stdio()
    bridge = _Bridge(protocol_in, protocol_out)
    code, packages = bridge.read_init()
    _configure_streams()
    pump = _OutputPump(stdout_read, bridge)
    pump.start()
    try:
        if packages is not None:
            _setup_packages(packages)
        cwd = os.getcwd()
        if cwd not in sys.path:
            sys.path.append(cwd)
        sys.argv = ["<asg-python>"]
        _execute(code, bridge)
    finally:
        _finish_stdout(pump)


if __name__ == "__main__":
    _main()
