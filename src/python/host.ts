/** 为本地 Python 脚本提供按需装配的网关宿主：首次原子调用才加载配置与插件。 */

import { join } from "node:path";
import process from "node:process";
import { Logger } from "../logger.js";
import { closeGatewayRuntime, createGatewayServices } from "../server.js";
import { loadSettings } from "../settings/index.js";
import { redactString } from "../utils/redact.js";
import { createGatewayPythonBridge, createReadOnlyRepositoryBridge } from "./bridge.js";

export interface PythonHostOptions {
  root: string;
  /** 调用方工作目录：publish 的路径边界与退出后的 cwd 恢复基准。 */
  cwd: string;
}

export interface PythonHost {
  call(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown>;
  close(): Promise<void>;
}

interface HostRuntime {
  bridge: ReturnType<typeof createGatewayPythonBridge>;
  logger: Logger;
}

function isRepositoryDiscovery(method: string, params: Record<string, unknown>): boolean {
  if (method !== "discover") return false;
  if (params.group_by !== undefined) return true;
  const repository = params.repository;
  return repository !== undefined && repository !== false;
}

function writeSafeWarning(message: string): void {
  const safe = redactString(message)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (safe) process.stderr.write(`警告：${safe}\n`);
}

export function createPythonHost(options: PythonHostOptions): PythonHost {
  let runtime: Promise<HostRuntime> | null = null;
  let cwdMoved = false;
  const readOnlyBridge = createReadOnlyRepositoryBridge(options.root, writeSafeWarning);

  const restoreCwd = (): void => {
    if (!cwdMoved) return;
    cwdMoved = false;
    process.chdir(options.cwd);
  };

  const assemble = async (): Promise<HostRuntime> => {
    process.chdir(options.root);
    cwdMoved = true;
    const logger = new Logger("error");
    try {
      const loaded = loadSettings({
        configPath: join(options.root, "gateway.yaml"),
        secretsPath: join(options.root, "secrets.yaml"),
      });
      const services = await createGatewayServices(loaded.settings, loaded.secrets, logger);
      const bridge = createGatewayPythonBridge({
        settings: loaded.settings,
        secrets: loaded.secrets,
        logger,
        services,
        cwd: options.cwd,
        root: options.root,
        warn: writeSafeWarning,
      });
      return { logger, bridge };
    } catch (error) {
      logger.close();
      await closeGatewayRuntime().catch(() => undefined);
      restoreCwd();
      throw error;
    }
  };

  const getRuntime = (): Promise<HostRuntime> => {
    if (!runtime) {
      runtime = assemble().catch((error: unknown) => {
        runtime = null;
        throw error;
      });
    }
    return runtime;
  };

  return {
    async call(method, params, signal) {
      if (!runtime && isRepositoryDiscovery(method, params)) {
        return readOnlyBridge(method, params, signal);
      }
      if (signal.aborted) throw new Error("调用已取消");
      const current = await getRuntime();
      return current.bridge(method, params, signal);
    },
    async close() {
      const pending = runtime;
      runtime = null;
      const current = await pending?.catch(() => null);
      current?.logger.close();
      await closeGatewayRuntime();
      restoreCwd();
    },
  };
}
