/** 反图来源的规范 ID 与自定义 quota 配置路径；未配置时保持明确不限。 */
export interface ReverseRule {
  path: readonly string[];
  secretPath?: readonly string[];
}

export const REVERSE_RULES = new Map<string, ReverseRule>([
  ["gateway.reverse_image:saucenao", {
    path: ["search", "reverse_image", "saucenao", "quota"],
    secretPath: ["search", "reverse_image", "saucenao", "api_key"],
  }],
  ["gateway.reverse_image:baidu", { path: ["search", "reverse_image", "baidu", "quota"] }],
  ["gateway.reverse_image:tracemoe", { path: ["search", "reverse_image", "tracemoe_quota"] }],
]);
