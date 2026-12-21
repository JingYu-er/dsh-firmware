/**
 * ESP32 调试工具组：启动/查看会话、在会话内执行受限 GDB/MI 命令、关闭会话。
 *
 * 工具层只负责参数整理与展示；IDF 环境、target 架构、GDB/OpenOCD 选择和进程生命周期
 * 都在 engine/esp32/debug.ts。turn/end 清理由集成端调用 disposeEsp32DebugSessions()。
 */

import { resolve } from "node:path";
import type { DshContext, JsonSchema, ToolDefinition, ToolExec, ToolOutput, WorkingDirectoryService } from "../types.js";
import {
  ESP32_DEBUG_HELP,
  esp32DebugEngine,
  resolveEsp32DebugLaunch,
} from "../engine/esp32/debug.js";
import type {
  Esp32DebugEvalRequest,
  Esp32DebugEvalReport,
  Esp32DebugSessionReport,
  Esp32OpenOcdConfig,
} from "../engine/esp32/debug.js";
import { esp32MonitorConflictMessage, isEsp32MonitorActive } from "../engine/monitor/esp32-gdb.js";

export const ESP32_DEBUG_SESSION_TOOL = "esp32_debug_session";
export const ESP32_DEBUG_EVAL_TOOL = "esp32_debug_eval";
export const ESP32_DEBUG_STOP_TOOL = "esp32_debug_stop";

const genericOutput: ToolOutput = {
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      message: { type: "string" },
      report: { type: "object", additionalProperties: true },
    },
    required: ["message", "report"],
  },
  render: (_args, value) => [{ type: "text", text: (value as { message: string }).message }],
};

const OPENOCD_CONFIG_SCHEMA: JsonSchema = {
  description:
    "OpenOCD 配置（建议显式传）：字符串或字符串数组，每项可为配置文件路径（相对工程目录或 OpenOCD scripts，如 \"board/esp32s3-builtin.cfg\"），或以 - 开头的参数片段（如 \"-c 'adapter speed 10000'\"）；也可传 {files,args}。省略时只用工程根 openocd.cfg；仍无法确定板型会报需要配置，不猜板型。",
  oneOf: [
    { type: "string" },
    { type: "array", items: { type: "string" } },
    {
      type: "object",
      additionalProperties: false,
      properties: {
        files: { type: "array", items: { type: "string" } },
        args: { type: "array", items: { type: "string" } },
      },
    },
  ],
};

export const esp32DebugSessionSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    action: { type: "string", enum: ["start", "status"], description: "start=启动/覆盖会话；status=查看当前会话（不启动进程）。省略时：有 projectDir 视为 start，无 projectDir 视为 status。" },
    projectDir: { type: "string", description: "ESP-IDF 工程目录；start 时可省略，取会话工作目录。" },
    target: { type: "string", description: "IDF target（esp32、esp32s3、esp32c3 等）；省略时取工程 sdkconfig，仍无则按 esp32。" },
    port: { type: "number", description: "GDB TCP 端口（1–65535）。省略时从 3333 起找空闲端口顺延（最多尝试 10 个）；attach=true 时必填。" },
    tclPort: { type: "number", description: "可选 OpenOCD Tcl 端口（1–65535）；省略时禁用 tcl_port 与 telnet_port，不与 GDB 端口混用。" },
    openocdConfig: OPENOCD_CONFIG_SCHEMA,
    openocdArgs: { type: "array", items: { type: "string" }, description: "额外 OpenOCD 原始 argv（逐元素传入，不经 shell）。例如 [\"-c\", \"adapter speed 10000\"]。" },
    gdbPath: { type: "string", description: "可选 GDB 可执行文件绝对路径；省略时按 target 架构从 IDF 环境/PATH 选择 xtensa-esp-elf-gdb、xtensa-esp32-elf-gdb、riscv32-esp-elf-gdb 等。" },
    openocdPath: { type: "string", description: "可选 openocd-esp32 可执行文件绝对路径；省略时从 IDF 环境/PATH 查找。" },
    idleTtlMs: { type: "number", description: "空闲租约毫秒，默认 90000；1000–86400000 的整数。每次 eval 续租。" },
    hardTtlMs: { type: "number", description: "会话总时长上限毫秒，默认 600000；1000–86400000 的整数，不可通过 eval 续期。" },
    idfPath: { type: "string", description: "可选 ESP-IDF 根目录；省略时按 IDF_PATH 与常见安装位置查找。" },
    elfPath: { type: "string", description: "可选调试符号 .elf（相对工程目录或绝对路径）；省略时取 build 下产物。" },
    attach: { type: "boolean", description: "默认 false：启动本地 OpenOCD + GDB。true：不启动 OpenOCD，只让 GDB 附加到 127.0.0.1:port 上已有的 GDB server（此时 port 必填）。" },
  },
  required: [],
};

export const esp32DebugEvalSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    sessionId: { type: "string", description: "可选：要求与当前会话 ID 一致，避免误操作被覆盖后的新会话。" },
    mode: { type: "string", enum: ["cli", "mi"], description: "cli（默认）接受 GDB 控制台风格命令；mi 只接受受限 GDB/MI 命令（以 - 开头）。" },
    commands: { type: "array", items: { type: "string" }, description: "命令列表（最多 32 条，每条 ≤512 字符）。例如 [\"break app_main\", \"continue\", \"bt full\", \"info registers\"]；允许的命令与安全限制见 help。" },
    expression: { type: "string", description: "只读 GDB 表达式（≤512 字符），等价于 print；如 \"$pc\"、\"*(unsigned int*)0x3ffb0000\"。写内存/寄存器请用受控 set 命令。" },
    timeoutMs: { type: "number", description: "单次 eval 超时毫秒，默认 15000；100–120000 的整数。超时会终止整个会话并释放进程。" },
    stopWaitMs: { type: "number", description: "continue/next/step/finish 后等待停止事件的窗口，默认 3000；0 表示立即返回运行态。未停下不算失败。" },
  },
  required: [],
};

async function projectDirFor(ctx: DshContext, explicit: string | undefined, exec: ToolExec): Promise<string> {
  if (explicit !== undefined && explicit.trim() !== "") return resolve(explicit);
  const service = ctx.get<WorkingDirectoryService>("workingDirectory") ?? ctx.workingDirectory;
  if (service !== undefined && typeof service.ensure === "function") {
    try {
      const directory = await service.ensure(exec.agent, exec.signal);
      if (typeof directory === "string" && directory.trim() !== "") return resolve(directory);
    } catch {
      // 会话目录不可用时沿用宿主工具一致的回退，并在报告 projectDir 中保留实际路径。
    }
  }
  return process.cwd();
}

interface SessionArgs {
  action?: "start" | "status";
  projectDir?: string;
  target?: string;
  port?: number;
  tclPort?: number;
  openocdConfig?: Esp32OpenOcdConfig;
  openocdArgs?: string[];
  gdbPath?: string;
  openocdPath?: string;
  idleTtlMs?: number;
  hardTtlMs?: number;
  idfPath?: string;
  elfPath?: string;
  attach?: boolean;
}

interface EvalArgs {
  sessionId?: string;
  mode?: "cli" | "mi";
  commands?: string[];
  expression?: string;
  timeoutMs?: number;
  stopWaitMs?: number;
}

function sessionTool(ctx: DshContext): ToolDefinition {
  return {
    name: ESP32_DEBUG_SESSION_TOOL,
    description:
      "启动或查看 ESP32 调试会话（租约式，常驻 OpenOCD + GDB MI）。按已安装 IDF 的 target 事实（xtensa/riscv）选择正确架构的 GDB，OpenOCD 配置需用户显式提供或使用工程根 openocd.cfg；无法确定板型时明确报需要配置，不猜板型。启动后 GDB 通过 target extended-remote 连接本机所分配的 GDB 端口（默认 3333 起，占用则顺延）。不自动烧录、不写 eFuse。调用 esp32_debug_session {action:\"status\"} 查看状态；用 esp32_debug_eval 执行命令，esp32_debug_stop 释放。",
    parameters: esp32DebugSessionSchema,
    timeoutMs: 120_000,
    isConcurrencySafe: () => false,
    output: genericOutput,
    execute: async (rawArgs: SessionArgs | undefined, exec: ToolExec) => {
      const args = rawArgs ?? {};
      const startSpecific = args.target !== undefined || args.port !== undefined || args.tclPort !== undefined
        || args.openocdConfig !== undefined || args.openocdArgs !== undefined || args.gdbPath !== undefined
        || args.openocdPath !== undefined || args.idleTtlMs !== undefined || args.hardTtlMs !== undefined
        || args.idfPath !== undefined || args.elfPath !== undefined || args.attach !== undefined;
      const action: "start" | "status" = args.action === "status"
        ? "status"
        : args.action === "start"
          ? "start"
          : args.projectDir !== undefined || startSpecific ? "start" : "status";
      if (action === "status") {
        await esp32DebugEngine.sweepExpired();
        const report = esp32DebugEngine.status();
        return { message: report.message, report };
      }
      const projectDir = await projectDirFor(ctx, args.projectDir, exec);
      if (isEsp32MonitorActive()) {
        const conflict = esp32MonitorConflictMessage();
        const report: Esp32DebugSessionReport = {
          ok: false, active: false, sessionId: "", owner: "", projectDir, target: args.target ?? "",
          architecture: "", idfVersion: "", idfRoot: "", gdbPath: "", openocdPath: "", gdbPort: 0, port: 0, tclPort: 0,
          remoteAttach: args.attach === true, openocdActive: false, openocdPid: null, gdbPid: null,
          openocdArgs: [], openocdConfigFiles: [], configSource: "", elfPath: "",
          startedAt: 0, idleTtlMs: 0, hardTtlMs: 0, remainingMs: 0, state: "unknown",
          openocdLogTail: [], openocdStderrTail: [], gdbStderrTail: [], notes: [],
          errors: [conflict], message: "未启动 ESP32 调试会话：" + conflict,
        };
        return { message: report.message, report };
      }
      const launch = await resolveEsp32DebugLaunch(ctx.subprocess, {
        projectDir,
        ...(args.target === undefined ? {} : { target: args.target }),
        ...(args.attach === undefined ? {} : { attach: args.attach }),
        ...(args.gdbPath === undefined ? {} : { gdbPath: args.gdbPath }),
        ...(args.openocdPath === undefined ? {} : { openocdPath: args.openocdPath }),
        ...(args.openocdConfig === undefined ? {} : { openocdConfig: args.openocdConfig }),
        ...(args.openocdArgs === undefined ? {} : { openocdArgs: args.openocdArgs }),
        ...(args.idfPath === undefined ? {} : { idfPath: args.idfPath }),
        ...(args.elfPath === undefined ? {} : { elfPath: args.elfPath }),
      }, exec.signal);
      if (!launch.ok) {
        const report: Esp32DebugSessionReport = {
          ok: false, active: false, sessionId: "", owner: "", projectDir, target: args.target ?? "",
          architecture: "", idfVersion: "", idfRoot: "", gdbPath: "", openocdPath: "", gdbPort: 0, port: 0, tclPort: 0,
          remoteAttach: args.attach === true, openocdActive: false, openocdPid: null, gdbPid: null,
          openocdArgs: [], openocdConfigFiles: [], configSource: "", elfPath: "",
          startedAt: 0, idleTtlMs: 0, hardTtlMs: 0, remainingMs: 0, state: "unknown",
          openocdLogTail: [], openocdStderrTail: [], gdbStderrTail: [], notes: [],
          errors: [launch.error], message: "未启动 ESP32 调试会话：" + launch.error,
        };
        return { message: report.message, report };
      }
      const report = await esp32DebugEngine.start(launch.value, {
        ...(args.port === undefined ? {} : { port: args.port }),
        ...(args.tclPort === undefined ? {} : { tclPort: args.tclPort }),
        ...(args.idleTtlMs === undefined ? {} : { idleTtlMs: args.idleTtlMs }),
        ...(args.hardTtlMs === undefined ? {} : { hardTtlMs: args.hardTtlMs }),
        ...(exec.agent?.id === undefined ? {} : { owner: exec.agent.id }),
        signal: exec.signal,
      });
      return { message: report.message, report };
    },
  };
}

function evalTool(): ToolDefinition {
  return {
    name: ESP32_DEBUG_EVAL_TOOL,
    description:
      "在 ESP32 调试会话内执行受限 GDB/MI 或 CLI 命令与只读表达式，返回结构化 output/errors/stopped。支持 halt/continue/step/next/reset、break/watch、backtrace、info locals、读寄存器与内存、受控写寄存器/内存、表达式求值。命令白名单拒绝 shell/python/load/source/monitor flash|efuse 等；单次最多 32 条、每条 ≤512 字符、超时终止会话。无参数或 help 返回可用命令帮助。continue/next/step 在 stopWaitMs 内未停下返回 state=running，不报错；随后读取类命令会先自动 interrupt。",
    parameters: esp32DebugEvalSchema,
    timeoutMs: 150_000,
    isConcurrencySafe: () => false,
    output: genericOutput,
    execute: async (rawArgs: EvalArgs | undefined, exec: ToolExec) => {
      const args = rawArgs ?? {};
      if (args.mode !== undefined && args.mode !== "cli" && args.mode !== "mi") {
        const report: Esp32DebugEvalReport = {
          ok: false, sessionId: "", state: "unknown", output: ESP32_DEBUG_HELP, errors: ["mode 只能是 cli 或 mi"], stopped: null,
          results: [], durationMs: 0, remainingMs: 0, message: "未执行：mode 非法。",
        };
        return { message: report.message, report };
      }
      const request: Esp32DebugEvalRequest = {
        ...(args.sessionId === undefined ? {} : { sessionId: args.sessionId }),
        ...(args.commands === undefined ? {} : { commands: args.commands }),
        ...(args.expression === undefined ? {} : { expression: args.expression }),
        ...(args.mode === undefined ? {} : { mode: args.mode }),
        ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
        ...(args.stopWaitMs === undefined ? {} : { stopWaitMs: args.stopWaitMs }),
      };
      const report = await esp32DebugEngine.eval(request, exec.signal);
      return { message: report.message, report };
    },
  };
}

function stopTool(): ToolDefinition {
  return {
    name: ESP32_DEBUG_STOP_TOOL,
    description:
      "立即关闭当前 ESP32 调试会话，终止 GDB 与本地 OpenOCD 并释放探针/GDB 端口。没有会话时幂等返回 stopped=false。turn 结束时由集成端调用 disposeEsp32DebugSessions() 或本工具自动清理。",
    parameters: { type: "object", additionalProperties: false, properties: {}, required: [] },
    timeoutMs: 30_000,
    isConcurrencySafe: () => false,
    output: genericOutput,
    execute: async () => {
      const report = await esp32DebugEngine.stop("调用方显式要求关闭");
      return { message: report.message, report };
    },
  };
}

/** 返回可直接并入 esp32ToolDefinitions() 的三件套工具定义。 */
export function esp32DebugToolDefinitions(_ctx: DshContext): readonly ToolDefinition[] {
  return [sessionTool(_ctx), evalTool(), stopTool()];
}

export function registerEsp32DebugTools(ctx: DshContext): void {
  for (const tool of esp32DebugToolDefinitions(ctx)) ctx.tools.register(tool);
}

/** 供集成端在 turn/end、插件卸载或 provider 切换时调用；幂等关闭会话并清理定时器。 */
export async function disposeEsp32DebugSessions(reason = "回合结束或插件卸载", options?: { skipOwner?: string }): Promise<{ ok: boolean; stopped: boolean; message: string }> {
  const report = await esp32DebugEngine.disposeAll(reason, options);
  return { ok: report.ok, stopped: report.stopped, message: report.message };
}
