/**
 * ESP32 实时观测与崩溃分析引擎（零新依赖，离线优先）。
 *
 * 这里只做四件事：
 *   1. 解析真实 ESP32/Xtensa/RISC-V panic、寄存器转储与 Backtrace 日志（纯函数）；
 *   2. 用官方工具链的 addr2line / gdb 对已构建 ELF 做离线符号化；
 *   3. 串口日志分类、过滤与增量游标（串口会话本身由 tools 层用 engine/serial.ts 管理）；
 *   4. 短生命周期的 GDB/MI 变量/寄存器采样，以及 OpenOCD telnet `esp apptrace` 采集。
 *
 * 拿不到 ELF、工具链、端口或目标数据时一律报告原因与未解析状态，不猜符号、不伪造采集成功。
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { dirname, resolve } from "node:path";
import type { SubprocessService } from "../../types.js";
import { escapeMi, parseMiLine } from "../gdb-mi.js";
import type { MiChild, MiRecord, MiSpawner } from "../gdb-mi.js";
import type { SerialRecord } from "../serial.js";
import { runCapture } from "../subprocess-runner.js";
import { exportEspIdfEnvironment, findEspIdf, findExecutableInPath, isFound } from "./environment.js";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

// ─────────────────────────────────────────────────────────────────────────────
// 通用命令执行抽象（工具层注入宿主 subprocess；单测注入假 runner）
// ─────────────────────────────────────────────────────────────────────────────

export interface EspObsCommand {
  argv: string[];
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
}

export interface EspObsCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted?: boolean;
  spawnError: string | null;
}

export type EspObsRunner = (command: EspObsCommand) => Promise<EspObsCommandResult>;

/** 用宿主的 subprocess 服务构造 runner：超时、取消、进程树回收都交给宿主。 */
export function espObsRunnerFromSubprocess(subprocess: SubprocessService, env?: Record<string, string | undefined>): EspObsRunner {
  return async (command) => {
    const outcome = await runCapture(subprocess, {
      argv: command.argv,
      cwd: command.cwd,
      env: command.env ?? env,
      timeoutMs: command.timeoutMs ?? 30_000,
      signal: command.signal,
      maxBytes: 2 * 1024 * 1024,
    });
    return { exitCode: outcome.exitCode, stdout: outcome.stdout, stderr: outcome.stderr, timedOut: outcome.timedOut, aborted: outcome.aborted, spawnError: outcome.spawnError };
  };
}

/** 定位 ESP-IDF 并导出其工具链环境（只读；给 addr2line / gdb 默认路径用）。 */
export async function resolveEspIdfToolEnv(
  subprocess: SubprocessService,
  options: { idfPath?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<{ ok: true; env: Record<string, string>; root: string } | { ok: false; error: string }> {
  const found = findEspIdf(options.idfPath);
  if (!isFound(found)) return { ok: false, error: found.error };
  const environment = await exportEspIdfEnvironment(subprocess, found, { signal: options.signal, timeoutMs: options.timeoutMs ?? 60_000 });
  if (!environment.ok) return { ok: false, error: environment.error };
  return { ok: true, env: environment.env, root: found.root };
}

const ADDR2LINE_XTENSA = ["xtensa-esp32-elf-addr2line.exe", "xtensa-esp32s3-elf-addr2line.exe", "xtensa-esp32s2-elf-addr2line.exe", "xtensa-esp-elf-addr2line.exe"];
const ADDR2LINE_RISCV = ["riscv32-esp-elf-addr2line.exe"];

/** 从 IDF 导出的 PATH 里找 addr2line；架构未知时两族都找。找不到返回 null。 */
export function findEspAddr2line(env: Record<string, string>, arch: EspCrashArchitecture): string | null {
  const names = arch === "riscv" ? ADDR2LINE_RISCV : arch === "xtensa" ? ADDR2LINE_XTENSA : [...ADDR2LINE_XTENSA, ...ADDR2LINE_RISCV];
  return findExecutableInPath(env, names);
}

/** 从 IDF 导出的 PATH 里找 GDB；按 target / arch 排序候选，不跨族乱选。 */
export function findEspGdb(env: Record<string, string>, arch: string | null | undefined, target?: string | null): string | null {
  const t = (target ?? "").toLowerCase();
  const xtensaBase = ["xtensa-esp-elf-gdb.exe", "xtensa-esp32-elf-gdb.exe", "xtensa-esp32s3-elf-gdb.exe", "xtensa-esp32s2-elf-gdb.exe"];
  const xtensa = t === "esp32s3" ? ["xtensa-esp32s3-elf-gdb.exe", ...xtensaBase] : t === "esp32s2" ? ["xtensa-esp32s2-elf-gdb.exe", ...xtensaBase] : ["xtensa-esp32-elf-gdb.exe", ...xtensaBase];
  const riscv = ["riscv32-esp-elf-gdb.exe"];
  const a = (arch ?? "").toLowerCase();
  const riscvTarget = t !== "" && ["esp32c2", "esp32c3", "esp32c5", "esp32c6", "esp32c61", "esp32h2", "esp32p4"].some((name) => t.startsWith(name));
  const names = a.includes("riscv") ? riscv : a.includes("xtensa") ? xtensa : riscvTarget ? riscv : [...xtensa, ...riscv];
  return findExecutableInPath(env, names);
}

// ─────────────────────────────────────────────────────────────────────────────
// 一、ESP32 panic / 寄存器 / Backtrace 日志解析
// ─────────────────────────────────────────────────────────────────────────────

export type EspCrashArchitecture = "xtensa" | "riscv" | "unknown";

export interface EspCrashSymbolLevel {
  function: string | null;
  file: string | null;
  line: number | null;
}

export interface EspBacktraceEntry {
  address: string;
  sp: string | null;
  raw: string;
  outOfRange: boolean;
}

export interface EspCrashFrame extends EspBacktraceEntry {
  index: number;
  resolved: boolean;
  levels: EspCrashSymbolLevel[];
  function: string | null;
  file: string | null;
  line: number | null;
  inlined: boolean;
  resolver: "addr2line" | "gdb" | null;
  error: string | null;
}

export interface EspCrashResetInfo {
  code: string;
  reason: string | null;
  raw: string;
}

export interface EspCrashDecoded {
  architecture: EspCrashArchitecture;
  /** 是否识别到 panic 头（Guru Meditation / abort() / assert failed / 任务看门狗等）。 */
  panicDetected: boolean;
  /** 是否找到任何可用的崩溃证据（panic 头、回栈或寄存器转储至少一项）。 */
  evidenceFound: boolean;
  reasons: string[];
  exceptions: string[];
  core: number | null;
  task: string | null;
  tasks: Array<{ core: number | null; name: string }>;
  registers: Record<string, string>;
  registerDumps: Array<{ core: number | null; registers: Record<string, string> }>;
  pc: string | null;
  excvaddr: string | null;
  mepc: string | null;
  mtval: string | null;
  mcause: string | null;
  ps: string | null;
  backtrace: EspBacktraceEntry[];
  hasBacktrace: boolean;
  corruptedBacktrace: boolean;
  bootReset: EspCrashResetInfo[];
  bootMode: EspCrashResetInfo[];
  brownout: boolean;
  elfSha256: string | null;
  warnings: string[];
  notes: string[];
}

export function stripEspAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;?]*[A-Za-z]/gu, "").replace(/\r/gu, "");
}

interface IdfLinePrefix {
  level: "error" | "warn" | "info" | "debug" | null;
  timestampMs: number | null;
  tag: string | null;
  body: string;
}

const IDF_LINE_RE = /^([EWIDV])\s*\(\s*(\d+)\s*\)\s+([^:]+?)\s*:\s?(.*)$/u;
const IDF_LEVEL: Record<string, "error" | "warn" | "info" | "debug"> = { E: "error", W: "warn", I: "info", D: "debug", V: "debug" };

/** 拆出 `I (1234) tag: body` 前缀；不是 IDF 日志格式时 body 为原行、其余为 null。 */
export function splitIdfLogLine(line: string): IdfLinePrefix {
  const trimmed = line.trim();
  const match = IDF_LINE_RE.exec(trimmed);
  if (match !== null && match[1] !== undefined && match[2] !== undefined && match[3] !== undefined && match[4] !== undefined) {
    return { level: IDF_LEVEL[match[1]] ?? null, timestampMs: Number.parseInt(match[2], 10), tag: match[3].trim(), body: match[4] };
  }
  return { level: null, timestampMs: null, tag: null, body: trimmed };
}

/** 把日志里出现的 32 位地址规范成 `0x` + 至少 8 位小写十六进制；不做 Thumb 位清理（ESP32 无此规则）。 */
export function canonicalEspAddress(rawHex: string): { canonical: string; outOfRange: boolean } {
  const clean = rawHex.trim().replace(/^0x/iu, "");
  let value: bigint;
  try {
    value = BigInt("0x" + (clean === "" ? "0" : clean));
  } catch {
    return { canonical: "0x00000000", outOfRange: true };
  }
  return { canonical: "0x" + value.toString(16).padStart(8, "0"), outOfRange: value > 0xffffffffn };
}

const REGISTER_ALT = "MEPC|MSTATUS|MTVEC|MCAUSE|MTVAL|MHARTID|EXCCAUSE|EXCVADDR|LCOUNT|LEND|LBEG|SAR|S0\\/FP|S1[01]|S[0-9]|T[0-6]|A1[0-5]|A[0-9]|PC|PS|RA|SP|GP|TP";
const REGISTER_PAIR_RE = new RegExp("(?:^|[\\s,;])(" + REGISTER_ALT + ")\\s*:\\s*(0x[0-9a-fA-F]+)", "gu");
const REGISTER_DUMP_RE = /^Core\s+(\d+)\s+register dump:\s*$/iu;
const RISCV_REGISTER_KEYS = ["MEPC", "MCAUSE", "MTVAL", "MSTATUS", "MTVEC", "MHARTID"];
const XTENSA_REGISTER_KEYS = ["PC", "PS", "EXCVADDR", "EXCCAUSE", "SAR", "A0", "A1", "LCOUNT"];

function normalizeRegisterName(name: string): string {
  return name === "S0/FP" ? "S0" : name;
}

function architectureFromRegisters(registers: Record<string, string>): EspCrashArchitecture {
  if (RISCV_REGISTER_KEYS.some((key) => key in registers)) return "riscv";
  if (XTENSA_REGISTER_KEYS.some((key) => key in registers)) return "xtensa";
  return "unknown";
}

const GURU_RE = /^Guru Meditation Error:\s*Core\s+(\d+)\s+panic'ed\s*\(([^)]+)\)\.?\s*(.*)$/iu;
const GURU_OLD_RE = /^Guru Meditation Error of type\s+([A-Za-z0-9_]+)\s+occurred on core\s+(\d+)/iu;
const ABORT_RE = /^abort\(\) was called at PC\s+(0x[0-9a-fA-F]+)(?:\s+on core\s+(\d+))?/iu;
const ASSERT_RE = /^assert failed:\s*(.*)$/iu;
const CANARY_RE = /Stack canary watchpoint triggered(?:\s*\(([^)]*)\))?/iu;
const STACK_OVERFLOW_RE = /A stack overflow in task\s+(\S+)\s+has been detected/iu;

/** 解析一行 `Backtrace: ...`；返回地址列表（每项含规范地址与 SP），不是回栈行返回 null。 */
export function parseEspBacktraceLine(body: string): { entries: EspBacktraceEntry[]; corrupted: boolean; raw: string } | null {
  const match = /^Backtrace:\s*(.*)$/iu.exec(body.trim());
  if (match === null) return null;
  const rest = match[1] ?? "";
  const corrupted = /\|<-|\bCORRUPTED\b/iu.test(rest);
  const entries: EspBacktraceEntry[] = [];
  for (const addrMatch of rest.matchAll(/0x([0-9a-fA-F]{1,16})(?::0x([0-9a-fA-F]{1,16}))?/gu)) {
    const pc = addrMatch[1] ?? "";
    const sp = addrMatch[2] ?? null;
    const { canonical, outOfRange } = canonicalEspAddress(pc);
    const spCanonical = sp === null ? null : canonicalEspAddress(sp).canonical;
    entries.push({ address: canonical, sp: spCanonical, raw: addrMatch[0], outOfRange });
  }
  return { entries, corrupted, raw: body.trim() };
}

/** 纯函数：从原始文本解码 ESP32 崩溃证据。识别不出 panic/回栈/寄存器时 evidenceFound=false。 */
export function decodeEspCrash(textInput: string): EspCrashDecoded {
  const text = stripEspAnsi(textInput);
  const lines = text.split("\n");
  const reasons: string[] = [];
  const exceptions: string[] = [];
  const notes: string[] = [];
  const warnings: string[] = [];
  const tasks: Array<{ core: number | null; name: string }> = [];
  const registerDumps: Array<{ core: number | null; registers: Record<string, string> }> = [];
  const backtrace: EspBacktraceEntry[] = [];
  const bootReset: EspCrashResetInfo[] = [];
  const bootMode: EspCrashResetInfo[] = [];
  let currentDump: { core: number | null; registers: Record<string, string> } | null = null;
  let core: number | null = null;
  let task: string | null = null;
  let hasBacktrace = false;
  let corruptedBacktrace = false;
  let brownout = false;
  let elfSha256: string | null = null;
  let watchdogTasks = false;
  let abortPc: string | null = null;

  for (const rawLine of lines) {
    if (rawLine.trim() === "") continue;
    const prefixed = splitIdfLogLine(rawLine);
    const body = prefixed.body.trim();
    if (/^W\s*\(\s*\d+\s*\)\s+/u.test(rawLine.trim()) && warnings.length < 20) warnings.push(rawLine.trim());
    if (prefixed.level === "warn" && !/^W\s*\(\s*\d+\s*\)\s+/u.test(rawLine.trim()) && warnings.length < 20) warnings.push(rawLine.trim());

    // 寄存器转储分段：`Core N register dump:` 开启新的一段。
    const dumpHeader = REGISTER_DUMP_RE.exec(body);
    if (dumpHeader !== null) {
      if (currentDump !== null && Object.keys(currentDump.registers).length > 0) registerDumps.push(currentDump);
      currentDump = { core: Number.parseInt(dumpHeader[1] ?? "", 10), registers: {} };
      if (core === null) core = currentDump.core;
    }
    REGISTER_PAIR_RE.lastIndex = 0;
    for (const regMatch of body.matchAll(REGISTER_PAIR_RE)) {
      const name = normalizeRegisterName(regMatch[1] ?? "");
      const value = (regMatch[2] ?? "").toLowerCase().replace(/^0x/u, "0x");
      if (name === "") continue;
      if (currentDump === null) currentDump = { core: null, registers: {} };
      if (!(name in currentDump.registers)) currentDump.registers[name] = value;
    }

    const gm = GURU_RE.exec(body);
    if (gm !== null) {
      reasons.push(body);
      if (gm[2] !== undefined && exceptions.length < 8) exceptions.push(gm[2]);
      if (core === null && gm[1] !== undefined) core = Number.parseInt(gm[1], 10);
      // 调试异常的原因（如 Stack canary watchpoint triggered (task)）可能跟在同一行描述里。
      const canaryInGm = CANARY_RE.exec(body);
      if (canaryInGm !== null) {
        const name = (canaryInGm[1] ?? "").trim();
        if (name !== "" && task === null) task = name;
      }
      continue;
    }
    const gmOld = GURU_OLD_RE.exec(body);
    if (gmOld !== null) {
      reasons.push(body);
      if (gmOld[1] !== undefined && exceptions.length < 8) exceptions.push(gmOld[1]);
      if (core === null && gmOld[2] !== undefined) core = Number.parseInt(gmOld[2], 10);
      continue;
    }
    const abortMatch = ABORT_RE.exec(body);
    if (abortMatch !== null) {
      reasons.push(body);
      abortPc = canonicalEspAddress(abortMatch[1] ?? "0").canonical;
      if (core === null && abortMatch[2] !== undefined) core = Number.parseInt(abortMatch[2], 10);
      continue;
    }
    if (ASSERT_RE.test(body)) {
      reasons.push(body);
      continue;
    }
    if (/^Task watchdog got triggered\b/iu.test(body) || /^Tasks currently running:/iu.test(body)) {
      if (/^Task watchdog got triggered\b/iu.test(body)) reasons.push(body);
      watchdogTasks = true;
      continue;
    }
    if (watchdogTasks) {
      const cpuTask = /^CPU\s*(\d+):\s*(.+?)\s*$/u.exec(body);
      if (cpuTask !== null) {
        const name = cpuTask[2] ?? "";
        if (name !== "") {
          tasks.push({ core: Number.parseInt(cpuTask[1] ?? "", 10), name });
          if (task === null) task = name;
        }
        continue;
      }
      const wdtTask = /^\s*-\s+(.+?)\s+\(CPU\s+(\d+)\)\s*$/u.exec(body);
      if (wdtTask !== null && wdtTask[1] !== undefined) {
        tasks.push({ core: Number.parseInt(wdtTask[2] ?? "", 10), name: wdtTask[1] });
        if (task === null) task = wdtTask[1];
        continue;
      }
    }
    const canary = CANARY_RE.exec(body);
    if (canary !== null) {
      reasons.push(body);
      const name = (canary[1] ?? "").trim();
      if (name !== "" && task === null) task = name;
      continue;
    }
    const overflow = STACK_OVERFLOW_RE.exec(body);
    if (overflow !== null) {
      reasons.push(body);
      if (overflow[1] !== undefined && task === null) task = overflow[1];
      continue;
    }
    const btrace = parseEspBacktraceLine(body);
    if (btrace !== null) {
      hasBacktrace = true;
      if (btrace.corrupted) corruptedBacktrace = true;
      for (const entry of btrace.entries) backtrace.push(entry);
      continue;
    }
    if (/^(Backtrace ended abruptly|Stack memory:)/iu.test(body)) {
      if (/^Stack memory:/iu.test(body)) {
        // 栈内存十六进制转储本身不逐行解析；只记一条说明，避免把数据当成帧地址。
        if (!notes.includes("日志含 Stack memory 原始栈转储（未解析其中的十六进制字）")) notes.push("日志含 Stack memory 原始栈转储（未解析其中的十六进制字）");
      }
      continue;
    }
    if (/Brownout detector was triggered/iu.test(body)) {
      brownout = true;
      continue;
    }
    const sha = /^ELF file SHA256:\s*([0-9a-fA-F]+)/u.exec(body);
    if (sha !== null && sha[1] !== undefined) {
      elfSha256 = sha[1].toLowerCase();
      continue;
    }
    // ROM 启动横幅：rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)
    let resetMatch: RegExpExecArray | null;
    const resetRe = /\brst:(0x[0-9a-fA-F]+)(?:\s*\(([^)]+)\))?/gu;
    while ((resetMatch = resetRe.exec(body)) !== null) {
      bootReset.push({ code: (resetMatch[1] ?? "").toLowerCase(), reason: resetMatch[2] ?? null, raw: resetMatch[0] });
    }
    let bootMatch: RegExpExecArray | null;
    const bootRe = /\bboot:(0x[0-9a-fA-F]+)(?:\s*\(([^)]+)\))?/gu;
    while ((bootMatch = bootRe.exec(body)) !== null) {
      bootMode.push({ code: (bootMatch[1] ?? "").toLowerCase(), reason: bootMatch[2] ?? null, raw: bootMatch[0] });
    }
  }
  if (currentDump !== null && Object.keys(currentDump.registers).length > 0) registerDumps.push(currentDump);

  // 顶层 registers 取第一段非空转储；额外校验：没有转储头时也可能从单行寄存器里收集到。
  const primary = registerDumps.find((dump) => Object.keys(dump.registers).length > 0);
  const registers = primary?.registers ?? {};
  if (primary?.core !== null && primary?.core !== undefined && core === null) core = primary.core;
  let architecture = architectureFromRegisters(registers);
  if (architecture === "unknown") {
    if (exceptions.some((name) => /load access fault|store access fault|illegal instruction|instruction address misaligned|load address misaligned|store address misaligned|breakpoint|environment call|machine external/i.test(name))) architecture = "riscv";
    else if (/EXCCAUSE|SAR|A0\b|Guru Meditation/u.test(text) && /\bCore\s+\d+\s+register dump:/u.test(text)) architecture = "xtensa";
  }
  if (architecture === "unknown" && hasBacktrace) notes.push("日志没有寄存器转储，无法从日志判断架构（仍可按提供的 ELF 查询地址）");
  const pc = registers["PC"] ?? registers["MEPC"] ?? abortPc;
  const excvaddr = registers["EXCVADDR"] ?? null;
  const mepc = registers["MEPC"] ?? null;
  const mtval = registers["MTVAL"] ?? null;
  const mcause = registers["MCAUSE"] ?? null;
  const ps = registers["PS"] ?? null;
  const panicDetected = reasons.length > 0;
  const evidenceFound = panicDetected || hasBacktrace || Object.keys(registers).length > 0;
  return {
    architecture, panicDetected, evidenceFound, reasons, exceptions, core, task, tasks,
    registers, registerDumps, pc, excvaddr, mepc, mtval, mcause, ps,
    backtrace, hasBacktrace, corruptedBacktrace, bootReset, bootMode, brownout, elfSha256, warnings, notes,
  };
}

/** 读取 ELF 头里的 e_machine：Xtensa=0x5E，RISC-V=0xF3（只认 ELF32 小端，即 ESP32 系列）。 */
export function detectElfArchitecture(elfPath: string): EspCrashArchitecture {
  try {
    const bytes = readFileSync(elfPath);
    if (bytes.length < 20 || bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) return "unknown";
    if (bytes[5] !== 1) return "unknown";
    const machine = (bytes[18] ?? 0) | ((bytes[19] ?? 0) << 8);
    if (machine === 0x5e) return "xtensa";
    if (machine === 0xf3) return "riscv";
    return "unknown";
  } catch {
    return "unknown";
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 二、ELF 符号化（addr2line 优先，gdb 兜底；注入 runner 可离线测试）
// ─────────────────────────────────────────────────────────────────────────────

export interface EspCrashToolInfo {
  kind: "addr2line" | "gdb";
  path: string;
}

export interface EspCrashResolution {
  attempted: boolean;
  ok: boolean;
  /** 未解析 / 未尝试的原因；解析成功时为 null。 */
  reason: string | null;
  elf: string | null;
  tool: EspCrashToolInfo | null;
  arch: EspCrashArchitecture;
  uniqueAddresses: string[];
  queriedAddresses: string[];
  resolvedAddresses: string[];
  unresolvedAddresses: string[];
  skippedOutOfRange: string[];
  skippedOverLimit: string[];
  /** ELF 文件自身的 SHA-256（若文件存在）。 */
  elfSha256: string | null;
  /** 日志里的 `ELF file SHA256:`（若有）；只比较日志给出的前缀长度。 */
  logElfSha256: string | null;
  elfSha256Match: boolean | null;
  errors: string[];
  notes: string[];
}

export interface EspCrashResolveResult extends EspCrashResolution {
  frames: EspCrashFrame[];
}

export interface EspCrashResolveOptions {
  elf: string;
  tool: EspCrashToolInfo;
  runner: EspObsRunner;
  arch?: EspCrashArchitecture;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string | undefined>;
  maxUniqueAddresses?: number;
  logElfSha256?: string | null;
}

/** 解析 GNU addr2line `-f -C -i -a` 对单个地址的输出：地址头 + 若干 (函数, 文件:行) 对（内联时多对）。 */
export function parseAddr2lineFrames(output: string): { levels: EspCrashSymbolLevel[]; resolved: boolean; error: string | null } {
  const lines = output.replace(/\r/gu, "").split("\n").map((line) => line.trim()).filter((line) => line !== "");
  const rest: string[] = [];
  for (const line of lines) {
    if (/^0x[0-9a-fA-F]+$/u.test(line)) continue; // -a 的地址头
    rest.push(line);
  }
  const levels: EspCrashSymbolLevel[] = [];
  let error: string | null = null;
  for (let index = 0; index + 1 < rest.length && levels.length < 16; index += 2) {
    const fnRaw = rest[index] ?? "??";
    const locRaw = rest[index + 1] ?? "";
    const fn = fnRaw === "??" || fnRaw === "" ? null : fnRaw;
    let file: string | null = null;
    let line: number | null = null;
    const locMatch = /^(.*?):(\d+)(?:\s+\(discriminator\s+\d+\))?$/u.exec(locRaw);
    if (locMatch !== null) {
      const fileRaw = locMatch[1] ?? "??";
      const lineNum = Number.parseInt(locMatch[2] ?? "0", 10);
      file = fileRaw === "??" || fileRaw === "" ? null : fileRaw;
      line = Number.isFinite(lineNum) && lineNum > 0 ? lineNum : null;
    } else if (locRaw !== "") {
      error = "addr2line 输出无法识别的位置行：" + locRaw.slice(0, 120);
    }
    levels.push({ function: fn, file, line });
  }
  const resolved = levels.some((level) => level.function !== null || level.file !== null || level.line !== null);
  return { levels, resolved, error };
}

/** 解析 gdb `info symbol` + `info line *addr` 的批处理输出。 */
export function parseGdbAddressInfo(output: string): { levels: EspCrashSymbolLevel[]; resolved: boolean; error: string | null } {
  const text = output.replace(/\r/gu, "");
  let fn: string | null = null;
  const symbolLine = text.split("\n").map((line) => line.trim()).find((line) => /\bin section\s+/u.test(line) && !/^0x[0-9a-fA-F]+/iu.test(line));
  if (symbolLine !== undefined) {
    const sym = /^(.+?)(?:\s*\+\s*\d+)?\s+in section\s+/u.exec(symbolLine);
    if (sym !== null && sym[1] !== undefined && !/^No symbol/u.test(sym[1].trim())) fn = sym[1].trim();
  }
  let file: string | null = null;
  let line: number | null = null;
  const lineMatch = /^Line\s+(\d+)\s+of\s+"([^"]+)"/mu.exec(text);
  if (lineMatch !== null) {
    line = Number.parseInt(lineMatch[1] ?? "0", 10);
    file = lineMatch[2] ?? null;
  }
  const levels: EspCrashSymbolLevel[] = [{ function: fn, file, line: line !== null && line > 0 ? line : null }];
  const resolved = fn !== null || file !== null;
  let error: string | null = null;
  if (!resolved) {
    const diagnostic = text.split("\n").map((l) => l.trim()).find((l) => /No symbol|No line number|error|not recognized|No such file/iu.test(l));
    error = diagnostic === undefined ? null : diagnostic.slice(0, 200);
  }
  return { levels, resolved, error };
}

function sha256File(path: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch {
    return null;
  }
}

/**
 * 对解码出的回栈地址做 ELF 符号化。地址去重后逐个查询（每个唯一地址一次子进程，内联帧不会串组）；
 * 超出 32 位或不存在的地址不猜测，明确记入 skipped / unresolved。
 */
export async function resolveEspCrashFrames(decoded: Pick<EspCrashDecoded, "backtrace">, options: EspCrashResolveOptions): Promise<EspCrashResolveResult> {
  const maxUnique = Math.max(1, Math.min(512, options.maxUniqueAddresses ?? 64));
  const logSha = (options.logElfSha256 ?? "").toLowerCase() || null;
  const elfSha256 = existsSync(options.elf) ? sha256File(options.elf) : null;
  let elfSha256Match: boolean | null = null;
  if (logSha !== null && elfSha256 !== null && logSha.length >= 16) elfSha256Match = elfSha256.startsWith(logSha);
  const uniqueAddresses: string[] = [];
  const skippedOutOfRange: string[] = [];
  for (const entry of decoded.backtrace) {
    if (entry.outOfRange) {
      if (!skippedOutOfRange.includes(entry.address)) skippedOutOfRange.push(entry.address);
      continue;
    }
    if (!uniqueAddresses.includes(entry.address)) uniqueAddresses.push(entry.address);
  }
  const queriedAddresses = uniqueAddresses.slice(0, maxUnique);
  const skippedOverLimit = uniqueAddresses.slice(maxUnique);
  const errors: string[] = [];
  const notes: string[] = [];
  if (skippedOutOfRange.length > 0) notes.push("以下地址超出 32 位地址范围，未查询：" + skippedOutOfRange.join(", "));
  if (skippedOverLimit.length > 0) notes.push("唯一地址超过单次上限 " + String(maxUnique) + "，未查询：" + skippedOverLimit.length + " 个");
  if (elfSha256Match === false) notes.push("日志中的 ELF SHA256 与提供 ELF 的 SHA256 不一致：符号可能来自另一次构建，解析结果仅供参考");
  const results = new Map<string, { levels: EspCrashSymbolLevel[]; resolved: boolean; error: string | null }>();
  const resolvedAddresses: string[] = [];
  let spawnFailure: string | null = null;
  const timeoutMs = Math.min(120_000, Math.max(1000, options.timeoutMs ?? 20_000));
  for (const address of queriedAddresses) {
    if (isSignalAborted(options.signal)) {
      errors.push("已取消：剩余 " + String(queriedAddresses.length - results.size) + " 个地址未查询");
      break;
    }
    if (spawnFailure !== null) {
      results.set(address, { levels: [], resolved: false, error: spawnFailure });
      continue;
    }
    const argv = options.tool.kind === "addr2line"
      ? [options.tool.path, "-e", options.elf, "-f", "-C", "-i", "-a", address]
      : [options.tool.path, "-batch", "-nx", "-ex", "set pagination off", "-ex", "info symbol " + address, "-ex", "info line *" + address, options.elf];
    let outcome: EspObsCommandResult;
    try {
      outcome = await options.runner({ argv, cwd: options.cwd, timeoutMs, signal: options.signal, env: options.env });
    } catch (error) {
      outcome = { exitCode: null, stdout: "", stderr: "", timedOut: false, aborted: isSignalAborted(options.signal), spawnError: messageOf(error) };
    }
    if (outcome.aborted === true) {
      errors.push("已取消：剩余地址未查询");
      break;
    }
    if (outcome.spawnError !== null) {
      spawnFailure = "无法启动符号解析工具 " + options.tool.path + "：" + outcome.spawnError;
      errors.push(spawnFailure);
      results.set(address, { levels: [], resolved: false, error: spawnFailure });
      continue;
    }
    if (outcome.timedOut) {
      errors.push(address + "：符号解析超时（" + String(timeoutMs) + " ms）");
      results.set(address, { levels: [], resolved: false, error: "符号解析超时" });
      continue;
    }
    if (outcome.exitCode !== 0) {
      const detail = (outcome.stderr.trim() || outcome.stdout.trim() || "退出码 " + String(outcome.exitCode)).split(/\r?\n/u).slice(0, 2).join(" / ").slice(0, 240);
      errors.push(address + "：" + detail);
      results.set(address, { levels: [], resolved: false, error: detail });
      continue;
    }
    const parsed = options.tool.kind === "addr2line" ? parseAddr2lineFrames(outcome.stdout) : parseGdbAddressInfo(outcome.stdout);
    if (parsed.resolved) {
      results.set(address, { levels: parsed.levels, resolved: true, error: null });
      resolvedAddresses.push(address);
    } else {
      const error = parsed.error ?? (options.tool.kind === "addr2line" ? "ELF 中没有该地址的调试信息（??）" : "ELF 中没有该地址的符号信息");
      results.set(address, { levels: parsed.levels, resolved: false, error });
    }
  }
  const frames: EspCrashFrame[] = decoded.backtrace.map((entry, index) => {
    const hit = entry.outOfRange ? undefined : results.get(entry.address);
    const levels = hit?.levels ?? [];
    let error: string | null = hit?.error ?? null;
    if (entry.outOfRange) error = "地址超出 32 位范围，未查询";
    else if (hit === undefined) error = spawnedLimitError(entry.address, skippedOverLimit, skippedOutOfRange, errors, queriedAddresses);
    const resolved = hit?.resolved === true;
    const first = levels[0];
    return {
      index, raw: entry.raw, address: entry.address, sp: entry.sp, outOfRange: entry.outOfRange,
      resolved, levels, function: first?.function ?? null, file: first?.file ?? null, line: first?.line ?? null,
      inlined: levels.length > 1, resolver: resolved ? options.tool.kind : null, error: resolved ? null : error,
    };
  });
  const unresolvedAddresses = queriedAddresses.filter((address) => results.get(address)?.resolved !== true);
  const ok = queriedAddresses.length > 0 && unresolvedAddresses.length === 0 && errors.length === 0;
  return {
    attempted: true, ok, reason: null, elf: options.elf, tool: options.tool, arch: options.arch ?? "unknown",
    uniqueAddresses, queriedAddresses, resolvedAddresses, unresolvedAddresses, skippedOutOfRange, skippedOverLimit,
    elfSha256, logElfSha256: logSha, elfSha256Match, errors, notes, frames,
  };
}

function spawnedLimitError(address: string, overLimit: string[], outOfRange: string[], errors: string[], queried: string[]): string | null {
  if (overLimit.includes(address)) return "唯一地址超过单次解析上限，未查询";
  if (outOfRange.includes(address)) return "地址超出 32 位范围，未查询";
  if (!queried.includes(address)) return "未查询（调用已取消或提前终止）";
  if (errors.length > 0 && queried.length > 0) return "未得到解析结果";
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// 三、串口日志分类、过滤与增量游标
// ─────────────────────────────────────────────────────────────────────────────

export type EspTraceLevel = "panic" | "stack" | "error" | "warn" | "info" | "debug" | "boot" | "other";
export const ESP_TRACE_LEVELS: readonly EspTraceLevel[] = ["panic", "stack", "error", "warn", "info", "debug", "boot", "other"];

export interface EspTraceLineClass {
  raw: string;
  level: EspTraceLevel;
  tag: string | null;
  timestampMs: number | null;
  panic: boolean;
  stack: boolean;
}

const PANIC_LINE_PATTERNS: readonly RegExp[] = [
  /^Guru Meditation Error\b/iu,
  /^abort\(\) was called at PC\b/iu,
  /^assert failed:/iu,
  /^Task watchdog got triggered\b/iu,
  /Stack canary watchpoint triggered/iu,
  /A stack overflow in task\s+\S+\s+has been detected/iu,
];
const STACK_LINE_PATTERNS: readonly RegExp[] = [
  /^Backtrace:/iu,
  /^Backtrace ended abruptly/iu,
  /^Core\s+\d+\s+register dump:/iu,
  /^Stack memory:/iu,
  /^Stack pointer:\s*0x/iu,
];
const BOOT_LINE_PATTERNS: readonly RegExp[] = [
  /^rst:0x/iu,
  /^boot:0x/iu,
  /^ESP-ROM:/iu,
  /^ets\s+\w+\s+\d+/iu,
  /^entry\s+0x/iu,
  /^Build:/iu,
  /^configsip:/iu,
  /^ELF file SHA256:/iu,
  /^Rebooting\.\.\./iu,
  /^waiting for download/iu,
];

const REGISTER_LINE_RE = new RegExp("^\\s*(?:" + REGISTER_ALT + ")\\s*:\\s*0x[0-9a-fA-F]+", "u");

function looksLikeRegisterDumpLine(body: string): boolean {
  return REGISTER_LINE_RE.test(body);
}

/** 单行日志分类：IDF 级别前缀、panic 头、回栈/寄存器转储行、ROM 启动行、其它。 */
export function classifyEspTraceLine(rawLine: string): EspTraceLineClass {
  const raw = stripEspAnsi(rawLine).trim();
  const prefixed = splitIdfLogLine(raw);
  const body = prefixed.body.trim();
  if (PANIC_LINE_PATTERNS.some((re) => re.test(body))) return { raw, level: "panic", tag: prefixed.tag, timestampMs: prefixed.timestampMs, panic: true, stack: false };
  // 寄存器转储行没有 IDF 日志前缀；带 `I (123) tag:` 前缀的普通应用日志即使正文是 "PC: 0x..." 也不算转储。
  if (STACK_LINE_PATTERNS.some((re) => re.test(body)) || (prefixed.level === null && looksLikeRegisterDumpLine(body))) return { raw, level: "stack", tag: prefixed.tag, timestampMs: prefixed.timestampMs, panic: false, stack: true };
  if (BOOT_LINE_PATTERNS.some((re) => re.test(body))) return { raw, level: "boot", tag: prefixed.tag, timestampMs: prefixed.timestampMs, panic: false, stack: false };
  if (prefixed.level !== null) return { raw, level: prefixed.level, tag: prefixed.tag, timestampMs: prefixed.timestampMs, panic: false, stack: false };
  return { raw, level: "other", tag: null, timestampMs: null, panic: false, stack: false };
}

export interface EspTraceClassifiedRecord {
  t: number;
  d: string;
  partial: boolean;
  level: EspTraceLevel;
  tag: string | null;
  timestampMs: number | null;
  panic: boolean;
  stack: boolean;
}

export function classifyEspTraceRecords(records: readonly SerialRecord[]): EspTraceClassifiedRecord[] {
  return records.map((record) => {
    const classified = classifyEspTraceLine(record.d);
    return { t: record.t, d: record.d, partial: record.partial, level: classified.level, tag: classified.tag, timestampMs: classified.timestampMs, panic: classified.panic, stack: classified.stack };
  });
}

export interface EspTraceFilter {
  levels?: readonly EspTraceLevel[];
  pattern?: string;
}

/** 预编译过滤器；levels 为空/省略表示不过滤级别，pattern 是大小写不敏感的正则。 */
export function compileEspTraceFilter(filter: EspTraceFilter): { ok: true; test: (record: EspTraceClassifiedRecord) => boolean } | { ok: false; error: string } {
  let regex: RegExp | null = null;
  if (typeof filter.pattern === "string" && filter.pattern !== "") {
    try {
      regex = new RegExp(filter.pattern, "i");
    } catch (error) {
      return { ok: false, error: "pattern 不是合法正则：" + messageOf(error) };
    }
  }
  const levels = filter.levels !== undefined && filter.levels.length > 0 ? new Set<EspTraceLevel>(filter.levels) : null;
  return {
    ok: true,
    test: (record) => (levels === null || levels.has(record.level)) && (regex === null || regex.test(record.d)),
  };
}

export interface EspTraceCursorState {
  sessionId: string;
  lastT: number | null;
  lastD: string | null;
  /** 上次返回窗口末尾连续重复（t,d）相同的记录条数；用于相同毫秒同文本的追加不漏行。 */
  run: number;
}

export function encodeEspTraceCursor(state: EspTraceCursorState): string {
  return JSON.stringify({ v: 1, s: state.sessionId, t: state.lastT, d: state.lastD, n: state.run });
}

export function parseEspTraceCursor(cursor: string): { ok: true; state: EspTraceCursorState } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(cursor);
  } catch {
    return { ok: false, error: "cursor 不是合法 JSON（请使用上次返回的 cursor 原值）" };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "cursor 结构无效" };
  const obj = raw as Record<string, unknown>;
  if (obj["v"] !== 1) return { ok: false, error: "cursor 版本不支持" };
  if (typeof obj["s"] !== "string" || obj["s"] === "") return { ok: false, error: "cursor 缺少会话 id" };
  const t = obj["t"];
  const d = obj["d"];
  const n = obj["n"];
  if (t !== null && (typeof t !== "number" || !Number.isFinite(t))) return { ok: false, error: "cursor 的 t 字段无效" };
  if (d !== null && typeof d !== "string") return { ok: false, error: "cursor 的 d 字段无效" };
  if ((t === null) !== (d === null)) return { ok: false, error: "cursor 的 t/d 字段不一致" };
  if (n !== undefined && (typeof n !== "number" || !Number.isInteger(n) || n < 0)) return { ok: false, error: "cursor 的 n 字段无效" };
  return { ok: true, state: { sessionId: obj["s"], lastT: t as number | null, lastD: d as string | null, run: typeof n === "number" ? n : 1 } };
}

export type EspTraceAdvanceResult =
  | { ok: true; records: SerialRecord[]; resync: boolean; cursor: string; state: EspTraceCursorState }
  | { ok: false; error: string };

function trailingSameRun(records: readonly SerialRecord[], t: number, d: string): number {
  let count = 0;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record !== undefined && record.t === t && record.d === d) count += 1;
    else break;
  }
  return count;
}

/**
 * 根据上次游标从本次读取的窗口（readSerial 返回的尾部记录）里切出新增记录。
 * 游标记录仍在窗口里则只取其后（含同毫秒同文本的追加）；不在窗口里说明窗口已轮转/截断，resync=true 并返回整个窗口。
 */
export function advanceEspTraceCursor(previous: EspTraceCursorState | null, sessionId: string, records: readonly SerialRecord[]): EspTraceAdvanceResult {
  if (previous !== null && previous.sessionId !== sessionId) {
    return { ok: false, error: "cursor 属于会话 " + previous.sessionId + "，当前串口会话是 " + sessionId + "；请改用当前会话的 cursor 或省略 cursor 重新读取" };
  }
  let newRecords: SerialRecord[];
  let resync = false;
  let state: EspTraceCursorState;
  if (previous === null || previous.lastT === null || previous.lastD === null) {
    newRecords = [...records];
  } else if (records.length === 0) {
    return { ok: true, records: [], resync: false, cursor: encodeEspTraceCursor(previous), state: previous };
  } else {
    // 找上次最后一条记录在当前窗口里的最后出现位置；其后（含同毫秒同文本的新追加）就是新增。
    let lastIndex = -1;
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index];
      if (record !== undefined && record.t === previous.lastT && record.d === previous.lastD) {
        lastIndex = index;
        break;
      }
    }
    if (lastIndex < 0) {
      newRecords = [...records];
      resync = true;
    } else {
      let runLength = 0;
      for (let index = lastIndex; index >= 0; index -= 1) {
        const record = records[index];
        if (record !== undefined && record.t === previous.lastT && record.d === previous.lastD) runLength += 1;
        else break;
      }
      if (runLength < previous.run) {
        newRecords = [...records];
        resync = true;
      } else {
        const fresh = runLength - previous.run;
        newRecords = records.slice(lastIndex - fresh + 1);
        resync = false;
      }
    }
  }
  const lastNew = newRecords.at(-1);
  if (lastNew !== undefined) {
    state = { sessionId, lastT: lastNew.t, lastD: lastNew.d, run: trailingSameRun(records, lastNew.t, lastNew.d) };
  } else if (previous !== null) {
    state = previous;
  } else {
    state = { sessionId, lastT: null, lastD: null, run: 0 };
  }
  return { ok: true, records: newRecords, resync, cursor: encodeEspTraceCursor(state), state };
}

export interface EspTraceStats {
  total: number;
  byLevel: Record<EspTraceLevel, number>;
  warnings: number;
  errors: number;
  panics: number;
  stackLines: number;
  lastRecordAt: number | null;
}

export function emptyEspTraceStats(): EspTraceStats {
  return { total: 0, byLevel: { panic: 0, stack: 0, error: 0, warn: 0, info: 0, debug: 0, boot: 0, other: 0 }, warnings: 0, errors: 0, panics: 0, stackLines: 0, lastRecordAt: null };
}

/** 就地累加统计（工具的会话状态对象）；返回同一个对象。 */
export function accumulateEspTraceStats(stats: EspTraceStats, records: readonly EspTraceClassifiedRecord[]): EspTraceStats {
  for (const record of records) {
    stats.total += 1;
    stats.byLevel[record.level] += 1;
    if (record.level === "warn") stats.warnings += 1;
    if (record.level === "error") stats.errors += 1;
    if (record.level === "panic") stats.panics += 1;
    if (record.level === "stack") stats.stackLines += 1;
    stats.lastRecordAt = record.t;
  }
  return stats;
}

// ─────────────────────────────────────────────────────────────────────────────
// 四、GDB/MI 短生命周期采样（变量表达式 / 寄存器）
// ─────────────────────────────────────────────────────────────────────────────

export interface EspDebugSampleOptions {
  gdbPath: string;
  host: string;
  port: number;
  elfPath?: string | null;
  expressions?: readonly string[];
  registers?: readonly string[];
  resumeAfter?: boolean;
  monitorHalt?: boolean;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  cwd?: string;
  signal?: AbortSignal;
  /** 单测注入假 gdb 进程。 */
  spawner?: MiSpawner;
}

export interface EspDebugValue {
  name: string;
  kind: "expression" | "register";
  ok: boolean;
  value: string | null;
  error: string | null;
}

export interface EspDebugSampleResult {
  ok: boolean;
  error: string | null;
  host: string;
  port: number;
  gdbPath: string;
  elfLoaded: boolean;
  attached: boolean;
  halted: boolean | null;
  resumed: boolean | null;
  detached: boolean;
  values: EspDebugValue[];
  registerValues: EspDebugValue[];
  durationMs: number;
  notes: string[];
}

const defaultMiSpawner: MiSpawner = (argv, cwd) => {
  const child = spawn(argv[0] ?? "", argv.slice(1), { cwd, stdio: ["pipe", "pipe", "pipe"] });
  return child as unknown as MiChild;
};

/** 最小的一次性 MI 会话：只够「发命令→等对应 token 的 ^done/^error」，退出/取消即回收。 */
class OneShotMi {
  private readonly child: MiChild;
  private buffer = "";
  private token = 0;
  private pending: { token: number; resolve: (value: { record: MiRecord; text: string }) => void; reject: (error: Error) => void; text: string; timer: NodeJS.Timeout } | null = null;
  private tail: Promise<void> = Promise.resolve();
  private exited = false;
  private exitReason: Error | null = null;

  constructor(child: MiChild) {
    this.child = child;
    child.stdout.on("data", (chunk: Buffer | string) => this.consumeChunk(chunk));
    child.stderr.on("data", (chunk: Buffer | string) => this.consumeChunk(chunk));
    child.on("exit", () => this.onExit(new Error("gdb 进程已退出")));
    child.on("error", (code: number | null) => {
      const raw = code as unknown;
      this.onExit(new Error("gdb 进程错误：" + (raw instanceof Error ? raw.message : String(raw))));
    });
  }

  private onExit(reason: Error): void {
    if (this.exitReason === null) this.exitReason = reason;
    this.exited = true;
    const pending = this.pending;
    if (pending !== null) {
      clearTimeout(pending.timer);
      this.pending = null;
      pending.reject(this.exitReason);
    }
  }

  private consumeChunk(chunk: Buffer | string): void {
    this.buffer += chunk.toString();
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      this.consumeLine(line);
      index = this.buffer.indexOf("\n");
    }
  }

  private consumeLine(rawLine: string): void {
    const line = rawLine.replace(/^(?:\(gdb\)\s*)+/u, "").trimEnd();
    if (line === "") return;
    let record: MiRecord | null;
    try {
      record = parseMiLine(line);
    } catch {
      record = null;
    }
    if (record === null) return;
    if (record.kind === "result") {
      const pending = this.pending;
      if (pending !== null && (record.token === pending.token || record.token === null)) {
        clearTimeout(pending.timer);
        this.pending = null;
        pending.resolve({ record, text: pending.text });
      }
      return;
    }
    if (record.kind === "console" || record.kind === "target" || record.kind === "log") {
      if (this.pending !== null) this.pending.text += record.text;
    }
  }

  send(command: string, timeoutMs: number): Promise<{ record: MiRecord; text: string }> {
    const run = (): Promise<{ record: MiRecord; text: string }> => new Promise((resolveSend, rejectSend) => {
      if (this.exited) {
        rejectSend(this.exitReason ?? new Error("gdb 会话已结束"));
        return;
      }
      this.token += 1;
      const token = this.token;
      const timer = setTimeout(() => {
        if (this.pending !== null && this.pending.token === token) this.pending = null;
        rejectSend(new Error("gdb 命令超时（" + String(timeoutMs) + " ms）：" + command.slice(0, 80)));
      }, timeoutMs);
      this.pending = { token, resolve: resolveSend, reject: rejectSend, text: "", timer };
      this.writeToIn(String(token) + command + "\n");
    });
    const task = this.tail.then(run, run);
    this.tail = task.then(() => undefined, () => undefined);
    return task;
  }

  console(command: string, timeoutMs: number): Promise<{ record: MiRecord; text: string }> {
    return this.send('-interpreter-exec console "' + escapeMi(command) + '"', timeoutMs);
  }

  private writeToIn(text: string): void {
    const writer = (this.child as unknown as { stdin?: { write?: (chunk: string) => void } }).stdin;
    if (writer?.write !== undefined) {
      try {
        writer.write(text);
      } catch {
        // 写入失败由 exit/error 事件收敛到 pending reject。
      }
    }
  }

  async close(): Promise<void> {
    if (!this.exited) {
      try {
        await this.send("-gdb-exit", 1200);
      } catch {
        // -gdb-exit 常常不回 ^done 直接退出；忽略，下面兜底 kill。
      }
    }
    try {
      this.child.kill();
    } catch {
      // 已经退出就算了。
    }
  }
}

/**
 * 连接已有的 GDB server（例如 OpenOCD 的 gdb port），读一组表达式和寄存器后恢复运行并断开。
 * 本函数不启动 GDB server；连接失败原样报错。每次调用都是一次独立的短 gdb 进程。
 */
export async function sampleEspDebugValues(options: EspDebugSampleOptions): Promise<EspDebugSampleResult> {
  const started = Date.now();
  const notes: string[] = [];
  const result: EspDebugSampleResult = {
    ok: false, error: null, host: options.host, port: options.port, gdbPath: options.gdbPath, elfLoaded: false,
    attached: false, halted: null, resumed: null, detached: false, values: [], registerValues: [], durationMs: 0, notes,
  };
  const fail = (error: string): EspDebugSampleResult => {
    result.ok = false;
    result.error = error;
    result.durationMs = Date.now() - started;
    return result;
  };
  const host = (options.host ?? "127.0.0.1").trim();
  if (host === "" || !/^[A-Za-z0-9_.\-:\[\]]+$/u.test(host)) return fail("GDB server 主机名非法：" + JSON.stringify(host));
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) return fail("缺少或非法 GDB server 端口（1–65535）：" + String(options.port));
  const expressions = [...new Set((options.expressions ?? []).map((item) => String(item).trim()).filter((item) => item !== ""))];
  const registers = [...new Set((options.registers ?? []).map((item) => String(item).trim().replace(/^\$/u, "")).filter((item) => item !== ""))];
  for (const reg of registers) if (!/^[A-Za-z][A-Za-z0-9_]*$/u.test(reg)) return fail("非法寄存器名：" + JSON.stringify(reg) + "（只允许字母数字下划线，不含 $ 前缀与控制字符）");
  for (const expr of expressions) if (expr.length > 512 || /[\u0000\r\n]/u.test(expr)) return fail("非法表达式（不允许换行/NUL，长度上限 512）：" + JSON.stringify(expr.slice(0, 40)));
  if (expressions.length === 0 && registers.length === 0) return fail("至少需要 expressions 或 registers 之一。");
  if (expressions.length + registers.length > 64) return fail("单次采样最多 64 项（expressions + registers）。");
  if (options.signal?.aborted === true) return fail("已取消");
  const timeoutMs = Math.min(60_000, Math.max(1000, options.timeoutMs ?? 15_000));
  const connectTimeoutMs = Math.min(timeoutMs, Math.max(1000, options.connectTimeoutMs ?? Math.min(timeoutMs, 10_000)));
  const spawner: MiSpawner = options.spawner ?? defaultMiSpawner;
  let session: OneShotMi;
  try {
    session = new OneShotMi(spawner([options.gdbPath, "--interpreter=mi2", "-q", "-nx"], options.cwd ?? process.cwd()));
  } catch (error) {
    return fail("无法启动 gdb（" + options.gdbPath + "）：" + messageOf(error));
  }
  let aborted = false;
  const onAbort = (): void => {
    aborted = true;
    void session.close();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await session.send("-gdb-set confirm off", connectTimeoutMs);
    await session.send("-gdb-set pagination off", connectTimeoutMs);
    await session.send("-gdb-set mi-async on", connectTimeoutMs);
    const mem = await session.console("set mem inaccessible-by-default off", connectTimeoutMs);
    if (mem.record.class === "error") notes.push("set mem inaccessible-by-default off 未被接受：" + String(mem.record.data["msg"] ?? "未知原因"));
    if (options.elfPath !== undefined && options.elfPath !== null && options.elfPath !== "") {
      const symbol = await session.send("-file-exec-and-symbols " + JSON.stringify(options.elfPath.replaceAll("\\", "/")), connectTimeoutMs);
      if (symbol.record.class === "error") notes.push("加载 ELF 符号失败（继续用寄存器/绝对地址）：" + String(symbol.record.data["msg"] ?? "未知原因"));
      else result.elfLoaded = true;
    } else {
      notes.push("未加载 ELF：符号表达式不可用，可用寄存器（如 pc）或绝对内存地址表达式。");
    }
    const target = await session.send("-target-select extended-remote " + host + ":" + String(options.port), connectTimeoutMs);
    if (target.record.class === "error") {
      return fail("连接 GDB server 失败（" + host + ":" + String(options.port) + "）：" + String(target.record.data["msg"] ?? "未知错误") + "。需要已有 GDB server（例如 esp32_debug_session / OpenOCD 的 gdb port）；本工具不会启动它。");
    }
    result.attached = true;
    if (options.monitorHalt !== false) {
      const halt = await session.console("monitor halt", timeoutMs);
      if (halt.record.class === "error") {
        result.halted = false;
        notes.push("monitor halt 未被 GDB server 接受：" + String(halt.record.data["msg"] ?? "未知原因") + "（继续尝试读取；若目标未停住会逐项报错）");
      } else {
        result.halted = true;
      }
    } else {
      notes.push("monitorHalt=false：未发送 monitor halt");
    }
    for (const expr of expressions) {
      if (aborted) break;
      try {
        const response = await session.send("-data-evaluate-expression " + JSON.stringify(expr), timeoutMs);
        if (response.record.class === "done") {
          const value = typeof response.record.data["value"] === "string" ? response.record.data["value"] : response.text.trim();
          result.values.push({ name: expr, kind: "expression", ok: true, value, error: null });
        } else {
          result.values.push({ name: expr, kind: "expression", ok: false, value: null, error: String(response.record.data["msg"] ?? (response.text.trim() || "求值失败")) });
        }
      } catch (error) {
        result.values.push({ name: expr, kind: "expression", ok: false, value: null, error: messageOf(error) });
      }
    }
    for (const reg of registers) {
      if (aborted) break;
      try {
        const response = await session.console("p/x $" + reg, timeoutMs);
        const text = response.text.trim();
        if (response.record.class === "done") {
          const cleaned = text.replace(/^\$\d+\s*=\s*/u, "");
          const hex = /^0x[0-9a-fA-F]+/u.exec(cleaned)?.[0] ?? null;
          if (hex !== null) result.registerValues.push({ name: reg, kind: "register", ok: true, value: hex, error: null });
          else result.registerValues.push({ name: reg, kind: "register", ok: false, value: null, error: cleaned !== "" ? cleaned.slice(0, 240) : "gdb 没有输出寄存器值" });
        } else {
          result.registerValues.push({ name: reg, kind: "register", ok: false, value: null, error: String(response.record.data["msg"] ?? (text || "读取失败")) });
        }
      } catch (error) {
        result.registerValues.push({ name: reg, kind: "register", ok: false, value: null, error: messageOf(error) });
      }
    }
    if (aborted) return fail("已取消");
    if (options.resumeAfter !== false) {
      try {
        const resume = await session.console("monitor resume", timeoutMs);
        if (resume.record.class === "error") {
          result.resumed = false;
          notes.push("monitor resume 未被接受：" + String(resume.record.data["msg"] ?? "未知原因") + "；目标可能仍处于停止状态（由 GDB server 决定）。");
        } else {
          result.resumed = true;
        }
      } catch (error) {
        result.resumed = false;
        notes.push("monitor resume 失败：" + messageOf(error));
      }
    } else {
      notes.push("resumeAfter=false：未发送 monitor resume；detach 后目标是否继续运行取决于 GDB server。");
    }
    try {
      const detach = await session.send("-target-detach", Math.min(timeoutMs, 5000));
      result.detached = detach.record.class !== "error";
      if (!result.detached) notes.push("detach 返回错误：" + String(detach.record.data["msg"] ?? "未知原因") + "（gdb 进程仍会被结束）");
    } catch (error) {
      notes.push("detach 失败：" + messageOf(error) + "（gdb 进程仍会被结束）");
    }
    result.ok = true;
    result.error = null;
    return result;
  } catch (error) {
    return fail(aborted ? "已取消" : "GDB 采样失败：" + messageOf(error));
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    await session.close().catch(() => undefined);
    result.durationMs = Date.now() - started;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 五、OpenOCD telnet `esp apptrace`（依赖 OpenOCD + 固件启用 APPTRACE JTAG）
// ─────────────────────────────────────────────────────────────────────────────

export interface EspAppTraceOptions {
  host?: string;
  port: number;
  filePath: string;
  pollPeriodMs?: number;
  sizeBytes?: number;
  stopTimeoutSec?: number;
  waitForHalt?: boolean;
  skipBytes?: number;
  waitMs?: number;
  connectTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface EspAppTraceOutcome {
  ok: boolean;
  error: string | null;
  command: string;
  filePath: string;
  connected: boolean;
  startAccepted: boolean;
  statusText: string;
  stopIssued: boolean;
  bytes: number;
  transcript: string;
  notes: string[];
  durationMs: number;
  timedOut: boolean;
}

const ESP_APPTRACE_SIMPLE_WORD = /^[A-Za-z0-9_./:\\-]+$/u;

/** OpenOCD telnet 用 Jim Tcl 解析命令；花括号可把含空格的 file:// 参数保持为单个词。 */
export function espAppTracePathProblem(filePath: string): string | null {
  if (filePath.trim() === "" || /[\u0000-\u001f\u007f{}]/u.test(filePath)) {
    return "traceFile 路径非法：不能为空，且不能包含花括号或控制字符（空格等普通字符可以，命令会自动用 Tcl 花括号引用路径）";
  }
  return null;
}

export function espAppTracePathWord(filePath: string): string {
  const fileUrl = "file://" + filePath.replaceAll("\\", "/");
  return ESP_APPTRACE_SIMPLE_WORD.test(fileUrl) ? fileUrl : "{" + fileUrl + "}";
}

function fileSizeOrZero(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function sanitizeTranscript(text: string): string {
  const cleaned = text.replace(/\r/gu, "").replace(/[^\x09\x0a\x20-\x7e]/gu, "?").trim();
  return cleaned.length > 4000 ? "…" + cleaned.slice(-4000) : cleaned;
}

/**
 * 通过 OpenOCD telnet 端口（默认 4444）发送官方 `esp apptrace start/status/stop` 命令并等待输出文件出现数据。
 * 成功判定只认「跟踪文件实际写入了 >0 字节」；连接失败/命令被拒/0 字节都如实报错。
 */
export async function runOpenOcdAppTrace(options: EspAppTraceOptions): Promise<EspAppTraceOutcome> {
  const started = Date.now();
  const notes: string[] = [];
  const host = (options.host ?? "127.0.0.1").trim();
  const filePath = resolve(options.filePath);
  const waitMs = Math.min(60_000, Math.max(500, Number.isFinite(options.waitMs) ? (options.waitMs as number) : 8000));
  const outcome: EspAppTraceOutcome = {
    ok: false, error: null, command: "", filePath, connected: false, startAccepted: false, statusText: "", stopIssued: false, bytes: 0, transcript: "", notes, durationMs: 0, timedOut: false,
  };
  const finish = (): EspAppTraceOutcome => {
    outcome.bytes = fileSizeOrZero(filePath);
    outcome.durationMs = Date.now() - started;
    return outcome;
  };
  if (host === "" || !/^[A-Za-z0-9_.\-]+$/u.test(host)) {
    outcome.error = "OpenOCD 主机名非法：" + JSON.stringify(host);
    return finish();
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    outcome.error = "OpenOCD telnet 端口非法：" + String(options.port);
    return finish();
  }
  const filePathProblem = espAppTracePathProblem(filePath);
  if (filePathProblem !== null) {
    outcome.error = filePathProblem;
    return finish();
  }
  const pollPeriodMs = Math.min(1000, Math.max(1, Math.round(options.pollPeriodMs ?? 10)));
  const sizeBytes = options.sizeBytes === -1 ? -1 : Math.min(64 * 1024 * 1024, Math.max(1, Math.round(options.sizeBytes ?? 4096)));
  const stopTmo = options.stopTimeoutSec === -1 ? -1 : Math.min(3600, Math.max(1, Math.round(options.stopTimeoutSec ?? 5)));
  const wait4halt = options.waitForHalt === true ? 1 : 0;
  const skipBytes = Math.max(0, Math.round(options.skipBytes ?? 0));
  outcome.command = ["esp apptrace start", espAppTracePathWord(filePath), String(pollPeriodMs), String(sizeBytes), String(stopTmo), String(wait4halt), String(skipBytes)].join(" ");

  const socketBox: { socket: Socket | null } = { socket: null };
  let transcript = "";
  let closed = false;
  try {
    await new Promise<void>((resolveConnect, rejectConnect) => {
      let settled = false;
      const connectTimeoutMs = Math.min(30_000, Math.max(500, options.connectTimeoutMs ?? 3000));
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socketBox.socket?.destroy();
        rejectConnect(new Error("连接超时（" + String(connectTimeoutMs) + " ms）"));
      }, connectTimeoutMs);
      const socketInstance = connect({ host, port: options.port });
      socketBox.socket = socketInstance;
      socketInstance.setEncoding("utf8");
      socketInstance.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveConnect();
      });
      socketInstance.once("error", (error: Error) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          rejectConnect(error);
        } else {
          notes.push("OpenOCD telnet 连接错误：" + error.message);
        }
      });
      socketInstance.on("data", (chunk: string) => {
        transcript += chunk;
      });
      socketInstance.on("close", () => {
        closed = true;
      });
    });
  } catch (error) {
    outcome.connected = false;
    outcome.error = "无法连接 OpenOCD telnet " + host + ":" + String(options.port) + "：" + messageOf(error) + "。apptrace 依赖已运行的 OpenOCD（telnet 默认 4444）与固件启用 CONFIG_APPTRACE_ENABLE / CONFIG_APPTRACE_DEST_JTAG；本工具不启动 OpenOCD。";
    socketBox.socket?.destroy();
    return finish();
  }
  outcome.connected = true;
  try {
    // 先确认连上 OpenOCD，再清理同名旧文件：连不上时不动用户已有的旧跟踪文件。
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      if (existsSync(filePath)) {
        rmSync(filePath, { force: true });
        notes.push("已清除同名旧跟踪文件，避免旧数据被当成本次采集结果");
      }
    } catch (error) {
      outcome.error = "无法准备 traceFile：" + messageOf(error);
      return outcome;
    }
    const writeLine = (line: string): void => {
      const active = socketBox.socket;
      if (active !== null && !closed) active.write(line + "\n");
    };
    const startMark = transcript.length;
    writeLine(outcome.command);
    await sleep(450);
    const startResponse = transcript.slice(startMark);
    if (/invalid command|unknown command|not supported|unrecognized|command .* not found/iu.test(startResponse)) {
      outcome.startAccepted = false;
      outcome.error = "OpenOCD 未接受 apptrace 命令：" + startResponse.replace(/\r/gu, "").split("\n").map((line) => line.trim()).filter((line) => line !== "").slice(0, 3).join(" / ").slice(0, 300);
      return finish();
    }
    outcome.startAccepted = true;
    const deadline = Date.now() + waitMs;
    let aborted = false;
    while (Date.now() < deadline) {
      if (isSignalAborted(options.signal)) {
        aborted = true;
        break;
      }
      const size = fileSizeOrZero(filePath);
      if (sizeBytes > 0 && size >= sizeBytes) break;
      if (closed) break;
      await sleep(120);
    }
    outcome.timedOut = !aborted && fileSizeOrZero(filePath) === 0;
    if (!closed) {
      writeLine("esp apptrace status");
      await sleep(250);
      outcome.stopIssued = true;
      writeLine("esp apptrace stop");
      await sleep(300);
    }
    outcome.transcript = sanitizeTranscript(transcript);
    const statusMatch = /(?:State|status|Tracing|trace)[^\n]*/iu.exec(transcript.slice(startMark + 1));
    outcome.statusText = (statusMatch?.[0] ?? "").trim().slice(0, 240);
    outcome.bytes = fileSizeOrZero(filePath);
    outcome.ok = outcome.bytes > 0 && !aborted;
    if (aborted) outcome.error = "已取消 apptrace 采集";
    else if (outcome.bytes <= 0) {
      outcome.error = "OpenOCD 已接受 apptrace 命令，但在等待窗口内跟踪文件没有数据（0 字节）。请确认固件已启用 CONFIG_APPTRACE_ENABLE 与 CONFIG_APPTRACE_DEST_JTAG，并检查 OpenOCD 输出（Data timeout!/目标未运行等）。";
    }
    return outcome;
  } finally {
    try {
      socketBox.socket?.destroy();
    } catch {
      // 忽略销毁异常。
    }
    outcome.transcript = outcome.transcript === "" ? sanitizeTranscript(transcript) : outcome.transcript;
    outcome.durationMs = Date.now() - started;
  }
}
