import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { isCoveredByCompileDb, parseCompileCoverage, parseCompilerDriver } from "../lib/engine/lsp-coverage.js";

test("S422：编译数据库覆盖检查区分工程源文件/包含目录与嵌套旧工程文件", () => {
  const text = JSON.stringify([
    {
      directory: "C:/proj",
      file: "Core/Src/main.c",
      command:
        'arm-none-eabi-gcc -IC:/proj/Core/Inc -isystem "C:/proj/Drivers/Inc" -I"C:/Program Files/shared inc" -c Core/Src/main.c',
    },
  ]);
  const coverage = parseCompileCoverage(text);
  assert.notEqual(coverage, null);
  if (coverage === null) return;
  assert.equal(isCoveredByCompileDb(coverage, "C:/proj/Core/Src/main.c"), true, "数据库里的源文件");
  assert.equal(isCoveredByCompileDb(coverage, "C:/proj/Core/Inc/main.h"), true, "工程包含目录下的头文件");
  assert.equal(isCoveredByCompileDb(coverage, "C:/proj/Drivers/Inc/stm32c0xx.h"), true, "isystem 包含目录");
  assert.equal(isCoveredByCompileDb(coverage, "C:/Program Files/shared inc/x.h"), true, "带空格的包含目录");
  assert.equal(
    isCoveredByCompileDb(coverage, "C:/proj/采集板/Hardware/ADC_8/Core/Src/main.c"),
    false,
    "嵌套旧工程不在当前编译数据库里",
  );
  assert.equal(isCoveredByCompileDb(coverage, "C:/proj/Core/Src/main.c.bak"), false, "不在目录边界内的文件不算");
});

test("S422：compile_commands 损坏或非数组时返回 null，调用方不做过滤", () => {
  assert.equal(parseCompileCoverage("not json"), null);
  assert.equal(parseCompileCoverage("{}"), null);
});

test("S493：compile_commands 取编译器给 clangd --query-driver 查内置系统头", () => {
  const quoted = JSON.stringify([
    { directory: "C:/proj", file: "main.c", command: '"C:/Program Files/LLVM/bin/clang.exe" --target=xtensa -c main.c' },
  ]);
  assert.equal(parseCompilerDriver(quoted), "C:/Program Files/LLVM/bin/clang.exe");
  const args = JSON.stringify([
    {
      directory: "D:/JingYu/proj",
      file: "main/esp32-demo.c",
      arguments: ["D:\\\\Espressif\\\\tools\\\\xtensa-esp-elf\\\\bin\\\\xtensa-esp32-elf-gcc.exe", "-Iinc", "-c", "main/esp32-demo.c"],
    },
  ]);
  assert.equal(parseCompilerDriver(args), "D:/Espressif/tools/xtensa-esp-elf/bin/xtensa-esp32-elf-gcc.exe");
  assert.equal(parseCompilerDriver("not json"), "");
  assert.equal(parseCompilerDriver(JSON.stringify([{ directory: ".", arguments: ["-c", "a.c"] }])), "");
  assert.equal(
    parseCompilerDriver(JSON.stringify([{ directory: ".", arguments: ["-I", "C:/tools/gcc", "-c", "a.c"] }])),
    "",
    "不能把 -I 后面的目录名当成编译器",
  );
});

test("S514：编译数据库后到/驱动变化时重启 clangd 会话，新会话重新 didOpen，诊断轮询自动刷新", () => {
  const host = readFileSync(new URL("../src/engine/lsp-client.ts", import.meta.url), "utf8");
  const client = readFileSync(new URL("../client/src/01-core.js", import.meta.url), "utf8");
  assert.ok(host.includes("findCompileCommands(projectDir)"), "每次取已有会话前重查当前编译数据库");
  assert.ok(host.includes("existing.compileCommands === compileNow && existing.driver === driverNow"), "数据库路径或 compiler driver 变化判定");
  assert.ok(host.includes("existing.dispose();\n    sessions.delete(projectDir);"), "旧会话必须先释放再重建");
  assert.ok(host.includes("readonly documents = new Map<string, { filePath: string; text: string; version: number }>();"), "文档正文和版本号按会话隔离");
  assert.ok(host.includes("const previous = session.documents.get(uri);"), "新会话的第一个请求是 didOpen 而不是孤立的 didChange");
  assert.ok(host.includes("inheritedDocuments = existing.documents;"), "重建前保留旧会话的已打开文档");
  assert.ok(host.includes("for (const [uri, document] of inheritedDocuments) syncDocument(session, uri, document.filePath, document.text);"), "新 clangd 进程收到原文档重新 didOpen");
  assert.ok(host.includes("const session = ensureSession(projectDir, false).session;"), "诊断轮询刷新既有会话但不冷启动 clangd");
  assert.ok(client.includes("var ticker = window.setInterval(function () {"), "编辑器定时重新拉取诊断");
  assert.ok(client.includes("}, 1500);"), "定时刷新周期为 1.5 秒");
});

test("S515：编辑器与全部 LSP 路由都使用解析后的程序目录，不拿工作区根当编译数据库根", () => {
  const host = readFileSync(new URL("../src/engine/lsp-client.ts", import.meta.url), "utf8");
  const client = readFileSync(new URL("../client/src/01-core.js", import.meta.url), "utf8");
  const api = readFileSync(new URL("../src/engine/web-api.ts", import.meta.url), "utf8");
  const codeView = client.indexOf("e(CodeView, {");
  const readOnly = client.indexOf("readOnly: files.readOnly === true", codeView);
  assert.ok(codeView > 0 && readOnly > codeView, "CodeView 调用点存在");
  assert.ok(client.slice(codeView, readOnly).includes('typeof files.rootDir === "string" && files.rootDir !== "" ? files.rootDir : projectDir'), "编辑器用 /files 解析后的程序目录拼 file URI 与 LSP 请求");
  const handler = api.indexOf("export async function handleWebApi");
  for (const route of ["/lsp/status", "/lsp/request", "/lsp/apply-workspace-edit", "/lsp/diagnostics", "/lsp/stop"]) {
    const start = api.indexOf('if (path === WEB_API_PREFIX + "' + route + '"', handler);
    assert.ok(start > 0, route + " 路由存在");
    const block = api.slice(start, start + 1300);
    assert.ok(/const projectDir = firmwareProject\(/.test(block), route + " 必须先走 firmwareProject 解析程序目录");
  }
  assert.ok(host.includes("const compileNow = findCompileCommands(projectDir)"), "会话签名仍以程序目录为 projectDir");
});
