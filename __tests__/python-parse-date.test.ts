import { cwd } from "node:process";
import { describe, expect, it } from "vitest";
import { runPython } from "../src/python/runner.js";

const PYTHON = process.env.PYTHON ?? "python3";

async function runData(code: string) {
  return await runPython({
    executable: PYTHON,
    cwd: cwd(),
    code,
    timeoutMs: 15_000,
    call: async () => {
      throw new Error("日期解析不应调用宿主");
    },
  });
}

function expectDataOk(result: Awaited<ReturnType<typeof runPython>>, stdout: string): void {
  expect(result, result.stderr).toEqual({ exitCode: 0, stdout, stderr: "" });
}

function pyValues(values: string[]): string {
  return JSON.stringify(JSON.stringify(values));
}

describe("Python parse_text date 格式扩展", () => {
  it("7 个原始样例按批准格式解析或拒绝歧义", async () => {
    const valid = {
      "2024-10-07": [2024, 10, 7],
      "2024年10月7日": [2024, 10, 7],
      "October 7, 2024": [2024, 10, 7],
      "Oct 7 2024": [2024, 10, 7],
      "2024/10/07": [2024, 10, 7],
      "2024.10.7": [2024, 10, 7],
    };
    const code = [
      "import json",
      "from datetime import date",
      "from asg import parse_text",
      `valid = json.loads(${pyValues(Object.keys(valid))})`,
      `expected = json.loads(${JSON.stringify(JSON.stringify(Object.values(valid)))})`,
      "for text, parts in zip(valid, expected):",
      "    actual = parse_text(text, 'date')",
      "    assert actual == date(*parts), (text, actual)",
      "try:",
      "    parse_text('07-10-2024', 'date')",
      "except ValueError:",
      "    pass",
      "else:",
      "    raise AssertionError('歧义日期未拒绝')",
      "print('original_samples_ok')",
    ].join("\n");

    expectDataOk(await runData(code), "original_samples_ok\n");
  });

  it("支持英文月份全称/缩写、闰日及年月日顺序的斜线点号格式", async () => {
    const valid: Array<[string, [number, number, number]]> = [
      ["January 1, 2024", [2024, 1, 1]],
      ["September 7, 2024", [2024, 9, 7]],
      ["Sep 7, 2024", [2024, 9, 7]],
      ["Sept 7 2024", [2024, 9, 7]],
      ["december 31 2024", [2024, 12, 31]],
      ["February 29, 2024", [2024, 2, 29]],
      ["Feb 29 2024", [2024, 2, 29]],
      ["2024年2月29号", [2024, 2, 29]],
      ["2024-02-29", [2024, 2, 29]],
      ["2024/2/29", [2024, 2, 29]],
      ["2024.02.29", [2024, 2, 29]],
    ];
    const code = [
      "import json",
      "from datetime import date",
      "from asg import parse_text",
      `cases = json.loads(${JSON.stringify(JSON.stringify(valid))})`,
      "for text, parts in cases:",
      "    actual = parse_text(text, 'date')",
      "    assert actual == date(*parts), (text, actual)",
      "print('formats_ok')",
    ].join("\n");

    expectDataOk(await runData(code), "formats_ok\n");
  });

  it("支持嵌入文本并按原文首个匹配日期返回", async () => {
    const valid: Array<[string, [number, number, number]]> = [
      ["发布日期：2024年10月7日，来源 MDN", [2024, 10, 7]],
      ["更新时间 2024年10月7号 12:00", [2024, 10, 7]],
      ["Published on October 7, 2024 by MDN", [2024, 10, 7]],
      ["See Oct 7 2024 for details", [2024, 10, 7]],
      ["版本见 2024/10/07 说明", [2024, 10, 7]],
      ["path 2024.10.7 end", [2024, 10, 7]],
      ["time 2024-10-07T12:00:00Z", [2024, 10, 7]],
      ["first 2024/1/2 then October 3, 2024", [2024, 1, 2]],
      ["first October 3, 2024 then 2024/1/2", [2024, 10, 3]],
      ["2024年3月4日 then 2024-01-02", [2024, 3, 4]],
      ["2024-01-02 then 2024年3月4日", [2024, 1, 2]],
    ];
    const invalid: string[] = [
      "07-10-2024",
      "07/10/2024",
      "07.10.2024",
      "10-07-2024",
      "2024/10-07",
      "2024.10/7",
      "2024-10/07",
      "2024/10.07",
      "2024.10-07",
      "2024/10/07/12",
      "2024.10.7.1",
      "2024/10/07abc",
      "abc2024/10/07",
      "2024",
      "2024-10",
      "2024/10",
      "2024.10",
      "2024-1-7",
      "2024年10月",
      "2024年10月7",
      "October 7",
      "October 2024",
      "Oct 2024",
      "2023-02-29",
      "2023年2月29日",
      "February 29, 2023",
      "Feb 29 2023",
      "2024/02/30",
      "2024.13.01",
      "2024/00/10",
      "2024-04-31",
      "2024年13月1日",
      "April 31, 2024",
      "October 0, 2024",
      "2024/10/00",
      "2024.10.0",
      "0000-01-01",
      "",
      "昨天",
    ];
    const code = [
      "import json",
      "from datetime import date",
      "from asg import parse_text",
      `valid = json.loads(${JSON.stringify(JSON.stringify(valid))})`,
      "for text, parts in valid:",
      "    actual = parse_text(text, 'date')",
      "    assert actual == date(*parts), (text, actual)",
      `invalid = json.loads(${pyValues(invalid)})`,
      "for text in invalid:",
      "    try:",
      "        parse_text(text, 'date')",
      "    except ValueError:",
      "        pass",
      "    else:",
      "        raise AssertionError(('非法或不完整日期未拒绝', text))",
      "print('embedded_and_errors_ok')",
    ].join("\n");

    expectDataOk(await runData(code), "embedded_and_errors_ok\n");
  });

  it("help(parse_text) 写明批准的 date 支持范围", async () => {
    const code = [
      "import contextlib, io",
      "from asg import parse_text",
      "out = io.StringIO()",
      "with contextlib.redirect_stdout(out):",
      "    help(parse_text)",
      "text = out.getvalue()",
      "assert 'date 提取日期并返回 datetime.date，支持年月日、ISO 日期、英文月份及年月日顺序的斜线或点号分隔格式。' in text, text",
      "print('help_ok')",
    ].join("\n");

    expectDataOk(await runData(code), "help_ok\n");
  });
});
