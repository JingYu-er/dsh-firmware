// ESP32 调试工具组离线单测：工具链选择、OpenOCD 配置规划、MI/CLI 解析、命令白名单、
// 假进程驱动的会话启动/eval/租约/超时/清理。不需要真实探针，也不启动真实 OpenOCD/GDB。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Esp32DebugEngine,
  disposeEsp32DebugSessions,
  gdbExecutableCandidates,
  parseGdbCliText,
  parseMiTranscript,
  parseOpenOcdLogPorts,
  pickEsp32DebugPort,
  planEsp32OpenOcd,
  resolveEsp32GdbPath,
  splitOpenOcdArgString,
  validateEsp32DebugCommand,
  validateEsp32DebugExpression,
} from "../lib/engine/esp32/debug.js";
import {
  ESP32_DEBUG_EVAL_TOOL,
  ESP32_DEBUG_SESSION_TOOL,
  ESP32_DEBUG_STOP_TOOL,
  disposeEsp32DebugSessions as disposeToolSessions,
  esp32DebugToolDefinitions,
} from "../lib/tools/esp32-debug.js";

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function touch(path) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
}

// ---------------------------------------------------------------------------
// target 架构 → GDB 选择
// ---------------------------------------------------------------------------

test("按 target facts 的架构与工具链前缀选择 GDB，xtensa/riscv 不串用", (t) => {
  const xtensa = { target: "esp32", architecture: "xtensa", toolchainPrefix: "xtensa-esp32-elf-" };
  const xtensaS3 = { target: "esp32s3", architecture: "xtensa", toolchainPrefix: "xtensa-esp32s3-elf-" };
  const riscv = { target: "esp32c3", architecture: "riscv", toolchainPrefix: "riscv32-esp-elf-" };
  const xtensaCandidates = gdbExecutableCandidates(xtensa);
  const riscvCandidates = gdbExecutableCandidates(riscv);
  assert.equal(xtensaCandidates[0], "xtensa-esp32-elf-gdb.exe");
  assert.ok(xtensaCandidates.includes("xtensa-esp-elf-gdb.exe"));
  assert.ok(xtensaCandidates.every((name) => !name.startsWith("riscv")));
  assert.equal(riscvCandidates[0], "riscv32-esp-elf-gdb.exe");
  assert.ok(riscvCandidates.every((name) => !name.startsWith("xtensa")));

  const bin = join(tempDir(t, "dsh-esp32-debug-bin-"), "bin");
  touch(join(bin, "xtensa-esp-elf-gdb.exe"));
  touch(join(bin, "xtensa-esp32s3-elf-gdb.exe"));
  touch(join(bin, "riscv32-esp-elf-gdb.exe"));
  const env = { PATH: bin };
  const foundX = resolveEsp32GdbPath(env, xtensa);
  assert.equal(foundX.ok, true);
  assert.match(foundX.path, /xtensa-esp-elf-gdb\.exe$/u);
  const foundS3 = resolveEsp32GdbPath(env, xtensaS3);
  assert.equal(foundS3.ok, true, "前缀对应的专用 GDB 应优先");
  assert.match(foundS3.path, /xtensa-esp32s3-elf-gdb\.exe$/u);
  const foundR = resolveEsp32GdbPath(env, riscv);
  assert.equal(foundR.ok, true);
  assert.match(foundR.path, /riscv32-esp-elf-gdb\.exe$/u);

  const missing = resolveEsp32GdbPath({ PATH: join(bin, "empty") }, riscv);
  assert.equal(missing.ok, false);
  assert.match(missing.error, /riscv32-esp-elf-gdb\.exe/u);
  assert.equal(resolveEsp32GdbPath(env, riscv, join(bin, "no-such-gdb.exe")).ok, false);
});

test("PATH 未提供 GDB 时回退到 IDF_TOOLS_PATH/tools 下的 GDB 包布局", (t) => {
  const toolsRoot = tempDir(t, "dsh-esp32-debug-tools-");
  const gdb = join(toolsRoot, "tools", "xtensa-esp-elf-gdb", "17.1_test", "xtensa-esp-elf-gdb", "bin", "xtensa-esp-elf-gdb.exe");
  touch(gdb);
  const found = resolveEsp32GdbPath({ PATH: "", IDF_TOOLS_PATH: toolsRoot }, { target: "esp32", architecture: "xtensa", toolchainPrefix: "xtensa-esp32-elf-" });
  assert.equal(found.ok, true, found.ok ? "" : found.error);
  assert.equal(found.path, gdb);
});

// ---------------------------------------------------------------------------
// OpenOCD 配置与端口
// ---------------------------------------------------------------------------

test("OpenOCD 配置：显式多文件/args、工程 openocd.cfg 默认、缺失配置不猜板型", (t) => {
  const root = tempDir(t, "dsh-esp32-openocd-");
  const project = join(root, "proj");
  mkdirSync(project, { recursive: true });
  const scripts = join(root, "scripts");
  mkdirSync(join(scripts, "board"), { recursive: true });
  writeFileSync(join(scripts, "board", "esp32s3-builtin.cfg"), "# fixture\n");
  writeFileSync(join(scripts, "board", "esp32s3-ftdi.cfg"), "# fixture\n");
  writeFileSync(join(scripts, "board", "esp32-wrover-kit-3.3v.cfg"), "# fixture\n");
  const base = { openocdPath: "C:/tools/openocd.exe", projectDir: project, target: "esp32s3", gdbPort: 3333, scriptsDir: scripts };
  const missing = planEsp32OpenOcd(base);
  assert.equal(missing.ok, false);
  assert.equal(missing.configRequired, true);
  assert.ok(missing.suggestions.includes("board/esp32s3-builtin.cfg"));
  assert.ok(missing.suggestions.every((item) => !item.includes("wrover")));

  writeFileSync(join(project, "openocd.cfg"), "# project config\n");
  const local = planEsp32OpenOcd(base);
  assert.equal(local.ok, true);
  assert.equal(local.configSource, "project-openocd.cfg");
  assert.equal(local.configFiles.length, 1);
  assert.match(local.configFiles[0], /openocd\.cfg$/u);
  assert.ok(local.argv.includes(local.configFiles[0]));
  const gdbAt = local.argv.indexOf("gdb_port 3333");
  const tclAt = local.argv.indexOf("tcl_port disabled");
  assert.ok(gdbAt > local.argv.indexOf(local.configFiles[0]));
  assert.ok(tclAt > gdbAt);
  assert.ok(local.argv.includes("telnet_port disabled"));

  const explicit = planEsp32OpenOcd({
    ...base,
    gdbPort: 3334,
    tclPort: 6667,
    openocdConfig: ["board/esp32s3-builtin.cfg", "-c \"adapter speed 10000\""],
    openocdArgs: ["-c", "adapter usb location 1-2"],
  });
  assert.equal(explicit.ok, true, explicit.ok ? "" : explicit.error);
  assert.equal(explicit.configSource, "explicit");
  assert.deepEqual(explicit.argv.slice(0, 7), [
    "C:/tools/openocd.exe",
    "-f", "board/esp32s3-builtin.cfg",
    "-c", "adapter speed 10000",
    "-c", "adapter usb location 1-2",
  ]);
  assert.deepEqual(explicit.argv.slice(7), [
    "-c", "gdb_port 3334",
    "-c", "tcl_port 6667",
    "-c", "telnet_port disabled",
  ]);
  assert.deepEqual(splitOpenOcdArgString("-c 'adapter speed 10000' -f \"a b.cfg\""), ["-c", "adapter speed 10000", "-f", "a b.cfg"]);
  assert.equal(splitOpenOcdArgString("-c \"unterminated"), null);

  mkdirSync(join(root, "workspace-cfg"), { recursive: true });
  writeFileSync(join(root, "workspace-cfg", "jlink.cfg"), "# workspace fixture\n");
  const fromWorkspace = planEsp32OpenOcd({ ...base, openocdConfig: "workspace-cfg/jlink.cfg" });
  assert.equal(fromWorkspace.ok, true, "显式相对配置位于工程上一级工作区时应找到");
  assert.match(fromWorkspace.configFiles[0], /workspace-cfg\/jlink\.cfg$/u);
  assert.ok(fromWorkspace.argv.includes(fromWorkspace.configFiles[0]));
  writeFileSync(join(project, "local.cfg"), "# project fixture\n");
  writeFileSync(join(root, "local.cfg"), "# ancestor fixture\n");
  const localFirst = planEsp32OpenOcd({ ...base, openocdConfig: "local.cfg" });
  assert.equal(localFirst.ok, true);
  assert.match(localFirst.configFiles[0], /\/proj\/local\.cfg$/u, "工程目录内的同名配置优先于父目录");
});

test("OpenOCD 日志端口解析与 GDB 默认端口 3333 起顺延", async () => {
  const ports = parseOpenOcdLogPorts("Info : Listening on port 3334 for gdb connections\nInfo : Listening on port 6666 for tcl connections\nInfo : Listening on port 4444 for telnet connections\n");
  assert.deepEqual(ports, { gdb: 3334, tcl: 6666, telnet: 4444 });
  assert.deepEqual(parseOpenOcdLogPorts("nothing"), { gdb: 0, tcl: 0, telnet: 0 });
  assert.equal(await pickEsp32DebugPort(3333, async (port) => port !== 3333), 3334);
  assert.equal(await pickEsp32DebugPort(3333, async () => false, 3), null);
});

// ---------------------------------------------------------------------------
// MI / CLI 输出解析
// ---------------------------------------------------------------------------

test("MI 文本解析：控制台输出、^error 与 *stopped 停点结构化", () => {
  const text = [
    "~\"Breakpoint 1 at 0x400d1234: file main.c, line 42.\\n\"",
    "*stopped,reason=\"breakpoint-hit\",bkptno=\"1\",frame={func=\"app_main\",file=\"main.c\",line=\"42\",addr=\"0x400d1234\"}",
    "5^error,msg=\"Cannot access memory at address 0x0\"",
    "(gdb) 6^done,value=\"0x3ffb0000\"",
  ].join("\n");
  const parsed = parseMiTranscript(text);
  assert.match(parsed.output, /Breakpoint 1 at 0x400d1234/u);
  assert.deepEqual(parsed.errors, ["Cannot access memory at address 0x0"]);
  assert.equal(parsed.stopped.func, "app_main");
  assert.equal(parsed.stopped.file, "main.c");
  assert.equal(parsed.stopped.line, 42);
  assert.equal(parsed.stopped.addr, "0x400d1234");
  assert.equal(parsed.stopped.reason, "breakpoint-hit");
  assert.match(parsed.stopped.summary, /app_main.*main\.c:42.*0x400d1234/u);
  assert.ok(parsed.records.some((record) => record.class === "done" && record.data.value === "0x3ffb0000"));
});

test("CLI 文本解析：寄存器、x/ 内存行与错误行", () => {
  const parsed = parseGdbCliText([
    "(gdb) info registers",
    "pc             0x400d1234          0x400d1234 <app_main+4>",
    "a0             0x3ffb0000          1073414144",
    "0x3ffb0000 <g_var>:    0x12345678      0x00000000",
    "Cannot access memory at address 0x0",
  ].join("\n"));
  assert.deepEqual(parsed.registers, [
    { name: "pc", value: "0x400d1234" },
    { name: "a0", value: "0x3ffb0000" },
  ]);
  assert.deepEqual(parsed.memory, [{ address: "0x3ffb0000", bytes: ["0x12345678", "0x00000000"] }]);
  assert.deepEqual(parsed.errors, ["Cannot access memory at address 0x0"]);
  assert.ok(parsed.output.includes("info registers"));
});

// ---------------------------------------------------------------------------
// 命令白名单
// ---------------------------------------------------------------------------

test("CLI 白名单覆盖运行控制、断点/观察点、读寄存器/内存与受控写", () => {
  const valid = [
    "help", "halt", "resume", "reset", "reset halt", "reset run", "continue", "c", "next", "n", "step", "s",
    "stepi", "si", "nexti", "ni", "finish", "interrupt",
    "monitor halt", "monitor resume", "monitor reset halt", "monitor reset run",
    "break main", "b *0x400d1234", "tbreak app_main", "watch g_counter", "rwatch g_flag", "awatch g_buffer",
    "delete 1", "disable 2", "enable 2", "condition 1 g_counter == 3", "info breakpoints",
    "bt", "bt full", "info registers", "info all-registers", "info locals", "info args", "frame 1", "list",
    "x/4wx 0x3ffb0000", "x/16bx &g_buffer", "p/x $pc", "print *(unsigned int*)0x3ffb0000", "ptype struct foo",
    "set $pc = 0x400d0000", "set {unsigned int}0x3ffb0000 = 0x12345678",
    "set *(unsigned int*)0x3ffb0000 = 0x12345678", "set var count = 1 + 2",
  ];
  for (const command of valid) {
    const checked = validateEsp32DebugCommand(command, "cli");
    assert.equal(checked.ok, true, command + " 应被允许：" + (checked.ok ? "" : checked.error));
  }
  assert.deepEqual(validateEsp32DebugCommand("halt").value.command, "monitor halt");
  assert.equal(validateEsp32DebugCommand("continue").value.action, "run");
  assert.equal(validateEsp32DebugCommand("continue").value.miCommand, "-exec-continue");
  assert.equal(validateEsp32DebugCommand("reset run").value.command, "monitor reset run");
  assert.equal(validateEsp32DebugCommand("next").value.miCommand, "-exec-next");
});

test("白名单拒绝 shell/python/load/source、危险 monitor、非受控写入与注入", () => {
  const invalid = [
    "shell rm -rf /", "python print(1)", "load", "source a.cfg", "define foo", "eval 1",
    "monitor flash erase", "monitor esp32 efuse_burn", "monitor reset_run",
    "set {unsigned int}0x3ffb0000 = system(\"x\")",
    "set *(unsigned int*)0x3ffb0000 = foo(1)",
    "set *(unsigned int*)0x3ffb0000 = 1; shell id",
    "set *(unsigned int*)g_buffer = 1",
    "p x = 5", "x/4wx 0x0 = 1", "break main\nshell id", "a".repeat(513),
  ];
  for (const command of invalid) {
    const checked = validateEsp32DebugCommand(command, "cli");
    assert.equal(checked.ok, false, command.slice(0, 50) + " 应被拒绝");
    assert.match(checked.error, /命令被拒绝/u);
  }
  assert.equal(validateEsp32DebugCommand("-gdb-exit", "mi").ok, false);
  assert.equal(validateEsp32DebugCommand("-interpreter-exec console \"shell id\"", "mi").ok, false);
  assert.equal(validateEsp32DebugCommand("-target-detach", "mi").ok, false);
  assert.equal(validateEsp32DebugCommand("-data-write-memory-bytes 0x3ffb0000 zz", "mi").ok, false);
  assert.equal(validateEsp32DebugCommand("continue", "mi").ok, false);
  assert.equal(validateEsp32DebugCommand("-exec-continue\n-gdb-exit", "mi").ok, false);
  assert.equal(validateEsp32DebugCommand("-exec-continue", "mi").ok, true);
  assert.equal(validateEsp32DebugCommand("-data-write-memory-bytes 0x3ffb0000 01 02 ff 10", "mi").ok, true);
  assert.equal(validateEsp32DebugCommand("-data-list-register-values x", "mi").ok, true);
});

test("expression 只允许只读求值且限制长度与控制字符", () => {
  assert.deepEqual(validateEsp32DebugExpression("$pc"), { ok: true, expression: "$pc" });
  assert.equal(validateEsp32DebugExpression("*(unsigned int*)0x3ffb0000").ok, true);
  assert.equal(validateEsp32DebugExpression("x = 1").ok, false);
  assert.equal(validateEsp32DebugExpression("x = 1").error.includes("只读"), true);
  assert.equal(validateEsp32DebugExpression("a\nb").ok, false);
  assert.equal(validateEsp32DebugExpression("a".repeat(513)).ok, false);
  assert.equal(validateEsp32DebugExpression("").ok, false);
});

// ---------------------------------------------------------------------------
// 假进程 runner 与引擎生命周期
// ---------------------------------------------------------------------------

function createFakeRunner(options = {}) {
  const state = {
    spawns: [],
    openocd: null,
    gdb: null,
    gdbPauseStops: false,
    gdbSilentOn: options.gdbSilentOn ?? null,
    failHandshake: options.failHandshake === true,
    openocdFail: options.openocdFail === true,
  };

  function makeHandle(callbacks, pid, onKill) {
    let exited = false;
    let resolveExit = () => undefined;
    const exitPromise = new Promise((done) => { resolveExit = done; });
    const handle = {
      pid,
      killed: false,
      waitForExit: () => exitPromise,
      writeStdin: () => false,
      kill: () => {
        if (exited) return;
        exited = true;
        handle.killed = true;
        callbacks.onExit(null, "SIGTERM");
        resolveExit();
        onKill?.();
      },
      _exit(code, signal, error) {
        if (exited) return;
        exited = true;
        callbacks.onExit(code, signal, error);
        resolveExit();
      },
      _isExited: () => exited,
    };
    return handle;
  }

  const runner = {
    spawn(spec, callbacks) {
      if (spec.argv[1] === "--interpreter=mi2") {
        const handle = makeHandle(callbacks, 2202);
        const gdb = { handle, written: [] };
        state.gdb = gdb;
        state.spawns.push({ kind: "gdb", spec });
        const emit = (text) => {
          if (!handle._isExited()) callbacks.onStdout(text);
        };
        handle.writeStdin = (line) => {
          gdb.written.push(line);
          const match = /^(\d+)(-.*)\n$/su.exec(line);
          if (match === null || handle._isExited()) return true;
          const token = match[1];
          const raw = match[2];
          queueMicrotask(() => {
            if (handle._isExited()) return;
            if (state.gdbSilentOn !== null && raw.startsWith(state.gdbSilentOn)) return;
            let cmd = raw;
            let expression = "";
            if (raw.startsWith("-interpreter-exec console ")) {
              const quoted = raw.slice("-interpreter-exec console ".length);
              try { cmd = JSON.parse(quoted); } catch { cmd = quoted; }
            } else if (raw.startsWith("-data-evaluate-expression ")) {
              try { expression = JSON.parse(raw.slice("-data-evaluate-expression ".length)); } catch { expression = raw; }
            }
            if (raw.startsWith("-data-evaluate-expression ")) {
              if (expression === "$pc") {
                emit(token + '^done,value="0x400d1234"\n');
              } else {
                emit('~"$1 = 0x12345678\\n"\n' + token + '^done,value="0x12345678"\n');
              }
            } else if (raw.startsWith("-target-select extended-remote ")) {
              if (state.failHandshake) callbacks.onStderr("Remote connection closed\n");
              emit(token + (state.failHandshake ? '^error,msg="Remote connection closed"' : "^connected") + "\n");
            } else if (raw === "-exec-continue" || raw.startsWith("-exec-next") || raw.startsWith("-exec-step")) {
              emit(token + "^running\n");
              if (!state.gdbPauseStops) {
                queueMicrotask(() => emit('*stopped,reason="breakpoint-hit",bkptno="1",frame={func="app_main",file="main.c",line="42",addr="0x400d1234"}\n'));
              }
            } else if (raw === "-exec-interrupt") {
              emit(token + '^done\n*stopped,reason="signal-received",frame={func="loop_task",file="main.c",line="99",addr="0x400d4444"}\n');
            } else if (cmd === "break app_main") {
              emit('~"Breakpoint 1 at 0x400d1234: file main.c, line 42.\\n"\n' + token + "^done\n");
            } else if (cmd === "info registers pc") {
              emit('~"pc             0x400d4000          0x400d4000 <app_main+12>\\n"\n' + token + "^done\n");
            } else if (cmd === "bt full") {
              emit('~"#0  app_main () at main.c:42\\n#1  0x400d9999 in call_start_cpu0 ()\\n"\n' + token + "^done\n");
            } else if (raw.startsWith("-stack-list-frames")) {
              emit(token + '^done,stack=[frame={level="0",func="app_main",file="main.c",line="42"}]' + "\n");
            } else if (raw.startsWith("-data-list-register-values")) {
              emit(token + '^done,register-values=[{number="0",value="0x400d1234"}]' + "\n");
            } else {
              emit(token + "^done\n");
            }
          });
          return true;
        };
        return handle;
      }
      // OpenOCD
      const handle = makeHandle(callbacks, 1101);
      state.openocd = handle;
      state.spawns.push({ kind: "openocd", spec });
      queueMicrotask(() => {
        if (handle._isExited()) return;
        if (state.openocdFail) {
          callbacks.onStderr("Error: unable to find a matching configuration\n");
          handle._exit(1, null);
          return;
        }
        let gdbPort = 3333;
        for (let i = 0; i < spec.argv.length; i += 1) {
          const match = /^gdb_port (\d+)$/u.exec(spec.argv[i]);
          if (match !== null) gdbPort = Number(match[1]);
        }
        callbacks.onStderr("Info : Listening on port " + gdbPort + " for gdb connections\n");
      });
      return handle;
    },
  };
  return { runner, state };
}

function fakeResolved(projectDir, overrides = {}) {
  return {
    projectDir,
    target: "esp32s3",
    targetSource: "explicit",
    architecture: "xtensa",
    idfVersion: "v5.5.7",
    idfRoot: "D:/fake-idf",
    gdbPath: "D:/fake-tools/xtensa-esp32s3-elf-gdb.exe",
    openocdPath: "D:/fake-tools/openocd.exe",
    env: { PATH: "D:/fake-tools" },
    scriptsDir: null,
    elfPath: null,
    attach: false,
    openocdConfig: "board/esp32s3-builtin.cfg",
    openocdArgs: [],
    notes: [],
    ...overrides,
  };
}

test("启动会话、端口顺延、GDB MI 命令、停点与清理（假 OpenOCD/GDB）", async (t) => {
  const project = tempDir(t, "dsh-esp32-debug-engine-");
  const { runner, state } = createFakeRunner();
  let clock = 1_000;
  const engine = new Esp32DebugEngine({ runner, now: () => clock, isPortFree: async (port) => port !== 3333, sweepIntervalMs: 60_000 });
  t.after(async () => { await engine.disposeAll("测试清理"); });
  const started = await engine.start(fakeResolved(project), { idleTtlMs: 1_000, hardTtlMs: 5_000, owner: "agent-test" });
  assert.equal(started.ok, true, started.errors.join(" | "));
  assert.equal(started.active, true);
  assert.equal(started.gdbPort, 3334);
  assert.equal(started.tclPort, 0);
  assert.equal(started.openocdActive, true);
  assert.equal(started.openocdPid, 1101);
  assert.equal(started.gdbPid, 2202);
  assert.equal(started.owner, "agent-test");
  assert.equal(state.spawns.length, 2);
  const openocdSpawn = state.spawns.find((item) => item.kind === "openocd");
  assert.ok(openocdSpawn.spec.argv.includes("-f"));
  assert.ok(openocdSpawn.spec.argv.includes("board/esp32s3-builtin.cfg"));
  assert.ok(openocdSpawn.spec.argv.includes("gdb_port 3334"));
  assert.ok(openocdSpawn.spec.argv.includes("tcl_port disabled"));
  assert.ok(state.gdb.written.some((line) => line.includes("-target-select extended-remote 127.0.0.1:3334")));
  const remoteTimeoutAt = state.gdb.written.findIndex((line) => line.includes("-gdb-set remotetimeout 10"));
  const targetAt = state.gdb.written.findIndex((line) => line.includes("-target-select extended-remote 127.0.0.1:3334"));
  assert.ok(remoteTimeoutAt >= 0 && remoteTimeoutAt < targetAt, "ESP32 的 GDB 远程超时要先放宽到 10 s，再连 OpenOCD，否则首次握手会串包");

  const value = await engine.eval({ expression: "$pc" });
  assert.equal(value.ok, true, value.errors.join(" | "));
  assert.match(value.output, /0x400d1234/u);
  assert.equal(value.state, "stopped");
  assert.equal(value.results[0].mode, "expression");
  assert.equal(value.stopped, null, "没有收到停止事件前，不应伪造 stopped");

  const before = state.gdb.written.length;
  const rejected = await engine.eval({ commands: ["shell id"] });
  assert.equal(rejected.ok, false);
  assert.match(rejected.errors[0], /命令被拒绝/u);
  assert.equal(state.gdb.written.length, before, "被拒绝的命令不应发送给 GDB");
  assert.equal(engine.status().active, true, "命令拒绝不应杀掉正常会话");

  const breakContinue = await engine.eval({ commands: ["break app_main", "continue"], stopWaitMs: 400 });
  assert.equal(breakContinue.ok, true, breakContinue.errors.join(" | "));
  assert.equal(breakContinue.stopped.func, "app_main");
  assert.equal(breakContinue.stopped.file, "main.c");
  assert.equal(breakContinue.stopped.line, 42);
  assert.equal(breakContinue.stopped.addr, "0x400d1234");
  assert.equal(breakContinue.results.length, 2);
  assert.match(breakContinue.output, /Breakpoint 1/u);
  assert.match(breakContinue.output, /已停下/u);
  const breakAt = state.gdb.written.findIndex((line) => line.includes('console "break app_main"'));
  const continueAt = state.gdb.written.findIndex((line) => line.includes("-exec-continue"));
  assert.ok(breakAt >= 0 && continueAt > breakAt);

  const write = await engine.eval({ commands: ["set *(unsigned int*)0x3ffb0000 = 0x12345678"] });
  assert.equal(write.ok, true, write.errors.join(" | "));
  assert.ok(state.gdb.written.some((line) => line.includes('console "set *(unsigned int*)0x3ffb0000 = 0x12345678"')));

  const mi = await engine.eval({ mode: "mi", commands: ["-stack-list-frames", "-data-list-register-values x"] });
  assert.equal(mi.ok, true, mi.errors.join(" | "));
  assert.ok(mi.results[0].data.stack !== undefined);
  assert.ok(mi.results[1].data["register-values"] !== undefined);

  // continue 在 stopWaitMs 内未停下：返回 running，不算失败；下条读取自动 interrupt。
  state.gdbPauseStops = true;
  const running = await engine.eval({ commands: ["continue"], stopWaitMs: 30 });
  assert.equal(running.ok, true, running.errors.join(" | "));
  assert.equal(running.state, "running");
  assert.equal(running.stopped, null);
  assert.match(running.output, /目标已继续运行/u);
  state.gdbPauseStops = false;
  const registers = await engine.eval({ commands: ["info registers pc"] });
  assert.equal(registers.ok, true, registers.errors.join(" | "));
  assert.equal(registers.state, "stopped");
  assert.match(registers.output, /自动 interrupt/u);
  assert.match(registers.output, /pc\s+0x400d4000/u);
  assert.equal(registers.stopped.func, "loop_task");
  assert.equal(registers.stopped.line, 99);
  assert.ok(state.gdb.written.some((line) => line.includes("-exec-interrupt")));

  const stop = await engine.stop("测试显式关闭");
  assert.equal(stop.ok, true);
  assert.equal(stop.stopped, true);
  assert.equal(state.gdb.handle.killed, true);
  assert.equal(state.openocd.killed, true);
  assert.equal(engine.status().active, false);
  const again = await engine.stop("再次关闭");
  assert.equal(again.ok, true);
  assert.equal(again.stopped, false);
});

test("缺少 OpenOCD 配置时不启动任何进程；OpenOCD 提前退出保留 stderr 诊断", async (t) => {
  const project = tempDir(t, "dsh-esp32-debug-noconfig-");
  const { runner, state } = createFakeRunner();
  const engine = new Esp32DebugEngine({ runner, isPortFree: async () => true });
  t.after(async () => { await engine.disposeAll("测试清理"); });
  const noConfig = fakeResolved(project, { openocdConfig: undefined });
  const failed = await engine.start(noConfig);
  assert.equal(failed.ok, false);
  assert.equal(failed.active, false);
  assert.match(failed.message, /需要提供 OpenOCD 配置/u);
  assert.ok(failed.errors.some((line) => line.includes("缺少 OpenOCD 配置")));
  assert.equal(state.spawns.length, 0, "配置缺失时不应启动 OpenOCD 或 GDB");

  const { runner: runner2, state: state2 } = createFakeRunner({ openocdFail: true });
  const engine2 = new Esp32DebugEngine({ runner: runner2, isPortFree: async () => true, startTimeoutMs: 500 });
  t.after(async () => { await engine2.disposeAll("测试清理"); });
  const crashed = await engine2.start(fakeResolved(project));
  assert.equal(crashed.ok, false);
  assert.equal(crashed.active, false);
  assert.ok(crashed.errors.some((line) => line.includes("unable to find a matching configuration")), crashed.errors.join(" | "));
  assert.ok(crashed.openocdStderrTail.some((line) => line.includes("unable to find a matching configuration")));
  assert.equal(state2.spawns.length, 1);
  assert.equal(state2.spawns[0].kind, "openocd");
  assert.equal(engine2.status().active, false);
});

test("会话租约：空闲到期与总时长上限都会清理进程，eval 只续空闲租约", async (t) => {
  const project = tempDir(t, "dsh-esp32-debug-lease-");
  const { runner, state } = createFakeRunner();
  let clock = 10_000;
  const engine = new Esp32DebugEngine({ runner, now: () => clock, isPortFree: async () => true, sweepIntervalMs: 60_000 });
  t.after(async () => { await engine.disposeAll("测试清理"); });
  const started = await engine.start(fakeResolved(project), { idleTtlMs: 1_000, hardTtlMs: 5_000 });
  assert.equal(started.ok, true, started.errors.join(" | "));
  assert.ok(started.remainingMs <= 1_000 && started.remainingMs > 0);
  clock += 500;
  const touched = await engine.eval({ expression: "$pc" });
  assert.equal(touched.ok, true);
  assert.ok(touched.remainingMs > 500, "eval 应续空闲租约");
  clock += 1_001;
  assert.equal(await engine.sweepExpired(), true);
  assert.equal(state.gdb.handle.killed, true);
  assert.equal(state.openocd.killed, true);
  assert.equal(engine.status().active, false);
  const expiredEval = await engine.eval({ expression: "$pc" });
  assert.equal(expiredEval.ok, false);
  assert.match(expiredEval.errors[0], /没有 ESP32 调试会话/u);

  // 总时长上限：空闲租约很长、eval 持续续期，也不能越过 hardTtlMs。
  const { runner: runner2, state: state2 } = createFakeRunner();
  let clock2 = 20_000;
  const engine2 = new Esp32DebugEngine({ runner: runner2, now: () => clock2, isPortFree: async () => true, sweepIntervalMs: 60_000 });
  t.after(async () => { await engine2.disposeAll("测试清理"); });
  const second = await engine2.start(fakeResolved(project), { idleTtlMs: 4_000, hardTtlMs: 2_500 });
  assert.equal(second.ok, true);
  clock2 += 2_000;
  const alive = await engine2.eval({ expression: "$pc" });
  assert.equal(alive.ok, true, "距离总上限还有 500 ms，eval 仍可执行");
  clock2 += 600;
  const sweep = await engine2.sweepExpired();
  assert.equal(sweep, true);
  assert.equal(state2.gdb.handle.killed, true);
  assert.equal(state2.openocd.killed, true);
});

test("eval 超时会终止会话与两个进程；远程附加模式只启动 GDB", async (t) => {
  const project = tempDir(t, "dsh-esp32-debug-timeout-");
  const { runner, state } = createFakeRunner({ gdbSilentOn: "-data-evaluate-expression" });
  const engine = new Esp32DebugEngine({ runner, isPortFree: async () => true, sweepIntervalMs: 60_000 });
  t.after(async () => { await engine.disposeAll("测试清理"); });
  const started = await engine.start(fakeResolved(project));
  assert.equal(started.ok, true, started.errors.join(" | "));
  const timedOut = await engine.eval({ expression: "$pc", timeoutMs: 100 });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.errors.join("\n"), /超时/u);
  assert.equal(engine.status().active, false);
  assert.equal(state.gdb.handle.killed, true);
  assert.equal(state.openocd.killed, true);

  const { runner: runner2, state: state2 } = createFakeRunner();
  const engine2 = new Esp32DebugEngine({ runner: runner2, isPortFree: async () => true, sweepIntervalMs: 60_000 });
  t.after(async () => { await engine2.disposeAll("测试清理"); });
  const attached = await engine2.start(fakeResolved(project, { attach: true, openocdPath: "", openocdConfig: undefined }), { port: 4567 });
  assert.equal(attached.ok, true, attached.errors.join(" | "));
  assert.equal(attached.remoteAttach, true);
  assert.equal(attached.openocdActive, false);
  assert.equal(attached.gdbPort, 4567);
  assert.equal(state2.spawns.length, 1);
  assert.equal(state2.spawns[0].kind, "gdb");
  assert.ok(state2.gdb.written.some((line) => line.includes("-target-select extended-remote 127.0.0.1:4567")));
  const stopped = await engine2.stop("测试");
  assert.equal(stopped.ok, true);
  assert.equal(state2.gdb.handle.killed, true);

  // 调用方取消：即使 GDB 对命令完全沉默，AbortSignal 也要立刻关闭会话并清理进程。
  const { runner: runner3, state: state3 } = createFakeRunner({ gdbSilentOn: "-data-evaluate-expression" });
  const engine3 = new Esp32DebugEngine({ runner: runner3, isPortFree: async () => true, sweepIntervalMs: 60_000 });
  t.after(async () => { await engine3.disposeAll("测试清理"); });
  const started3 = await engine3.start(fakeResolved(project));
  assert.equal(started3.ok, true);
  const controller = new AbortController();
  const pendingEval = engine3.eval({ expression: "$pc", timeoutMs: 5_000 }, controller.signal);
  setTimeout(() => controller.abort(), 30);
  const cancelled = await pendingEval;
  assert.equal(cancelled.ok, false);
  assert.match(cancelled.errors.join("\n"), /调用已取消/u);
  assert.equal(engine3.status().active, false);
  assert.equal(state3.gdb.handle.killed, true);
  assert.equal(state3.openocd.killed, true);
});

test("工具定义：三件套名称、schema 子集关键字与无会话时的帮助/状态", async (t) => {
  const toolNames = [ESP32_DEBUG_SESSION_TOOL, ESP32_DEBUG_EVAL_TOOL, ESP32_DEBUG_STOP_TOOL];
  assert.deepEqual(toolNames, ["esp32_debug_session", "esp32_debug_eval", "esp32_debug_stop"]);
  const tools = new Map();
  const subprocess = {
    spawn() { throw new Error("离线契约测试不应启动子进程"); },
    async resolveExecutable() { throw new Error("离线契约测试不应解析可执行文件"); },
  };
  const ctx = {
    tools: { register: (definition) => { tools.set(definition.name, definition); return () => undefined; } },
    subprocess,
    get() { return undefined; },
  };
  const definitions = esp32DebugToolDefinitions(ctx);
  assert.deepEqual(definitions.map((tool) => tool.name), toolNames);
  const allowedKeywords = new Set([
    "type", "oneOf", "properties", "required", "additionalProperties", "items", "enum", "const",
    "description", "title", "default", "examples",
  ]);
  const walk = (node, path) => {
    assert.equal(typeof node, "object", path + " 必须是对象 schema");
    assert.equal(node === true || node === false, false, path + " 不能是 boolean schema");
    for (const key of Object.keys(node)) assert.ok(allowedKeywords.has(key), path + " 含宿主不支持的关键字 " + key);
    if (node.type === "object") {
      if (node.properties === undefined) {
        assert.equal(node.additionalProperties, true, path + " object 仅允许省略 properties 且 additionalProperties:true");
      } else {
        assert.ok(node.properties !== null && typeof node.properties === "object", path + " object 缺 properties");
        for (const [name, child] of Object.entries(node.properties)) walk(child, path + ".properties." + name);
        for (const name of node.required ?? []) assert.ok(Object.hasOwn(node.properties, name), path + ".required 引用了未声明字段 " + name);
      }
    }
    if (Array.isArray(node.oneOf)) {
      assert.ok(node.oneOf.length >= 2, path + ".oneOf 至少两支");
      node.oneOf.forEach((child, index) => walk(child, path + ".oneOf[" + String(index) + "]"));
      for (const key of ["type", "properties", "required", "additionalProperties", "items", "enum", "const"]) {
        assert.equal(node[key], undefined, path + ".oneOf 不能与 " + key + " 并列");
      }
    }
    if (node.type !== undefined) assert.equal(typeof node.type, "string");
    if (node.items !== undefined) walk(node.items, path + ".items");
  };
  for (const tool of definitions) {
    assert.equal(tool.parameters.type, "object");
    assert.equal(tool.parameters.additionalProperties, false);
    walk(tool.parameters, tool.name + ".parameters");
    walk(tool.output.schema, tool.name + ".output.schema");
    assert.equal(typeof tool.timeoutMs, "number");
    assert.equal(typeof tool.isConcurrencySafe, "function");
    assert.equal(tool.isConcurrencySafe(), false);
  }
  await disposeToolSessions("契约测试前清理");
  await disposeEsp32DebugSessions("契约测试前清理");
  t.after(async () => { await disposeToolSessions("契约测试后清理"); });
  const sessionTool = definitions.find((tool) => tool.name === "esp32_debug_session");
  const evalTool = definitions.find((tool) => tool.name === "esp32_debug_eval");
  const stopTool = definitions.find((tool) => tool.name === "esp32_debug_stop");
  const status = await sessionTool.execute({}, { signal: new AbortController().signal });
  assert.equal(status.report.active, false);
  assert.match(status.message, /没有 ESP32 调试会话/u);
  const noSessionEval = await evalTool.execute({ expression: "$pc" }, { signal: new AbortController().signal });
  assert.equal(noSessionEval.report.ok, false);
  assert.match(noSessionEval.message, /没有 ESP32 调试会话/u);
  const help = await evalTool.execute({}, { signal: new AbortController().signal });
  assert.equal(help.report.ok, false);
  assert.match(help.report.output, /ESP32 调试 eval 命令/u);
  assert.match(help.report.output, /set \*\(unsigned int\*\)/u);
  const stopped = await stopTool.execute({}, { signal: new AbortController().signal });
  assert.equal(stopped.report.ok, true);
  assert.equal(stopped.report.stopped, false);
  assert.equal(tools.size, 0, "定义函数本身不注册工具");
  // 确保没有残留状态影响其它单测。
  await disposeToolSessions("测试结束");
});
