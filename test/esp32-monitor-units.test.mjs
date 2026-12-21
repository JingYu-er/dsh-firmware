// ESP32 Monitor 离线单测：GDB/MI 内存解析、快照读取/恢复/写入编排、探针占用保护、
// ESP-IDF ELF 定位与低地址符号过滤。不启动真实 OpenOCD/GDB，也不占用探针。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ESP32_MONITOR_BACKEND_ID,
  createEsp32GdbMonitorBackend,
  esp32MemoryReadCommand,
  parseGdbMiMemoryData,
} from "../lib/engine/monitor/esp32-gdb.js";
import { elfDwarfProvider, filterEsp32MonitorSymbols } from "../lib/engine/monitor/elf-dwarf.js";
import {
  MonitorService,
  registerMonitorBackend,
  registerMonitorSymbolProvider,
} from "../lib/engine/monitor/index.js";

function memoryByte(address) {
  return (address * 7 + 3) & 0xff;
}

function createFakeEngine() {
  const state = {
    active: true,
    sessionId: "monitor-1",
    phase: "paused",
    target: "esp32-demo.elf",
    starts: [],
    evals: [],
    stops: [],
    memory: new Map(),
    failRead: false,
  };
  const engine = {
    status() {
      return { active: state.active, sessionId: state.sessionId, state: state.active ? state.phase : "stopped" };
    },
    async start(resolved, options) {
      state.starts.push({ resolved, options });
      state.active = true;
      state.phase = "paused";
      return { ok: true, sessionId: state.sessionId, target: state.target, state: "paused" };
    },
    async eval(request) {
      state.evals.push(request);
      if (!state.active || request.sessionId !== state.sessionId) {
        return { ok: false, state: "stopped", message: "会话已结束", errors: ["会话已结束"], results: [] };
      }
      const results = [];
      let phase = state.phase;
      for (const command of request.commands) {
        if (command === "continue") {
          phase = "running";
          results.push({ className: "done", data: {} });
          continue;
        }
        const read = /^-data-read-memory-bytes 0x([0-9a-f]+) (\d+)$/u.exec(command);
        if (read !== null) {
          phase = "paused";
          if (state.failRead) {
            state.failRead = false;
            state.phase = "paused";
            return { ok: false, state: "paused", message: "GDB 内存读取失败", errors: ["GDB 内存读取失败"], results };
          }
          const address = Number.parseInt(read[1], 16);
          const size = Number(read[2]);
          const bytes = Buffer.alloc(size);
          for (let index = 0; index < size; index += 1) {
            bytes[index] = state.memory.get(address + index) ?? memoryByte(address + index);
          }
          const split = Math.floor(size / 2);
          const memory = size < 2
            ? [{ offset: "0", contents: bytes.toString("hex") }]
            : [
                { offset: "0", contents: bytes.subarray(0, split).toString("hex") },
                { offset: String(split), contents: bytes.subarray(split).toString("hex") },
              ];
          results.push({ className: "done", data: { memory } });
          continue;
        }
        const write = /^-data-write-memory-bytes 0x([0-9a-f]+) "([0-9a-f]+)"$/u.exec(command);
        if (write !== null) {
          phase = "paused";
          const address = Number.parseInt(write[1], 16);
          const bytes = Buffer.from(write[2], "hex");
          for (let index = 0; index < bytes.length; index += 1) state.memory.set(address + index, bytes[index]);
          results.push({ className: "done", data: {} });
          continue;
        }
        return { ok: false, state: phase, message: "未知 MI 命令：" + command, errors: ["未知 MI 命令：" + command], results };
      }
      state.phase = phase;
      return { ok: true, state: phase, message: "", errors: [], results };
    },
    async stop(reason) {
      state.stops.push(reason);
      state.active = false;
      state.phase = "stopped";
      return { ok: true, active: false };
    },
  };
  return { engine, state };
}

function openContext(overrides = {}) {
  return {
    projectDir: "/project/esp32-demo",
    elfPath: "/project/esp32-demo/build/esp32-demo.elf",
    subprocess: {},
    binDirs: [],
    configFile: "_scratch/esp32-jlink-openocd.cfg",
    adapterSpeed: 1000,
    symbolProvider: "elf-dwarf",
    ...overrides,
  };
}

test("GDB/MI memory 解析支持多块 offset、空内容与非法结果拒绝", () => {
  const parsed = parseGdbMiMemoryData({
    memory: [
      { offset: "2", contents: "AABB" },
      { offset: "0", contents: "0102" },
    ],
  });
  assert.deepEqual(parsed, Buffer.from("0102aabb", "hex"));
  assert.equal(parseGdbMiMemoryData({ memory: [] }), null);
  assert.equal(parseGdbMiMemoryData({ memory: [{ offset: "0", contents: "xyz" }] }), null);
  assert.equal(parseGdbMiMemoryData({}), null);
});

test("ESP32 内存读取命令使用 GDB/MI 的十进制长度并拒绝无效地址", () => {
  assert.equal(esp32MemoryReadCommand(0x3ffb0000, 8), "-data-read-memory-bytes 0x3ffb0000 8");
  assert.throws(() => esp32MemoryReadCommand(-1, 4), /无效的 ESP32 内存地址/u);
  assert.throws(() => esp32MemoryReadCommand(0x3ffb0000, 0), /无效的 ESP32 内存读取长度/u);
});

test("ESP32 Monitor 使用解析后的 OpenOCD 配置打开会话并快照读取后恢复运行", async () => {
  const { engine, state } = createFakeEngine();
  const requests = [];
  let consoleActive = false;
  const backend = createEsp32GdbMonitorBackend({
    engine,
    consoleEngine: { status: () => ({ active: consoleActive }) },
    resolveLaunch: async (_subprocess, request) => {
      requests.push(request);
      return { ok: true, value: { projectDir: request.projectDir, target: "esp32", openocdArgs: request.openocdArgs } };
    },
  });
  assert.equal(backend.id, ESP32_MONITOR_BACKEND_ID);
  const connection = await backend.open(openContext());
  assert.equal(requests[0].projectDir, "/project/esp32-demo");
  assert.equal(requests[0].elfPath, "/project/esp32-demo/build/esp32-demo.elf");
  assert.equal(requests[0].openocdConfig, "_scratch/esp32-jlink-openocd.cfg");
  assert.deepEqual(requests[0].openocdArgs, ["-c", "adapter speed 1000"]);
  assert.equal(state.starts[0].options.owner, "monitor");
  assert.equal(state.starts[0].options.hardTtlMs, 24 * 60 * 60 * 1000);
  assert.equal(state.phase, "running");

  const regions = [
    { name: "a", address: 0x3ffb0000, size: 4 },
    { name: "b", address: 0x3ffb0100, size: 3 },
  ];
  const map = await connection.readRegions(regions);
  assert.deepEqual([...map.get("a")], [0, 1, 2, 3].map((offset) => memoryByte(0x3ffb0000 + offset)));
  assert.deepEqual([...map.get("b")], [0, 1, 2].map((offset) => memoryByte(0x3ffb0100 + offset)));
  const miCalls = state.evals.filter((request) => request.mode === "mi");
  assert.deepEqual(miCalls[0].commands, [
    "-data-read-memory-bytes 0x3ffb0000 4",
    "-data-read-memory-bytes 0x3ffb0100 3",
  ]);
  assert.equal(miCalls[0].stopWaitMs, 0);
  assert.equal(state.phase, "running", "采样完成后目标必须恢复运行");

  await connection.close();
  assert.equal(state.active, false);
  assert.equal(connection.isAlive(), false);
});

test("ESP32 Monitor 写入使用带引号的 GDB/MI 十六进制并读回新值，最后恢复运行", async () => {
  const { engine, state } = createFakeEngine();
  let launchRequest = null;
  const backend = createEsp32GdbMonitorBackend({
    engine,
    consoleEngine: { status: () => ({ active: false }) },
    resolveLaunch: async (_subprocess, request) => {
      launchRequest = request;
      return { ok: true, value: { projectDir: request.projectDir, target: "esp32" } };
    },
  });
  const connection = await backend.open(openContext({ symbolProvider: "json-symbols" }));
  assert.equal(launchRequest.elfPath, undefined, "JSON 符号表路径不能当作 ELF 交给 GDB");
  assert.deepEqual(launchRequest.openocdArgs, ["-c", "adapter speed 1000"]);
  await connection.writeMemory(0x3ffb0000, Buffer.from("deadbeef", "hex"));
  const writeCall = state.evals.find((request) => request.commands[0].startsWith("-data-write-memory-bytes"));
  assert.deepEqual(writeCall.commands, ['-data-write-memory-bytes 0x3ffb0000 "deadbeef"']);
  assert.equal(state.phase, "running");
  assert.deepEqual(await connection.readMemory(0x3ffb0000, 4), Buffer.from("deadbeef", "hex"));
  assert.equal(state.phase, "running");
  await connection.close();
});

test("ESP32 Monitor 读取失败仍会尝试恢复运行并抛出原错误", async () => {
  const { engine, state } = createFakeEngine();
  const backend = createEsp32GdbMonitorBackend({
    engine,
    consoleEngine: { status: () => ({ active: false }) },
    resolveLaunch: async (_subprocess, request) => ({ ok: true, value: { projectDir: request.projectDir, target: "esp32" } }),
  });
  const connection = await backend.open(openContext());
  state.phase = "paused";
  state.failRead = true;
  await assert.rejects(() => connection.readMemory(0x3ffb0000, 4), /GDB 内存读取失败/u);
  assert.equal(state.phase, "running", "失败路径也必须 resume，避免把目标留在 halt 状态");
  await connection.close();
});

test("ESP32 Monitor 启动前拒绝与调试台/调试工具抢占同一探针", async () => {
  const { engine } = createFakeEngine();
  let consoleActive = true;
  const backend = createEsp32GdbMonitorBackend({
    engine,
    consoleEngine: { status: () => ({ active: consoleActive }) },
    resolveLaunch: async (_subprocess, request) => ({ ok: true, value: { projectDir: request.projectDir, target: "esp32" } }),
  });
  await assert.rejects(() => backend.open(openContext()), /ESP32 调试会话正在占用探针/u);
  consoleActive = false;
  const connection = await backend.open(openContext());
  await connection.close();
});

test("elf-dwarf 优先定位 ESP-IDF 工程 ELF 而不是 bootloader.elf，并过滤低地址符号", async (t) => {
  const projectDir = mkdtempSync(join(tmpdir(), "dsh-esp32-monitor-elf-"));
  t.after(() => rmSync(projectDir, { recursive: true, force: true }));
  mkdirSync(join(projectDir, "build", "bootloader"), { recursive: true });
  writeFileSync(join(projectDir, "CMakeLists.txt"), 'cmake_minimum_required(VERSION 3.16)\ninclude($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(esp32-demo)\n');
  writeFileSync(join(projectDir, "build", "esp32-demo.elf"), "placeholder");
  writeFileSync(join(projectDir, "build", "bootloader", "bootloader.elf"), "placeholder");
  const located = await elfDwarfProvider.locate(projectDir, { subprocess: {}, binDirs: [], signal: undefined });
  assert.match(located ?? "", /build[\\/]esp32-demo\.elf$/u);
  assert.deepEqual(
    filterEsp32MonitorSymbols([
      { id: "zero", address: 0 },
      { id: "low", address: 0x80 },
      { id: "ram", address: 0x3ffb0000 },
    ]).map((symbol) => symbol.id),
    ["ram"],
  );
});

test("停止采样关闭连接时，在途读取晚到的会话关闭错误不能写回已停止的 Monitor", async (t) => {
  const projectDir = mkdtempSync(join(tmpdir(), "dsh-esp32-monitor-stop-race-"));
  t.after(() => rmSync(projectDir, { recursive: true, force: true }));
  const elfPath = join(projectDir, "fake.elf");
  writeFileSync(elfPath, "placeholder");
  registerMonitorSymbolProvider({
    id: "test-late-symbols",
    label: "test late symbols",
    async locate() { return elfPath; },
    async load(path) {
      const info = statSync(path);
      return {
        provider: "test-late-symbols", elfPath: path, elfMtimeMs: info.mtimeMs, elfSize: info.size, pointerSize: 4, endian: "little",
        symbols: [{ id: "x", name: "x", address: 0x3ffb0000, addressHex: "0x3ffb0000", size: 4, typeName: "unsigned int", kind: "scalar", scalarKind: "u32", selectable: true }],
      };
    },
  });
  let markReadStarted;
  const readStarted = new Promise((resolve) => { markReadStarted = resolve; });
  let releaseRead;
  const readReleased = new Promise((resolve) => { releaseRead = resolve; });
  let closed = false;
  registerMonitorBackend({
    id: "test-late-stop",
    label: "test late stop",
    async open() {
      return {
        backend: "test-late-stop",
        target: "test",
        async readRegions() {
          markReadStarted();
          await readReleased;
          if (closed) throw new Error("gdb 会话已关闭或已取消");
          return new Map([["x", Buffer.alloc(4)]]);
        },
        isAlive: () => !closed,
        async close() { closed = true; releaseRead(); },
      };
    },
  });
  const service = new MonitorService();
  service.configure({ spawn() { throw new Error("not used"); }, async resolveExecutable() { return ""; } }, []);
  const started = await service.start({
    projectDir,
    variables: ["x"],
    provider: "test-late-symbols",
    backend: "test-late-stop",
    intervalMs: 50,
    mode: "snapshot",
  });
  assert.equal(started.ok, true, started.error);
  await Promise.race([
    readStarted,
    new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for the scheduled read")), 2000)),
  ]);
  const stopped = await service.stop("测试停止");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped.active, false);
  assert.match(stopped.note, /探针已释放/u);
  assert.equal(service.status().lastError, "", "停止后在途连接关闭不能被当成新的读取失败");
  assert.equal(service.status().errorLabel, "");
});
