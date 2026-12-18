import { Logger } from "../../src/logger.js";

/** 构造一个所有级别都静默的真实 Logger 实例，避免用类型断言伪造 Logger。 */
export function createSilentLogger(): Logger {
  const logger = new Logger("error");
  logger.debug = () => {};
  logger.info = () => {};
  logger.warn = () => {};
  logger.error = () => {};
  logger.close = () => {};
  return logger;
}
