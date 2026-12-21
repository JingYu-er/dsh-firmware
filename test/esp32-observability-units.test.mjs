// ESP32 观测工具离线单测：panic 解码、ELF 符号化（mock + 条件真工具链）、串口分类/游标/过滤、
// 串口观测会话（fixtures/serial-fake-bridge.mjs，不碰真串口/ PowerShell）、GDB/MI 采样（假 gdb 子进程）、
// OpenOCD apptrace telnet（本地假 TCP 服务）。
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const bridgeScript = fileURLToPath(new URL("./fixtures/serial-fake-bridge.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "dsh-esp32-observability-"));
process.env.USERPROFILE = root;
process.env.HOME = root;
delete process.env.DSH_STM32_NO_CONFIG;
process.env.DSH_STM32_SERIAL_HOME = join(root, "sessions");
process.env.DSH_STM32_SERIAL_CONFIG = join(root, "serial.json");
process.env.DSH_STM32_SERIAL_BRIDGE = bridgeScript;
process.env.OS = "Windows_NT";
process.env.DSH_ESP32_HOME = join(root, "esp32-cache");
process.env.DSH_STM32_SERIAL_PORTS = JSON.stringify([
  { port: "COM7", description: "ESP32 USB Serial", vid: "303A", pid: "1001", serialNumber: "ESP0001", location: "1-4", pnpId: "USB\\VID_303A&PID_1001\\ESP0001" },
]);

const obs = await import("../lib/engine/esp32/observability.js");
const serial = await import("../lib/engine/serial.js");
const { esp32ObservabilityToolDefinitions } = await import("../lib/tools/esp32-observability.js");

after(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不影响结果 */ }
});

const exec = { signal: new AbortController().signal };

function makeCtx(workdir, subprocessOverride) {
  const subprocess = subprocessOverride ?? {
    spawn() { throw new TypeError("离线单测禁用了真实 spawn"); },
    async resolveExecutable(command) { return command; },
  };
  const ctx = {
    tools: { register() { return () => undefined; } },
    subprocess,
    get(name) {
      if (name === "workingDirectory") return workdir === undefined ? undefined : { ensure: async () => workdir };
      return undefined;
    },
    workingDirectory: workdir === undefined ? undefined : { ensure: async () => workdir },
  };
  return ctx;
}

const definitions = esp32ObservabilityToolDefinitions(makeCtx(undefined));
const tools = new Map(definitions.map((item) => [item.name, item]));
const traceTool = tools.get("esp32_trace");
const crashTool = tools.get("esp32_crash_decode");
const watchTool = tools.get("esp32_debug_watch");

const xtensaLog = [
  "ets Jul 29 2019 12:21:46",
  "",
  "rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)",
  "configsip: 0, SPIWP:0xee",
  "mode:DIO, clock div:2",
  "entry 0x400805f0",
  "I (31) boot: ESP-IDF v5.5.7 2nd stage bootloader",
  "I (345) main_task: Calling app_main()",
  "E (350) app: something failed",
  "W (351) wifi: beacon timeout",
  "Guru Meditation Error: Core  0 panic'ed (LoadProhibited). Exception was unhandled.",
  "",
  "Core  0 register dump:",
  "PC      : 0x400d1234  PS      : 0x00060a30  A0      : 0x800d5678  A1      : 0x3ffb1f00",
  "A2      : 0x00000000  A3      : 0x3ffb1f50  A4      : 0x00000000  A5      : 0x00000000",
  "A6      : 0x00000000  A7      : 0x00000000  A8      : 0x00000000  A9      : 0x3ffb1ef0",
  "A10     : 0x00000000  A11     : 0x3ffb1ef0  A12     : 0x00000000  A13     : 0x3ffb1f20",
  "A14     : 0x00000000  A15     : 0x00000000  SAR     : 0x0000001e  EXCCAUSE: 0x0000001c",
  "EXCVADDR: 0x00000010  LBEG    : 0x400014fd  LEND    : 0x4000150d  LCOUNT  : 0xffffffff",
  "",
  "Backtrace: 0x400d1234:0x3ffb1f00 0x400d5678:0x3ffb1ee0 0x400d1234:0x3ffb1f10",
  "",
  "ELF file SHA256: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "",
  "Rebooting...",
].join("\n");

const riscvLog = [
  "Guru Meditation Error: Core  0 panic'ed (Load access fault). Exception was unhandled.",
  "Core  0 register dump:",
  "MEPC    : 0x42001234  RA      : 0x42005678  SP      : 0x3fc91234  GP      : 0x3fc91200",
  "TP      : 0x3fc912f0  T0      : 0x40011234  T1      : 0x42001234  T2      : 0x42002345",
  "S0/FP   : 0x3fc91234  S1      : 0x3fc91240  A0      : 0x00000000  A1      : 0x00000001",
  "A2      : 0x00000002  A3      : 0x00000003  A4      : 0x00000004  A5      : 0x00000005",
  "A6      : 0x00000006  A7      : 0x00000007  S2      : 0x00000008  S3      : 0x00000009",
  "T3      : 0x00000012  T4      : 0x00000013  T5      : 0x00000014  T6      : 0x00000015",
  "MSTATUS : 0x00001801  MTVEC   : 0x40380001  MCAUSE  : 0x00000005  MTVAL   : 0x00000000",
  "MHARTID : 0x00000000",
  "",
  "Stack memory:",
  "3fc91234: 0x00000000 0x00000000 0x42001234 0x00000000",
  "Backtrace: 0x42001234:0x3fc91234 0x42005678:0x3fc91290 |<-CORRUPTED",
].join("\n");

// ───────────────────────── panic 解码 ─────────────────────────

test("Xtensa Guru Meditation：原因、Core、寄存器、PC/EXCVADDR、回栈、rst、ELF SHA256", () => {
  const decoded = obs.decodeEspCrash(xtensaLog);
  assert.equal(decoded.architecture, "xtensa");
  assert.equal(decoded.panicDetected, true);
  assert.equal(decoded.evidenceFound, true);
  assert.equal(decoded.core, 0);
  assert.deepEqual(decoded.exceptions, ["LoadProhibited"]);
  assert.match(decoded.reasons[0], /Guru Meditation Error: Core\s+0 panic'ed \(LoadProhibited\)/);
  assert.equal(decoded.registers["PC"], "0x400d1234");
  assert.equal(decoded.registers["PS"], "0x00060a30");
  assert.equal(decoded.registers["A0"], "0x800d5678");
  assert.equal(decoded.registers["A15"], "0x00000000");
  assert.equal(decoded.registers["EXCVADDR"], "0x00000010");
  assert.equal(decoded.registers["EXCCAUSE"], "0x0000001c");
  assert.equal(decoded.registers["SAR"], "0x0000001e");
  assert.equal(decoded.pc, "0x400d1234");
  assert.equal(decoded.excvaddr, "0x00000010");
  assert.equal(decoded.registerDumps.length, 1);
  assert.equal(decoded.registerDumps[0].core, 0);
  assert.equal(decoded.hasBacktrace, true);
  assert.equal(decoded.corruptedBacktrace, false);
  assert.deepEqual(decoded.backtrace.map((entry) => entry.address), ["0x400d1234", "0x400d5678", "0x400d1234"]);
  assert.deepEqual(decoded.backtrace.map((entry) => entry.sp), ["0x3ffb1f00", "0x3ffb1ee0", "0x3ffb1f10"]);
  assert.equal(decoded.bootReset.length, 1);
  assert.equal(decoded.bootReset[0].code, "0x1");
  assert.equal(decoded.bootReset[0].reason, "POWERON_RESET");
  assert.equal(decoded.bootMode[0].reason, "SPI_FAST_FLASH_BOOT");
  assert.equal(decoded.elfSha256, "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
  assert.equal(decoded.warnings.length, 1);
  assert.match(decoded.warnings[0], /W \(351\) wifi: beacon timeout/);
});

test("RISC-V panic：MEPC/MTVAL/MCAUSE/MSTATUS 与 S0/FP，回栈 CORRUPTED 标记", () => {
  const decoded = obs.decodeEspCrash(riscvLog);
  assert.equal(decoded.architecture, "riscv");
  assert.equal(decoded.panicDetected, true);
  assert.equal(decoded.exceptions[0], "Load access fault");
  assert.equal(decoded.mepc, "0x42001234");
  assert.equal(decoded.pc, "0x42001234");
  assert.equal(decoded.mtval, "0x00000000");
  assert.equal(decoded.mcause, "0x00000005");
  assert.equal(decoded.registers["MSTATUS"], "0x00001801");
  assert.equal(decoded.registers["MTVEC"], "0x40380001");
  assert.equal(decoded.registers["MHARTID"], "0x00000000");
  assert.equal(decoded.registers["S0"], "0x3fc91234");
  assert.equal(decoded.registers["T6"], "0x00000015");
  assert.equal(decoded.registers["A7"], "0x00000007");
  assert.equal(decoded.ps, null);
  assert.equal(decoded.hasBacktrace, true);
  assert.equal(decoded.corruptedBacktrace, true);
  assert.deepEqual(decoded.backtrace.map((entry) => entry.address), ["0x42001234", "0x42005678"]);
  assert.ok(decoded.notes.some((note) => note.includes("Stack memory")));
});

test("abort()/assert failed/任务看门狗/栈溢出/金丝雀：识别 panic 头与任务名", () => {
  const abortDecoded = obs.decodeEspCrash("abort() was called at PC 0x400d1234 on core 0");
  assert.equal(abortDecoded.panicDetected, true);
  assert.equal(abortDecoded.core, 0);
  assert.equal(abortDecoded.pc, "0x400d1234");
  assert.deepEqual(abortDecoded.exceptions, []);

  const assertDecoded = obs.decodeEspCrash("assert failed: app_main main.c:42 (x != NULL)");
  assert.equal(assertDecoded.panicDetected, true);
  assert.match(assertDecoded.reasons[0], /^assert failed: app_main main\.c:42/);
  assert.equal(assertDecoded.evidenceFound, true);

  const wdtLog = [
    "E (10005) task_wdt: Task watchdog got triggered. The following tasks did not reset the watchdog in time:",
    "E (10005) task_wdt:  - IDLE0 (CPU 0)",
    "E (10005) task_wdt: Tasks currently running:",
    "E (10005) task_wdt: CPU 0: IDLE0",
    "E (10005) task_wdt: CPU 1: main",
  ].join("\n");
  const wdt = obs.decodeEspCrash(wdtLog);
  assert.equal(wdt.panicDetected, true);
  assert.equal(wdt.task, "IDLE0");
  assert.deepEqual(wdt.tasks, [{ core: 0, name: "IDLE0" }, { core: 0, name: "IDLE0" }, { core: 1, name: "main" }]);

  const canary = obs.decodeEspCrash("Guru Meditation Error: Core  1 panic'ed (Debug exception). Debug exception reason: Stack canary watchpoint triggered (worker)");
  assert.equal(canary.panicDetected, true);
  assert.equal(canary.task, "worker");
  assert.equal(canary.core, 1);

  const overflow = obs.decodeEspCrash("***ERROR*** A stack overflow in task sensor_task has been detected.");
  assert.equal(overflow.panicDetected, true);
  assert.equal(overflow.task, "sensor_task");
});

test("无 panic/乱码/空文本不假成功；仅 Backtrace 不算 panic 头但可解码；ANSI 颜色不影响", () => {
  for (const garbage of ["", "   \n\n", "hello world, this is not a panic", "I (100) app: normal log only\nW (101) app: warning only", "\u0000\u0001\u0002ÿþ乱码"]) {
    const decoded = obs.decodeEspCrash(garbage);
    assert.equal(decoded.panicDetected, false, JSON.stringify(garbage));
    assert.equal(decoded.evidenceFound, false, JSON.stringify(garbage));
    assert.deepEqual(decoded.reasons, []);
    assert.deepEqual(decoded.backtrace, []);
  }
  const onlyBacktrace = obs.decodeEspCrash("Backtrace: 0x400d1234:0x3ffb1f00 0x400d5678:0x3ffb1ee0");
  assert.equal(onlyBacktrace.panicDetected, false);
  assert.equal(onlyBacktrace.evidenceFound, true);
  assert.equal(onlyBacktrace.architecture, "unknown");
  assert.equal(onlyBacktrace.backtrace.length, 2);

  const colored = "\u001b[0;31mGuru Meditation Error: Core  0 panic'ed (IllegalInstruction). Exception was unhandled.\u001b[0m\n\u001b[0;32mBacktrace: 0x400d1234:0x3ffb1f00\u001b[0m";
  const decoded = obs.decodeEspCrash(colored);
  assert.equal(decoded.panicDetected, true);
  assert.equal(decoded.exceptions[0], "IllegalInstruction");
  assert.deepEqual(decoded.backtrace.map((entry) => entry.address), ["0x400d1234"]);

  const brownout = obs.decodeEspCrash("Brownout detector was triggered\nrst:0x15 (RTCWDT_BROWN_OUT_RESET)");
  assert.equal(brownout.brownout, true);
  assert.equal(brownout.panicDetected, false);
  assert.equal(brownout.evidenceFound, false);
  assert.equal(brownout.bootReset[0].reason, "RTCWDT_BROWN_OUT_RESET");
});

test("地址规范化/去重/32 位范围；ELF 架构从 e_machine 识别（Xtensa/RISC-V）", () => {
  assert.deepEqual(obs.canonicalEspAddress("0x400D1234"), { canonical: "0x400d1234", outOfRange: false });
  assert.deepEqual(obs.canonicalEspAddress("0x1234"), { canonical: "0x00001234", outOfRange: false });
  assert.deepEqual(obs.canonicalEspAddress("0x1400d1234"), { canonical: "0x1400d1234", outOfRange: true });
  // 0x00400055（最低位为 1）不做 Thumb 清理，原样保留
  assert.deepEqual(obs.canonicalEspAddress("0x00400055"), { canonical: "0x00400055", outOfRange: false });

  const dir = mkdtempSync(join(root, "elf-arch-"));
  const xtensaElf = join(dir, "xtensa.elf");
  const riscvElf = join(dir, "riscv.elf");
  const badElf = join(dir, "not.elf");
  const xtensaHeader = Buffer.alloc(64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(xtensaHeader, 0);
  xtensaHeader[4] = 1; xtensaHeader[5] = 1; xtensaHeader[18] = 0x5e; xtensaHeader[19] = 0x00;
  writeFileSync(xtensaElf, xtensaHeader);
  const riscvHeader = Buffer.from(xtensaHeader);
  riscvHeader[18] = 0xf3; riscvHeader[19] = 0x00;
  writeFileSync(riscvElf, riscvHeader);
  writeFileSync(badElf, "not an elf");
  assert.equal(obs.detectElfArchitecture(xtensaElf), "xtensa");
  assert.equal(obs.detectElfArchitecture(riscvElf), "riscv");
  assert.equal(obs.detectElfArchitecture(badElf), "unknown");
  assert.equal(obs.detectElfArchitecture(join(dir, "missing.elf")), "unknown");
});

// ───────────────────────── addr2line / gdb 解析与符号化 ─────────────────────────

test("addr2line 输出解析：单帧、内联多级、?? 未解析", () => {
  const single = obs.parseAddr2lineFrames(["0x00400054", "crash_here", "/tmp/sample.c:3"].join("\n"));
  assert.equal(single.resolved, true);
  assert.deepEqual(single.levels, [{ function: "crash_here", file: "/tmp/sample.c", line: 3 }]);
  assert.equal(single.error, null);

  const inline = obs.parseAddr2lineFrames(["0x00400054", "inner", "/tmp/sample.c:1", "middle", "/tmp/sample.c:2", "crash_here", "/tmp/sample.c:3"].join("\n"));
  assert.equal(inline.resolved, true);
  assert.equal(inline.levels.length, 3);
  assert.deepEqual(inline.levels.map((level) => level.function), ["inner", "middle", "crash_here"]);

  const unknown = obs.parseAddr2lineFrames(["0x00000000", "??", "??:0"].join("\n"));
  assert.equal(unknown.resolved, false);
  assert.equal(unknown.levels[0].function, null);
  assert.equal(unknown.levels[0].file, null);
  assert.equal(unknown.levels[0].line, null);

  const disc = obs.parseAddr2lineFrames(["0x00400054", "foo", "/tmp/a.c:12 (discriminator 3)"].join("\n"));
  assert.equal(disc.levels[0].line, 12);
});

test("gdb info symbol/info line 输出解析", () => {
  const ok = obs.parseGdbAddressInfo(["crash_here + 12 in section .flash.text", 'Line 3 of "/tmp/sample.c" starts at address 0x400054 <crash_here> and ends at 0x400057 <crash_here+3>.'].join("\n"));
  assert.equal(ok.resolved, true);
  assert.deepEqual(ok.levels, [{ function: "crash_here", file: "/tmp/sample.c", line: 3 }]);

  const none = obs.parseGdbAddressInfo(["No symbol matches address 0x0.", "No line number information available for address 0x0"].join("\n"));
  assert.equal(none.resolved, false);
  assert.ok(none.error !== null);
});

test("resolveEspCrashFrames：地址去重、越界跳过、内联帧、未解析不瞎猜、SHA256 对比", async () => {
  const dir = mkdtempSync(join(root, "resolve-"));
  const elfPath = join(dir, "app.elf");
  writeFileSync(elfPath, "fake elf bytes");
  const text = "Backtrace: 0x00400054:0x3ffb1f00 0x400d5678:0x3ffb1ee0 0x00400054:0x3ffb1f10 0x1400d9999:0x3ffb1f20 |<-CORRUPTED";
  const decoded = obs.decodeEspCrash(text);
  const calls = [];
  const runner = async ({ argv }) => {
    const address = argv[argv.length - 1];
    calls.push(address);
    if (address === "0x00400054") return { exitCode: 0, stdout: ["0x00400054", "inner", "/tmp/sample.c:1", "crash_here", "/tmp/sample.c:3"].join("\n"), stderr: "", timedOut: false, spawnError: null };
    return { exitCode: 0, stdout: ["0x400d5678", "??", "??:0"].join("\n"), stderr: "", timedOut: false, spawnError: null };
  };
  const result = await obs.resolveEspCrashFrames(decoded, { elf: elfPath, tool: { kind: "addr2line", path: "fake-addr2line" }, runner, arch: "xtensa", logElfSha256: "0123456789abcdef0123456789abcdef" });
  assert.deepEqual(calls, ["0x00400054", "0x400d5678"], "重复地址只查询一次，越界地址不查询");
  assert.deepEqual(result.uniqueAddresses, ["0x00400054", "0x400d5678"]);
  assert.deepEqual(result.skippedOutOfRange, ["0x1400d9999"]);
  assert.deepEqual(result.resolvedAddresses, ["0x00400054"]);
  assert.deepEqual(result.unresolvedAddresses, ["0x400d5678"]);
  assert.equal(result.ok, false);
  assert.equal(result.frames.length, 4);
  assert.equal(result.frames[0].resolved, true);
  assert.equal(result.frames[0].function, "inner");
  assert.equal(result.frames[0].inlined, true);
  assert.equal(result.frames[0].levels.length, 2);
  assert.equal(result.frames[0].levels[1].function, "crash_here");
  assert.equal(result.frames[0].levels[1].line, 3);
  assert.equal(result.frames[2].resolved, true, "重复地址的帧共享解析结果");
  assert.equal(result.frames[1].resolved, false);
  assert.ok(result.frames[1].error !== null);
  assert.equal(result.frames[3].resolved, false);
  assert.equal(result.frames[3].outOfRange, true);
  assert.ok(result.frames[3].error.includes("32 位"));
  assert.equal(result.elfSha256Match, false);
  assert.ok(result.notes.some((note) => note.includes("SHA256")));
  assert.equal(typeof result.elfSha256, "string");
  assert.equal(result.elfSha256.length, 64);
});

test("resolveEspCrashFrames：gdb 兜底与工具启动失败时的如实报告", async () => {
  const dir = mkdtempSync(join(root, "resolve-gdb-"));
  const elfPath = join(dir, "app.elf");
  writeFileSync(elfPath, "fake elf bytes");
  const decoded = obs.decodeEspCrash("Backtrace: 0x00400054:0x3ffb1f00");
  const gdbRunner = async ({ argv }) => {
    assert.equal(argv[0], "fake-gdb");
    assert.ok(argv.includes("info symbol 0x00400054") && argv.includes("info line *0x00400054"));
    return { exitCode: 0, stdout: ["crash_here + 12 in section .flash.text", 'Line 3 of "/tmp/sample.c" starts at address 0x400054 <crash_here> and ends at 0x400057.'].join("\n"), stderr: "", timedOut: false, spawnError: null };
  };
  const result = await obs.resolveEspCrashFrames(decoded, { elf: elfPath, tool: { kind: "gdb", path: "fake-gdb" }, runner: gdbRunner });
  assert.equal(result.ok, true);
  assert.equal(result.frames[0].function, "crash_here");
  assert.equal(result.frames[0].file, "/tmp/sample.c");
  assert.equal(result.frames[0].line, 3);
  assert.equal(result.frames[0].resolver, "gdb");

  const brokenRunner = async () => ({ exitCode: null, stdout: "", stderr: "", timedOut: false, spawnError: "spawn fake-addr2line ENOENT" });
  const failed = await obs.resolveEspCrashFrames(decoded, { elf: elfPath, tool: { kind: "addr2line", path: "fake-addr2line" }, runner: brokenRunner });
  assert.equal(failed.ok, false);
  assert.equal(failed.frames[0].resolved, false);
  assert.ok(failed.errors[0].includes("无法启动符号解析工具"));
  assert.ok(failed.frames[0].error.includes("ENOENT"));
});

test("真实官方工具链条件测试：addr2line 解析 IDF 自带 ELF（本机没有工具链/ELF 时跳过）", async (t) => {
  const idfRoot = existsSync("D:\\Espressif\\esp-idf\\tools\\idf.py") ? "D:\\Espressif\\esp-idf" : process.env.IDF_PATH ?? "";
  const elfPath = join(idfRoot, "tools", "esp_app_trace", "test", "logtrace", "test.elf");
  const addr2line = "D:\\Espressif\\espressif-tools\\tools\\xtensa-esp-elf\\esp-14.4.0_20261030\\xtensa-esp-elf\\bin\\xtensa-esp32-elf-addr2line.exe";
  if (idfRoot === "" || !existsSync(elfPath) || !existsSync(addr2line)) {
    t.skip("本机没有 IDF 测试 ELF 或 xtensa-esp32-elf-addr2line（外部工具链依赖，跳过）");
    return;
  }
  const runner = ({ argv, cwd, env, timeoutMs, signal }) => new Promise((resolveRun) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => child.kill(), timeoutMs ?? 20000);
    child.on("error", (error) => { clearTimeout(timer); resolveRun({ exitCode: null, stdout, stderr, timedOut: false, spawnError: error.message }); });
    child.on("close", (code) => { clearTimeout(timer); resolveRun({ exitCode: code, stdout, stderr, timedOut: false, spawnError: null, aborted: signal?.aborted === true }); });
  });
  const decoded = obs.decodeEspCrash("Backtrace: 0x400d1234:0x3ffb1f00");
  const result = await obs.resolveEspCrashFrames(decoded, { elf: elfPath, tool: { kind: "addr2line", path: addr2line }, runner, arch: "xtensa" });
  assert.equal(result.ok, true, result.errors.join("; "));
  assert.equal(result.frames[0].resolved, true);
  assert.equal(result.frames[0].function, "esp_task_wdt_init");
  assert.ok(result.frames[0].file.endsWith("task_wdt.c"), result.frames[0].file ?? "");
  assert.equal(result.frames[0].line, 224);
});

// ───────────────────────── 工具：esp32_crash_decode ─────────────────────────

function fakeCaptureSubprocess(stdoutFor) {
  const calls = [];
  const subprocess = {
    calls,
    spawn(spec) {
      calls.push(spec.argv);
      const stdout = stdoutFor(spec.argv) ?? "";
      return {
        done: Promise.resolve({ exitCode: 0, signal: null }),
        collected: {
          stdout: { readFrom: () => ({ text: stdout, lossy: false, nextOffset: stdout.length }) },
          stderr: { readFrom: () => ({ text: "", lossy: false, nextOffset: 0 }) },
        },
        terminate() { return undefined; },
        async waitForExit() { return undefined; },
      };
    },
    async resolveExecutable(command) { return command; },
  };
  return subprocess;
}

test("工具 esp32_crash_decode：无 ELF 只给地址与明确未解析；乱码/缺输入/坏文件不假成功", async () => {
  const dir = mkdtempSync(join(root, "crash-tool-"));
  const noElf = await crashTool.execute({ text: xtensaLog, projectDir: dir }, exec);
  assert.equal(noElf.report.ok, true, noElf.message);
  assert.equal(noElf.report.decoded.panicDetected, true);
  assert.equal(noElf.report.frames.length, 3);
  assert.ok(noElf.report.frames.every((frame) => frame.resolved === false && frame.function === null && frame.file === null));
  assert.equal(noElf.report.resolution.attempted, false);
  assert.equal(noElf.report.resolution.reason, "no-elf");
  assert.ok(noElf.message.includes("未进行"));
  assert.equal(noElf.report.resolvedFrames, 0);
  assert.equal(noElf.report.unresolvedFrames, 3);

  const garbage = await crashTool.execute({ text: "hello world this is not a crash", projectDir: dir }, exec);
  assert.equal(garbage.report.ok, false);
  assert.equal(garbage.report.frames.length, 0);
  assert.ok(garbage.report.error.includes("未识别到"));

  const missing = await crashTool.execute({ projectDir: dir }, exec);
  assert.equal(missing.report.ok, false);
  assert.ok(missing.report.error.includes("text") || missing.report.error.includes("file"));

  const absent = await crashTool.execute({ file: "no-such-panic.log", projectDir: dir }, exec);
  assert.equal(absent.report.ok, false);
  assert.ok(absent.report.error.includes("不存在"));

  const logFile = join(dir, "panic.log");
  writeFileSync(logFile, riscvLog);
  const fromFile = await crashTool.execute({ file: "panic.log", projectDir: dir }, exec);
  assert.equal(fromFile.report.ok, true, fromFile.message);
  assert.equal(fromFile.report.input.source, "file");
  assert.equal(fromFile.report.decoded.architecture, "riscv");
  assert.equal(fromFile.report.decoded.mepc, "0x42001234");
});

test("工具 esp32_crash_decode：显式 ELF + addr2linePath 走宿主 subprocess 并解析帧", async () => {
  const dir = mkdtempSync(join(root, "crash-symbol-"));
  mkdirSync(join(dir, "build"), { recursive: true });
  writeFileSync(join(dir, "build", "app.elf"), "fake elf bytes");
  writeFileSync(join(dir, "addr2line.exe"), "dummy");
  const subprocess = fakeCaptureSubprocess((argv) => {
    const address = argv[argv.length - 1];
    if (address === "0x400d1234") return ["0x400d1234", "inner_fn", "/src/app.c:10", "app_main", "/src/main.c:42"].join("\n");
    return ["0x400d5678", "??", "??:0"].join("\n");
  });
  const tool = esp32ObservabilityToolDefinitions(makeCtx(dir, subprocess)).find((item) => item.name === "esp32_crash_decode");
  const response = await tool.execute({ text: "Backtrace: 0x400d1234:0x3ffb1f00 0x400d5678:0x3ffb1ee0", projectDir: dir, addr2linePath: "addr2line.exe" }, exec);
  assert.equal(response.report.ok, true, response.message);
  assert.equal(response.report.resolution.attempted, true);
  assert.equal(response.report.resolution.ok, false, "有一帧未解析，不允许整体报 ok");
  assert.equal(response.report.resolution.elf, join(dir, "build", "app.elf"));
  assert.equal(response.report.frames[0].resolved, true);
  assert.equal(response.report.frames[0].function, "inner_fn");
  assert.equal(response.report.frames[0].inlined, true);
  assert.equal(response.report.frames[0].levels[1].function, "app_main");
  assert.equal(response.report.frames[0].levels[1].line, 42);
  assert.equal(response.report.frames[1].resolved, false);
  assert.equal(response.report.resolvedFrames, 1);
  assert.equal(response.report.unresolvedFrames, 1);
  assert.equal(subprocess.calls.length, 2, "两个唯一地址各调用一次 addr2line");
  assert.deepEqual(subprocess.calls[0].slice(0, 7), [join(dir, "addr2line.exe"), "-e", join(dir, "build", "app.elf"), "-f", "-C", "-i", "-a"]);

  const missingElf = await tool.execute({ text: "Backtrace: 0x400d1234:0x3ffb1f00", projectDir: dir, elf: "build/nope.elf" }, exec);
  assert.equal(missingElf.report.ok, true, "解码成功但符号解析未进行");
  assert.equal(missingElf.report.resolution.attempted, false);
  assert.equal(missingElf.report.resolution.reason, "elf-not-found");
  assert.equal(missingElf.report.frames[0].resolved, false);
});

// ───────────────────────── 串口日志分类 / 过滤 / 游标 ─────────────────────────

test("classifyEspTraceLine：IDF 级别、panic、stack、boot、other 与 ANSI", () => {
  const info = obs.classifyEspTraceLine("I (1234) main_task: Calling app_main()");
  assert.equal(info.level, "info");
  assert.equal(info.tag, "main_task");
  assert.equal(info.timestampMs, 1234);
  const err = obs.classifyEspTraceLine("E (99) wifi: send failed");
  assert.equal(err.level, "error");
  const warn = obs.classifyEspTraceLine("W (351) wifi: beacon timeout");
  assert.equal(warn.level, "warn");
  assert.equal(obs.classifyEspTraceLine("D (5) tag: debug msg").level, "debug");
  assert.equal(obs.classifyEspTraceLine("V (6) tag: verbose msg").level, "debug");
  assert.equal(obs.classifyEspTraceLine("Guru Meditation Error: Core  0 panic'ed (LoadProhibited). Exception was unhandled.").level, "panic");
  assert.equal(obs.classifyEspTraceLine("Guru Meditation Error: Core  0 panic'ed (LoadProhibited). Exception was unhandled.").panic, true);
  assert.equal(obs.classifyEspTraceLine("E (100) task_wdt: Task watchdog got triggered. The following tasks did not reset the watchdog in time:").level, "panic");
  assert.equal(obs.classifyEspTraceLine("Backtrace: 0x400d1234:0x3ffb1f00").level, "stack");
  assert.equal(obs.classifyEspTraceLine("Backtrace: 0x400d1234:0x3ffb1f00").stack, true);
  assert.equal(obs.classifyEspTraceLine("Core  0 register dump:").level, "stack");
  assert.equal(obs.classifyEspTraceLine("PC      : 0x400d1234  PS      : 0x00060a30  A0      : 0x800d5678").level, "stack");
  assert.equal(obs.classifyEspTraceLine("rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)").level, "boot");
  assert.equal(obs.classifyEspTraceLine("ELF file SHA256: 0123456789abcdef").level, "boot");
  assert.equal(obs.classifyEspTraceLine("abort() was called at PC 0x400d1234 on core 0").level, "panic");
  assert.equal(obs.classifyEspTraceLine("assert failed: app_main main.c:42 (x != NULL)").level, "panic");
  const other = obs.classifyEspTraceLine("some random bootloader line");
  assert.equal(other.level, "other");
  assert.equal(other.panic, false);
  // 普通应用日志里出现 PC: 0x... 不应被当成寄存器转储（只有行首寄存器名才算）
  assert.equal(obs.classifyEspTraceLine("I (123) app: PC: 0x400d1234").level, "info");
  const colored = obs.classifyEspTraceLine("\u001b[0;32mI (10) boot: hello\u001b[0m");
  assert.equal(colored.level, "info");
  assert.equal(colored.raw, "I (10) boot: hello");
});

test("compileEspTraceFilter：levels 与 pattern（大小写不敏感）以及非法正则拒绝", () => {
  const classified = obs.classifyEspTraceRecords([
    { t: 1, d: "Guru Meditation Error: Core  0 panic'ed (LoadProhibited). Exception was unhandled.", partial: false },
    { t: 2, d: "Backtrace: 0x400d1234:0x3ffb1f00", partial: false },
    { t: 3, d: "W (55) wifi: beacon timeout", partial: false },
    { t: 4, d: "I (56) app: still alive", partial: false },
  ]);
  assert.deepEqual(classified.map((record) => record.level), ["panic", "stack", "warn", "info"]);
  const levelsOnly = obs.compileEspTraceFilter({ levels: ["panic", "stack"] });
  assert.equal(levelsOnly.ok, true);
  assert.deepEqual(classified.filter(levelsOnly.test).map((record) => record.t), [1, 2]);
  const patternOnly = obs.compileEspTraceFilter({ pattern: "beacon|guru" });
  assert.equal(patternOnly.ok, true);
  assert.deepEqual(classified.filter(patternOnly.test).map((record) => record.t), [1, 3]);
  const both = obs.compileEspTraceFilter({ levels: ["warn", "info"], pattern: "WIFI" });
  assert.equal(both.ok, true);
  assert.deepEqual(classified.filter(both.test).map((record) => record.t), [3]);
  const invalid = obs.compileEspTraceFilter({ pattern: "(" });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.error.includes("正则"));
});

test("advanceEspTraceCursor：增量、同毫秒同文本追加不漏行、截断重同步、会话不匹配/坏游标报错", () => {
  const A = { t: 1, d: "A", partial: false };
  const B = { t: 2, d: "B", partial: false };
  const C = { t: 3, d: "C", partial: false };
  const D = { t: 4, d: "D", partial: false };
  const first = obs.advanceEspTraceCursor(null, "S1", [A, B, C]);
  assert.equal(first.ok, true);
  assert.deepEqual(first.records, [A, B, C]);
  assert.equal(first.resync, false);
  const parsed = obs.parseEspTraceCursor(first.cursor);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.state, { sessionId: "S1", lastT: 3, lastD: "C", run: 1 });

  const none = obs.advanceEspTraceCursor(parsed.state, "S1", [A, B, C]);
  assert.equal(none.ok, true);
  assert.deepEqual(none.records, []);
  assert.equal(none.cursor, first.cursor);

  const appended = obs.advanceEspTraceCursor(parsed.state, "S1", [A, B, C, D]);
  assert.equal(appended.ok, true);
  assert.deepEqual(appended.records, [D]);
  assert.equal(appended.resync, false);

  // 同一毫秒、同一文本的新记录追加在末尾：不能因为按 (t,d) 查找而被当成旧行跳过
  const sameNew = obs.advanceEspTraceCursor(parsed.state, "S1", [A, B, C, C]);
  assert.equal(sameNew.ok, true);
  assert.deepEqual(sameNew.records, [C]);
  const sameNew2 = obs.advanceEspTraceCursor(parsed.state, "S1", [A, B, C, C, C]);
  assert.equal(sameNew2.ok, true);
  assert.deepEqual(sameNew2.records, [C, C]);
  const afterSame = obs.advanceEspTraceCursor(sameNew.state, "S1", [A, B, C, C, C]);
  assert.equal(afterSame.ok, true);
  assert.deepEqual(afterSame.records, [C], "游标记录了末尾相同记录的条数，只取新增的那一条");

  // 空窗口不推进游标
  const emptyWindow = obs.advanceEspTraceCursor(parsed.state, "S1", []);
  assert.equal(emptyWindow.ok, true);
  assert.deepEqual(emptyWindow.records, []);
  assert.equal(emptyWindow.cursor, first.cursor);

  // 游标记录还在窗口里（只是更早的行被轮转掉）→ 仍只取游标之后的新行
  const rotated = obs.advanceEspTraceCursor(parsed.state, "S1", [B, C, D]);
  assert.equal(rotated.ok, true);
  assert.equal(rotated.resync, false);
  assert.deepEqual(rotated.records, [D]);

  // 游标记录已不在窗口里（窗口被截断/轮转掉）→ 整个窗口重同步并明确标记
  const lost = obs.advanceEspTraceCursor(parsed.state, "S1", [D, { t: 5, d: "E", partial: false }]);
  assert.equal(lost.ok, true);
  assert.equal(lost.resync, true);
  assert.deepEqual(lost.records.map((record) => record.d), ["D", "E"]);

  const mismatch = obs.advanceEspTraceCursor(parsed.state, "S2", [A]);
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.error.includes("S1") && mismatch.error.includes("S2"));

  assert.equal(obs.parseEspTraceCursor("not json").ok, false);
  assert.equal(obs.parseEspTraceCursor(JSON.stringify({ v: 1, s: "S1", t: 1, d: null, n: 0 })).ok, false);
  assert.equal(obs.parseEspTraceCursor(JSON.stringify({ v: 2, s: "S1", t: null, d: null, n: 0 })).ok, false);
  assert.equal(obs.parseEspTraceCursor(JSON.stringify({ v: 1, s: "S1", t: 5, d: "x" })).ok, true);
});

// ───────────────────────── 串口观测会话（假桥，不碰真串口） ─────────────────────────

test("esp32_trace 串口观测：start/poll 增量/过滤/重复 start 不抢占/stop/status", async () => {
  const ctx = makeCtx(undefined);
  const tool = esp32ObservabilityToolDefinitions(ctx).find((item) => item.name === "esp32_trace");
  // 参数错误在打开串口前拒绝
  const badPattern = await tool.execute({ action: "start", port: "COM7", pattern: "(" }, exec);
  assert.equal(badPattern.report.ok, false);
  assert.equal(serial.currentSerialSession(), null);
  const badLevels = await tool.execute({ action: "start", port: "COM7", levels: ["panic", "nope"] }, exec);
  assert.equal(badLevels.report.ok, false);
  assert.equal(serial.currentSerialSession(), null);
  const missingPort = await tool.execute({ action: "start" }, exec);
  assert.equal(missingPort.report.ok, false);
  assert.equal(serial.currentSerialSession(), null);

  let start;
  try {
    start = await tool.execute({ action: "start", port: "COM7", seconds: 0 }, exec);
    assert.equal(start.report.ok, true, start.message);
    assert.equal(start.report.mode, "serial");
    assert.equal(start.report.persist, false);
    assert.ok(start.report.sessionId);
    assert.ok(start.report.cursor);
    const sessionId = start.report.sessionId;
    const cursor0 = start.report.cursor;

    // 重复 start 不抢占：已有自己的会话
    const again = await tool.execute({ action: "start", port: "COM7", seconds: 0 }, exec);
    assert.equal(again.report.ok, false);
    assert.equal(again.report.error, "already-open");
    assert.equal(again.report.serialOwnedByTrace, true);
    assert.equal(serial.currentSerialSession().sessionId, sessionId);

    // 通过假桥注入输入 → 回显进 rx.ndjson（模拟板子输出）
    const lines = [
      "Guru Meditation Error: Core  0 panic'ed (LoadProhibited). Exception was unhandled.",
      "Backtrace: 0x400d1234:0x3ffb1f00 0x400d5678:0x3ffb1ee0",
      "W (55) wifi: beacon timeout",
      "I (56) app: still alive",
    ];
    for (const line of lines) {
      const sent = await serial.sendSerial({ text: line, raw: true });
      assert.equal(sent.ok, true, sent.message);
    }
    const poll1 = await tool.execute({ action: "poll", cursor: cursor0 }, exec);
    assert.equal(poll1.report.ok, true, poll1.message);
    assert.equal(poll1.report.newRecords, 4);
    assert.deepEqual(poll1.report.records.map((record) => record.level), ["panic", "stack", "warn", "info"]);
    assert.equal(poll1.report.resync, false);
    assert.notEqual(poll1.report.cursor, cursor0);
    assert.equal(poll1.report.stats.total, 4);
    assert.equal(poll1.report.stats.panics, 1);
    assert.equal(poll1.report.stats.stackLines, 1);
    assert.equal(poll1.report.stats.warnings, 1);

    // 第二次带新 cursor：没有新行
    const poll2 = await tool.execute({ action: "poll", cursor: poll1.report.cursor }, exec);
    assert.equal(poll2.report.ok, true);
    assert.equal(poll2.report.newRecords, 0);
    assert.deepEqual(poll2.report.records, []);
    assert.equal(poll2.report.cursor, poll1.report.cursor);
    assert.equal(poll2.report.stats.total, 4, "无新行不增加累计");

    // 过滤：只取 panic+stack（不带 cursor 是重读当前窗口，不影响累计统计）
    const filtered = await tool.execute({ action: "poll", levels: ["panic", "stack"] }, exec);
    assert.equal(filtered.report.ok, true);
    assert.deepEqual(filtered.report.records.map((record) => record.level), ["panic", "stack"]);
    assert.equal(filtered.report.filteredOut, 2);
    assert.equal(filtered.report.stats.total, 4);
    const byPattern = await tool.execute({ action: "poll", pattern: "BEACON|alive" }, exec);
    assert.deepEqual(byPattern.report.records.map((record) => record.level), ["warn", "info"]);

    // 游标会话不匹配与坏游标
    const wrongSession = {
      ok: true, cursor: JSON.stringify({ ...JSON.parse(cursor0), s: "someone-else" }),
    };
    const mismatch = await tool.execute({ action: "poll", cursor: wrongSession.cursor }, exec);
    assert.equal(mismatch.report.ok, false);
    assert.ok(mismatch.report.error.includes("cursor"));
    const badCursor = await tool.execute({ action: "poll", cursor: "garbage" }, exec);
    assert.equal(badCursor.report.ok, false);

    // 状态
    const status = await tool.execute({ action: "status" }, exec);
    assert.equal(status.report.ok, true);
    assert.equal(status.report.alive, true);
    assert.equal(status.report.owned, true);
    assert.equal(status.report.sessionId, sessionId);
    assert.equal(status.report.stats.total, 4);

    // stop 只关自己的会话
    const stopped = await tool.execute({ action: "stop" }, exec);
    assert.equal(stopped.report.ok, true, stopped.message);
    assert.equal(stopped.report.closed, true);
    assert.equal(serial.currentSerialSession(), null);
    const statusAfter = await tool.execute({ action: "status" }, exec);
    assert.equal(statusAfter.report.alive, false);
    assert.equal(statusAfter.report.owned, false);
    const pollAfter = await tool.execute({ action: "poll" }, exec);
    assert.equal(pollAfter.report.ok, false);
    assert.equal(pollAfter.report.error, "no-session");
  } finally {
    await serial.closeSerial({}).catch(() => undefined);
  }
});

test("esp32_trace 不接管/不关闭其它工具打开的串口会话；turn/end 清理后如实报告已关闭", async () => {
  // 其它工具（例如 stm32_serial / esp32_logs）直接用 engine/serial 打开会话
  const opened = await serial.openSerial({ port: "COM7", env: process.env, persist: false });
  assert.equal(opened.ok, true, opened.message);
  try {
    const ctx = makeCtx(undefined);
    const tool = esp32ObservabilityToolDefinitions(ctx).find((item) => item.name === "esp32_trace");
    const start = await tool.execute({ action: "start", port: "COM7", seconds: 0 }, exec);
    assert.equal(start.report.ok, false);
    assert.equal(start.report.error, "already-open");
    assert.equal(start.report.serialOwnedByTrace, false);
    const poll = await tool.execute({ action: "poll" }, exec);
    assert.equal(poll.report.ok, false);
    assert.equal(poll.report.error, "not-owned");
    const stop = await tool.execute({ action: "stop" }, exec);
    assert.equal(stop.report.ok, false);
    assert.equal(stop.report.error, "not-owned");
    assert.ok(serial.currentSerialSession() !== null, "别人的会话必须仍然开着");
    const status = await tool.execute({ action: "status" }, exec);
    assert.equal(status.report.alive, true);
    assert.equal(status.report.owned, false);
  } finally {
    await serial.closeSerial({}).catch(() => undefined);
  }

  // 自己被 turn/end 清理（index.ts 调 cleanupSerialOnTurnEnd）后，状态与 poll 如实反映
  const ctx = makeCtx(undefined);
  const tool = esp32ObservabilityToolDefinitions(ctx).find((item) => item.name === "esp32_trace");
  const start = await tool.execute({ action: "start", port: "COM7", seconds: 0 }, exec);
  assert.equal(start.report.ok, true, start.message);
  const cleanup = await serial.cleanupSerialOnTurnEnd({ env: process.env });
  assert.equal(cleanup.closed, true);
  assert.equal(serial.currentSerialSession(), null);
  const poll = await tool.execute({ action: "poll", cursor: start.report.cursor }, exec);
  assert.equal(poll.report.ok, false);
  assert.equal(poll.report.error, "no-session");
  const status = await tool.execute({ action: "status" }, exec);
  assert.equal(status.report.alive, false);
  assert.equal(status.report.owned, false);
  const stop = await tool.execute({ action: "stop" }, exec);
  assert.equal(stop.report.ok, true);
  assert.equal(stop.report.closed, false);
  assert.equal(stop.report.alreadyClosed, true);
});

afterEach(async () => {
  // 防止某个用例失败后遗留串口会话影响后续用例
  if (serial.currentSerialSession() !== null) await serial.closeSerial({}).catch(() => undefined);
});

// ───────────────────────── 工具：GDB/MI 采样（假 gdb 子进程） ─────────────────────────

function makeFakeGdb(options = {}) {
  const commands = [];
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => true;
  const emitLine = (line) => queueMicrotask(() => child.stdout.emit("data", Buffer.from(line + "\n")));
  child.stdin = {
    write(chunk) {
      for (const raw of String(chunk).split("\n")) {
        if (raw === "") continue;
        commands.push(raw);
        const match = /^(\d+)(.*)$/.exec(raw);
        if (match === null) continue;
        const token = match[1];
        const command = match[2];
        if (command.startsWith("-gdb-set ")) emitLine(token + "^done");
        else if (command === '-interpreter-exec console "set mem inaccessible-by-default off"') emitLine(token + "^done");
        else if (command.startsWith("-file-exec-and-symbols ")) emitLine(token + (options.symbolError ? '^error,msg="No such file"' : "^done"));
        else if (command.startsWith("-target-select extended-remote ")) emitLine(token + (options.attachError ? '^error,msg="Connection refused"' : "^done"));
        else if (command === '-interpreter-exec console "monitor halt"') emitLine(token + (options.haltError ? '^error,msg="monitor halt not supported"' : "^done"));
        else if (command === '-interpreter-exec console "monitor resume"') emitLine(token + (options.resumeError ? '^error,msg="Target is running"' : "^done"));
        else if (command === "-target-detach") emitLine(token + "^done");
        else if (command === "-gdb-exit") emitLine(token + "^done");
        else if (command.startsWith("-data-evaluate-expression ")) {
          const expr = JSON.parse(command.slice("-data-evaluate-expression ".length));
          if (expr === "g_counter") emitLine(token + '^done,value="42"');
          else if (expr === "g_ptr") emitLine(token + '^done,value="0x3ffb1f00"');
          else if (expr === "g_text") emitLine(token + '^done,value="\\"hello\\""');
          else emitLine(token + '^error,msg="No symbol \\"' + expr + '\\" in current context."');
        } else if (command.startsWith('-interpreter-exec console "p/x $')) {
          const reg = /p\/x \$([A-Za-z0-9_]+)/.exec(command)?.[1];
          if (reg === "pc") { emitLine('~"$1 = 0x400d1234 <app_main>\\n"'); emitLine(token + "^done"); }
          else if (reg === "mepc") { emitLine('~"$1 = 0x42001234\\n"'); emitLine(token + "^done"); }
          else if (reg === "a0") { emitLine('~"$1 = 0x3ffb1f00\\n"'); emitLine(token + "^done"); }
          else emitLine(token + '^error,msg="Undefined register \\"' + (reg ?? "") + '\\"."');
        } else emitLine(token + '^error,msg="unhandled in fake: ' + command.replace(/"/gu, "'") + '"');
      }
    },
  };
  return { child, commands };
}

test("sampleEspDebugValues（假 GDB/MI 子进程）：表达式值/错误、寄存器、halt/resume/detach、远端 host:port", async () => {
  const fake = makeFakeGdb();
  let spawnedArgv = null;
  const sample = await obs.sampleEspDebugValues({
    gdbPath: "fake-gdb.exe", host: "192.168.1.50", port: 3333, elfPath: "C:\\proj\\build\\app.elf",
    expressions: ["g_counter", "g_ptr", "bad_symbol"], registers: ["pc", "$mepc", "nosuch"],
    spawner: (argv, cwd) => { spawnedArgv = argv; return fake.child; }, timeoutMs: 3000, signal: exec.signal,
  });
  assert.equal(sample.ok, true, sample.error);
  assert.equal(sample.attached, true);
  assert.equal(sample.halted, true);
  assert.equal(sample.resumed, true);
  assert.equal(sample.detached, true);
  assert.equal(sample.elfLoaded, true);
  assert.deepEqual(spawnedArgv, ["fake-gdb.exe", "--interpreter=mi2", "-q", "-nx"]);
  assert.deepEqual(sample.values.map((value) => [value.name, value.ok, value.value]), [["g_counter", true, "42"], ["g_ptr", true, "0x3ffb1f00"], ["bad_symbol", false, null]]);
  assert.ok(sample.values[2].error.includes("No symbol"));
  assert.deepEqual(sample.registerValues.map((value) => [value.name, value.ok, value.value]), [["pc", true, "0x400d1234"], ["mepc", true, "0x42001234"], ["nosuch", false, null]]);
  assert.ok(sample.registerValues[2].error.includes("Undefined register"));
  assert.ok(fake.commands.some((command) => command.includes("-target-select extended-remote 192.168.1.50:3333")));
  assert.ok(fake.commands.some((command) => command.includes('-file-exec-and-symbols "C:/proj/build/app.elf"')));
  assert.ok(fake.commands.some((command) => command.includes("monitor halt")));
  assert.ok(fake.commands.some((command) => command.includes("monitor resume")));
  assert.ok(fake.commands.some((command) => command.includes("-target-detach")));
  assert.ok(fake.commands.some((command) => /^\d+-gdb-exit$/u.test(command)));
});

test("sampleEspDebugValues：连接失败/缺项/非法寄存器原样报错；resumeAfter=false 不发送 resume", async () => {
  const refused = await obs.sampleEspDebugValues({ gdbPath: "fake-gdb.exe", host: "127.0.0.1", port: 3333, expressions: ["g_counter"], spawner: () => makeFakeGdb({ attachError: true }).child, timeoutMs: 2000 });
  assert.equal(refused.ok, false);
  assert.equal(refused.attached, false);
  assert.ok(refused.error.includes("连接 GDB server 失败"));
  assert.ok(refused.error.includes("Connection refused"));
  assert.ok(refused.error.includes("不会启动它"));

  const noTargets = await obs.sampleEspDebugValues({ gdbPath: "fake-gdb.exe", host: "127.0.0.1", port: 3333, expressions: [], registers: [], spawner: () => makeFakeGdb().child });
  assert.equal(noTargets.ok, false);
  assert.ok(noTargets.error.includes("至少需要"));

  const badReg = await obs.sampleEspDebugValues({ gdbPath: "fake-gdb.exe", host: "127.0.0.1", port: 3333, registers: ["pc; rm -rf"], spawner: () => makeFakeGdb().child });
  assert.equal(badReg.ok, false);
  assert.ok(badReg.error.includes("非法寄存器名"));

  const badExpr = await obs.sampleEspDebugValues({ gdbPath: "fake-gdb.exe", host: "127.0.0.1", port: 3333, expressions: ["a\nb"], spawner: () => makeFakeGdb().child });
  assert.equal(badExpr.ok, false);
  assert.ok(badExpr.error.includes("非法表达式"));

  const badPort = await obs.sampleEspDebugValues({ gdbPath: "fake-gdb.exe", host: "127.0.0.1", port: 0, expressions: ["g_counter"], spawner: () => makeFakeGdb().child });
  assert.equal(badPort.ok, false);
  assert.ok(badPort.error.includes("端口"));

  const fake = makeFakeGdb({ resumeError: true, haltError: true });
  const noResume = await obs.sampleEspDebugValues({ gdbPath: "fake-gdb.exe", host: "127.0.0.1", port: 3333, expressions: ["g_counter"], resumeAfter: false, spawner: () => fake.child, timeoutMs: 2000 });
  assert.equal(noResume.ok, true);
  assert.equal(noResume.halted, false);
  assert.equal(noResume.resumed, null);
  assert.equal(noResume.values[0].value, "42");
  assert.ok(!fake.commands.some((command) => command.includes("monitor resume")));
  assert.ok(noResume.notes.some((note) => note.includes("monitor halt")));
  assert.ok(noResume.notes.some((note) => note.includes("resumeAfter=false")));
});

test("工具 esp32_debug_watch：缺端口/坏参数/不存在的 gdbPath 在启动前拒绝", async () => {
  const noPort = await watchTool.execute({ expressions: ["g_counter"] }, exec);
  assert.equal(noPort.report.ok, false);
  assert.ok(noPort.report.error.includes("端口"));
  const noTargets = await watchTool.execute({ port: 3333 }, exec);
  assert.equal(noTargets.report.ok, false);
  const badRemote = await watchTool.execute({ gdbRemote: "not-a-remote", expressions: ["g_counter"] }, exec);
  assert.equal(badRemote.report.ok, false);
  assert.ok(badRemote.report.error.includes("gdbRemote"));
  const badPort = await watchTool.execute({ port: 70000, expressions: ["g_counter"] }, exec);
  assert.equal(badPort.report.ok, false);
  const badExpressions = await watchTool.execute({ port: 3333, expressions: "g_counter" }, exec);
  assert.equal(badExpressions.report.ok, false);
  const missingGdb = await watchTool.execute({ port: 3333, expressions: ["g_counter"], gdbPath: "C:\\no-such-dir-xyz\\gdb.exe" }, exec);
  assert.equal(missingGdb.report.ok, false);
  assert.equal(missingGdb.report.error, "gdbPath 不存在");
});

// ───────────────────────── OpenOCD apptrace（本地假 TCP 服务） ─────────────────────────

function startFakeOpenOcd(handler) {
  return new Promise((resolveStart) => {
    const server = createServer((socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let index = buffer.indexOf("\n");
        while (index >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (line !== "") handler(line, socket);
          index = buffer.indexOf("\n");
        }
      });
    });
    server.listen(0, "127.0.0.1", () => resolveStart({ server, port: server.address().port }));
  });
}

test("runOpenOcdAppTrace：真实 TCP 交互、文件字节为成功证据、命令格式正确", async () => {
  const dir = mkdtempSync(join(root, "apptrace with space-"));
  const traceFile = join(dir, "trace.log");
  const seen = [];
  const { server, port } = await startFakeOpenOcd((line, socket) => {
    seen.push(line);
    if (line.startsWith("esp apptrace start")) {
      writeFileSync(traceFile, Buffer.alloc(128, 0x5a));
      socket.write("Trace started\r\n> ");
    } else if (line === "esp apptrace status") socket.write("Tracing active\r\n> ");
    else if (line === "esp apptrace stop") socket.write("Trace stopped\r\n> ");
  });
  try {
    const outcome = await obs.runOpenOcdAppTrace({ host: "127.0.0.1", port, filePath: traceFile, sizeBytes: 64, waitMs: 5000, connectTimeoutMs: 2000 });
    assert.equal(outcome.ok, true, outcome.error);
    assert.equal(outcome.connected, true);
    assert.equal(outcome.startAccepted, true);
    assert.equal(outcome.bytes, 128);
    assert.equal(outcome.stopIssued, true);
    assert.ok(outcome.command.startsWith("esp apptrace start {file://"), outcome.command);
    assert.ok(outcome.command.includes(traceFile.replaceAll("\\", "/")));
    assert.ok(outcome.command.includes("} 10 64 5 0 0"), outcome.command);
    assert.ok(seen.some((line) => line === outcome.command));
    assert.ok(outcome.transcript.includes("Trace started"));
  } finally {
    await new Promise((resolveClose) => server.close(resolveClose));
  }
});

test("runOpenOcdAppTrace：命令被拒/连不上/0 字节都不伪造成功", async () => {
  // 1) OpenOCD 拒绝 esp apptrace（例如版本不带该命令）
  const dir = mkdtempSync(join(root, "apptrace-reject-"));
  const rejectFile = join(dir, "trace.log");
  const rejectedServer = await startFakeOpenOcd((line, socket) => {
    if (line.startsWith("esp apptrace start")) socket.write('invalid command name "esp"\r\n> ');
  });
  try {
    const outcome = await obs.runOpenOcdAppTrace({ host: "127.0.0.1", port: rejectedServer.port, filePath: rejectFile, waitMs: 1000, connectTimeoutMs: 1500 });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.connected, true);
    assert.equal(outcome.startAccepted, false);
    assert.equal(outcome.bytes, 0);
    assert.ok(outcome.error.includes("未接受"));
    assert.ok(outcome.transcript.includes("invalid command"));
  } finally {
    await new Promise((resolveClose) => rejectedServer.server.close(resolveClose));
  }

  // 2) 命令被接受但没有任何字节写入文件
  const emptyFile = join(dir, "empty.log");
  const idleServer = await startFakeOpenOcd((line, socket) => {
    if (line.startsWith("esp apptrace start")) socket.write("Trace started\r\n> ");
    else if (line === "esp apptrace stop") socket.write("Trace stopped\r\n> ");
  });
  try {
    const outcome = await obs.runOpenOcdAppTrace({ host: "127.0.0.1", port: idleServer.port, filePath: emptyFile, waitMs: 700, connectTimeoutMs: 1500 });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.startAccepted, true);
    assert.equal(outcome.bytes, 0);
    assert.equal(outcome.timedOut, true);
    assert.ok(outcome.error.includes("0 字节"));
  } finally {
    await new Promise((resolveClose) => idleServer.server.close(resolveClose));
  }

  // 3) 端口没人监听：连接失败，原因指向 OpenOCD/依赖
  const probe = createServer();
  await new Promise((resolveListen) => probe.listen(0, "127.0.0.1", resolveListen));
  const deadPort = probe.address().port;
  await new Promise((resolveClose) => probe.close(resolveClose));
  const closedFile = join(dir, "closed.log");
  const refused = await obs.runOpenOcdAppTrace({ host: "127.0.0.1", port: deadPort, filePath: closedFile, waitMs: 700, connectTimeoutMs: 800 });
  assert.equal(refused.ok, false);
  assert.equal(refused.connected, false);
  assert.equal(refused.bytes, 0);
  assert.ok(refused.error.includes("OpenOCD"));
  assert.ok(refused.error.includes("apptrace"));
});

test("工具 esp32_trace apptrace：未启动 OpenOCD 时报缺环境依赖；非法 traceFile 提前拒绝", async () => {
  const dir = mkdtempSync(join(root, "apptrace-tool-"));
  const tool = esp32ObservabilityToolDefinitions(makeCtx(dir)).find((item) => item.name === "esp32_trace");
  const badFile = await tool.execute({ action: "apptrace", traceFile: "bad\nname.log" }, exec);
  assert.equal(badFile.report.ok, false);
  assert.ok(badFile.report.error.includes("traceFile"));

  const probe = createServer();
  await new Promise((resolveListen) => probe.listen(0, "127.0.0.1", resolveListen));
  const deadPort = probe.address().port;
  await new Promise((resolveClose) => probe.close(resolveClose));
  const response = await tool.execute({ action: "apptrace", oocdPort: deadPort, traceFile: join(dir, "trace file.log"), waitMs: 1000 }, exec);
  assert.equal(response.report.ok, false);
  assert.equal(response.report.mode, "apptrace-openocd-telnet");
  assert.equal(response.report.connected, false);
  assert.equal(response.report.bytes, 0);
  assert.ok(response.report.error.includes("OpenOCD"));
  assert.ok(response.report.configNotes.some((note) => note.includes("sdkconfig")));
  assert.ok(response.report.notes.some((note) => note.includes("未解码")));
  assert.ok(response.message.includes("apptrace 未成功"));
});

// ───────────────────────── 工具定义契约 ─────────────────────────

test("esp32ObservabilityToolDefinitions：导出 3 个工具，schema 只含宿主允许的关键字，output 通用消息结构", () => {
  assert.deepEqual(definitions.map((item) => item.name), ["esp32_crash_decode", "esp32_trace", "esp32_debug_watch"]);
  const allowed = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "const", "description", "title", "default", "examples", "oneOf"]);
  const walk = (schema, path) => {
    assert.ok(schema !== null && typeof schema === "object", path + " 应为对象");
    for (const key of Object.keys(schema)) assert.ok(allowed.has(key), path + " 含不允许的 schema 关键字：" + key);
    if (schema.properties !== undefined) {
      for (const [key, child] of Object.entries(schema.properties)) walk(child, path + ".properties." + key);
    }
    if (schema.items !== undefined) walk(schema.items, path + ".items");
    if (schema.enum !== undefined) {
      for (const value of schema.enum) {
        if (schema.type === "string") assert.equal(typeof value, "string", path + " enum 元素类型");
        if (schema.type === "integer") assert.ok(Number.isInteger(value), path + " enum 元素类型");
      }
    }
  };
  for (const tool of definitions) {
    assert.ok(tool.description.length > 30, tool.name + " 需要可读描述");
    assert.equal(typeof tool.execute, "function");
    assert.ok(typeof tool.timeoutMs === "number" && tool.timeoutMs > 0);
    assert.equal(typeof tool.isConcurrencySafe, "function");
    walk(tool.parameters, tool.name + ".parameters");
    walk(tool.output.schema, tool.name + ".output");
    assert.equal(tool.output.schema.type, "object");
    assert.equal(tool.output.schema.additionalProperties, false);
    assert.deepEqual(tool.output.schema.required, ["message", "report"]);
    assert.deepEqual(tool.output.render({}, { message: "你好", report: {} }), [{ type: "text", text: "你好" }]);
  }
  assert.equal(tools.get("esp32_trace").parameters.properties.action.enum.join(","), "start,poll,stop,status,apptrace");
  assert.equal(tools.get("esp32_crash_decode").isConcurrencySafe(), true);
});
