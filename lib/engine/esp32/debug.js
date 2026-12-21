/**
 * ESP32 调试引擎：按已安装 ESP-IDF 的 target 事实选择 GDB/OpenOCD，管理租约式会话。
 *
 * 与 STM32 调试分开维护：ESP32 的架构（xtensa / riscv）与工具链前缀、OpenOCD 板级配置
 * 都来自本机安装的官方文件与 IDF 环境，不复用 Cortex-M/F1 的硬编码限制，也不擅自定义板型。
 * 进程通过可注入的 runner 启动，单测用假进程即可覆盖完整生命周期；生产路径真正驱动
 * xtensa-esp32-elf-gdb / riscv32-esp-elf-gdb 与 openocd-esp32。
 */
import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import net from "node:net";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { formatStopLocation, parseMiLine } from "../gdb-mi.js";
import { exportEspIdfEnvironment, findEspIdf, isFound, mergedEnvironment, } from "./environment.js";
import { inspectEsp32Project } from "./project.js";
import { deriveEspTargetFacts } from "./target-facts.js";
export const ESP32_DEBUG_DEFAULT_GDB_PORT = 3333;
export const ESP32_DEBUG_PORT_SCAN_ATTEMPTS = 10;
export const ESP32_DEBUG_DEFAULT_IDLE_TTL_MS = 90_000;
export const ESP32_DEBUG_DEFAULT_HARD_TTL_MS = 10 * 60_000;
export const ESP32_DEBUG_MIN_TTL_MS = 1_000;
export const ESP32_DEBUG_MAX_TTL_MS = 24 * 60 * 60_000;
export const ESP32_DEBUG_DEFAULT_EVAL_TIMEOUT_MS = 15_000;
export const ESP32_DEBUG_MIN_EVAL_TIMEOUT_MS = 100;
export const ESP32_DEBUG_MAX_EVAL_TIMEOUT_MS = 120_000;
export const ESP32_DEBUG_MAX_COMMANDS = 32;
export const ESP32_DEBUG_MAX_COMMAND_CHARS = 512;
export const ESP32_DEBUG_MAX_OUTPUT_CHARS = 64 * 1024;
const LOG_LINE_LIMIT = 180;
const DIAGNOSTIC_TAIL_LINES = 32;
/** 默认 runner：argv 数组直接启动，不经 shell；输出保留 stdout/stderr 原始分片。 */
export const nodeDebugProcessRunner = {
    spawn(spec, callbacks) {
        const child = spawn(spec.argv[0], spec.argv.slice(1), {
            cwd: spec.cwd,
            env: spec.env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
        });
        let exited = false;
        let resolveExit = () => undefined;
        const exitPromise = new Promise((done) => {
            resolveExit = done;
        });
        const finish = (code, signal, error) => {
            if (exited)
                return;
            exited = true;
            callbacks.onExit(code, signal, error);
            resolveExit();
        };
        child.on("error", (error) => finish(null, null, error.message));
        child.on("close", (code, signal) => finish(code, signal === undefined ? null : String(signal)));
        child.stdout?.on("data", (chunk) => callbacks.onStdout(chunk.toString()));
        child.stderr?.on("data", (chunk) => callbacks.onStderr(chunk.toString()));
        return {
            pid: child.pid,
            writeStdin(text) {
                try {
                    child.stdin?.write(text);
                    return true;
                }
                catch {
                    return false;
                }
            },
            kill() {
                if (exited)
                    return;
                try {
                    child.kill();
                }
                catch {
                    // 进程可能已经退出；waitForExit 会结算。
                }
                const timer = setTimeout(() => {
                    if (exited)
                        return;
                    try {
                        child.kill("SIGKILL");
                    }
                    catch {
                        // 忽略已结束进程的二次终止失败。
                    }
                }, 1_500);
                timer.unref?.();
            },
            waitForExit() {
                return exitPromise;
            },
        };
    },
};
function isDirectory(path) {
    try {
        return statSync(path).isDirectory();
    }
    catch {
        return false;
    }
}
function isFile(path) {
    try {
        return statSync(path).isFile();
    }
    catch {
        return false;
    }
}
function stripAnsi(text) {
    return text.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, "");
}
function pathValueOf(env) {
    return env["PATH"] ?? env["Path"] ?? "";
}
function findInEnvPath(env, names) {
    for (const dir of pathValueOf(env).split(delimiter)) {
        if (dir.trim() === "")
            continue;
        for (const name of names) {
            const candidate = join(dir, name);
            if (isFile(candidate))
                return candidate;
        }
    }
    return null;
}
function delay(ms) {
    return new Promise((done) => {
        setTimeout(done, ms);
    });
}
function signalAborted(signal) {
    return signal?.aborted === true;
}
async function waitForCondition(predicate, timeoutMs, signal) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
        if (predicate())
            return "ready";
        if (signal?.aborted === true)
            return "aborted";
        if (Date.now() >= deadline)
            return "timeout";
        await delay(20);
    }
}
async function waitForExitWithTimeout(handle, timeoutMs = 3_000) {
    await Promise.race([
        handle.waitForExit().catch(() => undefined),
        new Promise((done) => {
            setTimeout(done, timeoutMs);
        }),
    ]);
}
function appendLineBuffer(lines, partial, chunk) {
    const text = stripAnsi(partial + chunk);
    const parts = text.split(/\r?\n/u);
    const rest = parts.pop() ?? "";
    for (const part of parts) {
        const line = part.replace(/\r$/u, "");
        if (line.trim() !== "") {
            lines.push(line);
            while (lines.length > LOG_LINE_LIMIT)
                lines.shift();
        }
    }
    return rest;
}
function tailLines(lines, count = DIAGNOSTIC_TAIL_LINES) {
    return lines.slice(-count);
}
function truncateOutput(text, max = ESP32_DEBUG_MAX_OUTPUT_CHARS) {
    if (text.length <= max)
        return text;
    return "…（输出已截断，保留末尾 " + String(max) + " 字符）\n" + text.slice(text.length - max);
}
// ---------------------------------------------------------------------------
// 端口与 OpenOCD 配置
// ---------------------------------------------------------------------------
export function isValidTcpPort(value) {
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}
/** 仅探测本机回环地址是否有进程在监听（绑定失败视为被占用）。 */
export function isLocalPortFree(port, timeoutMs = 500) {
    return new Promise((done) => {
        let settled = false;
        const finish = (free) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            try {
                server.close();
            }
            catch {
                // 已关闭。
            }
            done(free);
        };
        const server = net.createServer();
        server.once("error", () => finish(false));
        server.once("listening", () => {
            server.close(() => finish(true));
        });
        const timer = setTimeout(() => finish(false), timeoutMs);
        timer.unref?.();
        server.listen({ host: "127.0.0.1", port, exclusive: true });
    });
}
export async function pickEsp32DebugPort(preferred = ESP32_DEBUG_DEFAULT_GDB_PORT, isFree = isLocalPortFree, attempts = ESP32_DEBUG_PORT_SCAN_ATTEMPTS) {
    for (let offset = 0; offset < attempts; offset += 1) {
        const port = preferred + offset;
        if (port > 65535)
            break;
        if (await isFree(port))
            return port;
    }
    return null;
}
/** 解析显式传入的 OpenOCD 参数片段；只处理引号/转义，不执行变量展开或 shell。 */
export function splitOpenOcdArgString(text) {
    const tokens = [];
    let current = "";
    let quote = null;
    let hasToken = false;
    for (let index = 0; index < text.length; index += 1) {
        const ch = text[index];
        if (quote !== null) {
            if (ch === quote) {
                quote = null;
            }
            else if (ch === "\\" && quote === '"' && index + 1 < text.length) {
                index += 1;
                current += text[index];
            }
            else {
                current += ch;
            }
            hasToken = true;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            hasToken = true;
        }
        else if (/\s/u.test(ch)) {
            if (hasToken) {
                tokens.push(current);
                current = "";
                hasToken = false;
            }
        }
        else if (ch === "\\" && index + 1 < text.length) {
            index += 1;
            current += text[index];
            hasToken = true;
        }
        else {
            current += ch;
            hasToken = true;
        }
    }
    if (quote !== null)
        return null;
    if (hasToken)
        tokens.push(current);
    return tokens;
}
function hasControlChars(text) {
    return /[\u0000-\u001f\u007f]/u.test(text);
}
function openOcdPathForArg(path) {
    return path.replaceAll("\\", "/");
}
/** 显式相对配置路径先相对工程目录解析，再逐级向工作区父目录查找。 */
function resolveRelativeOpenOcdFile(entry, projectDir) {
    if (isAbsolute(entry))
        return isFile(entry) ? resolve(entry) : null;
    let directory = resolve(projectDir);
    for (;;) {
        const candidate = resolve(directory, entry);
        if (isFile(candidate))
            return candidate;
        const parent = dirname(directory);
        if (parent === directory)
            return null;
        directory = parent;
    }
}
function classifyOpenOcdConfig(input) {
    const files = [];
    const rawArgs = [];
    const pushEntry = (entry) => {
        if (typeof entry !== "string" || entry.trim() === "" || hasControlChars(entry))
            return false;
        const text = entry.trim();
        if (text.startsWith("-")) {
            const tokens = splitOpenOcdArgString(text);
            if (tokens === null || tokens.length === 0)
                return false;
            rawArgs.push(...tokens);
        }
        else {
            files.push(text);
        }
        return true;
    };
    if (input === undefined)
        return { files, rawArgs };
    if (typeof input === "string") {
        if (!pushEntry(input))
            return null;
        return { files, rawArgs };
    }
    if (Array.isArray(input)) {
        for (const item of input)
            if (!pushEntry(item))
                return null;
        return { files, rawArgs };
    }
    if (typeof input === "object" && input !== null) {
        const value = input;
        if (value.files !== undefined) {
            if (!Array.isArray(value.files))
                return null;
            for (const item of value.files)
                if (!pushEntry(item))
                    return null;
        }
        if (value.args !== undefined) {
            if (!Array.isArray(value.args))
                return null;
            for (const item of value.args) {
                if (typeof item !== "string" || item === "" || hasControlChars(item) || item.includes("\u0000"))
                    return null;
                if (item.trimStart().startsWith("-") && /\s/u.test(item.trim())) {
                    const tokens = splitOpenOcdArgString(item);
                    if (tokens === null || tokens.length === 0)
                        return null;
                    rawArgs.push(...tokens);
                }
                else {
                    rawArgs.push(item);
                }
            }
        }
        return { files, rawArgs };
    }
    return null;
}
/** 从 OpenOCD 安装目录或已导出环境推导 scripts 根目录。 */
export function findOpenOcdScriptsDir(openocdPath, env = {}) {
    const fromEnv = env["OPENOCD_SCRIPTS"];
    if (typeof fromEnv === "string" && fromEnv.trim() !== "" && isDirectory(fromEnv))
        return resolve(fromEnv);
    if (openocdPath === "")
        return null;
    const candidate = resolve(dirname(openocdPath), "..", "share", "openocd", "scripts");
    return isDirectory(candidate) ? candidate : null;
}
/** 只列出与 target 名称严格对应的板级配置，作为建议；不会自动选中任何一个。 */
export function suggestOpenOcdBoardConfigs(scriptsDir, target) {
    if (scriptsDir === null)
        return [];
    const boardDir = join(scriptsDir, "board");
    let names = [];
    try {
        names = readdirSync(boardDir).filter((name) => name.endsWith(".cfg"));
    }
    catch {
        return [];
    }
    const pattern = new RegExp("^" + target.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&") + "(?:[-_.]|$)", "u");
    const matched = names.filter((name) => pattern.test(name)).sort();
    const list = matched.length > 0 ? matched : names.slice().sort();
    return list.slice(0, 24).map((name) => "board/" + name);
}
/**
 * 生成 OpenOCD argv。没有显式配置时只采用工程根目录的 openocd.cfg；
 * 仍不能确定板型就返回 configRequired，不擅自选择某块开发板的 cfg。
 */
export function planEsp32OpenOcd(input) {
    const classified = classifyOpenOcdConfig(input.openocdConfig);
    if (classified === null) {
        return { ok: false, error: "openocdConfig 格式无效：每一项必须是配置文件路径或以 - 开头的 OpenOCD 参数片段。", configRequired: false, suggestions: [] };
    }
    const files = [...classified.files];
    const extraArgs = [...classified.rawArgs];
    if (input.openocdArgs !== undefined) {
        if (!Array.isArray(input.openocdArgs)) {
            return { ok: false, error: "openocdArgs 必须是字符串数组，每个元素是一个 OpenOCD 参数。", configRequired: false, suggestions: [] };
        }
        for (const token of input.openocdArgs) {
            if (typeof token !== "string" || token === "" || hasControlChars(token)) {
                return { ok: false, error: "openocdArgs 含空值或控制字符。", configRequired: false, suggestions: [] };
            }
            extraArgs.push(token);
        }
    }
    let configSource = "explicit";
    if (files.length === 0 && extraArgs.length === 0) {
        if (isFile(join(input.projectDir, "openocd.cfg"))) {
            files.push("openocd.cfg");
            configSource = "project-openocd.cfg";
        }
        else {
            const suggestions = suggestOpenOcdBoardConfigs(input.scriptsDir ?? null, input.target);
            const hint = suggestions.length > 0 ? "当前 OpenOCD scripts 中可用的配置：" + suggestions.join("、") : "可在安装的 openocd-esp32/share/openocd/scripts/board 下查看配置。";
            return {
                ok: false,
                configRequired: true,
                suggestions,
                error: "缺少 OpenOCD 配置：无法从工程确定具体 " + input.target + " 板型或调试探针，未启动 OpenOCD。请传 openocdConfig（例如 \"board/" + input.target + "-builtin.cfg\" 或对应板级 cfg），或在工程根目录提供 openocd.cfg。" + hint,
            };
        }
    }
    else if (files.length === 0) {
        configSource = "explicit-args";
    }
    const resolvedFiles = files.map((entry) => {
        const local = resolveRelativeOpenOcdFile(entry, input.projectDir);
        if (local !== null)
            return openOcdPathForArg(local);
        return openOcdPathForArg(entry);
    });
    const tclPort = input.tclPort === undefined || input.tclPort === null ? null : input.tclPort;
    const argv = [input.openocdPath];
    for (const file of resolvedFiles)
        argv.push("-f", file);
    argv.push(...extraArgs);
    argv.push("-c", "gdb_port " + String(input.gdbPort));
    argv.push("-c", tclPort === null ? "tcl_port disabled" : "tcl_port " + String(tclPort));
    argv.push("-c", "telnet_port disabled");
    return { ok: true, argv, configFiles: resolvedFiles, extraArgs, configSource, tclPort };
}
// ---------------------------------------------------------------------------
// 工具链选择
// ---------------------------------------------------------------------------
export function gdbExecutableCandidates(facts) {
    const names = [];
    const add = (name) => {
        if (name !== "" && !names.includes(name))
            names.push(name);
    };
    const prefix = facts.toolchainPrefix.trim();
    if (prefix !== "") {
        add(prefix + "gdb.exe");
        add(prefix + "gdb");
    }
    const architecture = facts.architecture.toLowerCase();
    if (architecture.includes("xtensa")) {
        add("xtensa-esp-elf-gdb.exe");
        add("xtensa-esp-elf-gdb-no-python.exe");
        add("xtensa-esp-elf-gdb");
    }
    else if (architecture.includes("riscv")) {
        add("riscv32-esp-elf-gdb.exe");
        add("riscv32-esp-elf-gdb-no-python.exe");
        add("riscv32-esp-elf-gdb");
    }
    return names;
}
function gdbToolBinDirs(toolsRoot, architecture) {
    const toolsDir = join(toolsRoot, "tools");
    const wanted = architecture.toLowerCase().includes("riscv") ? "riscv" : "xtensa";
    let toolNames = [];
    try {
        toolNames = readdirSync(toolsDir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && entry.name.toLowerCase().includes("gdb") && entry.name.toLowerCase().includes(wanted))
            .map((entry) => entry.name)
            .sort()
            .reverse();
    }
    catch {
        return [];
    }
    const bins = [];
    for (const toolName of toolNames) {
        const toolDir = join(toolsDir, toolName);
        let versions = [];
        try {
            versions = readdirSync(toolDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().reverse();
        }
        catch {
            continue;
        }
        for (const version of versions) {
            const versionDir = join(toolDir, version);
            try {
                for (const entry of readdirSync(versionDir, { withFileTypes: true })) {
                    if (!entry.isDirectory())
                        continue;
                    const bin = join(versionDir, entry.name, "bin");
                    if (isDirectory(bin))
                        bins.push(bin);
                }
            }
            catch {
                // 无权限或布局不同：继续查下一个版本。
            }
            const directBin = join(versionDir, "bin");
            if (isDirectory(directBin))
                bins.push(directBin);
        }
    }
    return bins;
}
function openOcdToolBinDirs(toolsRoot) {
    const toolsDir = join(toolsRoot, "tools");
    let toolNames = [];
    try {
        toolNames = readdirSync(toolsDir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && entry.name.toLowerCase().includes("openocd"))
            .map((entry) => entry.name)
            .sort()
            .reverse();
    }
    catch {
        return [];
    }
    const bins = [];
    for (const toolName of toolNames) {
        const toolDir = join(toolsDir, toolName);
        let versions = [];
        try {
            versions = readdirSync(toolDir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort().reverse();
        }
        catch {
            continue;
        }
        for (const version of versions) {
            const versionDir = join(toolDir, version);
            try {
                for (const entry of readdirSync(versionDir, { withFileTypes: true })) {
                    if (!entry.isDirectory())
                        continue;
                    const bin = join(versionDir, entry.name, "bin");
                    if (isDirectory(bin))
                        bins.push(bin);
                }
            }
            catch {
                // 继续其它版本。
            }
            const directBin = join(versionDir, "bin");
            if (isDirectory(directBin))
                bins.push(directBin);
        }
    }
    return bins;
}
export function resolveEsp32GdbPath(env, facts, explicitPath) {
    if (explicitPath !== undefined && explicitPath.trim() !== "") {
        const abs = resolve(explicitPath.trim());
        if (isFile(abs))
            return { ok: true, path: abs, searched: [abs] };
        return { ok: false, error: "gdbPath 不存在或不是文件：" + abs, searched: [abs] };
    }
    const candidates = gdbExecutableCandidates(facts);
    if (candidates.length === 0) {
        return { ok: false, error: "已安装 IDF 的 target facts 未给出可识别的架构前缀（" + facts.architecture + "），无法选择 GDB。", searched: [] };
    }
    const fromPath = findInEnvPath(env, candidates);
    if (fromPath !== null)
        return { ok: true, path: fromPath, searched: candidates };
    const toolsRoot = env["IDF_TOOLS_PATH"];
    const searched = [...candidates];
    if (typeof toolsRoot === "string" && toolsRoot.trim() !== "") {
        for (const bin of gdbToolBinDirs(resolve(toolsRoot), facts.architecture)) {
            for (const name of candidates) {
                const candidate = join(bin, name);
                searched.push(candidate);
                if (isFile(candidate))
                    return { ok: true, path: candidate, searched };
            }
        }
    }
    return {
        ok: false,
        searched,
        error: "未找到适配 target " + facts.target + "（" + facts.architecture + "）的 GDB；候选可执行名：" + candidates.join("、") + "。已检查 IDF 导出的 PATH 与 IDF_TOOLS_PATH/tools；请运行 ESP-IDF install.ps1 补装对应 GDB，或显式传 gdbPath。",
    };
}
export function resolveEsp32OpenOcdPath(env, explicitPath) {
    if (explicitPath !== undefined && explicitPath.trim() !== "") {
        const abs = resolve(explicitPath.trim());
        if (isFile(abs))
            return { ok: true, path: abs, searched: [abs] };
        return { ok: false, error: "openocdPath 不存在或不是文件：" + abs, searched: [abs] };
    }
    const names = ["openocd.exe", "openocd"];
    const fromPath = findInEnvPath(env, names);
    if (fromPath !== null)
        return { ok: true, path: fromPath, searched: names };
    const toolsRoot = env["IDF_TOOLS_PATH"];
    const searched = [...names];
    if (typeof toolsRoot === "string" && toolsRoot.trim() !== "") {
        for (const bin of openOcdToolBinDirs(resolve(toolsRoot))) {
            for (const name of names) {
                const candidate = join(bin, name);
                searched.push(candidate);
                if (isFile(candidate))
                    return { ok: true, path: candidate, searched };
            }
        }
    }
    return {
        ok: false,
        searched,
        error: "未找到 OpenOCD（openocd-esp32）。已检查 IDF 导出的 PATH 与 IDF_TOOLS_PATH/tools；请运行 ESP-IDF install.ps1，或显式传 openocdPath。",
    };
}
/** 从 OpenOCD 启动日志中取各服务监听端口；解析不到返回 0。 */
export function parseOpenOcdLogPorts(text) {
    const ports = { gdb: 0, tcl: 0, telnet: 0 };
    for (const match of text.matchAll(/listening on port (\d+) for ([a-z]+) connections/giu)) {
        const port = Number(match[1]);
        const service = (match[2] ?? "").toLowerCase();
        if (!Number.isFinite(port) || port <= 0 || port > 65535)
            continue;
        if (service === "gdb" && ports.gdb === 0)
            ports.gdb = port;
        else if (service === "tcl" && ports.tcl === 0)
            ports.tcl = port;
        else if (service === "telnet" && ports.telnet === 0)
            ports.telnet = port;
    }
    return ports;
}
// ---------------------------------------------------------------------------
// 命令白名单与帮助
// ---------------------------------------------------------------------------
export const ESP32_DEBUG_HELP = [
    "ESP32 调试 eval 命令（默认 mode=cli；mode=mi 接收受限 GDB/MI 命令）：",
    "  运行控制：continue | next | step | nexti | stepi | finish | interrupt",
    "  复位/暂停：halt | resume | reset halt | reset run | monitor halt | monitor resume | monitor reset halt | monitor reset run",
    "  断点/观察点：break main | tbreak func | delete 1 | disable 1 | enable 1 | watch var | rwatch var | awatch var | info breakpoints",
    "  查看现场：bt | info registers | info all-registers | info locals | info args | frame N | list | p/x expr | expression:\"$pc\"",
    "  读内存：x/4wx 0x3ffb0000 | x/16bx &buffer",
    "  受控写入：set $pc = 0x400d0000 | set {unsigned int}0x3ffb0000 = 0x12345678 | set *(unsigned int*)0x3ffb0000 = 0x12345678 | set var x = 1",
    "  受限 MI：-data-evaluate-expression \"$pc\" | -stack-list-frames | -data-list-register-values x | -data-read-memory-bytes 0x3ffb0000 16",
    "禁止 shell、python、load、source、monitor flash/efuse 等命令；expression 为只读求值，写入只能走受控 set / -data-write-memory-bytes。",
    "注意：reset run / resume / continue 未在 stopWaitMs 内停下时返回 state=running，随后读取类命令会先自动 interrupt。",
].join("\n");
function badCommand(reason) {
    return { ok: false, error: "命令被拒绝：" + reason + "。使用 help 查看允许的命令。" };
}
function validateSetCommand(command) {
    if (!/^set\b/u.test(command))
        return null;
    const patterns = [
        /^set\s+\$[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.+)$/u,
        /^set\s+var\s+[A-Za-z_][A-Za-z0-9_.]*\s*=\s*(.+)$/u,
        /^set\s+\*\(\s*[A-Za-z_][A-Za-z0-9_\s]*\s*\*\s*\)\s*0x[0-9a-fA-F]+\s*=\s*(.+)$/u,
        /^set\s+\{[A-Za-z_][A-Za-z0-9_\s]*\}\s*0x[0-9a-fA-F]+\s*=\s*(.+)$/u,
    ];
    for (const pattern of patterns) {
        const match = pattern.exec(command);
        if (match === null)
            continue;
        const value = (match[1] ?? "").trim();
        if (value === "" || !/^[A-Za-z0-9_$+\-*/%<>&|^~. \t]+$/u.test(value)) {
            return badCommand("写入值只允许寄存器/符号与简单字面量表达式（不允许函数调用、引号或括号）");
        }
        return { ok: true, value: { command, mode: "cli", action: "console" } };
    }
    return badCommand("仅允许 set $reg = 常量/寄存器、set var 变量 = 简单值、set {type}0xADDR = 简单值、set *(type*)0xADDR = 简单值");
}
function validatePrintCommand(command) {
    const match = /^(?:p|print)(?:\/[A-Za-z0-9]+)?\s+(.+)$/u.exec(command);
    if (match === null) {
        const other = /^(?:ptype|whatis|output)\s+(.+)$/u.exec(command);
        if (other === null)
            return null;
        const rest = other[1];
        if (rest.trim() === "" || /(?<![=!<>])=(?!=)/u.test(rest))
            return badCommand("只读表达式不能包含赋值；写内存/寄存器请用受控 set");
        return { ok: true, value: { command, mode: "cli", action: "console" } };
    }
    const rest = match[1];
    if (rest.trim() === "" || /(?<![=!<>])=(?!=)/u.test(rest))
        return badCommand("只读表达式不能包含赋值；写内存/寄存器请用受控 set");
    return { ok: true, value: { command, mode: "cli", action: "console" } };
}
const CLI_RUN = {
    continue: "-exec-continue",
    c: "-exec-continue",
    next: "-exec-next",
    n: "-exec-next",
    step: "-exec-step",
    s: "-exec-step",
    nexti: "-exec-next-instruction",
    ni: "-exec-next-instruction",
    stepi: "-exec-step-instruction",
    si: "-exec-step-instruction",
    finish: "-exec-finish",
};
/** 校验并归一化一条 CLI/MI 命令；任何不在白名单内的命令都不会发送给 GDB。 */
export function validateEsp32DebugCommand(raw, mode = "cli") {
    if (typeof raw !== "string")
        return badCommand("命令必须是字符串");
    if (raw.trim() === "")
        return badCommand("命令不能为空");
    if (hasControlChars(raw))
        return badCommand("命令不能包含换行或控制字符");
    const text = raw.trim();
    if (text.length > ESP32_DEBUG_MAX_COMMAND_CHARS)
        return badCommand("单条命令超过 " + String(ESP32_DEBUG_MAX_COMMAND_CHARS) + " 字符上限");
    if (mode === "mi") {
        const command = text.replace(/\s+/gu, " ");
        if (!command.startsWith("-"))
            return badCommand("MI 模式命令必须以 - 开头；CLI 命令请省略 mode 或设 mode=cli");
        if (/^-(?:exec-continue|exec-next|exec-step|exec-next-instruction|exec-step-instruction|exec-finish)$/u.test(command)) {
            return { ok: true, value: { command, mode: "mi", action: "run", miCommand: command } };
        }
        if (/^-exec-interrupt$/u.test(command))
            return { ok: true, value: { command, mode: "mi", action: "interrupt" } };
        if (/^-(?:data-evaluate-expression|data-list-register-names|data-list-register-values|data-read-memory-bytes|data-list-register-values|stack-list-frames|stack-list-locals|stack-list-arguments|stack-info-frame|stack-info-depth|thread-info|break-list|file-list-exec-source-files)\b/u.test(command)
            || /^-stack-select-frame\s+\d+$/u.test(command)
            || /^-thread-select\s+\d+$/u.test(command)
            || /^-data-write-memory-bytes\s+0x[0-9a-fA-F]+\s+(?:"(?:[0-9a-fA-F]{2})+"|[0-9a-fA-F]{2}(?:\s+[0-9a-fA-F]{2})*)(?:\s+\d+)?$/u.test(command)
            || /^-break-(?:insert|delete|enable|disable|list|watch)\b/u.test(command)) {
            return { ok: true, value: { command, mode: "mi", action: "mi" } };
        }
        return badCommand("MI 命令不在允许列表（不支持 -gdb-exit、-interpreter-exec、-target-detach、-file-exec-and-symbols 等）");
    }
    let command = text.replace(/\s+/gu, " ");
    const lower = command.toLowerCase();
    if (lower === "help")
        return { ok: true, value: { command: "help", mode: "cli", action: "help" } };
    const runCommand = Object.prototype.hasOwnProperty.call(CLI_RUN, lower) ? CLI_RUN[lower] : undefined;
    if (runCommand !== undefined) {
        return { ok: true, value: { command, mode: "cli", action: "run", miCommand: runCommand } };
    }
    if (lower === "interrupt" || lower === "pause")
        return { ok: true, value: { command, mode: "cli", action: "interrupt" } };
    // 调试台用 echo 给一批只读查询加分段标记。echo 只回显文本，不改变目标或 GDB 状态。
    if (/^echo\s+[^\r\n]+$/u.test(command))
        return { ok: true, value: { command, mode: "cli", action: "console" } };
    // 旧调试台「全删」按钮发送 MI 形式的 -break-delete；改写成等价的 GDB CLI 命令。
    if (lower === "-break-delete")
        return { ok: true, value: { command: "delete", mode: "cli", action: "console" } };
    // 别名统一成 OpenOCD monitor 命令；只接受这些动作，不接受 flash/efuse 等 monitor 子命令。
    if (lower === "halt")
        command = "monitor halt";
    else if (lower === "resume")
        command = "monitor resume";
    else if (/^reset$/u.test(lower))
        command = "monitor reset halt";
    else if (/^reset\s+(halt|run|init)$/u.test(lower))
        command = "monitor " + lower;
    else if (/^monitor\s+reset$/u.test(lower))
        command = "monitor reset halt";
    const normalizedLower = command.toLowerCase();
    if (/^monitor\s+(?:halt|resume|reset(?:\s+(?:halt|run|init))?)$/u.test(normalizedLower)) {
        return { ok: true, value: { command, mode: "cli", action: "console" } };
    }
    const setResult = validateSetCommand(command);
    if (setResult !== null)
        return setResult;
    const printResult = validatePrintCommand(command);
    if (printResult !== null)
        return printResult;
    if (/^(?:b|break|tbreak|rbreak)\s+\S.*$/u.test(command)) {
        return { ok: true, value: { command, mode: "cli", action: "console" } };
    }
    if (/^(?:watch|rwatch|awatch)\s+\S.*$/u.test(command)) {
        const rest = command.replace(/^(?:watch|rwatch|awatch)\s+/u, "");
        if (/(?<![=!<>])=(?!=)/u.test(rest))
            return badCommand("观察点表达式不能包含赋值");
        return { ok: true, value: { command, mode: "cli", action: "console" } };
    }
    if (/^(?:delete|d|disable|enable)(?:\s+[0-9A-Za-z_.\- ]+)?$/u.test(command)
        || /^clear\s+\S.*$/u.test(command)
        || /^condition\s+\d+\s+.+$/u.test(command)
        || /^ignore\s+\d+\s+\d+$/u.test(command)) {
        return { ok: true, value: { command, mode: "cli", action: "console" } };
    }
    if (/^(?:bt|backtrace|where)(?:\s+(?:full|\d+))?$/u.test(command)) {
        return { ok: true, value: { command, mode: "cli", action: "console" } };
    }
    if (/^(?:info|i)\s+(?:registers?|all-registers|r|locals|args|frame|breakpoints?|watchpoints?|threads|symbol|line|files|sources|functions|variables|program)\b.*$/u.test(command)) {
        return { ok: true, value: { command, mode: "cli", action: "console" } };
    }
    if (/^(?:frame|f|up|down)(?:\s+\d+)?$/u.test(command)) {
        return { ok: true, value: { command, mode: "cli", action: "console" } };
    }
    if (/^(?:list|l)(?:\s+[A-Za-z0-9_+.,:*/\-]+)?$/u.test(command)) {
        return { ok: true, value: { command, mode: "cli", action: "console" } };
    }
    const memory = /^(?:x|examine)((?:\s+|\/).*)$/u.exec(command);
    if (memory !== null) {
        let rest = memory[1].trim();
        if (rest.startsWith("/")) {
            const space = rest.search(/\s/u);
            rest = space < 0 ? "" : rest.slice(space).trim();
        }
        if (rest === "" || /[=;]/u.test(rest))
            return badCommand("x/examine 需要非空地址或表达式，且不能包含赋值");
        return { ok: true, value: { command, mode: "cli", action: "console" } };
    }
    return badCommand("不在允许列表（" + command.slice(0, 80) + "）");
}
/** expression 只读求值：限制长度与控制字符，拒绝赋值运算符。 */
export function validateEsp32DebugExpression(raw) {
    if (typeof raw !== "string" || raw.trim() === "")
        return { ok: false, error: "expression 不能为空" };
    if (hasControlChars(raw))
        return { ok: false, error: "expression 不能包含换行或控制字符" };
    const expression = raw.trim();
    if (expression.length > ESP32_DEBUG_MAX_COMMAND_CHARS)
        return { ok: false, error: "expression 超过 " + String(ESP32_DEBUG_MAX_COMMAND_CHARS) + " 字符上限" };
    if (/(?<![=!<>])=(?!=)/u.test(expression))
        return { ok: false, error: "expression 只读，不能包含赋值；写寄存器/内存请用受控 set 命令" };
    return { ok: true, expression };
}
function stoppedFromRecord(record, seq) {
    const reason = typeof record.data["reason"] === "string" ? record.data["reason"] : "";
    const frame = typeof record.data["frame"] === "object" && record.data["frame"] !== null
        ? record.data["frame"]
        : {};
    const func = typeof frame["func"] === "string" ? frame["func"] : "";
    const file = typeof frame["file"] === "string" ? frame["file"] : "";
    const rawLine = typeof frame["line"] === "string" ? frame["line"] : typeof frame["line"] === "number" ? String(frame["line"]) : "";
    const parsedLine = Number.parseInt(rawLine, 10);
    const addr = typeof frame["addr"] === "string" ? frame["addr"] : "";
    return {
        seq,
        reason,
        func,
        file,
        line: Number.isFinite(parsedLine) ? parsedLine : 0,
        addr,
        summary: formatStopLocation(record),
    };
}
/** 解析一段 GDB/MI 文本记录（测试与外部输出诊断用）。 */
export function parseMiTranscript(text) {
    const output = [];
    const errors = [];
    const records = [];
    let stopped = null;
    let seq = 0;
    for (const rawLine of stripAnsi(text).split(/\r?\n/u)) {
        const line = rawLine.replace(/^(?:\(gdb\)\s*)+/u, "").trimEnd();
        if (line === "")
            continue;
        const record = parseMiLine(line);
        if (record === null)
            continue;
        records.push(record);
        if (record.kind === "console" || record.kind === "target" || record.kind === "log") {
            if (record.text !== "")
                output.push(record.text);
        }
        else if (record.kind === "result" && record.class === "error") {
            errors.push(String(record.data["msg"] ?? "GDB MI 返回错误"));
        }
        else if (record.kind === "exec" && record.class === "stopped") {
            seq += 1;
            stopped = stoppedFromRecord(record, seq);
        }
    }
    return { output: output.join("").trimEnd(), errors, stopped, records };
}
/** 解析一次性 CLI 文本（如 gdb -batch 日志）：抽错误、寄存器与 x/ 内存行。 */
export function parseGdbCliText(text) {
    const outputLines = [];
    const errors = [];
    const registers = [];
    const memory = [];
    const errorPattern = /^(?:Undefined command|No symbol|Cannot access memory|Cannot access|Remote communication error|Remote connection closed|Error in sourced command file|Target not stopped|Selected thread is running|The program is not being run|No registers|No stack|No frame selected|Invalid cast|Value can't be converted|Couldn't write extended state status|Cannot find bounds of current function|error:)/iu;
    for (const rawLine of stripAnsi(text).split(/\r?\n/u)) {
        const line = rawLine.replace(/^(?:\(gdb\)\s*)+/u, "").trim();
        if (line === "")
            continue;
        if (errorPattern.test(line)) {
            errors.push(line);
            continue;
        }
        outputLines.push(line);
        const register = /^([A-Za-z][A-Za-z0-9_]*)\s+(0x[0-9a-fA-F]+)\b/u.exec(line);
        if (register !== null) {
            registers.push({ name: register[1], value: register[2] });
            continue;
        }
        const mem = /^(0x[0-9a-fA-F]+)(?:\s*<[^>]*>)?:\s*(.+)$/u.exec(line);
        if (mem !== null) {
            const bytes = [...mem[2].matchAll(/0x[0-9a-fA-F]+/gu)].map((item) => item[0]);
            if (bytes.length > 0)
                memory.push({ address: mem[1], bytes });
        }
    }
    return { output: outputLines.join("\n"), errors, registers, memory };
}
function escapeMiConsole(command) {
    return command.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}
function toGdbPath(path) {
    return path.replaceAll("\\", "/");
}
class EspMiClient {
    child;
    buffer = "";
    pending = null;
    chain = Promise.resolve();
    token = 0;
    lastStoppedRecord = null;
    lastStopInfo = null;
    stopSeq = 0;
    running = false;
    exited = false;
    exitNote = "";
    waiters = [];
    constructor(child) {
        this.child = child;
    }
    get alive() {
        return !this.exited;
    }
    get targetRunning() {
        return this.running;
    }
    get latestStop() {
        return this.lastStopInfo;
    }
    get exitMessage() {
        return this.exitNote;
    }
    feed(text) {
        this.buffer += text;
        let index = this.buffer.indexOf("\n");
        while (index >= 0) {
            const line = this.buffer.slice(0, index);
            this.buffer = this.buffer.slice(index + 1);
            this.consume(line);
            index = this.buffer.indexOf("\n");
        }
    }
    consume(rawLine) {
        const line = rawLine.replace(/^(?:\(gdb\)\s*)+/u, "").replace(/\r$/u, "").trimEnd();
        if (line === "")
            return;
        const record = parseMiLine(line);
        if (record === null) {
            if (this.pending !== null)
                this.pending.text += line + "\n";
            return;
        }
        if (record.class === "running") {
            this.running = true;
            this.lastStoppedRecord = null;
        }
        if (record.kind === "prompt")
            return;
        if (record.kind === "console" || record.kind === "target" || record.kind === "log") {
            if (this.pending !== null)
                this.pending.text += record.text;
            return;
        }
        if (record.kind === "exec") {
            if (record.class === "stopped") {
                this.running = false;
                this.stopSeq += 1;
                this.lastStopInfo = stoppedFromRecord(record, this.stopSeq);
                this.lastStoppedRecord = record;
                const waiters = this.waiters;
                this.waiters = [];
                for (const waiter of waiters)
                    waiter.resolve(record);
                if (waiters.length > 0)
                    this.lastStoppedRecord = null;
            }
            return;
        }
        if (record.kind === "result") {
            const pending = this.pending;
            if (pending !== null && (record.token === pending.token || record.token === null)) {
                clearTimeout(pending.timer);
                this.pending = null;
                pending.resolve({ record, text: pending.text });
            }
        }
    }
    onExit(code, signal, error) {
        if (this.exited)
            return;
        this.failPending(error ?? ("gdb 进程已退出（exitCode=" + String(code) + ", signal=" + String(signal) + "）"));
    }
    failPending(message) {
        this.exited = true;
        this.exitNote = message;
        const pending = this.pending;
        if (pending !== null) {
            clearTimeout(pending.timer);
            this.pending = null;
            pending.reject(new Error(this.exitNote));
        }
        const waiters = this.waiters;
        this.waiters = [];
        for (const waiter of waiters)
            waiter.reject(new Error(this.exitNote));
    }
    send(command, timeoutMs) {
        const run = () => new Promise((resolvePromise, rejectPromise) => {
            if (this.exited) {
                rejectPromise(new Error(this.exitNote !== "" ? this.exitNote : "gdb 会话已结束"));
                return;
            }
            this.token += 1;
            const token = this.token;
            const timer = setTimeout(() => {
                if (this.pending !== null && this.pending.token === token)
                    this.pending = null;
                rejectPromise(new Error("GDB 命令超时（" + String(timeoutMs) + " ms）：" + command));
            }, timeoutMs);
            this.pending = { token, command, resolve: resolvePromise, reject: rejectPromise, text: "", timer };
            if (!this.child.writeStdin(String(token) + command + "\n")) {
                clearTimeout(timer);
                this.pending = null;
                rejectPromise(new Error("无法写入 gdb 标准输入（进程可能已退出）"));
            }
        });
        const task = this.chain.then(run, run);
        this.chain = task.then(() => undefined, () => undefined);
        return task;
    }
    async console(command, timeoutMs) {
        const result = await this.send('-interpreter-exec console "' + escapeMiConsole(command) + '"', timeoutMs);
        if (result.record.class !== "error") {
            if (/^monitor\s+(?:halt|reset\s+halt|reset\s+init)\b/iu.test(command))
                this.running = false;
            if (/^monitor\s+(?:resume|reset\s+run)\b/iu.test(command)) {
                this.running = true;
                this.lastStoppedRecord = null;
            }
            if (/^monitor\s+reset\s+halt\b/iu.test(command)) {
                // OpenOCD 复位停住时可能异步推送 *stopped；若已收到则保留，否则等一次短窗口。
            }
        }
        return result;
    }
    async connect(options) {
        const check = (response, what) => {
            if (response.record.class === "error") {
                throw new Error(what + "失败：" + String(response.record.data["msg"] ?? "GDB MI 返回 error"));
            }
        };
        check(await this.send("-gdb-set confirm off", options.timeoutMs), "gdb 握手");
        check(await this.send("-gdb-set pagination off", options.timeoutMs), "gdb 握手");
        check(await this.send("-gdb-set mi-async on", options.timeoutMs), "gdb 握手");
        /* ESP32 首次连接时 OpenOCD 要初始化 flash mapping；默认 2 s 远程超时会让 GDB
           重发 vMustReplyEmpty，与迟到的 vCont 应答串包。放宽后再连 target。 */
        check(await this.send("-gdb-set remotetimeout 10", options.timeoutMs), "gdb 握手");
        check(await this.console("set mem inaccessible-by-default off", options.timeoutMs), "配置内存访问");
        if (options.elfPath !== null && options.elfPath !== "") {
            check(await this.send("-file-exec-and-symbols " + JSON.stringify(toGdbPath(options.elfPath)), options.timeoutMs), "加载 ELF 符号");
        }
        check(await this.send("-target-select extended-remote 127.0.0.1:" + String(options.port), options.timeoutMs), "连接 GDB remote 127.0.0.1:" + String(options.port));
        // extended-remote 连接后 GDB 默认停在停止态。
        this.running = false;
    }
    async waitStopped(timeoutMs) {
        const buffered = this.lastStoppedRecord;
        if (buffered !== null) {
            this.lastStoppedRecord = null;
            return buffered;
        }
        if (this.exited)
            throw new Error(this.exitNote !== "" ? this.exitNote : "gdb 会话已结束");
        return new Promise((resolvePromise, rejectPromise) => {
            const waiter = {
                resolve: (record) => {
                    clearTimeout(timer);
                    resolvePromise(record);
                },
                reject: (error) => {
                    clearTimeout(timer);
                    rejectPromise(error);
                },
            };
            const timer = setTimeout(() => {
                this.waiters = this.waiters.filter((item) => item !== waiter);
                rejectPromise(new Error("等 *stopped 超时（" + String(timeoutMs) + " ms）"));
            }, timeoutMs);
            this.waiters.push(waiter);
        });
    }
    async interrupt(timeoutMs) {
        if (!this.running)
            return this.lastStopInfo;
        const result = await this.send("-exec-interrupt", timeoutMs);
        if (result.record.class === "error") {
            throw new Error("中断目标失败：" + String(result.record.data["msg"] ?? "GDB MI 返回 error"));
        }
        this.running = false;
        await this.waitStopped(timeoutMs);
        return this.lastStopInfo;
    }
    dispose() {
        if (this.exited)
            return;
        this.child.kill();
        this.failPending("gdb 会话已关闭或已取消");
    }
}
/** 解析 IDF 环境、target 事实、ELF、GDB/OpenOCD 路径；不启动调试进程，也不改工程。 */
export async function resolveEsp32DebugLaunch(subprocess, request, signal) {
    if (typeof request.projectDir !== "string" || request.projectDir.trim() === "") {
        return { ok: false, error: "缺少 projectDir：请提供 ESP-IDF 工程目录。" };
    }
    const projectDir = resolve(request.projectDir);
    if (!isDirectory(projectDir))
        return { ok: false, error: "工程目录不存在：" + projectDir };
    const found = findEspIdf(request.idfPath);
    if (!isFound(found))
        return { ok: false, error: found.error };
    const exported = await exportEspIdfEnvironment(subprocess, found, { signal, timeoutMs: 60_000 });
    if (!exported.ok)
        return { ok: false, error: exported.error };
    const env = mergedEnvironment(exported.env, process.env);
    const project = inspectEsp32Project(projectDir);
    const target = (request.target !== undefined && request.target.trim() !== "" ? request.target.trim() : project.target !== null ? project.target : "esp32").trim();
    if (!/^[a-z][a-z0-9]*$/u.test(target))
        return { ok: false, error: "非法 ESP-IDF target：" + target };
    const targetSource = request.target !== undefined && request.target.trim() !== ""
        ? "explicit"
        : project.target !== null ? "project" : "default";
    const facts = deriveEspTargetFacts(found.root, target);
    if (!facts.ok)
        return { ok: false, error: facts.error };
    const gdb = resolveEsp32GdbPath(env, facts.facts, request.gdbPath);
    if (!gdb.ok)
        return { ok: false, error: gdb.error };
    const attach = request.attach === true;
    let openocdPath = "";
    let scriptsDir = null;
    if (!attach) {
        const openocd = resolveEsp32OpenOcdPath(env, request.openocdPath);
        if (!openocd.ok)
            return { ok: false, error: openocd.error };
        openocdPath = openocd.path;
        scriptsDir = findOpenOcdScriptsDir(openocdPath, env);
        if (scriptsDir !== null)
            env["OPENOCD_SCRIPTS"] = scriptsDir;
    }
    const notes = [];
    if (targetSource === "default")
        notes.push("工程与参数均未声明 target，按经典 ESP32 处理。");
    if (!project.idfProject)
        notes.push("目录未识别为 ESP-IDF 工程；仅按 target 事实选择工具链。");
    let elfPath = null;
    if (request.elfPath !== undefined && request.elfPath.trim() !== "") {
        const candidate = isAbsolute(request.elfPath.trim()) ? resolve(request.elfPath.trim()) : resolve(projectDir, request.elfPath.trim());
        if (!isFile(candidate))
            return { ok: false, error: "elfPath 不存在或不是文件：" + candidate };
        elfPath = candidate;
    }
    else if (project.artifacts.elf.length > 0) {
        const preferred = project.projectName === null ? undefined : project.artifacts.elf.find((path) => path.endsWith("/" + project.projectName + ".elf") || path.endsWith("\\" + project.projectName + ".elf"));
        elfPath = preferred ?? project.artifacts.elf[0] ?? null;
        if (project.artifacts.elf.length > 1)
            notes.push("工程有多个 ELF，已选择 " + elfPath + "；可用 elfPath 显式指定。");
    }
    if (elfPath === null)
        notes.push("未找到构建产出的 .elf：符号断点、局部变量与源码行不可用；可先执行 esp32_build 或传 elfPath。");
    return {
        ok: true,
        value: {
            projectDir, target, targetSource, architecture: facts.facts.architecture,
            idfVersion: facts.facts.idfVersion, idfRoot: found.root,
            gdbPath: gdb.path, openocdPath, env, scriptsDir, elfPath, attach,
            ...(request.openocdConfig === undefined ? {} : { openocdConfig: request.openocdConfig }),
            openocdArgs: request.openocdArgs ?? [],
            notes,
        },
    };
}
function emptySessionReport(errors, message, overrides = {}) {
    return {
        ok: false, active: false, sessionId: "", owner: "", projectDir: "", target: "", architecture: "",
        idfVersion: "", idfRoot: "", gdbPath: "", openocdPath: "", gdbPort: 0, port: 0, tclPort: 0,
        remoteAttach: false, openocdActive: false, openocdPid: null, gdbPid: null,
        openocdArgs: [], openocdConfigFiles: [], configSource: "", elfPath: "",
        startedAt: 0, idleTtlMs: ESP32_DEBUG_DEFAULT_IDLE_TTL_MS, hardTtlMs: ESP32_DEBUG_DEFAULT_HARD_TTL_MS,
        remainingMs: 0, state: "unknown", openocdLogTail: [], openocdStderrTail: [], gdbStderrTail: [],
        notes: [], errors, message, ...overrides,
    };
}
function normalizeTtl(value, fallback) {
    if (value === undefined)
        return fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < ESP32_DEBUG_MIN_TTL_MS || value > ESP32_DEBUG_MAX_TTL_MS)
        return null;
    return value;
}
function normalizeEvalTimeout(value) {
    if (value === undefined)
        return ESP32_DEBUG_DEFAULT_EVAL_TIMEOUT_MS;
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < ESP32_DEBUG_MIN_EVAL_TIMEOUT_MS || value > ESP32_DEBUG_MAX_EVAL_TIMEOUT_MS)
        return null;
    return value;
}
export class Esp32DebugEngine {
    runner;
    now;
    isPortFree;
    startTimeoutMs;
    gdbStartTimeoutMs;
    sweepIntervalMs;
    current = null;
    timer = null;
    lastEvent = "";
    nextId = 0;
    constructor(options = {}) {
        this.runner = options.runner ?? nodeDebugProcessRunner;
        this.now = options.now ?? (() => Date.now());
        this.isPortFree = options.isPortFree ?? isLocalPortFree;
        this.startTimeoutMs = options.startTimeoutMs ?? 20_000;
        this.gdbStartTimeoutMs = options.gdbStartTimeoutMs ?? 15_000;
        this.sweepIntervalMs = options.sweepIntervalMs ?? 1_000;
    }
    remainingMsOf(session) {
        const idleDeadline = session.lastUsedAt + session.idleTtlMs;
        const hardDeadline = session.startedAt + session.hardTtlMs;
        return Math.max(0, Math.min(idleDeadline, hardDeadline) - this.now());
    }
    ensureSweeper() {
        if (this.timer !== null)
            return;
        this.timer = setInterval(() => {
            void this.sweepExpired();
        }, this.sweepIntervalMs);
        this.timer.unref?.();
    }
    stopSweeper() {
        if (this.timer === null)
            return;
        clearInterval(this.timer);
        this.timer = null;
    }
    reportOf(session) {
        const remainingMs = this.remainingMsOf(session);
        const state = session.gdbClient.targetRunning ? "running" : "stopped";
        const suffix = session.resolved.attach ? "远程附加模式（不启动本地 OpenOCD）" : "OpenOCD + GDB MI";
        return {
            ok: true,
            active: this.current === session,
            sessionId: session.id,
            owner: session.owner,
            projectDir: session.resolved.projectDir,
            target: session.resolved.target,
            architecture: session.resolved.architecture,
            idfVersion: session.resolved.idfVersion,
            idfRoot: session.resolved.idfRoot,
            gdbPath: session.resolved.gdbPath,
            openocdPath: session.resolved.openocdPath,
            gdbPort: session.gdbPort,
            port: session.gdbPort,
            tclPort: session.tclPort ?? 0,
            remoteAttach: session.resolved.attach,
            openocdActive: session.openocd !== null,
            openocdPid: session.openocdPid,
            gdbPid: session.gdbPid,
            openocdArgs: session.openocdArgv,
            openocdConfigFiles: session.openocdConfigFiles,
            configSource: session.configSource,
            elfPath: session.resolved.elfPath ?? "",
            startedAt: session.startedAt,
            idleTtlMs: session.idleTtlMs,
            hardTtlMs: session.hardTtlMs,
            remainingMs,
            state,
            openocdLogTail: tailLines([...session.openocdLogs, ...session.openocdStderr]),
            openocdStderrTail: tailLines(session.openocdStderr),
            gdbStderrTail: tailLines(session.gdbStderr),
            notes: session.resolved.notes,
            errors: [],
            message: "ESP32 调试会话已就绪（" + session.resolved.target + " / " + session.resolved.architecture + "，" + suffix + "，GDB 端口 " + String(session.gdbPort) + "，剩余租约 " + String(Math.ceil(remainingMs / 1000)) + " s）。用 esp32_debug_eval 执行命令；用完调用 esp32_debug_stop。",
        };
    }
    status() {
        const session = this.current;
        if (session === null) {
            return emptySessionReport([], this.lastEvent === "" ? "没有 ESP32 调试会话。" : "没有 ESP32 调试会话。上次会话：" + this.lastEvent);
        }
        return this.reportOf(session);
    }
    /** 面板轮询只能续空闲租约，不能突破会话的总时长上限。 */
    touch() {
        const session = this.current;
        if (session === null)
            return false;
        session.lastUsedAt = this.now();
        return true;
    }
    /** 供调试台轮询：不向目标发命令，只读取 GDB MI 已知的运行态与最近停止位置。 */
    consoleSnapshot() {
        const session = this.current;
        if (session === null)
            return null;
        return { running: session.gdbClient.targetRunning, stopped: session.gdbClient.latestStop };
    }
    async sweepExpired() {
        const session = this.current;
        if (session === null)
            return false;
        if (this.remainingMsOf(session) > 0)
            return false;
        await this.stop("租约到期（空闲 " + String(Math.round(session.idleTtlMs / 1000)) + " s 或总上限 " + String(Math.round(session.hardTtlMs / 1000)) + " s）");
        return true;
    }
    async cleanupSession(session) {
        session.stopping = true;
        try {
            session.gdbClient.dispose();
        }
        catch {
            // 已退出。
        }
        try {
            session.gdbProcess.kill();
        }
        catch {
            // 已退出。
        }
        if (session.openocd !== null) {
            try {
                session.openocd.kill();
            }
            catch {
                // 已退出。
            }
        }
        await Promise.all([
            waitForExitWithTimeout(session.gdbProcess),
            ...(session.openocd === null ? [] : [waitForExitWithTimeout(session.openocd)]),
        ]);
    }
    handleUnexpectedExit(session, kind, detail) {
        if (session.stopping || this.current !== session)
            return;
        const reason = kind + " 意外退出：" + detail;
        this.lastEvent = reason;
        this.current = null;
        this.stopSweeper();
        void this.cleanupSession(session);
    }
    async start(resolved, options = {}) {
        const startedAt = this.now();
        const idleTtlMs = normalizeTtl(options.idleTtlMs, ESP32_DEBUG_DEFAULT_IDLE_TTL_MS);
        const hardTtlMs = normalizeTtl(options.hardTtlMs, ESP32_DEBUG_DEFAULT_HARD_TTL_MS);
        if (idleTtlMs === null || hardTtlMs === null) {
            return emptySessionReport(["idleTtlMs / hardTtlMs 必须是 " + String(ESP32_DEBUG_MIN_TTL_MS) + "–" + String(ESP32_DEBUG_MAX_TTL_MS) + " 之间的整数毫秒"], "未启动调试会话：租约参数非法", { projectDir: resolved.projectDir, target: resolved.target, architecture: resolved.architecture });
        }
        if (signalAborted(options.signal)) {
            return emptySessionReport(["调用已取消"], "未启动调试会话：调用已取消", { projectDir: resolved.projectDir, target: resolved.target, architecture: resolved.architecture });
        }
        // 启动前先校验端口与配置，任何一步失败都不占探针。
        let gdbPort;
        let tclPort = null;
        if (resolved.attach) {
            if (!isValidTcpPort(options.port)) {
                return emptySessionReport(["远程附加模式必须显式传 port（已有 GDB server 的 TCP 端口，1–65535）"], "未启动调试会话：远程附加缺少合法端口", { projectDir: resolved.projectDir, target: resolved.target, architecture: resolved.architecture });
            }
            gdbPort = options.port;
        }
        else {
            if (options.port !== undefined) {
                if (!isValidTcpPort(options.port)) {
                    return emptySessionReport(["port 必须是 1–65535 的整数"], "未启动调试会话：GDB 端口非法", { projectDir: resolved.projectDir, target: resolved.target, architecture: resolved.architecture });
                }
                if (!(await this.isPortFree(options.port))) {
                    return emptySessionReport(["GDB 端口 " + String(options.port) + " 已被占用；换一个 port，或不传 port 让插件从 " + String(ESP32_DEBUG_DEFAULT_GDB_PORT) + " 起顺延分配"], "未启动调试会话：端口被占用", { projectDir: resolved.projectDir, target: resolved.target, architecture: resolved.architecture });
                }
                gdbPort = options.port;
            }
            else {
                const picked = await pickEsp32DebugPort(ESP32_DEBUG_DEFAULT_GDB_PORT, this.isPortFree);
                if (picked === null) {
                    return emptySessionReport(["GDB 端口 " + String(ESP32_DEBUG_DEFAULT_GDB_PORT) + "–" + String(ESP32_DEBUG_DEFAULT_GDB_PORT + ESP32_DEBUG_PORT_SCAN_ATTEMPTS - 1) + " 均被占用"], "未启动调试会话：没有可用 GDB 端口", { projectDir: resolved.projectDir, target: resolved.target, architecture: resolved.architecture });
                }
                gdbPort = picked;
            }
            if (options.tclPort !== undefined) {
                if (!isValidTcpPort(options.tclPort)) {
                    return emptySessionReport(["tclPort 必须是 1–65535 的整数"], "未启动调试会话：Tcl 端口非法", { projectDir: resolved.projectDir, target: resolved.target, architecture: resolved.architecture });
                }
                if (options.tclPort === gdbPort) {
                    return emptySessionReport(["tclPort 不能与 GDB 端口相同"], "未启动调试会话：端口重复", { projectDir: resolved.projectDir, target: resolved.target, architecture: resolved.architecture });
                }
                if (!(await this.isPortFree(options.tclPort))) {
                    return emptySessionReport(["Tcl 端口 " + String(options.tclPort) + " 已被占用"], "未启动调试会话：Tcl 端口被占用", { projectDir: resolved.projectDir, target: resolved.target, architecture: resolved.architecture });
                }
                tclPort = options.tclPort;
            }
        }
        let plan = null;
        if (!resolved.attach) {
            plan = planEsp32OpenOcd({
                openocdPath: resolved.openocdPath,
                projectDir: resolved.projectDir,
                target: resolved.target,
                gdbPort,
                tclPort,
                ...(resolved.openocdConfig === undefined ? {} : { openocdConfig: resolved.openocdConfig }),
                openocdArgs: resolved.openocdArgs,
                scriptsDir: resolved.scriptsDir,
            });
            if (!plan.ok) {
                return emptySessionReport([plan.error, ...plan.suggestions.slice(0, 8).map((item) => "候选配置：" + item)], "未启动调试会话：" + (plan.configRequired ? "需要提供 OpenOCD 配置" : "OpenOCD 参数无效"), {
                    projectDir: resolved.projectDir, target: resolved.target, architecture: resolved.architecture, notes: resolved.notes,
                });
            }
        }
        if (signalAborted(options.signal)) {
            return emptySessionReport(["调用已取消"], "未启动调试会话：调用已取消", { projectDir: resolved.projectDir, target: resolved.target, architecture: resolved.architecture });
        }
        if (this.current !== null) {
            await this.stop("新的会话申请覆盖了旧会话");
        }
        const id = "esp-dbg-" + String(startedAt) + "-" + String(++this.nextId);
        const logs = [];
        const openocdStderr = [];
        const gdbStderr = [];
        let openocdHandle = null;
        let openocdExit = null;
        let openocdOutPartial = "";
        let openocdErrPartial = "";
        const baseOverride = {
            sessionId: id, owner: options.owner ?? "", projectDir: resolved.projectDir, target: resolved.target,
            architecture: resolved.architecture, idfVersion: resolved.idfVersion, idfRoot: resolved.idfRoot,
            gdbPath: resolved.gdbPath, openocdPath: resolved.openocdPath, gdbPort, port: gdbPort, tclPort: tclPort ?? 0,
            remoteAttach: resolved.attach, elfPath: resolved.elfPath ?? "", startedAt, idleTtlMs, hardTtlMs,
            openocdArgs: plan?.ok === true ? plan.argv : [], openocdConfigFiles: plan?.ok === true ? plan.configFiles : [],
            configSource: plan?.ok === true ? plan.configSource : "", notes: resolved.notes,
        };
        if (!resolved.attach && plan !== null && plan.ok) {
            openocdHandle = this.runner.spawn({ argv: plan.argv, cwd: resolved.projectDir, env: resolved.env }, {
                onStdout: (chunk) => {
                    openocdOutPartial = appendLineBuffer(logs, openocdOutPartial, chunk);
                },
                onStderr: (chunk) => {
                    openocdErrPartial = appendLineBuffer(openocdStderr, openocdErrPartial, chunk);
                },
                onExit: (code, signal, error) => {
                    openocdExit = { code, signal, ...(error === undefined ? {} : { error }) };
                    const session = this.current;
                    if (session !== null && session.openocd !== null && session.openocd === openocdHandle) {
                        const detail = error ?? (tailLines(openocdStderr, 3).join(" | ") || "exitCode=" + String(code));
                        this.handleUnexpectedExit(session, "openocd", detail);
                    }
                },
            });
            const waited = await waitForCondition(() => parseOpenOcdLogPorts([...logs, ...openocdStderr].join("\n")).gdb > 0 || openocdExit !== null, this.startTimeoutMs, options.signal);
            const ports = parseOpenOcdLogPorts([...logs, ...openocdStderr].join("\n"));
            const finishedExit = openocdExit;
            if (waited !== "ready" || finishedExit !== null || ports.gdb === 0) {
                try {
                    openocdHandle.kill();
                }
                catch {
                    // 已退出。
                }
                await waitForExitWithTimeout(openocdHandle);
                const detail = finishedExit !== null
                    ? "OpenOCD 在监听 GDB 端口前退出：" + (finishedExit.error ?? ("exitCode=" + String(finishedExit.code) + (finishedExit.signal === null ? "" : ", signal=" + finishedExit.signal)))
                    : waited === "aborted" ? "调用已取消，已终止 OpenOCD" : "OpenOCD 在 " + String(this.startTimeoutMs) + " ms 内未监听 GDB 端口 " + String(gdbPort);
                const errors = [detail, ...tailLines(openocdStderr, 8)];
                this.lastEvent = detail;
                return emptySessionReport(errors, "未启动调试会话：" + detail, {
                    ...baseOverride, openocdLogTail: tailLines([...logs, ...openocdStderr]), openocdStderrTail: tailLines(openocdStderr), openocdPid: openocdHandle.pid ?? null,
                });
            }
            if (ports.gdb !== gdbPort) {
                try {
                    openocdHandle.kill();
                }
                catch {
                    // 已退出。
                }
                await waitForExitWithTimeout(openocdHandle);
                const detail = "OpenOCD 实际监听 GDB 端口 " + String(ports.gdb) + "，与分配的 " + String(gdbPort) + " 不一致（配置可能覆盖了 gdb_port）";
                this.lastEvent = detail;
                return emptySessionReport([detail], "未启动调试会话：OpenOCD 端口不一致", { ...baseOverride, openocdLogTail: tailLines([...logs, ...openocdStderr]), openocdStderrTail: tailLines(openocdStderr), openocdPid: openocdHandle.pid ?? null });
            }
        }
        // 启动常驻 GDB MI；失败时一并关掉已起的 OpenOCD。
        const gdbSpec = {
            argv: [resolved.gdbPath, "--interpreter=mi2", "-q", "-nx"],
            cwd: resolved.projectDir,
            env: resolved.env,
        };
        let feedGdb = () => undefined;
        let gdbClient = null;
        let gdbErrPartial = "";
        let gdbExit = null;
        const gdbHandle = this.runner.spawn(gdbSpec, {
            onStdout: (chunk) => feedGdb(chunk),
            onStderr: (chunk) => {
                gdbErrPartial = appendLineBuffer(gdbStderr, gdbErrPartial, chunk);
                feedGdb(chunk);
            },
            onExit: (code, signal, error) => {
                gdbExit = { code, signal, ...(error === undefined ? {} : { error }) };
                gdbClient?.onExit(code, signal, error);
                const session = this.current;
                if (session !== null && session.gdbClient === gdbClient) {
                    const detail = error ?? (tailLines(gdbStderr, 3).join(" | ") || "exitCode=" + String(code));
                    this.handleUnexpectedExit(session, "gdb", detail);
                }
            },
        });
        gdbClient = new EspMiClient(gdbHandle);
        const activeClient = gdbClient;
        feedGdb = (text) => activeClient.feed(text);
        let gdbReady = false;
        let gdbError = "";
        const connectPromise = activeClient.connect({ port: gdbPort, elfPath: resolved.elfPath, timeoutMs: this.gdbStartTimeoutMs })
            .then(() => {
            gdbReady = true;
        })
            .catch((error) => {
            gdbError = error instanceof Error ? error.message : String(error);
        });
        const exitedOrAborted = await waitForCondition(() => gdbReady || gdbError !== "" || gdbExit !== null || signalAborted(options.signal), this.gdbStartTimeoutMs + 500, options.signal);
        if (!gdbReady && gdbError === "") {
            if (exitedOrAborted === "aborted")
                gdbError = "调用已取消";
            else if (gdbExit !== null)
                gdbError = gdbExit.error ?? ("GDB 在握手完成前退出（exitCode=" + String(gdbExit.code) + "）");
            else
                gdbError = "GDB 在 " + String(this.gdbStartTimeoutMs) + " ms 内未完成 MI 握手";
        }
        // 给 connectPromise 一个微任务收敛错误文本。
        await Promise.race([connectPromise, delay(30)]);
        if (!gdbReady) {
            activeClient.dispose();
            try {
                gdbHandle.kill();
            }
            catch {
                // 已退出。
            }
            if (openocdHandle !== null) {
                try {
                    openocdHandle.kill();
                }
                catch {
                    // 已退出。
                }
            }
            await Promise.all([
                waitForExitWithTimeout(gdbHandle),
                ...(openocdHandle === null ? [] : [waitForExitWithTimeout(openocdHandle)]),
            ]);
            const detail = gdbError === "" ? "GDB 启动失败" : gdbError;
            const errors = [detail, ...tailLines(gdbStderr, 8), ...tailLines(openocdStderr, 4)];
            this.lastEvent = detail;
            return emptySessionReport(errors, "未启动调试会话：" + detail, {
                ...baseOverride, openocdLogTail: tailLines([...logs, ...openocdStderr]), openocdStderrTail: tailLines(openocdStderr),
                gdbStderrTail: tailLines(gdbStderr), openocdPid: openocdHandle?.pid ?? null, gdbPid: gdbHandle.pid ?? null,
            });
        }
        const session = {
            id, resolved, startedAt: this.now(), lastUsedAt: this.now(), idleTtlMs, hardTtlMs, owner: options.owner ?? "",
            gdbPort, tclPort, openocdArgv: plan?.ok === true ? plan.argv : [], openocdConfigFiles: plan?.ok === true ? plan.configFiles : [],
            configSource: plan?.ok === true ? plan.configSource : "remote-attach",
            openocd: openocdHandle, openocdPid: openocdHandle?.pid ?? null,
            gdbProcess: gdbHandle, gdbClient: activeClient, gdbPid: gdbHandle.pid ?? null,
            openocdLogs: logs, openocdStderr, gdbStderr, openocdOutPartial, openocdErrPartial, gdbErrPartial,
            openocdExit, gdbExit, stopping: false, evalChain: Promise.resolve(),
        };
        this.current = session;
        this.lastEvent = "";
        this.ensureSweeper();
        return this.reportOf(session);
    }
    failEval(session, message, errors, startedAt, extra) {
        return {
            ok: false, sessionId: session?.id ?? "", state: session === null ? "unknown" : session.gdbClient.targetRunning ? "running" : "stopped",
            output: "", errors, stopped: null, results: [], durationMs: Math.max(0, this.now() - startedAt),
            remainingMs: session === null ? 0 : this.remainingMsOf(session), message, ...extra,
        };
    }
    async eval(request, signal) {
        const startedAt = this.now();
        const session = this.current;
        if (session === null) {
            const noInput = (request.commands === undefined || request.commands.length === 0) && (request.expression === undefined || request.expression.trim() === "");
            const report = this.failEval(null, "未执行：没有 ESP32 调试会话，请先调用 esp32_debug_session。", ["没有 ESP32 调试会话（先 esp32_debug_session）"], startedAt);
            return noInput ? { ...report, output: ESP32_DEBUG_HELP, message: "没有 ESP32 调试会话；已返回允许的命令帮助。" } : report;
        }
        const run = async () => this.evalInner(session, request, signal, startedAt);
        const task = session.evalChain.then(run, run);
        session.evalChain = task.then(() => undefined, () => undefined);
        return task;
    }
    async evalInner(session, request, signal, startedAt) {
        if (this.current !== session) {
            return this.failEval(null, "未执行：会话已关闭。", ["会话在 eval 前已关闭"], startedAt);
        }
        if (request.sessionId !== undefined && request.sessionId !== session.id) {
            return this.failEval(session, "未执行：sessionId 不匹配当前会话。", ["sessionId 不匹配；当前会话是 " + session.id], startedAt);
        }
        if (this.remainingMsOf(session) <= 0) {
            await this.stop("租约到期");
            return this.failEval(null, "未执行：会话租约已到期并自动关闭。", ["会话租约到期"], startedAt);
        }
        const timeoutMs = normalizeEvalTimeout(request.timeoutMs);
        if (timeoutMs === null) {
            return this.failEval(session, "未执行：timeoutMs 非法。", ["timeoutMs 必须是 " + String(ESP32_DEBUG_MIN_EVAL_TIMEOUT_MS) + "–" + String(ESP32_DEBUG_MAX_EVAL_TIMEOUT_MS) + " 的整数毫秒"], startedAt);
        }
        let stopWaitMs = request.stopWaitMs === undefined ? 3_000 : request.stopWaitMs;
        if (typeof stopWaitMs !== "number" || !Number.isFinite(stopWaitMs) || stopWaitMs < 0)
            stopWaitMs = 3_000;
        stopWaitMs = Math.min(Math.floor(stopWaitMs), timeoutMs);
        const mode = request.mode === undefined ? "cli" : request.mode;
        if (mode !== "cli" && mode !== "mi") {
            return this.failEval(session, "未执行：mode 只能是 cli 或 mi。", ["mode 非法：" + String(request.mode)], startedAt);
        }
        if (signalAborted(signal)) {
            await this.stop("eval 调用已取消");
            return this.failEval(null, "未执行：调用已取消并关闭会话。", ["调用已取消"], startedAt);
        }
        const rawCommands = request.commands === undefined ? [] : request.commands;
        if (!Array.isArray(rawCommands))
            return this.failEval(session, "未执行：commands 必须是字符串数组。", ["commands 必须是字符串数组"], startedAt);
        if (rawCommands.length > ESP32_DEBUG_MAX_COMMANDS) {
            return this.failEval(session, "未执行：单次命令数量超过上限。", ["单次最多 " + String(ESP32_DEBUG_MAX_COMMANDS) + " 条命令"], startedAt);
        }
        const validated = [];
        for (const item of rawCommands) {
            if (typeof item !== "string")
                return this.failEval(session, "未执行：commands 含非字符串项。", ["commands 只接受字符串"], startedAt);
            if (item.trim() === "")
                continue;
            const checked = validateEsp32DebugCommand(item, mode);
            if (!checked.ok)
                return this.failEval(session, "未执行：命令被拒绝，未向 GDB 发送任何命令。", [checked.error], startedAt, { output: ESP32_DEBUG_HELP });
            validated.push(checked.value);
        }
        let expression = null;
        if (request.expression !== undefined) {
            const checked = validateEsp32DebugExpression(request.expression);
            if (!checked.ok)
                return this.failEval(session, "未执行：expression 被拒绝，未向 GDB 发送任何命令。", [checked.error], startedAt, { output: ESP32_DEBUG_HELP });
            expression = checked.expression;
        }
        if (validated.length === 0 && expression === null) {
            return this.failEval(session, "未执行：没有提供 commands 或 expression；已返回允许的命令帮助。", ["commands 与 expression 均为空"], startedAt, { output: ESP32_DEBUG_HELP });
        }
        const mi = session.gdbClient;
        const outputParts = [];
        const errors = [];
        const results = [];
        let fatal = false;
        const ensureHalted = async () => {
            if (!mi.targetRunning)
                return;
            const stopInfo = await mi.interrupt(timeoutMs);
            outputParts.push("（目标原在运行，已自动 interrupt 到停止态" + (stopInfo === null ? "" : "：" + stopInfo.summary) + "）");
        };
        const sendExpression = async (expr) => {
            await ensureHalted();
            const response = await mi.send("-data-evaluate-expression " + JSON.stringify(expr), timeoutMs);
            results.push({ command: expr, mode: "expression", className: response.record.class, data: response.record.data });
            if (response.record.class === "error") {
                errors.push("表达式求值失败：" + expr + "：" + String(response.record.data["msg"] ?? "GDB MI error"));
            }
            else {
                const value = typeof response.record.data["value"] === "string" ? response.record.data["value"] : response.text.trim();
                outputParts.push(value);
            }
        };
        const executeRun = async (miCommand, label) => {
            if (mi.targetRunning) {
                errors.push(label + "：目标已在运行；先 interrupt/halt，或直接执行读取命令会自动中断。");
                return;
            }
            const response = await mi.send(miCommand, timeoutMs);
            results.push({ command: label, mode: mode === "mi" ? "mi" : "cli", className: response.record.class, data: response.record.data });
            if (response.record.class === "error") {
                errors.push(label + " 失败：" + String(response.record.data["msg"] ?? "GDB MI error"));
                return;
            }
            const text = response.text.trim();
            if (text !== "")
                outputParts.push(text);
            if (response.record.class === "running" || mi.targetRunning) {
                if (stopWaitMs > 0) {
                    try {
                        const stopRecord = await mi.waitStopped(stopWaitMs);
                        const info = mi.latestStop ?? stoppedFromRecord(stopRecord, 0);
                        outputParts.push(label + "：已停下 —— " + info.summary);
                    }
                    catch {
                        outputParts.push(label + "：目标已继续运行（" + String(stopWaitMs) + " ms 内未收到停止事件）；下条命令会先自动 interrupt。");
                    }
                }
            }
            else if (mi.latestStop !== null) {
                outputParts.push(mi.latestStop.summary);
            }
        };
        let abortedDuringEval = false;
        const onAbort = () => {
            if (abortedDuringEval)
                return;
            abortedDuringEval = true;
            // 取消必须立刻中断等待中的 MI 命令：关闭 GDB 会拒绝 pending，随后清理两个进程。
            void this.stop("eval 调用已取消");
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
            for (const item of validated) {
                if (signalAborted(signal)) {
                    await this.stop("eval 调用已取消");
                    return this.failEval(null, "eval 已取消并关闭会话。", ["调用已取消"], startedAt, { output: truncateOutput(outputParts.join("\n")), results });
                }
                if (item.action === "help") {
                    outputParts.push(ESP32_DEBUG_HELP);
                    results.push({ command: "help", mode: "help", className: "done", data: {} });
                    continue;
                }
                if (item.action === "interrupt") {
                    const wasRunning = mi.targetRunning;
                    const info = await mi.interrupt(timeoutMs);
                    results.push({ command: item.command, mode: item.mode, className: "done", data: {} });
                    outputParts.push(wasRunning ? "已 interrupt 停下" + (info === null ? "" : "：" + info.summary) : "目标当前已处于停止态" + (info === null ? "" : "：" + info.summary));
                    continue;
                }
                if (item.action === "run") {
                    await executeRun(item.miCommand, item.command);
                    continue;
                }
                if (item.action === "mi") {
                    await ensureHalted();
                    const response = await mi.send(item.command, timeoutMs);
                    results.push({ command: item.command, mode: "mi", className: response.record.class, data: response.record.data });
                    if (response.record.class === "error") {
                        errors.push(item.command + " 失败：" + String(response.record.data["msg"] ?? "GDB MI error"));
                    }
                    else {
                        const value = response.record.data["value"];
                        if (typeof value === "string")
                            outputParts.push(value);
                        else if (Object.keys(response.record.data).length > 0)
                            outputParts.push(JSON.stringify(response.record.data));
                        else if (response.text.trim() !== "")
                            outputParts.push(response.text.trim());
                        else
                            outputParts.push(response.record.class);
                    }
                    continue;
                }
                // CLI console：monitor halt/reset 可在运行态直接发送；其余命令先自动中断。
                if (!/^monitor\s+(?:halt|reset\s+(?:halt|init))\b/iu.test(item.command))
                    await ensureHalted();
                const response = await mi.console(item.command, timeoutMs);
                results.push({ command: item.command, mode: "cli", className: response.record.class, data: response.record.data });
                if (response.record.class === "error") {
                    errors.push(item.command + " 失败：" + String(response.record.data["msg"] ?? "GDB MI error"));
                }
                else {
                    const text = response.text.trim();
                    if (text !== "")
                        outputParts.push(text);
                    else if (/^monitor\s+halt\b/iu.test(item.command))
                        outputParts.push("已 halt（目标停止）");
                    else if (/^monitor\s+(?:resume|reset\s+run)\b/iu.test(item.command))
                        outputParts.push("目标已继续运行");
                }
            }
            if (!fatal && expression !== null) {
                if (signalAborted(signal)) {
                    await this.stop("eval 调用已取消");
                    return this.failEval(null, "eval 已取消并关闭会话。", ["调用已取消"], startedAt, { output: truncateOutput(outputParts.join("\n")), results });
                }
                await sendExpression(expression);
            }
        }
        catch (error) {
            fatal = true;
            const detail = abortedDuringEval ? "调用已取消" : error instanceof Error ? error.message : String(error);
            errors.push(detail);
            if (this.current === session)
                await this.stop("eval 出错并终止会话：" + detail.slice(0, 120));
        }
        finally {
            signal?.removeEventListener("abort", onAbort);
        }
        const stillActive = this.current === session;
        if (stillActive)
            session.lastUsedAt = this.now();
        else if (!fatal)
            errors.push("会话在 eval 期间已关闭");
        const state = stillActive ? (mi.targetRunning ? "running" : "stopped") : "unknown";
        const stopped = stillActive && state === "stopped" ? mi.latestStop : null;
        const output = truncateOutput(outputParts.join("\n").trim());
        const ok = errors.length === 0;
        return {
            ok,
            sessionId: session.id,
            state,
            output,
            errors,
            stopped,
            results,
            durationMs: Math.max(0, this.now() - startedAt),
            remainingMs: stillActive ? this.remainingMsOf(session) : 0,
            message: ok
                ? "执行完成（" + String(validated.length + (expression === null ? 0 : 1)) + " 项，" + String(Math.max(0, this.now() - startedAt)) + " ms，" + (state === "running" ? "目标运行中" : state === "stopped" ? "目标已停止" : "会话已关闭") + "）"
                : "执行未通过：" + (errors[0] ?? "未知原因"),
        };
    }
    /** 关闭当前会话并释放 OpenOCD/GDB 进程；没有会话时是幂等的。 */
    async stop(reason = "调用方请求关闭") {
        const startedAt = this.now();
        const session = this.current;
        if (session === null) {
            return { ok: true, stopped: false, sessionId: "", durationMs: 0, errors: [], openocdLogTail: [], openocdStderrTail: [], gdbStderrTail: [], message: "没有 ESP32 调试会话（" + reason + "）。" };
        }
        this.current = null;
        this.stopSweeper();
        this.lastEvent = reason;
        await this.cleanupSession(session);
        return {
            ok: true,
            stopped: true,
            sessionId: session.id,
            durationMs: Math.max(0, this.now() - startedAt),
            errors: [],
            openocdLogTail: tailLines([...session.openocdLogs, ...session.openocdStderr]),
            openocdStderrTail: tailLines(session.openocdStderr),
            gdbStderrTail: tailLines(session.gdbStderr),
            message: "ESP32 调试会话已关闭并释放 GDB/OpenOCD 进程：" + reason + "。",
        };
    }
    /** 插件卸载或 turn 结束时调用；会终止当前会话与租约定时器。 */
    async disposeAll(reason = "插件卸载或回合结束", options = {}) {
        const current = this.current;
        if (current !== null && options.skipOwner !== undefined && current.owner === options.skipOwner) {
            return {
                ok: true, stopped: false, sessionId: current.id, durationMs: 0, errors: [],
                openocdLogTail: [], openocdStderrTail: [], gdbStderrTail: [],
                message: "保留调试台持有的 ESP32 会话：" + reason,
            };
        }
        this.stopSweeper();
        return this.stop(reason);
    }
}
/** 模块级共享会话，供 esp32_debug_* 工具与集成端清理函数使用。 */
export const esp32DebugEngine = new Esp32DebugEngine();
export async function disposeEsp32DebugSessions(reason = "调试会话清理", options = {}) {
    return esp32DebugEngine.disposeAll(reason, options);
}
