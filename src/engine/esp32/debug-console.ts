/**
 * 调试台到 ESP32 调试引擎的适配层。
 *
 * 面板已有 STM32 的 HTTP / 事件形状；这里只转换会话、状态与求值结果，
 * 不复制 GDB 白名单、不绕过引擎的受控写入规则。工具/引擎仍是唯一会话真相。
 */

import type { SubprocessService } from "../../types.js";
import {
  esp32DebugEngine,
  resolveEsp32DebugLaunch,
  type Esp32DebugEngine,
  type Esp32DebugEvalReport,
  type Esp32DebugSessionReport,
  type Esp32DebugStopped,
  type Esp32OpenOcdConfig,
} from "./debug.js";
import { inspectEsp32Project } from "./project.js";
import { esp32MonitorConflictMessage, isEsp32MonitorActive } from "../monitor/esp32-gdb.js";
import {
  createWatchState,
  formatWatchDelta,
  hardwareWatchpoints,
  isWatchKind,
  MAX_WATCH_ENTRIES,
  parseWatchMarkers,
  parseWatchpointNumber,
  recordWatchSample,
  registerWatch,
  removeAllWatches,
  removeWatchByIds,
  sampledWatches,
  WATCH_KIND_LABELS,
  type WatchEntry,
  type WatchKind,
} from "../watch.js";

export const ESP32_CONSOLE_OWNER = "debug-console";
const CONSOLE_IDLE_TTL_MS = 5 * 60_000;
const CONSOLE_HARD_TTL_MS = 12 * 60 * 60_000;

export interface Esp32ConsoleProvider {
  readonly id: "esp32";
  readonly displayName: "Espressif ESP32";
  readonly projectDir: string;
  readonly projectName: string | null;
  readonly target: string | null;
  readonly architecture: string | null;
  readonly flashSize: string | null;
  readonly sdkconfigPresent: boolean;
  readonly buildDirPresent: boolean;
  readonly elfPaths: readonly string[];
  readonly binPaths: readonly string[];
}

export interface ConsoleProviderInfo {
  readonly id: "esp32" | "stm32" | "unknown";
  readonly displayName: string;
  readonly esp32?: Esp32ConsoleProvider;
}

/** 只有根 CMake 明确引用 ESP-IDF 时才切到 ESP32；普通 STM32 工程继续走旧路由。 */
export function isEsp32ConsoleProject(projectDir: string): boolean {
  if (projectDir.trim() === "") return false;
  try {
    return inspectEsp32Project(projectDir).idfProject;
  } catch {
    return false;
  }
}

export function consoleProviderInfo(projectDir: string): ConsoleProviderInfo {
  if (!isEsp32ConsoleProject(projectDir)) {
    return projectDir.trim() === ""
      ? { id: "unknown", displayName: "未识别" }
      : { id: "stm32", displayName: "STM32" };
  }
  const project = inspectEsp32Project(projectDir);
  return {
    id: "esp32",
    displayName: "Espressif ESP32",
    esp32: {
      id: "esp32",
      displayName: "Espressif ESP32",
      projectDir: project.projectDir,
      projectName: project.projectName,
      target: project.target,
      architecture: project.architecture,
      flashSize: project.flashSize,
      sdkconfigPresent: project.sdkconfigPresent,
      buildDirPresent: project.buildDirPresent,
      elfPaths: [...project.artifacts.elf],
      binPaths: [...project.artifacts.bin],
    },
  };
}

function emptyPanelDebug(message: string): Record<string, unknown> {
  return {
    active: false,
    sessionId: "",
    port: 0,
    tclPort: 0,
    projectDir: "",
    elfPath: "",
    remainingMs: 0,
    idleTtlMs: 0,
    hardTtlMs: 0,
    breakpoints: [],
    watchpoints: [],
    hits: [],
    outputs: [],
    stop: { seq: 0, running: false, stop: null },
    message,
  };
}

function legacyStopState(stopped: Esp32DebugStopped | null, running: boolean): Record<string, unknown> {
  return {
    seq: stopped?.seq ?? 0,
    running,
    stop: stopped === null ? null : {
      reason: stopped.reason,
      file: stopped.file,
      line: stopped.line,
      func: stopped.func,
      addr: stopped.addr,
      seq: stopped.seq,
    },
  };
}

/** `/debug` 轮询的 ESP32 版本。只读引擎快照，不触发中断或 GDB 命令。 */
export function esp32PanelDebugStatus(engine: Esp32DebugEngine = esp32DebugEngine): Record<string, unknown> {
  const report = engine.status();
  if (!report.active) return emptyPanelDebug(report.message);
  const snapshot = engine.consoleSnapshot();
  const stopped = snapshot?.stopped ?? null;
  return {
    active: true,
    sessionId: report.sessionId,
    port: report.gdbPort,
    tclPort: report.tclPort,
    projectDir: report.projectDir,
    elfPath: report.elfPath,
    remainingMs: report.remainingMs,
    idleTtlMs: report.idleTtlMs,
    hardTtlMs: report.hardTtlMs,
    // 面板只展示预算/状态；ESP32 的断点表与 GDB 输出由 eval 与独立工具报告。
    breakpoints: { used: 0, limit: 0, remaining: 0 },
    watchpoints: { used: 0, limit: 0, remaining: 0 },
    hits: [],
    outputs: [],
    stop: legacyStopState(stopped, snapshot?.running === true),
    target: report.target,
    architecture: report.architecture,
    backend: "openocd-gdb",
    provider: "esp32",
    message: report.message,
  };
}

export interface Esp32PanelDeps {
  readonly subprocess: SubprocessService;
  readonly signal?: AbortSignal;
  readonly engine?: Esp32DebugEngine;
  /** 单测注入用；生产路径始终调用 ESP-IDF 启动解析器。 */
  readonly resolveLaunch?: typeof resolveEsp32DebugLaunch;
}

function isOpenOcdConfig(value: unknown): value is Esp32OpenOcdConfig {
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.every((item) => typeof item === "string" && item.trim() !== "");
  if (value !== null && typeof value === "object") {
    const raw = value as { files?: unknown; args?: unknown };
    return (raw.files === undefined || (Array.isArray(raw.files) && raw.files.every((item) => typeof item === "string")))
      && (raw.args === undefined || (Array.isArray(raw.args) && raw.args.every((item) => typeof item === "string")));
  }
  return false;
}

/** `/debug/session` 的 ESP32 版本：显式配置或工程 openocd.cfg，不擅自猜板型。 */
export async function esp32PanelStart(deps: Esp32PanelDeps, request: Record<string, unknown>): Promise<Esp32DebugSessionReport> {
  const engine = deps.engine ?? esp32DebugEngine;
  const projectDir = typeof request.projectDir === "string" ? request.projectDir.trim() : "";
  if (isEsp32MonitorActive()) {
    const conflict = esp32MonitorConflictMessage();
    return {
      ok: false, active: false, sessionId: "", owner: "", projectDir, target: "", architecture: "",
      idfVersion: "", idfRoot: "", gdbPath: "", openocdPath: "", gdbPort: 0, port: 0, tclPort: 0,
      remoteAttach: false, openocdActive: false, openocdPid: null, gdbPid: null, openocdArgs: [], openocdConfigFiles: [],
      configSource: "", elfPath: "", startedAt: 0, idleTtlMs: 0, hardTtlMs: 0, remainingMs: 0, state: "stopped",
      openocdLogTail: [], openocdStderrTail: [], gdbStderrTail: [], notes: [],
      errors: [conflict], message: "未启动调试会话：" + conflict,
    };
  }
  if (!isEsp32ConsoleProject(projectDir)) {
    return {
      ok: false, active: false, sessionId: "", owner: "", projectDir: "", target: "", architecture: "",
      idfVersion: "", idfRoot: "", gdbPath: "", openocdPath: "", gdbPort: 0, port: 0, tclPort: 0,
      remoteAttach: false, openocdActive: false, openocdPid: null, gdbPid: null, openocdArgs: [], openocdConfigFiles: [],
      configSource: "", elfPath: "", startedAt: 0, idleTtlMs: 0, hardTtlMs: 0, remainingMs: 0, state: "stopped",
      openocdLogTail: [], openocdStderrTail: [], gdbStderrTail: [], notes: [], errors: ["不是 ESP-IDF 工程"],
      message: "未启动调试会话：不是 ESP-IDF 工程",
    };
  }
  if (request.openocdConfig !== undefined && !isOpenOcdConfig(request.openocdConfig)) {
    return {
      ok: false, active: false, sessionId: "", owner: "", projectDir: "", target: "", architecture: "",
      idfVersion: "", idfRoot: "", gdbPath: "", openocdPath: "", gdbPort: 0, port: 0, tclPort: 0,
      remoteAttach: false, openocdActive: false, openocdPid: null, gdbPid: null, openocdArgs: [], openocdConfigFiles: [],
      configSource: "", elfPath: "", startedAt: 0, idleTtlMs: 0, hardTtlMs: 0, remainingMs: 0, state: "stopped",
      openocdLogTail: [], openocdStderrTail: [], gdbStderrTail: [], notes: [], errors: ["openocdConfig 格式无效"],
      message: "未启动调试会话：openocdConfig 必须是字符串、字符串数组或 { files, args }",
    };
  }
  const resolved = await (deps.resolveLaunch ?? resolveEsp32DebugLaunch)(deps.subprocess, {
    projectDir,
    ...(typeof request.target === "string" && request.target.trim() === "" ? {} : typeof request.target === "string" ? { target: request.target.trim() } : {}),
    ...(request.attach === true ? { attach: true } : {}),
    ...(typeof request.port === "number" ? { port: request.port } : {}),
    ...(request.openocdConfig !== undefined ? { openocdConfig: request.openocdConfig } : {}),
    ...(typeof request.gdbPath === "string" && request.gdbPath.trim() !== "" ? { gdbPath: request.gdbPath } : {}),
    ...(typeof request.openocdPath === "string" && request.openocdPath.trim() !== "" ? { openocdPath: request.openocdPath } : {}),
    ...(typeof request.idfPath === "string" && request.idfPath.trim() !== "" ? { idfPath: request.idfPath } : {}),
    ...(typeof request.elfPath === "string" && request.elfPath.trim() !== "" ? { elfPath: request.elfPath } : {}),
  }, deps.signal);
  if (!resolved.ok) {
    return {
      ok: false, active: false, sessionId: "", owner: "", projectDir: "", target: "", architecture: "",
      idfVersion: "", idfRoot: "", gdbPath: "", openocdPath: "", gdbPort: 0, port: 0, tclPort: 0,
      remoteAttach: false, openocdActive: false, openocdPid: null, gdbPid: null, openocdArgs: [], openocdConfigFiles: [],
      configSource: "", elfPath: "", startedAt: 0, idleTtlMs: 0, hardTtlMs: 0, remainingMs: 0, state: "stopped",
      openocdLogTail: [], openocdStderrTail: [], gdbStderrTail: [], notes: [], errors: [resolved.error],
      message: "未启动调试会话：" + resolved.error,
    };
  }
  return engine.start(resolved.value, {
    owner: ESP32_CONSOLE_OWNER,
    idleTtlMs: CONSOLE_IDLE_TTL_MS,
    hardTtlMs: CONSOLE_HARD_TTL_MS,
    ...(typeof request.port === "number" ? { port: request.port } : {}),
    ...(typeof request.tclPort === "number" ? { tclPort: request.tclPort } : {}),
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
}

function stopStateOf(report: Esp32DebugEvalReport): Record<string, unknown> {
  const running = report.state === "running";
  return legacyStopState(running ? null : report.stopped, running);
}

/**
 * `/debug/eval` 的 ESP32 版本。保留旧响应的字段，使调试台继续使用原有变量/栈/寄存器解析器。
 * 新引擎不接受任意 Python；面板探测全局变量时自动回落到白名单内的 echo+print。
 */
export async function esp32PanelEval(engine: Esp32DebugEngine, request: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const commands = Array.isArray(request.commands) ? request.commands.filter((item): item is string => typeof item === "string") : [];
  const python = commands.find((command) => /^\s*python(?:\.|-)?/iu.test(command));
  if (python !== undefined) {
    return {
      ok: false,
      output: "",
      message: "ESP32 调试台不执行任意 Python；已回落到只读 print 查询。",
      errors: ["命令被拒绝：调试台不执行 GDB Python"],
      durationMs: 0,
      remainingMs: engine.status().remainingMs,
      stopState: esp32PanelDebugStatus(engine).stop,
    };
  }
  const report = await engine.eval({
    ...(commands.length === 0 ? {} : { commands }),
    ...(typeof request.expression === "string" ? { expression: request.expression } : {}),
    ...(typeof request.timeoutMs === "number" ? { timeoutMs: request.timeoutMs } : {}),
  }, signal);
  return {
    ok: report.ok,
    output: report.output,
    message: report.message,
    errors: [...report.errors],
    durationMs: report.durationMs,
    remainingMs: report.remainingMs,
    stopState: stopStateOf(report),
  };
}

/** `/debug/touch`：续空闲租约，不改变总时长上限。 */
export function esp32PanelTouch(engine: Esp32DebugEngine = esp32DebugEngine): { ok: boolean; debug?: Record<string, unknown>; error?: string } {
  if (!engine.touch()) return { ok: false, error: "当前没有 ESP32 调试会话（先开始调试）" };
  return { ok: true, debug: esp32PanelDebugStatus(engine) };
}

export async function esp32PanelStop(engine: Esp32DebugEngine = esp32DebugEngine, reason = "面板关闭"): Promise<Record<string, unknown>> {
  const stopped = await engine.stop(reason);
  return { ...esp32PanelDebugStatus(engine), stopped: stopped.stopped, message: stopped.message };
}

function activeForConsole(engine: Esp32DebugEngine): string {
  const report = engine.status();
  return report.active ? "" : "当前没有 ESP32 调试会话（先在调试页开始调试）";
}

function asId(raw: unknown): number | null {
  const id = typeof raw === "number" ? raw : Number(raw);
  return Number.isInteger(id) && id >= 1 && id <= 9999 ? id : null;
}

function asExpression(raw: unknown, label: string): string | { error: string } {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text.length > 160) return { error: label + " 长度必须 ≤ 160" };
  if (text !== "" && !/^[A-Za-z0-9_ .()\[\]<>!&|=+*/%\-]+$/u.test(text)) {
    return { error: label + " 只接受 C 表达式字符（字母、数字、空格与 _ . ( ) [ ] < > ! & | = + - * / %）" };
  }
  return text;
}

function evalFailure(engine: Esp32DebugEngine, message: string): Record<string, unknown> {
  return {
    ok: false,
    output: "",
    message,
    errors: [message],
    durationMs: 0,
    remainingMs: engine.status().remainingMs,
    stopState: esp32PanelDebugStatus(engine).stop,
  };
}

/**
 * `/debug/breakpoints` 的 ESP32 版本。只构造固定语法的 GDB 命令；
 * 位置/条件/命中次数仍做与旧面板相同的输入校验，然后交给 ESP32 引擎白名单。
 */
export async function esp32PanelBreakpoints(engine: Esp32DebugEngine, request: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; breakpoints?: Record<string, unknown>; error?: string }> {
  const missing = activeForConsole(engine);
  if (missing !== "") return { ok: false, error: missing };
  const action = typeof request.action === "string" ? request.action : "";
  const run = async (commands: string[]): Promise<Esp32DebugEvalReport> => await engine.eval({ commands }, signal);
  if (action === "add") {
    const location = typeof request.location === "string" ? request.location.trim() : "";
    if (location === "" || location.length > 120 || !/^[A-Za-z0-9_.:$*/+\\\-]+$/u.test(location)) {
      return { ok: false, error: "location 只接受符号名或 文件:行（长度 1–120）" };
    }
    const condition = asExpression(request.condition, "condition");
    if (typeof condition !== "string") return { ok: false, error: condition.error };
    const rawHit = request.hitCount === undefined ? 0 : Number(request.hitCount);
    const hit = Number.isInteger(rawHit) && rawHit >= 0 && rawHit <= 100000 ? rawHit : null;
    if (hit === null) return { ok: false, error: "hitCount 必须是 0–100000 的整数" };
    // GDB 会拒绝重复位置/冲突的并发插断点；该操作与另一次 eval 通过引擎串行链执行。
    const first = await run(["break " + location]);
    if (!first.ok) return { ok: false, error: first.message };
    const matched = /Breakpoint\s+(\d+)/u.exec(first.output);
    const breakpointId = matched === null ? 0 : Number(matched[1]);
    const extras: string[] = [];
    if (condition !== "" && breakpointId > 0) extras.push("condition " + String(breakpointId) + " " + condition);
    if (hit > 0 && breakpointId > 0) extras.push("ignore " + String(breakpointId) + " " + String(hit));
    const second = extras.length === 0 ? null : await run(extras);
    if (second !== null && !second.ok) {
      if (breakpointId > 0) await run(["delete " + String(breakpointId)]);
      return { ok: false, error: second.message };
    }
    return {
      ok: true,
      breakpoints: {
        action, command: "break " + location,
        output: first.output + (second === null ? "" : "\n" + second.output),
        message: second === null ? first.message : second.message,
        breakpointId, condition, hitCount: hit,
        durationMs: first.durationMs + (second === null ? 0 : second.durationMs),
      },
    };
  }
  let command = "info breakpoints";
  if (action === "remove") {
    const id = asId(request.id);
    if (id === null) return { ok: false, error: "id 必须是 1–9999 的整数" };
    command = "delete " + String(id);
  } else if (action === "condition") {
    const id = asId(request.id);
    if (id === null) return { ok: false, error: "id 必须是 1–9999 的整数" };
    const condition = asExpression(request.condition, "condition");
    if (typeof condition !== "string") return { ok: false, error: condition.error };
    command = "condition " + String(id) + (condition === "" ? "" : " " + condition);
  } else if (action === "hitcount") {
    const id = asId(request.id);
    if (id === null) return { ok: false, error: "id 必须是 1–9999 的整数" };
    const rawHit = request.hitCount === undefined ? 0 : Number(request.hitCount);
    const hit = Number.isInteger(rawHit) && rawHit >= 0 && rawHit <= 100000 ? rawHit : null;
    if (hit === null) return { ok: false, error: "hitCount 必须是 0–100000 的整数" };
    command = "ignore " + String(id) + " " + String(hit);
  } else if (action === "enable") {
    const id = asId(request.id);
    if (id === null) return { ok: false, error: "id 必须是 1–9999 的整数" };
    command = (request.enabled === false ? "disable " : "enable ") + String(id);
  } else if (action === "watch") {
    const expr = asExpression(request.expression, "expression");
    if (typeof expr !== "string") return { ok: false, error: expr.error };
    if (expr === "") return { ok: false, error: "expression 不能为空（例如 g_work_loops）" };
    const kind = typeof request.kind === "string" ? request.kind : "write";
    if (kind !== "write" && kind !== "read" && kind !== "access") return { ok: false, error: "kind 必须是 write / read / access" };
    command = (kind === "read" ? "rwatch " : kind === "access" ? "awatch " : "watch ") + expr;
  } else if (action !== "list") {
    return { ok: false, error: "action 必须是 add / remove / list / condition / hitcount / enable / watch 之一" };
  }
  const report = await run([command]);
  if (!report.ok) return { ok: false, error: report.message };
  return {
    ok: true,
    breakpoints: { action, command, output: report.output, message: report.message, durationMs: report.durationMs },
  };
}

/** 面板监视只作用于 ESP32，不把表达式登记进 STM32 的全局监视表。 */
const esp32WatchState = createWatchState();

export function resetEsp32ConsoleWatchesForTest(): void {
  removeAllWatches(esp32WatchState);
  esp32WatchState.nextId = 1;
}

function watchView(entry: WatchEntry): Record<string, unknown> {
  return {
    id: entry.id,
    expression: entry.expression,
    kind: entry.kind,
    kindLabel: WATCH_KIND_LABELS[entry.kind],
    lastValue: entry.lastValue,
    lastAt: entry.lastAt,
    lastError: entry.lastError,
  };
}

function watchList(): Record<string, unknown> {
  return {
    entries: esp32WatchState.entries.map(watchView),
    budget: { used: esp32WatchState.entries.length, limit: MAX_WATCH_ENTRIES, remaining: Math.max(0, MAX_WATCH_ENTRIES - esp32WatchState.entries.length) },
    canAddWatchpoint: esp32DebugEngine.status().active,
    provider: "esp32",
  };
}

export function esp32PanelWatchList(): Record<string, unknown> {
  return watchList();
}

function watchEdit(ok: boolean, added: WatchEntry[], removed: WatchEntry[], errors: string[], message: string): Record<string, unknown> {
  return { ok, added: added.map(watchView), removed: removed.map(watchView), errors, message };
}

export async function esp32PanelWatchAdd(
  engine: Esp32DebugEngine,
  request: { kind?: unknown; expressions?: unknown },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const kind = typeof request.kind === "string" ? request.kind : "value";
  if (!isWatchKind(kind)) return watchEdit(false, [], [], ["kind 不认识：" + kind], "kind 必须是 value / write / read / access");
  const expressions = Array.isArray(request.expressions) ? request.expressions.filter((item): item is string => typeof item === "string") : [];
  if (expressions.length === 0) return watchEdit(false, [], [], ["没有表达式"], "没有表达式");
  if (kind === "value") {
    const added: WatchEntry[] = [];
    const errors: string[] = [];
    for (const expression of expressions) {
      const registered = registerWatch(esp32WatchState, expression, kind, Date.now());
      if (registered.entry === null) errors.push(registered.error);
      else added.push(registered.entry);
    }
    return watchEdit(errors.length === 0, added, [], errors, errors.length === 0 ? "已登记 " + String(added.length) + " 个 ESP32 值监视项" : "登记部分失败：" + (errors[0] ?? "表达式无效"));
  }
  const missing = activeForConsole(engine);
  if (missing !== "") return watchEdit(false, [], [], ["没有活动 ESP32 调试会话"], missing);
  const added: WatchEntry[] = [];
  const errors: string[] = [];
  const commandFor = (kind: WatchKind, expression: string): string => (kind === "read" ? "rwatch " : kind === "access" ? "awatch " : "watch ") + expression;
  for (const expression of expressions) {
    // registerWatch 先验表达式和上限；未安装 GDB 观察点前不占号。
    const registered = registerWatch(esp32WatchState, expression, kind, Date.now());
    if (registered.entry === null) {
      errors.push(registered.error);
      continue;
    }
    const entry = registered.entry;
    const report = await engine.eval({ commands: [commandFor(kind, expression)] }, signal);
    const number = report.ok ? parseWatchpointNumber(report.output) : null;
    if (number === null) {
      removeWatchByIds(esp32WatchState, [entry.id]);
      errors.push(expression + "：" + (report.ok ? "GDB 没有返回观察点编号" : report.message));
      continue;
    }
    entry.gdbNumber = number;
    added.push(entry);
  }
  return watchEdit(errors.length === 0, added, [], errors, errors.length === 0 ? "已安装 " + String(added.length) + " 个 ESP32 硬件观察点" : "安装部分失败：" + (errors[0] ?? "GDB 拒绝"));
}

export async function esp32PanelWatchRemove(engine: Esp32DebugEngine, ids: readonly number[], signal?: AbortSignal): Promise<Record<string, unknown>> {
  const wanted = ids.filter((id) => Number.isInteger(id) && id > 0);
  if (wanted.length === 0) return watchEdit(false, [], [], ["ids 必须是正整数数组"], "ids 必须是正整数数组");
  const removed: WatchEntry[] = [];
  const errors: string[] = [];
  for (const id of wanted) {
    const entry = esp32WatchState.entries.find((item) => item.id === id);
    if (entry === undefined) continue;
    if (entry.kind !== "value" && entry.gdbNumber > 0) {
      if (!engine.status().active) {
        errors.push(entry.expression + "：没有活动 ESP32 调试会话，无法删除 GDB 观察点");
        continue;
      }
      const report = await engine.eval({ commands: ["delete " + String(entry.gdbNumber)] }, signal);
      if (!report.ok) {
        errors.push(entry.expression + "：" + report.message);
        continue;
      }
    }
    removed.push(...removeWatchByIds(esp32WatchState, [id]));
  }
  return watchEdit(errors.length === 0, [], removed, errors, errors.length === 0 ? "已移除 " + String(removed.length) + " 个 ESP32 监视项" : "移除失败：" + (errors[0] ?? ""));
}

export async function esp32PanelWatchClear(engine: Esp32DebugEngine, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const ids = esp32WatchState.entries.map((entry) => entry.id);
  if (ids.length === 0) return watchEdit(true, [], [], [], "登记表已经是空的");
  return await esp32PanelWatchRemove(engine, ids, signal);
}

/** 值表达式统一用只读 print 采样；以 echo 分段后仍由同一个 MI 白名单执行。 */
export async function esp32PanelWatchSample(engine: Esp32DebugEngine, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const missing = activeForConsole(engine);
  if (missing !== "") return { ok: false, entries: [], samples: [], errors: [missing], message: missing };
  const snapshot = engine.consoleSnapshot();
  const wasRunning = snapshot?.running === true;
  const values = new Map<number, { value: string; error: string }>();
  const entries = sampledWatches(esp32WatchState);
  for (let offset = 0; offset < entries.length; offset += 12) {
    const chunk = entries.slice(offset, offset + 12);
    const commands: string[] = [];
    for (const entry of chunk) {
      commands.push("echo ===DSH:W" + String(entry.id) + "===\\n");
      commands.push("print " + entry.expression);
    }
    const report = await engine.eval({ commands }, signal);
    for (const [id, item] of parseWatchMarkers(report.output)) values.set(id, item);
    if (!report.ok) {
      for (const entry of chunk) if (!values.has(entry.id)) values.set(entry.id, { value: "", error: report.message });
    }
  }
  const now = Date.now();
  const samples = entries.map((entry) => {
    const previous = entry.lastValue;
    const found = values.get(entry.id) ?? { value: "", error: "没有采样结果" };
    recordWatchSample(entry, found.value, found.error, now);
    return {
      id: entry.id, expression: entry.expression, kind: entry.kind, kindLabel: WATCH_KIND_LABELS[entry.kind],
      value: found.value, previous, delta: formatWatchDelta(previous, found.value),
      ok: found.error === "", error: found.error, lastAt: now,
    };
  });
  if (wasRunning) {
    // 原来在跑就恢复运行；不等待下一次停止事件，让「采样」保持只读语义。
    await engine.eval({ commands: ["continue"], stopWaitMs: 0 }, signal);
  }
  const errors = samples.filter((item) => !item.ok).map((item) => item.expression + "：" + String(item.error));
  return {
    ok: errors.length === 0, entries: samples, samples, errors,
    message: entries.length === 0 ? "没有值监视表达式" : "已采样 " + String(samples.length) + " 项" + (wasRunning ? "（目标原在运行，已恢复运行）" : ""),
    hardware: hardwareWatchpoints(esp32WatchState).map(watchView),
  };
}
