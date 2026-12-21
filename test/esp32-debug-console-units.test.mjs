import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  isEsp32ConsoleProject,
  consoleProviderInfo,
  esp32PanelDebugStatus,
  esp32PanelStart,
  esp32PanelEval,
  esp32PanelTouch,
  esp32PanelBreakpoints,
  esp32PanelWatchAdd,
  esp32PanelWatchList,
  esp32PanelWatchSample,
  esp32PanelWatchRemove,
  resetEsp32ConsoleWatchesForTest,
} from "../lib/engine/esp32/debug-console.js";
import { esp32DebugEngine } from "../lib/engine/esp32/debug.js";
import { ESPRESSIF_SVD_REF, esp32SvdCachePath, espressifSvdUrls, mapEsp32SvdTree, readEsp32SvdTree, resetEsp32SvdCache } from "../lib/engine/esp32/svd.js";
import { parseSvdXml } from "../lib/data/svd-xml.js";
import { handleWebApi, WEB_API_PREFIX } from "../lib/engine/web-api.js";

const fixtureRoot = mkdtempSync(join(tmpdir(), "dsh-esp32-console-"));
const espProject = join(fixtureRoot, "esp-demo");
const stmProject = join(fixtureRoot, "stm-demo");
mkdirSync(join(espProject, "build"), { recursive: true });
mkdirSync(stmProject, { recursive: true });
writeFileSync(join(espProject, "CMakeLists.txt"), "include($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(console_demo)\n");
writeFileSync(join(espProject, "sdkconfig"), "CONFIG_IDF_TARGET=\"esp32s3\"\nCONFIG_ESPTOOLPY_FLASHSIZE=\"8MB\"\n");
writeFileSync(join(stmProject, "CMakeLists.txt"), "project(stm32_demo C)\n");
test.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

function statusReport(overrides = {}) {
  return {
    ok: true, active: true, sessionId: "esp-session", owner: "debug-console", projectDir: espProject,
    target: "esp32s3", architecture: "xtensa", idfVersion: "v5.5", idfRoot: "C:/esp-idf", gdbPath: "xtensa-gdb",
    openocdPath: "openocd", gdbPort: 3333, port: 4444, tclPort: 0, remoteAttach: false, openocdActive: true,
    openocdPid: 1, gdbPid: 2, openocdArgs: [], openocdConfigFiles: ["board/esp32s3-builtin.cfg"], configSource: "explicit",
    elfPath: join(espProject, "build", "console_demo.elf"), startedAt: Date.now(), idleTtlMs: 300000, hardTtlMs: 43200000,
    remainingMs: 299000, state: "stopped", openocdLogTail: [], openocdStderrTail: [], gdbStderrTail: [], notes: [], errors: [], message: "调试会话进行中",
    ...overrides,
  };
}

function fakeEngine(initial = {}) {
  const engine = {
    current: statusReport(),
    snapshot: { running: false, stopped: { seq: 7, reason: "breakpoint-hit", func: "app_main", file: "main/main.c", line: 42, addr: "0x42000000" } },
    calls: [],
    startOptions: null,
    stopped: false,
    asyncImpl: async () => ({ ok: true, state: "stopped", output: "", errors: [], stopped: engine.snapshot.stopped, sessionId: "esp-session", results: [], durationMs: 3, remainingMs: 299000, message: "ok" }),
    status() { return this.current; },
    consoleSnapshot() { return this.current.active ? this.snapshot : null; },
    touch() { if (!this.current.active) return false; this.touched = true; return true; },
    async start(value, options) { this.startOptions = { value, options }; return statusReport(); },
    async stop(reason) { this.stopped = true; this.stopReason = reason; this.current = statusReport({ ok: false, active: false, sessionId: "", owner: "", state: "stopped", message: "已释放" }); return { ok: true, stopped: true, message: "已释放" }; },
    async eval(request, signal) { this.calls.push({ request, signal }); return await this.asyncImpl(request, signal); },
    ...initial,
  };
  return engine;
}

test("ESP32 调试台：按工程事实识别 provider，STM32 不误切", () => {
  assert.equal(isEsp32ConsoleProject(espProject), true);
  assert.equal(isEsp32ConsoleProject(stmProject), false);
  assert.equal(isEsp32ConsoleProject(join(fixtureRoot, "missing")), false);
  const info = consoleProviderInfo(espProject);
  assert.equal(info.id, "esp32");
  assert.equal(info.esp32.target, "esp32s3");
  assert.equal(info.esp32.projectName, "console_demo");
  assert.equal(info.esp32.flashSize, "8MB");
  assert.equal(info.esp32.buildDirPresent, true);
  assert.equal(consoleProviderInfo(stmProject).id, "stm32");
});

test("ESP32 调试台：状态映射保留旧面板的会话/端口/停止位置形状", () => {
  const engine = fakeEngine();
  const debug = esp32PanelDebugStatus(engine);
  assert.equal(debug.active, true);
  assert.equal(debug.provider, "esp32");
  assert.equal(debug.port, 3333);
  assert.equal(debug.backend, "openocd-gdb");
  assert.equal(debug.target, "esp32s3");
  assert.equal(debug.stop.seq, 7);
  assert.equal(debug.stop.stop.file, "main/main.c");
  assert.equal(debug.stop.stop.line, 42);
  const idle = fakeEngine({ current: statusReport({ ok: false, active: false, sessionId: "", state: "stopped", message: "空闲" }) });
  const off = esp32PanelDebugStatus(idle);
  assert.equal(off.active, false);
  assert.equal(off.stop.running, false);
  assert.equal(off.message, "空闲");
});

test("ESP32 调试台：开始调试校验配置格式并固定面板租约", async () => {
  let resolveCalls = 0;
  const engine = fakeEngine();
  const bad = await esp32PanelStart({ subprocess: {}, engine, resolveLaunch: async () => { resolveCalls += 1; return { ok: false, error: "不应调用" }; } }, { projectDir: espProject, openocdConfig: 42 });
  assert.equal(bad.ok, false);
  assert.equal(resolveCalls, 0);
  let seenRequest = null;
  const good = await esp32PanelStart({
    subprocess: { fake: true }, engine,
    resolveLaunch: async (_subprocess, request) => { seenRequest = request; return { ok: true, value: { planned: true } }; },
  }, { projectDir: espProject, target: "esp32s3", openocdConfig: "board/esp32s3-builtin.cfg" });
  assert.equal(good.active, true);
  assert.equal(seenRequest.openocdConfig, "board/esp32s3-builtin.cfg");
  assert.equal(engine.startOptions.options.owner, "debug-console");
  assert.equal(engine.startOptions.options.idleTtlMs, 300000);
  assert.equal(engine.startOptions.options.hardTtlMs, 43200000);
  assert.equal(engine.startOptions.value.planned, true);
  assert.equal(esp32PanelTouch(engine).ok, true);
  assert.equal(engine.touched, true);
});

test("ESP32 调试台：eval 兼容旧 payload，Python 请求被拒绝且不下发 GDB", async () => {
  const engine = fakeEngine();
  engine.asyncImpl = async (request) => ({ ok: true, state: "stopped", output: "===D32:args===\nvalue = 42\n", errors: [], stopped: engine.snapshot.stopped, sessionId: "esp-session", results: request.commands.map((command) => ({ command, ok: true })), durationMs: 3, remainingMs: 299000, message: "ok" });
  const result = await esp32PanelEval(engine, { commands: ["echo marker", "info args"] }, new AbortController().signal);
  assert.equal(result.ok, true);
  assert.match(result.output, /===D32:args===/u);
  assert.equal(result.stopState.seq, 7);
  assert.equal(result.stopState.running, false);
  assert.equal(result.stopState.stop.func, "app_main");
  const before = engine.calls.length;
  const blocked = await esp32PanelEval(engine, { commands: ["python exec('print(1)')"] });
  assert.equal(blocked.ok, false);
  assert.equal(engine.calls.length, before);
  assert.match(blocked.message, /不执行任意 Python/u);
  assert.deepEqual(engine.calls[0].request.commands, ["echo marker", "info args"]);
});

test("ESP32 调试台：断点条件和命中次数参数化，第二批失败会删除刚建的断点", async () => {
  const engine = fakeEngine();
  engine.asyncImpl = async (request) => {
    const command = request.commands[0];
    return { ok: !command.startsWith("condition"), state: "stopped", output: command.startsWith("break") ? "Breakpoint 2 at 0x42000000: file main/main.c, line 42.\n" : "错误：没有符号 g_missing", errors: command.startsWith("condition") ? ["bad"] : [], stopped: engine.snapshot.stopped, sessionId: "esp-session", results: [], durationMs: 1, remainingMs: 1, message: command.startsWith("condition") ? "bad" : "ok" };
  };
  const result = await esp32PanelBreakpoints(engine, { action: "add", location: "main/main.c:42", condition: "x > 2", hitCount: 3 });
  assert.equal(result.ok, false);
  assert.deepEqual(engine.calls.map((item) => item.request.commands[0]), ["break main/main.c:42", "condition 2 x > 2", "delete 2"]);
  engine.calls.length = 0;
  engine.asyncImpl = async (request) => ({ ok: true, state: "stopped", output: request.commands[0].startsWith("break") ? "Breakpoint 4 at 0x42000000: file main/main.c, line 42.\n" : "", errors: [], stopped: engine.snapshot.stopped, sessionId: "esp-session", results: [], durationMs: 1, remainingMs: 1, message: "ok" });
  const added = await esp32PanelBreakpoints(engine, { action: "add", location: "main/main.c:42", condition: "x > 2", hitCount: 3 });
  assert.equal(added.ok, true);
  assert.equal(added.breakpoints.breakpointId, 4);
  assert.deepEqual(engine.calls.map((item) => item.request.commands), [["break main/main.c:42"], ["condition 4 x > 2", "ignore 4 3"]]);
  engine.calls.length = 0;
  await esp32PanelBreakpoints(engine, { action: "watch", expression: "(uint32_t *)0x3fc90000", kind: "access" });
  assert.equal(engine.calls[0].request.commands[0], "awatch (uint32_t *)0x3fc90000");
});

test("ESP32 调试台：值监视独立登记、批量采样、支持移除；硬件观察点走 GDB 命令", async () => {
  resetEsp32ConsoleWatchesForTest();
  const engine = fakeEngine();
  let sample = 42;
  engine.asyncImpl = async (request) => {
    if (request.commands.length === 1 && request.commands[0].startsWith("watch ")) {
      return { ok: true, state: "stopped", output: "Hardware watchpoint 3: g_flag\n", errors: [], stopped: engine.snapshot.stopped, sessionId: "esp-session", results: [], durationMs: 1, remainingMs: 1, message: "ok" };
    }
    if (request.commands.includes("continue")) return { ok: true, state: "running", output: "", errors: [], stopped: null, sessionId: "esp-session", results: [], durationMs: 1, remainingMs: 1, message: "ok" };
    return { ok: true, state: "stopped", output: "===DSH:W1===\n$1 = " + sample + "\n", errors: [], stopped: engine.snapshot.stopped, sessionId: "esp-session", results: [], durationMs: 1, remainingMs: 1, message: "ok" };
  };
  const added = await esp32PanelWatchAdd(engine, { kind: "value", expressions: ["counter"] });
  assert.equal(added.ok, true);
  assert.equal(added.added[0].kind, "value");
  assert.equal(esp32PanelWatchList().entries.length, 1);
  assert.equal(esp32PanelWatchList().provider, "esp32");
  let sampled = await esp32PanelWatchSample(engine);
  assert.equal(sampled.ok, true);
  assert.equal(sampled.entries[0].value, "42");
  assert.equal(sampled.entries[0].delta, "首次");
  assert.equal(engine.calls.at(-1).request.commands.length, 2, "两条命令：echo 标记 + print");
  sample = 47;
  sampled = await esp32PanelWatchSample(engine);
  assert.equal(sampled.entries[0].value, "47");
  assert.equal(sampled.entries[0].delta, "+5");
  assert.equal(sampled.entries[0].previous, "42");
  const hw = await esp32PanelWatchAdd(engine, { kind: "write", expressions: ["g_flag"] });
  assert.equal(hw.ok, true);
  assert.equal(hw.added[0].kind, "write");
  const final = esp32PanelWatchList();
  assert.equal(final.entries.length, 2);
  engine.calls.length = 0;
  engine.snapshot = { running: false, stopped: engine.snapshot.stopped };
  const removed = await esp32PanelWatchRemove(engine, [hw.added[0].id]);
  assert.equal(removed.ok, true);
  assert.equal(removed.removed[0].expression, "g_flag");
  assert.equal(engine.calls.some((item) => item.request.commands[0] === "delete 3"), true);
  resetEsp32ConsoleWatchesForTest();
  assert.equal(esp32PanelWatchList().entries.length, 0);
});

test("ESP32 调试台 HTTP：provider 路由、watch 路由和缺串口烧录在动手前拒绝", async () => {
  const deps = { subprocess: {}, env: {}, chat: {} };
  const got = await handleWebApi({ method: "GET", path: WEB_API_PREFIX + "/console/provider", query: { projectDir: espProject }, deps });
  assert.equal(got.status, 200);
  assert.equal(got.body.console.id, "esp32");
  const watchAdd = await callApi({ method: "POST", path: "/watch", body: { projectDir: espProject, action: "add", kind: "value", expressions: ["g_counter"] }, deps });
  assert.equal(watchAdd.status, 200);
  assert.equal(watchAdd.body.watch.ok, true);
  const watchList = await callApi({ method: "GET", path: "/watch", query: { projectDir: espProject }, deps });
  assert.equal(watchList.body.watch.provider, "esp32");
  assert.equal(watchList.body.watch.entries.length, 1);
  resetEsp32ConsoleWatchesForTest();
  const flash = await callApi({ method: "POST", path: "/flash", body: { projectDir: espProject }, deps });
  assert.equal(flash.status, 400);
  assert.match(flash.body.error, /需要显式指定串口/u);
  const original = { status: esp32DebugEngine.status, snapshot: esp32DebugEngine.consoleSnapshot };
  const engine = fakeEngine();
  esp32DebugEngine.status = () => engine.current;
  esp32DebugEngine.consoleSnapshot = () => engine.snapshot;
  esp32DebugEngine.eval = engine.eval.bind(engine);
  try {
    const debug = await callApi({ method: "GET", path: "/debug", query: { projectDir: espProject }, deps });
    assert.equal(debug.status, 200);
    assert.equal(debug.body.debug.provider, "esp32");
    assert.equal(debug.body.debug.stop.seq, 7);
    const evalResult = await callApi({ method: "POST", path: "/debug/eval", body: { projectDir: espProject, commands: ["info locals"] }, deps });
    assert.equal(evalResult.status, 200);
    assert.equal(evalResult.body.debugEval.stopState.running, false);
  } finally {
    esp32DebugEngine.status = original.status;
    esp32DebugEngine.consoleSnapshot = original.snapshot;
  }
});

test("ESP32 调试台 HTTP：串口列表带 ESP32 板级事实探测到的端口，烧录前收掉占用串口的监控", async () => {
  const cacheHome = join(fixtureRoot, "esp32-home");
  mkdirSync(join(cacheHome, "boards"), { recursive: true });
  writeFileSync(join(cacheHome, "boards", "probe-001.json"), JSON.stringify({
    schema: 1, kind: "dsh-firmware.esp32.board", mac: "aa:bb:cc:dd:ee:ff", chip: "ESP32-D0WDQ6",
    revision: "", features: [], crystal: "40 MHz", flash: null, probedAt: "2026-12-21T00:00:00.000Z",
    source: { port: "com6", baud: 115200, tool: "esptool", rawHash: "fixture" }, target: "esp32",
  }));
  const deps = { subprocess: {}, env: { DSH_ESP32_HOME: cacheHome }, chat: {} };
  const listed = await handleWebApi({ method: "GET", path: WEB_API_PREFIX + "/serial/ports", query: {}, deps });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.serialPorts.esp32Ports, ["COM6"], "只把真实探测过的端口作为预选依据，并统一大写");
  const source = readFileSync(new URL("../src/engine/web-api.ts", import.meta.url), "utf8");
  assert.ok(source.includes("String(held.session?.port ?? \"\").trim().toLowerCase() === port.toLowerCase()"), "只释放占着目标串口的监控，不动别的端口");
  assert.ok(source.includes("const closedSerial = await closeSerial({ env });"), "ESP32 烧录前释放串口监控占用的 COM");
});

async function callApi({ method, path, query, body, deps }) {
  return await handleWebApi({ method, path: WEB_API_PREFIX + path, ...(query === undefined ? {} : { query }), ...(body === undefined ? {} : { body: JSON.stringify(body) }), deps });
}

const ESP32_SVD_FIXTURE = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<device schemaVersion="1.3"><name>ESP32-S3</name><version>1.0</version><description>fixture</description>',
  '<addressUnitBits>8</addressUnitBits><width>32</width><peripherals>',
  '<peripheral><name>UART0</name><description>fixture uart</description><baseAddress>0x60000000</baseAddress>',
  '<registers><register><name>FIFO</name><description>fixture register</description><addressOffset>0x0</addressOffset>',
  '<size>0x20</size><access>read-write</access><fields>',
  '<field><name>DATA</name><description>fixture field</description><bitOffset>0</bitOffset><bitWidth>8</bitWidth></field>',
  '<field><name>VALID</name><description>fixture field</description><bitOffset>8</bitOffset><bitWidth>1</bitWidth></field>',
  '</fields></register></registers></peripheral></peripherals></device>',
].join("");

test("ESP32 外设树：Espressif SVD 映射为调试台通用的外设/寄存器/位域结构并支持过滤", () => {
  const doc = parseSvdXml(ESP32_SVD_FIXTURE);
  const tree = mapEsp32SvdTree(doc, "esp32s3");
  assert.equal(tree.ok, true);
  assert.equal(tree.chip, "ESP32-S3");
  assert.equal(tree.source, "espressif-svd");
  assert.equal(tree.peripherals.length, 1);
  assert.equal(tree.peripherals[0].baseAddress, 0x60000000);
  assert.equal(tree.peripherals[0].registers[0].name, "FIFO");
  assert.equal(tree.peripherals[0].registers[0].address, 0x60000000);
  assert.equal(tree.peripherals[0].registers[0].size, 32);
  assert.deepEqual(tree.peripherals[0].registers[0].fields, [
    { name: "DATA", bitOffset: 0, bitWidth: 8 },
    { name: "VALID", bitOffset: 8, bitWidth: 1 },
  ]);
  const filtered = mapEsp32SvdTree(doc, "esp32s3", { peripheral: "UART0", register: "FIFO" });
  assert.equal(filtered.peripherals.length, 1);
  assert.equal(filtered.peripherals[0].registers.length, 1);
  assert.equal(mapEsp32SvdTree(doc, "esp32s3", { peripheral: "UART1" }).peripherals.length, 0);
});

test("ESP32 调试台 HTTP：/svd/tree 使用按 target 缓存的官方 SVD，回显外设树且不联网", async () => {
  const home = join(fixtureRoot, "esp32-svd-http-home");
  const env = { ...process.env, USERPROFILE: home, HOME: home };
  const file = esp32SvdCachePath("esp32s3", env);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, ESP32_SVD_FIXTURE);
  resetEsp32SvdCache();
  const originalFetch = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => { called += 1; throw new Error("有缓存时不应联网"); };
  try {
    const response = await callApi({ method: "POST", path: "/svd/tree", body: { projectDir: espProject }, deps: { env, chat: {} } });
    assert.equal(response.status, 200);
    assert.equal(response.body.svd.ok, true);
    assert.equal(response.body.svd.source, "espressif-svd");
    assert.equal(response.body.svd.chip, "ESP32-S3");
    assert.equal(response.body.svd.peripherals[0].name, "UART0");
    assert.equal(response.body.svd.peripherals[0].registers[0].address, 0x60000000);
    assert.equal(called, 0, "从缓存读取不应访问网络");
  } finally {
    globalThis.fetch = originalFetch;
    resetEsp32SvdCache();
  }
});

test("ESP32 外设树：缺缓存时从 Espressif 固定提交下载一次并落用户缓存", async () => {
  const home = join(fixtureRoot, "esp32-svd-download-home");
  const env = { ...process.env, USERPROFILE: home, HOME: home };
  const file = esp32SvdCachePath("esp32s3", env);
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let requested = "";
  globalThis.fetch = async (url) => {
    calls += 1;
    requested = String(url);
    return new Response(ESP32_SVD_FIXTURE, { status: 200, headers: { "content-type": "application/xml" } });
  };
  resetEsp32SvdCache();
  try {
    const first = await readEsp32SvdTree(espProject, { env });
    assert.equal(first.ok, true);
    assert.equal(first.chip, "ESP32-S3");
    assert.equal(calls, 1);
    assert.equal(requested, espressifSvdUrls("esp32s3")[0]);
    assert.ok(requested.includes(ESPRESSIF_SVD_REF) && requested.includes("espressif/svd") && requested.endsWith("/svd/esp32s3.svd"));
    assert.equal(existsSync(file), true);
    resetEsp32SvdCache();
    const second = await readEsp32SvdTree(espProject, { env });
    assert.equal(second.ok, true);
    assert.equal(second.peripherals[0].name, "UART0");
    assert.equal(calls, 1, "第二次读取应复用磁盘缓存");
  } finally {
    globalThis.fetch = originalFetch;
    resetEsp32SvdCache();
  }
});
