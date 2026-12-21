import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { API } from "typescript/unstable/sync";
import {
  NodeFlags,
  SyntaxKind,
  type Node,
  type SourceFile,
} from "typescript/unstable/ast";
import {
  isArrayLiteralExpression,
  isBinaryExpression,
  isCallExpression,
  isCaseClause,
  isExportDeclaration,
  isIdentifier,
  isImportDeclaration,
  isNewExpression,
  isNoSubstitutionTemplateLiteral,
  isPropertyAccessExpression,
  isStringLiteral,
  isTemplateExpression,
  isVariableStatement,
} from "typescript/unstable/ast/is";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSCONFIG = path.join(ROOT, "tsconfig.json");

const CORE_MODULES = [
  "src/search/execution.ts",
  "src/search/executor.ts",
  "src/search/scheduler.ts",
  "src/search/search-runner.ts",
  "src/search/service.ts",
  "src/search/request-plan.ts",
  "src/search/source-quota.ts",
  "src/search/routing.ts",
  "src/search/delivery.ts",
  "src/search/result-analysis.ts",
  "src/search/fusion.ts",
  "src/search/embedding/semantic.ts",
  "src/search/metrics-report.ts",
  "src/search/billing.ts",
  "src/search/metrics.ts",
] as const;

const VENDOR_TOKENS = [
  "searxng",
  "deepseek",
  "exa",
  "tavily",
  "firecrawl",
  "zhihu",
  "baidu",
  "saucenao",
  "tracemoe",
  "tineye",
  "google",
  "bing",
  "duckduckgo",
  "brave",
  "bilibili",
  "mcp",
  "serper",
  "serpapi",
] as const;

const DISPLAY_WORDS = new Set([
  "display",
  "label",
  "text",
  "message",
  "hint",
  "note",
  "title",
  "suffix",
  "description",
  "reason",
  "prompt",
  "name",
]);

const COMPARISON_OPERATORS = new Set<SyntaxKind>([
  SyntaxKind.EqualsEqualsToken,
  SyntaxKind.EqualsEqualsEqualsToken,
  SyntaxKind.ExclamationEqualsToken,
  SyntaxKind.ExclamationEqualsEqualsToken,
]);

const MEMBERSHIP_METHODS = new Set([
  "includes",
  "startsWith",
  "endsWith",
  "has",
  "indexOf",
  "match",
  "test",
  "search",
]);

const HISTORY_FRAGMENTS = [
  "sourceruntimestate",
  "runtimestate",
  "accountstate",
  "providerstate",
  "cooldown",
  "blockeduntil",
  "banneduntil",
  "healthscore",
  "roundrobin",
  "rotationcursor",
  "failurehistory",
  "requesthistory",
  "consecutivefailure",
  "quotaban",
  "ledger",
  "sticky",
] as const;

const HISTORY_EXACT_NAMES = new Set(["applybilling", "billingmetric"]);

const VENDOR_TEXT_PATTERNS = VENDOR_TOKENS.map((token) => ({
  token,
  pattern: new RegExp(`(^|[^a-z0-9])${token}([^a-z0-9]|$)`, "i"),
}));

interface ArchitectureViolation {
  file: string;
  line: number;
  rule: string;
  detail: string;
}

type AddViolation = (node: Node, rule: string, detail: string) => void;

function splitWords(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

function hasVendorWord(words: readonly string[]): boolean {
  return words.some((word) => (VENDOR_TOKENS as readonly string[]).includes(word));
}

function compactName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function hasVendorIdentifier(name: string): boolean {
  const words = splitWords(name);
  if (hasVendorWord(words)) return true;
  const compact = compactName(name);
  return VENDOR_TOKENS.some((token) => token.length >= 5 && compact.includes(token));
}

function hasVendorText(text: string): boolean {
  const words = splitWords(text);
  if (hasVendorWord(words)) return true;
  return VENDOR_TEXT_PATTERNS.some(({ pattern }) => pattern.test(text));
}

function isDisplayIdentifier(name: string): boolean {
  return splitWords(name).some((word) => DISPLAY_WORDS.has(word));
}

function hasHistoryName(name: string): boolean {
  const compact = compactName(name);
  if (HISTORY_EXACT_NAMES.has(compact)) return true;
  return HISTORY_FRAGMENTS.some((fragment) => compact.includes(fragment));
}

function literalText(node: Node | undefined): string | undefined {
  if (!node) return undefined;
  if (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (!isTemplateExpression(node)) return undefined;
  const parts = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
  return parts.join("");
}

function expressionHasVendorLiteral(node: Node | undefined): boolean {
  if (!node) return false;
  const text = literalText(node);
  if (text !== undefined && hasVendorText(text)) return true;
  if (isArrayLiteralExpression(node)) {
    return node.elements.some((element) => expressionHasVendorLiteral(element));
  }
  if (!isNewExpression(node) || !node.arguments) return false;
  return node.arguments.some((argument) => expressionHasVendorLiteral(argument));
}

function isAdapterImport(moduleText: string, sourceFile: SourceFile): boolean {
  const resolved = moduleText.startsWith(".")
    ? path.resolve(path.dirname(sourceFile.fileName), moduleText)
    : moduleText;
  const normalized = resolved.replace(/\\/g, "/");
  if (/(^|\/)(engines\/providers|adapters)\//.test(normalized)) return true;
  return hasVendorText(moduleText);
}

function checkImport(
  node: Node,
  sourceFile: SourceFile,
  add: AddViolation,
): void {
  if (!isImportDeclaration(node) && !isExportDeclaration(node)) return;
  if (!node.moduleSpecifier || !isStringLiteral(node.moduleSpecifier)) return;
  const text = node.moduleSpecifier.text;
  if (isAdapterImport(text, sourceFile)) {
    add(node, "adapter-import", `核心不得导入具体适配器或厂商模块：${text}`);
  }
  if (hasHistoryName(text)) {
    add(node, "history-state", `核心不得导入历史业务状态模块：${text}`);
  }
}

function checkIdentifier(node: Node, add: AddViolation): void {
  if (!isIdentifier(node)) return;
  if (!hasVendorIdentifier(node.text) || isDisplayIdentifier(node.text)) return;
  add(node, "vendor-identity", `不得以供应商身份命名或判断：${node.text}`);
  if (hasHistoryName(node.text)) {
    add(node, "history-state", `不得依赖历史业务状态标识：${node.text}`);
  }
}

function checkComparison(node: Node, add: AddViolation): void {
  if (!isBinaryExpression(node)) return;
  if (!COMPARISON_OPERATORS.has(node.operatorToken.kind)) return;
  const literals = [literalText(node.left), literalText(node.right)];
  if (!literals.some((text) => text !== undefined && hasVendorText(text))) return;
  add(node, "vendor-identity", "不得在条件判断中比较供应商身份");
}

function checkMembershipCall(node: Node, add: AddViolation): void {
  if (!isCallExpression(node) || !isPropertyAccessExpression(node.expression)) return;
  const name = node.expression.name;
  if (!isIdentifier(name) || !MEMBERSHIP_METHODS.has(name.text)) return;
  const argumentHit = node.arguments.some((argument) => expressionHasVendorLiteral(argument));
  const receiverHit = expressionHasVendorLiteral(node.expression.expression);
  if (!argumentHit && !receiverHit) return;
  add(node, "vendor-identity", "不得按供应商名称集合/前缀做判断");
}

function checkDecisionNode(node: Node, add: AddViolation): void {
  checkComparison(node, add);
  checkMembershipCall(node, add);
  if (!isCaseClause(node)) return;
  const text = literalText(node.expression);
  if (text !== undefined && hasVendorText(text)) {
    add(node, "vendor-identity", "不得按供应商身份分支");
  }
}

function checkHistoryNode(node: Node, sourceFile: SourceFile, add: AddViolation): void {
  if (isIdentifier(node) && hasHistoryName(node.text)) {
    add(node, "history-state", `不得依赖历史业务状态标识：${node.text}`);
  }
  if (!isVariableStatement(node) || node.parent !== sourceFile) return;
  if ((node.declarationList.flags & NodeFlags.Const) !== 0) return;
  add(node, "history-state", "核心模块不得持有跨请求可变历史状态");
}

function checkNode(
  node: Node,
  sourceFile: SourceFile,
  add: AddViolation,
): void {
  checkImport(node, sourceFile, add);
  checkIdentifier(node, add);
  checkDecisionNode(node, add);
  checkHistoryNode(node, sourceFile, add);
}

function lineOf(sourceFile: SourceFile, node: Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function collectViolations(sourceFile: SourceFile, file: string): ArchitectureViolation[] {
  const seen = new Set<string>();
  const violations: ArchitectureViolation[] = [];
  const add: AddViolation = (node, rule, detail) => {
    const line = lineOf(sourceFile, node);
    const key = `${file}:${line}:${rule}:${detail}`;
    if (seen.has(key)) return;
    seen.add(key);
    violations.push({ file, line, rule, detail });
  };
  const visit = (node: Node): void => {
    checkNode(node, sourceFile, add);
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return violations;
}

function formatViolation(item: ArchitectureViolation): string {
  return `${item.file}:${item.line} [${item.rule}] ${item.detail}`;
}

interface SyntheticFile {
  relativePath: string;
  text: string;
}

let api: API;

beforeAll(() => {
  api = new API({ cwd: ROOT });
});

afterAll(() => {
  api.close();
});

function scanRealModules(): ArchitectureViolation[] {
  const snapshot = api.updateSnapshot({ openProjects: [TSCONFIG] });
  try {
    const project = snapshot.getProjects()[0];
    if (!project) throw new Error("无法加载 tsconfig.json");
    return CORE_MODULES.flatMap((relativePath) => {
      const fileName = path.join(ROOT, relativePath);
      const sourceFile = project.program.getSourceFile(fileName);
      if (!sourceFile) throw new Error(`无法读取源文件：${relativePath}`);
      return collectViolations(sourceFile, relativePath);
    });
  } finally {
    snapshot.dispose();
  }
}

function scanSyntheticFiles(files: readonly SyntheticFile[]): Record<string, ArchitectureViolation[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-architecture-"));
  try {
    const absoluteFiles = files.map((item) => {
      const fileName = path.join(dir, item.relativePath);
      fs.mkdirSync(path.dirname(fileName), { recursive: true });
      fs.writeFileSync(fileName, item.text, "utf8");
      return { relativePath: item.relativePath, fileName };
    });
    const snapshot = api.updateSnapshot({ openFiles: absoluteFiles.map((item) => item.fileName) });
    try {
      const result: Record<string, ArchitectureViolation[]> = {};
      for (const item of absoluteFiles) {
        const project = snapshot.getDefaultProjectForFile(item.fileName);
        const sourceFile = project?.program.getSourceFile(item.fileName);
        if (!sourceFile) throw new Error(`无法读取合成源文件：${item.relativePath}`);
        result[item.relativePath] = collectViolations(sourceFile, item.relativePath);
      }
      return result;
    } finally {
      snapshot.dispose();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("无状态搜索架构边界（TypeScript AST）", () => {
  it("执行调度、计划、交付、重排与用量汇总不依赖具体适配器、供应商身份或历史业务状态", () => {
    // SourceState 是显式注入的配额/轮询端口（由调用方传入），不属于核心自持历史状态。
    const violations = scanRealModules();
    expect(violations.map(formatViolation)).toEqual([]);
  });

  it("静态检查能识别适配器导入、供应商身份判断、厂商函数名与历史状态", () => {
    const scanned = scanSyntheticFiles([
      {
        relativePath: "src/search/executor.ts",
        text: [
          'import { createSearxngRuntime } from "../engines/providers/searxng.js";',
          'function isSearxngSource(source: { kind: string }) { return source.kind === "searxng"; }',
          'export function searxngTimeoutForCategory() { return 5000; }',
          'function pick(provider: { id: string }) { return provider.id.startsWith("gateway.search:exa"); }',
          "let lastFailure = 0;",
          "function check(accountState: { cooldown: number }) { return accountState.cooldown > 0; }",
        ].join("\n"),
      },
    ]);
    const violations = scanned["src/search/executor.ts"] ?? [];
    const rules = new Set(violations.map((item) => item.rule));
    expect(rules.has("adapter-import")).toBe(true);
    expect(rules.has("vendor-identity")).toBe(true);
    expect(rules.has("history-state")).toBe(true);
    const text = violations.map(formatViolation).join("\n");
    expect(text).toContain("createSearxngRuntime");
    expect(text).toContain("isSearxngSource");
    expect(text).toContain("searxngTimeoutForCategory");
    expect(text).toContain("accountState");
  });

  it("忽略注释与纯展示文本/标识，不误报", () => {
    const scanned = scanSyntheticFiles([
      {
        relativePath: "src/search/delivery.ts",
        text: [
          "// 注释：SearXNG DeepSeek SourceRuntimeState cooldown",
          "// 注入端口 SourceState/sourceState 可在核心模块类型与参数中透传",
          'const searxngDisplayName = "SearXNG";',
          'const deepseekMessage = "DeepSeek 上游不可用（unavailable）";',
          'const domains = ["zhihu.com", "bilibili.com"];',
          'export function labelOf(displayName: string) { return `源 ${displayName} 搜索失败（unavailable）`; }',
          'export function describeVendor(displayName: string) { return { display: displayName, text: "SearXNG" }; }',
        ].join("\n"),
      },
    ]);
    expect((scanned["src/search/delivery.ts"] ?? []).map(formatViolation)).toEqual([]);
  });
});
