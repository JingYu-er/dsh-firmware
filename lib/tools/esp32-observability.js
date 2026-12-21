/**
 * ESP32 观测工具：esp32_crash_decode（panic 解码 + ELF 符号化）、
 * esp32_trace（串口日志观测会话 / OpenOCD apptrace）、esp32_debug_watch（短生命周期 GDB/MI 采样）。
 *
 * 本文件只编排 ctx 与 engine/esp32/observability.ts；不直接注册到宿主，由 index/esp32 集成方调用
 * `esp32ObservabilityToolDefinitions(ctx)` 注册。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { ESP_TRACE_LEVELS, accumulateEspTraceStats, advanceEspTraceCursor, classifyEspTraceRecords, compileEspTraceFilter, decodeEspCrash, detectElfArchitecture, emptyEspTraceStats, espAppTracePathProblem, espObsRunnerFromSubprocess, findEspAddr2line, findEspGdb, parseEspTraceCursor, resolveEspCrashFrames, resolveEspIdfToolEnv, runOpenOcdAppTrace, sampleEspDebugValues, } from "../engine/esp32/observability.js";
import { inspectEsp32Project } from "../engine/esp32/project.js";
import { closeSerial, currentSerialSession, openSerial, readSerial, setSerialSignals } from "../engine/serial.js";
const genericOutput = {
    schema: {
        type: "object",
        additionalProperties: false,
        properties: {
            message: { type: "string" },
            report: { type: "object", additionalProperties: true },
        },
        required: ["message", "report"],
    },
    render: (_args, value) => [{ type: "text", text: value.message }],
};
function result(message, report) {
    return { message, report };
}
function sleepMs(ms) {
    return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
function clampNumber(value, min, max, fallback) {
    return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}
async function projectDirFor(ctx, explicit, exec) {
    if (explicit !== undefined && explicit.trim() !== "")
        return resolve(explicit);
    const service = ctx.get("workingDirectory") ?? ctx.workingDirectory;
    if (service !== undefined && typeof service.ensure === "function") {
        try {
            const directory = await service.ensure(exec.agent, exec.signal);
            if (typeof directory === "string" && directory.trim() !== "")
                return resolve(directory);
        }
        catch {
            // 宿主工作目录不可用时退回进程 cwd。
        }
    }
    return process.cwd();
}
// ─────────────────────────────────────────────────────────────────────────────
// 一、esp32_crash_decode
// ─────────────────────────────────────────────────────────────────────────────
function pickProjectElf(info) {
    const elves = info.artifacts.elf;
    if (elves.length === 0)
        return { elf: null, error: null, candidates: [] };
    if (elves.length === 1)
        return { elf: elves[0] ?? null, error: null, candidates: elves };
    if (info.projectName !== null) {
        const wanted = (info.projectName + ".elf").toLowerCase();
        const exact = elves.find((path) => basename(path).toLowerCase() === wanted);
        if (exact !== undefined)
            return { elf: exact, error: null, candidates: elves };
    }
    return { elf: null, error: "工程 build 下有多个 ELF，无法确定用哪个：" + elves.map((path) => basename(path)).join(", ") + "；请显式传 elf", candidates: elves };
}
/** 显式工具路径：裸命令名原样交给 subprocess 解析 PATH；带路径分隔符的要求文件存在。 */
function resolveExplicitToolPath(value, projectDir) {
    const trimmed = value.trim();
    const hasSeparator = trimmed.includes("/") || trimmed.includes("\\");
    if (!hasSeparator) {
        // 裸名字先看工程目录里的同名文件，否则交给 PATH 解析（例如系统 PATH 里的 addr2line/gdb）。
        const local = resolve(projectDir, trimmed);
        if (existsSync(local) && statSync(local).isFile())
            return { path: local, error: null };
        return { path: trimmed, error: null };
    }
    const absolute = isAbsolute(trimmed) ? trimmed : resolve(projectDir, trimmed);
    if (!existsSync(absolute) || !statSync(absolute).isFile())
        return { path: null, error: "文件不存在：" + absolute };
    return { path: absolute, error: null };
}
function uniqueBacktraceAddresses(decoded) {
    const unique = [];
    const outOfRange = [];
    for (const entry of decoded.backtrace) {
        if (entry.outOfRange) {
            if (!outOfRange.includes(entry.address))
                outOfRange.push(entry.address);
            continue;
        }
        if (!unique.includes(entry.address))
            unique.push(entry.address);
    }
    return { unique, outOfRange };
}
function unresolvedFramesFor(decoded, reason) {
    return decoded.backtrace.map((entry, index) => ({
        index, raw: entry.raw, address: entry.address, sp: entry.sp, outOfRange: entry.outOfRange,
        resolved: false, levels: [], function: null, file: null, line: null, inlined: false, resolver: null,
        error: entry.outOfRange ? "地址超出 32 位范围，未查询" : reason,
    }));
}
function frameLines(frames, maxFrames = 24) {
    const lines = [];
    for (const frame of frames.slice(0, maxFrames)) {
        if (frame.resolved) {
            lines.push("  #" + String(frame.index) + " " + frame.address + "  " + (frame.function ?? "<无函数名>") + (frame.file !== null ? "  " + frame.file + (frame.line !== null ? ":" + String(frame.line) : "") : ""));
            for (const inline of frame.levels.slice(1)) {
                lines.push("       ↳ inline: " + (inline.function ?? "<无函数名>") + (inline.file !== null ? "  " + inline.file + (inline.line !== null ? ":" + String(inline.line) : "") : ""));
            }
        }
        else {
            lines.push("  #" + String(frame.index) + " " + frame.address + (frame.sp !== null ? " (SP " + frame.sp + ")" : "") + "  <未解析>" + (frame.error !== null ? "：" + frame.error : ""));
        }
    }
    if (frames.length > maxFrames)
        lines.push("  … 还有 " + String(frames.length - maxFrames) + " 帧（见 report.frames）");
    return lines;
}
function formatCrashMessage(decoded, frames, resolution, input) {
    const lines = [];
    const archLabel = decoded.architecture !== "unknown" ? decoded.architecture : resolution.arch !== "unknown" ? resolution.arch + "（按 ELF 判断）" : "unknown（日志无寄存器转储）";
    lines.push("ESP32 崩溃解码：" + (decoded.panicDetected ? "检测到 panic" : "未检测到 panic 头（仅有回栈/寄存器）") + " · 架构 " + archLabel + (decoded.core !== null ? " · Core " + String(decoded.core) : "") + (decoded.task !== null ? " · 任务 " + decoded.task : ""));
    if (decoded.exceptions.length > 0)
        lines.push("异常类型：" + decoded.exceptions.join(", "));
    for (const reason of decoded.reasons.slice(0, 4))
        lines.push("原因：" + reason);
    const pcs = [];
    if (decoded.pc !== null)
        pcs.push("PC=" + decoded.pc);
    if (decoded.mepc !== null)
        pcs.push("MEPC=" + decoded.mepc);
    if (decoded.excvaddr !== null)
        pcs.push("EXCVADDR=" + decoded.excvaddr);
    if (decoded.mtval !== null)
        pcs.push("MTVAL=" + decoded.mtval);
    if (decoded.mcause !== null)
        pcs.push("MCAUSE=" + decoded.mcause);
    if (decoded.ps !== null)
        pcs.push("PS=" + decoded.ps);
    if (decoded.registers["MSTATUS"] !== undefined)
        pcs.push("MSTATUS=" + String(decoded.registers["MSTATUS"]));
    if (decoded.registers["A0"] !== undefined)
        pcs.push("A0=" + String(decoded.registers["A0"]));
    if (pcs.length > 0)
        lines.push("关键寄存器：" + pcs.join(" · "));
    lines.push("回栈：" + (decoded.hasBacktrace ? String(decoded.backtrace.length) + " 帧（唯一地址 " + String(resolution.uniqueAddresses.length) + " 个" + (decoded.corruptedBacktrace ? "；日志标记 CORRUPTED" : "") + "）" : "日志中没有 Backtrace 行"));
    if (decoded.bootReset.length > 0)
        lines.push("复位：" + decoded.bootReset.map((item) => "rst:" + item.code + (item.reason !== null ? " (" + item.reason + ")" : "")).join(" · "));
    if (decoded.bootMode.length > 0)
        lines.push("启动模式：" + decoded.bootMode.map((item) => "boot:" + item.code + (item.reason !== null ? " (" + item.reason + ")" : "")).join(" · "));
    if (decoded.brownout)
        lines.push("检测到 Brownout detector was triggered（掉电复位，不等同于 panic 头）。");
    lines.push("输入：" + (input.source === "file" ? "文件 " + String(input.path ?? "") : "内联 text") + " · " + String(input.chars) + " 字符");
    if (resolution.attempted) {
        if (resolution.ok) {
            lines.push("符号解析：已用 " + String(resolution.tool?.kind ?? "") + " 解析 " + String(resolution.resolvedAddresses.length) + "/" + String(resolution.queriedAddresses.length) + " 个唯一地址（ELF：" + String(resolution.elf ?? "") + "）");
        }
        else if (resolution.reason === "no-address") {
            lines.push("符号解析：日志没有可查询的 Backtrace 地址（只有 panic 头/寄存器），未调用 " + String(resolution.tool?.kind ?? "addr2line") + "。");
        }
        else {
            lines.push("符号解析：部分/失败 —— 已解析 " + String(resolution.resolvedAddresses.length) + "/" + String(resolution.queriedAddresses.length) + " 个唯一地址" + (resolution.errors.length > 0 ? "；" + resolution.errors.slice(0, 2).join("；") : ""));
        }
    }
    else {
        lines.push("符号解析：未进行（" + String(resolution.reason ?? "unknown") + "）" + (resolution.errors.length > 0 ? " —— " + resolution.errors.slice(0, 2).join("；") : resolution.notes.length > 0 ? " —— " + resolution.notes.slice(0, 2).join("；") : ""));
    }
    for (const note of resolution.notes)
        if (note.includes("SHA256"))
            lines.push("注意：" + note);
    if (frames.length > 0) {
        lines.push("帧：");
        lines.push(...frameLines(frames));
    }
    if (decoded.warnings.length > 0)
        lines.push("日志中的运行警告 W 行：" + String(decoded.warnings.length) + " 条（首条：" + (decoded.warnings[0] ?? "").slice(0, 120) + "）");
    return lines.join("\n");
}
function esp32CrashDecodeTool(ctx) {
    return {
        name: "esp32_crash_decode",
        description: "解析真实 ESP32/Xtensa/RISC-V panic 与回栈日志（text 或 file）：提取原因、Core、任务、PC/EXCVADDR/MEPC/MTVAL/PS/MCAUSE、寄存器、Backtrace 地址列表、rst:/boot: 复位信息与 ELF SHA256。给出 elf（或 projectDir 的 build/*.elf）时调用 ESP-IDF 官方工具链的 addr2line（gdb 兜底）离线解析函数/文件/行号和内联帧；不传 ELF 时只返回地址并明确标记未解析，不猜符号。ok 仅表示解码到崩溃证据；符号解析结果看 report.resolution.ok。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                text: { type: "string", description: "原始崩溃日志文本（与 file 二选一；都给出时用 text）。" },
                file: { type: "string", description: "崩溃日志文件路径；相对路径按 projectDir（或会话工作目录）解析。" },
                projectDir: { type: "string", description: "ESP-IDF 工程目录；用于自动定位 build 下的 ELF 与相对 file 路径。省略时用会话工作目录。" },
                elf: { type: "string", description: "显式 ELF 路径（如 build/app.elf）；省略时从 projectDir/build 下唯一的 .elf 自动选取，多个时报错不猜。" },
                addr2linePath: { type: "string", description: "显式 addr2line 可执行文件；省略时从已安装 ESP-IDF 导出的 PATH 按架构查找官方 *-addr2line。" },
                gdbPath: { type: "string", description: "显式 gdb 可执行文件（没有 addr2line 时用作兜底）；与 addr2linePath 同时给出时优先 addr2linePath。" },
                idfPath: { type: "string", description: "可选 ESP-IDF 根目录；省略时自动发现。" },
            },
            required: [],
        },
        output: genericOutput,
        timeoutMs: 180_000,
        isConcurrencySafe: () => true,
        execute: async (args, exec) => {
            const textArg = typeof args.text === "string" ? args.text : "";
            const fileArg = typeof args.file === "string" ? args.file.trim() : "";
            const action = "decode";
            if (textArg.trim() === "" && fileArg === "") {
                return result("esp32_crash_decode 需要 text（崩溃日志文本）或 file（日志文件路径）之一。", { ok: false, error: "缺少输入：需要 text 或 file", action });
            }
            const projectDir = await projectDirFor(ctx, args.projectDir, exec);
            const notes = [];
            let rawText;
            let source;
            let inputPath = null;
            if (textArg.trim() !== "") {
                rawText = textArg;
                source = "text";
                if (fileArg !== "")
                    notes.push("同时给了 text 与 file：使用 text，忽略 file");
            }
            else {
                source = "file";
                inputPath = isAbsolute(fileArg) ? fileArg : resolve(projectDir, fileArg);
                let size = 0;
                try {
                    size = statSync(inputPath).size;
                }
                catch {
                    return result("崩溃日志文件不存在或不可读：" + inputPath, { ok: false, error: "日志文件不存在：" + inputPath, action, input: { source, path: inputPath, chars: 0 } });
                }
                if (size > 8 * 1024 * 1024)
                    return result("崩溃日志文件过大（" + String(size) + " 字节，上限 8 MiB）：请截取 panic 附近片段后用 text 传入。", { ok: false, error: "日志文件过大", action, input: { source, path: inputPath, chars: 0, bytes: size } });
                try {
                    rawText = readFileSync(inputPath, "utf8");
                }
                catch (error) {
                    return result("读取崩溃日志失败：" + inputPath + "：" + (error instanceof Error ? error.message : String(error)), { ok: false, error: "日志读取失败", action, input: { source, path: inputPath, chars: 0 } });
                }
            }
            const decoded = decodeEspCrash(rawText);
            const input = { source, path: inputPath, chars: rawText.length };
            if (!decoded.evidenceFound) {
                return result("未识别到 ESP32 崩溃证据：日志中没有 Guru Meditation / abort() was called / assert failed / 任务看门狗等 panic 头，也没有可解析的 Backtrace 或寄存器转储。可能不是 ESP32 崩溃日志、日志被截断/乱码，或 panic 发生在更早的滚动日志里；不会把普通日志当作崩溃成功解析。", {
                    ok: false, error: "未识别到 ESP32 panic / 回栈 / 寄存器转储", action, input, decoded, frames: [],
                    resolution: { attempted: false, ok: false, reason: "no-crash-evidence", elf: null, tool: null, arch: decoded.architecture, uniqueAddresses: [], queriedAddresses: [], resolvedAddresses: [], unresolvedAddresses: [], skippedOutOfRange: [], skippedOverLimit: [], elfSha256: null, logElfSha256: decoded.elfSha256, elfSha256Match: null, errors: [], notes: [] },
                });
            }
            const info = inspectEsp32Project(projectDir);
            const elfArg = typeof args.elf === "string" ? args.elf.trim() : "";
            const { unique, outOfRange } = uniqueBacktraceAddresses(decoded);
            const toolsNotes = [];
            let elfPath = null;
            let elfErrorCode = null;
            let elfErrorText = null;
            if (elfArg !== "") {
                const candidate = isAbsolute(elfArg) ? elfArg : resolve(projectDir, elfArg);
                if (existsSync(candidate) && statSync(candidate).isFile())
                    elfPath = candidate;
                else {
                    elfErrorCode = "elf-not-found";
                    elfErrorText = "指定的 ELF 不存在：" + candidate;
                }
            }
            else {
                const picked = pickProjectElf(info);
                if (picked.elf !== null)
                    elfPath = picked.elf;
                else if (picked.error !== null) {
                    elfErrorCode = "ambiguous-elf";
                    elfErrorText = picked.error;
                }
                else {
                    elfErrorCode = "no-elf";
                    elfErrorText = "没有可用的 ELF：未传 elf，且 " + join(projectDir, "build") + " 下没有 .elf（只返回地址与原因，未做符号解析）。";
                }
            }
            const makeUnattempted = (reason, errors, frames) => ({
                frames,
                resolution: {
                    attempted: false, ok: false, reason, elf: elfPath, tool: null, arch: effectiveArch(decoded, elfPath, info),
                    uniqueAddresses: unique, queriedAddresses: [], resolvedAddresses: [], unresolvedAddresses: unique,
                    skippedOutOfRange: outOfRange, skippedOverLimit: [], elfSha256: null, logElfSha256: decoded.elfSha256, elfSha256Match: null,
                    errors, notes: toolsNotes,
                },
            });
            let finalFrames;
            let resolution;
            if (elfPath === null) {
                const built = makeUnattempted(elfErrorCode ?? "no-elf", elfErrorText !== null ? [elfErrorText] : [], unresolvedFramesFor(decoded, elfErrorText ?? "没有 ELF，未做符号解析"));
                finalFrames = built.frames;
                resolution = built.resolution;
            }
            else {
                const arch = effectiveArch(decoded, elfPath, info);
                let tool = null;
                const toolErrors = [];
                const addr2lineArg = typeof args.addr2linePath === "string" ? args.addr2linePath.trim() : "";
                const gdbArg = typeof args.gdbPath === "string" ? args.gdbPath.trim() : "";
                if (addr2lineArg !== "") {
                    const resolvedTool = resolveExplicitToolPath(addr2lineArg, projectDir);
                    if (resolvedTool.path !== null)
                        tool = { kind: "addr2line", path: resolvedTool.path };
                    else
                        toolErrors.push("addr2linePath " + String(resolvedTool.error));
                }
                else if (gdbArg !== "") {
                    const resolvedTool = resolveExplicitToolPath(gdbArg, projectDir);
                    if (resolvedTool.path !== null)
                        tool = { kind: "gdb", path: resolvedTool.path };
                    else
                        toolErrors.push("gdbPath " + String(resolvedTool.error));
                }
                else {
                    const envRes = await resolveEspIdfToolEnv(ctx.subprocess, { idfPath: args.idfPath, signal: exec.signal, timeoutMs: 60_000 });
                    if (envRes.ok) {
                        const addr2line = findEspAddr2line(envRes.env, arch);
                        if (addr2line !== null)
                            tool = { kind: "addr2line", path: addr2line };
                        else {
                            const gdb = findEspGdb(envRes.env, arch, info.target);
                            if (gdb !== null)
                                tool = { kind: "gdb", path: gdb };
                            else
                                toolErrors.push("已加载 ESP-IDF 环境（" + envRes.root + "），但 PATH 中未找到适配架构 " + arch + " 的官方 addr2line/gdb；可显式传 addr2linePath 或 gdbPath。");
                        }
                    }
                    else {
                        toolErrors.push("未找到可用的 ESP-IDF 工具链：" + envRes.error + "。可显式传 addr2linePath 或 gdbPath 跳过工具链发现。");
                    }
                }
                if (tool === null) {
                    const reasonText = "未找到符号化工具：" + (toolErrors.join("；") || "未知原因");
                    const built = makeUnattempted("no-tool", toolErrors, unresolvedFramesFor(decoded, reasonText));
                    finalFrames = built.frames;
                    resolution = built.resolution;
                }
                else {
                    const runner = espObsRunnerFromSubprocess(ctx.subprocess);
                    const resolvedResult = await resolveEspCrashFrames(decoded, {
                        elf: elfPath, tool, runner, arch, cwd: projectDir, timeoutMs: 20_000, signal: exec.signal, env: process.env, logElfSha256: decoded.elfSha256,
                    });
                    finalFrames = resolvedResult.frames;
                    const { frames: _frames, ...resolutionFields } = resolvedResult;
                    resolution = { ...resolutionFields, reason: resolvedResult.ok ? null : resolvedResult.queriedAddresses.length === 0 ? "no-address" : "partial", notes: [...resolvedResult.notes, ...toolsNotes] };
                }
            }
            const message = formatCrashMessage(decoded, finalFrames, resolution, input);
            const report = {
                ok: true, error: "", action, kind: "dsh-firmware.esp32.crash-decode", input, decoded, frames: finalFrames, resolution,
                resolvedFrames: finalFrames.filter((frame) => frame.resolved).length, unresolvedFrames: finalFrames.filter((frame) => !frame.resolved).length,
                notes,
            };
            return result((notes.length > 0 ? notes.join("\n") + "\n" : "") + message, report);
        },
    };
}
function effectiveArch(decoded, elfPath, info) {
    if (decoded.architecture !== "unknown")
        return decoded.architecture;
    if (elfPath !== null) {
        const fromElf = detectElfArchitecture(elfPath);
        if (fromElf !== "unknown")
            return fromElf;
    }
    if (info.architecture === "xtensa" || info.architecture === "riscv")
        return info.architecture;
    return "unknown";
}
/** esp32_trace 自己打开的观测会话（最多一个，因为 engine/serial 是单会话）；turn/end 关闭串口后这里会被同步清理。 */
const traceSessions = new Map();
function syncTraceSessions() {
    let currentId = null;
    try {
        currentId = currentSerialSession()?.sessionId ?? null;
    }
    catch {
        currentId = null;
    }
    for (const id of [...traceSessions.keys()])
        if (id !== currentId)
            traceSessions.delete(id);
}
function serialAlive(view) {
    return view !== null && view.bridgeAlive && view.state !== "closed" && view.state !== "error";
}
function serialViewSummary(view) {
    return { sessionId: view.sessionId, port: view.port, state: view.state, bridgeAlive: view.bridgeAlive, persist: view.persist, rxBytes: view.rxBytes, txBytes: view.txBytes, uptimeMs: view.uptimeMs, bridgePid: view.bridgePid };
}
function parseTraceFilterArgs(args) {
    let levels = null;
    if (args.levels !== undefined) {
        if (!Array.isArray(args.levels))
            return { ok: false, error: "levels 必须是分类字符串数组（可用：" + ESP_TRACE_LEVELS.join("/") + "）" };
        const invalid = args.levels.filter((item) => typeof item !== "string" || !ESP_TRACE_LEVELS.includes(item));
        if (invalid.length > 0)
            return { ok: false, error: "levels 含未知分类：" + invalid.map((item) => String(item)).join(", ") + "；可用：" + ESP_TRACE_LEVELS.join("/") };
        levels = args.levels;
    }
    if (args.pattern !== undefined && typeof args.pattern !== "string")
        return { ok: false, error: "pattern 必须是字符串（不区分大小写的正则）" };
    const pattern = typeof args.pattern === "string" ? args.pattern : undefined;
    const compiled = compileEspTraceFilter({ levels: levels ?? undefined, pattern });
    if (!compiled.ok)
        return { ok: false, error: compiled.error };
    return { ok: true, test: compiled.test, levels, pattern: pattern ?? null };
}
function publicTraceRecord(record) {
    return { t: record.t, timestampMs: record.timestampMs, level: record.level, tag: record.tag, d: record.d, partial: record.partial };
}
function tracePreview(records, max = 8) {
    const interesting = records.filter((record) => record.level === "panic" || record.level === "stack" || record.level === "error" || record.level === "warn");
    const picked = (interesting.length > 0 ? interesting : records).slice(-max);
    return picked.map((record) => "  [" + record.level + "]" + (record.tag !== null ? " " + record.tag + ":" : "") + " " + record.d.replace(/\s+/gu, " ").slice(0, 200));
}
function countSummary(stats) {
    const b = stats.byLevel;
    return "panic " + String(b.panic) + " · stack " + String(b.stack) + " · error " + String(b.error) + " · warn " + String(b.warn) + " · info " + String(b.info) + " · debug " + String(b.debug) + " · boot " + String(b.boot) + " · other " + String(b.other);
}
async function traceStart(_ctx, args, exec) {
    const action = "start";
    const filter = parseTraceFilterArgs(args);
    if (!filter.ok)
        return result("esp32_trace start 参数无效：" + filter.error, { ok: false, error: filter.error, action });
    const port = typeof args.port === "string" ? args.port.trim() : "";
    if (!/^[A-Za-z0-9_.-]+$/u.test(port))
        return result("esp32_trace start 需要显式 port（例如 COM6）；不会自动选择串口，也不会抢占其它工具的会话。", { ok: false, error: "缺少或非法 port", action });
    if (args.baudRate !== undefined && (typeof args.baudRate !== "number" || !Number.isFinite(args.baudRate) || args.baudRate < 50 || args.baudRate > 4_000_000)) {
        return result("baudRate 必须是 50–4000000 的数字（默认 115200）。", { ok: false, error: "非法 baudRate", action });
    }
    const baudRate = typeof args.baudRate === "number" ? Math.round(args.baudRate) : 115200;
    const seconds = clampNumber(args.seconds, 0, 30, 1.5);
    const maxLines = clampNumber(args.maxLines, 1, 2000, 500);
    syncTraceSessions();
    const existing = currentSerialSession();
    if (serialAlive(existing)) {
        const owned = existing !== null && traceSessions.has(existing.sessionId);
        return result("已有串口会话占用：" + String(existing?.sessionId ?? "") + "（" + String(existing?.port ?? "?") + " @ " + String(existing?.settings.baudRate ?? "?") + (owned ? "，由 esp32_trace 打开；先用 esp32_trace action=stop 关闭或继续 poll" : "，不是 esp32_trace 打开的（可能是 stm32_serial / esp32_logs）；本工具不会抢占，请先用对应工具关闭") + "）。", { ok: false, error: "already-open", action, serialOwnedByTrace: owned, serial: existing !== null ? serialViewSummary(existing) : null });
    }
    const opened = await openSerial({
        port, baudRate, dataBits: 8, stopBits: "1", parity: "none", flow: "none", dtr: false, rts: false, encoding: "utf8", newline: "crlf",
        maxLines: 2000, maxBytes: 1024 * 1024, persist: false, env: process.env, signal: exec.signal,
    });
    if (!opened.ok || opened.session === null) {
        return result("无法打开串口 " + port + "：" + opened.message, { ok: false, error: opened.message, action, port, baudRate, serialError: opened.serialError, notes: opened.notes });
    }
    const sessionId = opened.session.sessionId;
    let resetEvidence = null;
    if (args.reset === true) {
        const low = await setSerialSignals({ dtr: false, rts: true, env: process.env, signal: exec.signal });
        await sleepMs(120);
        const high = await setSerialSignals({ dtr: false, rts: false, env: process.env, signal: exec.signal });
        resetEvidence = { low, high };
        if (!low.ok || !high.ok) {
            await closeSerial({ sessionId, env: process.env }).catch(() => undefined);
            return result("已打开串口，但 RTS 复位信号未成功应用：" + String(low.error ?? high.error ?? "未知原因") + "；已关闭本次会话，不留下未复位的串口。", { ok: false, error: String(low.error ?? high.error ?? "RTS 信号失败"), action, port, baudRate, sessionId, resetEvidence });
        }
    }
    if (seconds > 0)
        await sleepMs(Math.round(seconds * 1000));
    const read = await readSerial({ sessionId, maxLines: 2000, maxBytes: 1024 * 1024, env: process.env, signal: exec.signal });
    if (!read.ok) {
        await closeSerial({ sessionId, env: process.env }).catch(() => undefined);
        return result("串口会话已打开，但读取日志失败：" + read.message + "；已关闭本次会话。", { ok: false, error: read.message, action, port, baudRate, sessionId, serialError: read.serialError });
    }
    const advanced = advanceEspTraceCursor(null, sessionId, read.records);
    if (!advanced.ok) {
        await closeSerial({ sessionId, env: process.env }).catch(() => undefined);
        return result("内部错误：无法建立日志游标：" + advanced.error, { ok: false, error: advanced.error, action, port, baudRate, sessionId });
    }
    const classified = classifyEspTraceRecords(advanced.records);
    const state = { sessionId, port: opened.session.port, baudRate, openedAt: Date.now(), stats: emptyEspTraceStats(), lastCursor: advanced.cursor };
    accumulateEspTraceStats(state.stats, classified);
    traceSessions.clear();
    traceSessions.set(sessionId, state);
    const matched = classified.filter(filter.test);
    const returned = matched.slice(-maxLines).map(publicTraceRecord);
    const view = read.session ?? opened.session;
    const notes = [
        "persist=false：本轮结束（turn/end 清理被宿主调用时）会关闭串口；也可随时 esp32_trace action=stop 显式关闭。",
        "串口读取窗口为 rx.ndjson 尾部（最多 2000 行 / 1 MiB）；更早的日志可能已被截断，不在这里。累计统计只按 start 初始窗口与带 cursor 的增量 poll 累加。",
    ];
    if (args.reset === true)
        notes.push("已在 start 时用 RTS 拉高 120 ms 再放开复位一次（reset=true）。");
    const head = "已打开 ESP32 串口观测会话 " + sessionId + "：" + view.port + " @ " + String(baudRate) + "（persist=false，可用 esp32_trace action=stop 关闭，turn/end 也会释放）。";
    const window = "采集窗口 " + String(seconds) + " s：收到 " + String(classified.length) + " 行（" + countSummary(state.stats) + "）；过滤后返回 " + String(returned.length) + " 行。";
    const cursorLine = "增量游标已返回（cursor）；下次 poll 带上 cursor 只取新增记录。";
    const preview = tracePreview(classified);
    const message = [head, window + cursorLine, ...preview].join("\n");
    const report = {
        ok: true, error: "", action, mode: "serial", sessionId, port: view.port, baudRate, seconds, reset: args.reset === true, resetEvidence,
        owned: true, state: view.state, bridgeAlive: view.bridgeAlive, persist: view.persist, bridgePid: view.bridgePid, settings: view.settings,
        newRecords: classified.length, returned: returned.length, filteredOut: classified.length - returned.length, records: returned,
        cursor: advanced.cursor, resync: advanced.resync, truncated: read.truncated, stats: state.stats, notes,
    };
    return result(message, report);
}
async function tracePoll(_ctx, args, exec) {
    const action = "poll";
    const filter = parseTraceFilterArgs(args);
    if (!filter.ok)
        return result("esp32_trace poll 参数无效：" + filter.error, { ok: false, error: filter.error, action });
    syncTraceSessions();
    const current = currentSerialSession();
    if (current === null)
        return result("当前没有开着的串口会话：请先 esp32_trace action=start（可能是已 stop、串口断开，或被 turn/end 清理）。", { ok: false, error: "no-session", action });
    const owned = traceSessions.get(current.sessionId);
    if (owned === undefined) {
        return result("当前串口会话 " + current.sessionId + "（" + current.port + "）不是由 esp32_trace 打开的；本工具不会接管或读取其它工具的会话。如需观测 ESP32 日志，请先用对应工具关闭该会话，再 esp32_trace action=start。", { ok: false, error: "not-owned", action, sessionId: current.sessionId, port: current.port });
    }
    let parsedCursor = null;
    if (args.cursor !== undefined) {
        if (typeof args.cursor !== "string" || args.cursor.trim() === "")
            return result("cursor 必须是非空字符串（使用上次返回的 cursor 原值）。", { ok: false, error: "非法 cursor", action });
        parsedCursor = parseEspTraceCursor(args.cursor);
        if (!parsedCursor.ok)
            return result("cursor 无效：" + parsedCursor.error, { ok: false, error: parsedCursor.error, action, sessionId: current.sessionId });
        if (parsedCursor.state.sessionId !== current.sessionId) {
            return result("cursor 属于会话 " + parsedCursor.state.sessionId + "，当前 esp32_trace 会话是 " + current.sessionId + "；请改用当前会话的 cursor 或省略 cursor 读取当前窗口。", { ok: false, error: "cursor 会话不匹配", action, sessionId: current.sessionId });
        }
    }
    const seconds = clampNumber(args.seconds, 0, 30, 0);
    const maxLines = clampNumber(args.maxLines, 1, 2000, 500);
    if (seconds > 0)
        await sleepMs(Math.round(seconds * 1000));
    const read = await readSerial({ sessionId: current.sessionId, maxLines: 2000, maxBytes: 1024 * 1024, env: process.env, signal: exec.signal });
    if (!read.ok) {
        traceSessions.delete(current.sessionId);
        return result("读取串口日志失败：" + read.message, { ok: false, error: read.message, action, sessionId: current.sessionId, serialError: read.serialError });
    }
    const advanced = advanceEspTraceCursor(parsedCursor !== null && parsedCursor.ok ? parsedCursor.state : null, current.sessionId, read.records);
    if (!advanced.ok)
        return result("增量读取失败：" + advanced.error, { ok: false, error: advanced.error, action, sessionId: current.sessionId });
    const classified = classifyEspTraceRecords(advanced.records);
    // 不带 cursor 的 poll 是「重读当前窗口」，可能重复旧行；只有带 cursor 的增量推进才累计统计。
    if (parsedCursor !== null && parsedCursor.ok)
        accumulateEspTraceStats(owned.stats, classified);
    owned.lastCursor = advanced.cursor;
    const matched = classified.filter(filter.test);
    const returned = matched.slice(-maxLines).map(publicTraceRecord);
    const notes = [];
    if (advanced.resync)
        notes.push("游标记录已不在本次读取窗口里（rx.ndjson 可能已轮转/截断，或读取上限覆盖不到）：已按当前窗口重新同步，中间可能有未读日志。");
    if (read.truncated)
        notes.push("本次读取窗口被截断（只含 rx.ndjson 尾部）；更早记录未返回。");
    const head = "会话 " + current.sessionId + "（" + owned.port + "）轮询：新增 " + String(classified.length) + " 行，过滤后返回 " + String(returned.length) + " 行。";
    const totals = "累计（本会话轮询）：" + String(owned.stats.total) + " 行（" + countSummary(owned.stats) + "）。";
    const filteredNote = filter.levels !== null || filter.pattern !== null ? " 过滤条件：levels=" + (filter.levels !== null ? filter.levels.join(",") : "全部") + (filter.pattern !== null ? " pattern=/" + filter.pattern + "/i" : "") + "。" : "";
    const message = classified.length === 0
        ? [head + totals, "没有新行（会话仍打开，cursor 未变化）。", ...notes].join("\n")
        : [head + totals + filteredNote, ...(advanced.resync ? notes : []), ...tracePreview(matched.length > 0 ? matched : [])].join("\n");
    return result(message, {
        ok: true, error: "", action, mode: "serial", sessionId: current.sessionId, port: owned.port, seconds,
        owned: true, state: current.state, bridgeAlive: current.bridgeAlive,
        newRecords: classified.length, returned: returned.length, filteredOut: classified.length - returned.length,
        records: returned, cursor: advanced.cursor, resync: advanced.resync, truncated: read.truncated, stats: owned.stats, notes,
    });
}
async function traceStop(_ctx, args, exec) {
    const action = "stop";
    syncTraceSessions();
    const current = currentSerialSession();
    const requestedId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
    if (requestedId !== "" && !traceSessions.has(requestedId)) {
        const currentHasSame = current !== null && current.sessionId === requestedId;
        return result("esp32_trace 没有名为 " + requestedId + " 的观测会话" + (currentHasSame ? "（该 id 的当前串口会话不是由 esp32_trace 打开的）" : "") + "；不会关闭不属于它的串口会话。", { ok: false, error: "not-owned", action, sessionId: requestedId });
    }
    const target = requestedId !== "" ? traceSessions.get(requestedId) : [...traceSessions.values()].at(-1);
    if (target === undefined) {
        if (serialAlive(current)) {
            return result("当前串口会话 " + String(current?.sessionId ?? "") + "（" + String(current?.port ?? "?") + "）不是由 esp32_trace 打开的（可能是 stm32_serial / esp32_logs）；本工具不会关闭它，请用对应工具关闭。", { ok: false, error: "not-owned", action, sessionId: String(current?.sessionId ?? ""), port: String(current?.port ?? "") });
        }
        return result("没有 esp32_trace 观测会话需要关闭（当前没有活动串口会话）。", { ok: true, error: "", action, closed: false, alreadyClosed: true, notes: ["没有活动会话"] });
    }
    const stats = target.stats;
    if (current === null || current.sessionId !== target.sessionId) {
        traceSessions.delete(target.sessionId);
        return result("观测会话 " + target.sessionId + "（" + target.port + "）已不在运行（可能已被 turn/end 清理、stop 过或串口断开）；无需关闭。", { ok: true, error: "", action, sessionId: target.sessionId, port: target.port, closed: false, alreadyClosed: true, stats, notes: ["会话已不存在，仅清理本地登记"] });
    }
    const closed = await closeSerial({ sessionId: target.sessionId, env: process.env, signal: exec.signal });
    traceSessions.delete(target.sessionId);
    const message = closed.ok
        ? "已关闭 ESP32 串口观测会话 " + target.sessionId + "（" + target.port + "）；本次观测累计 " + String(stats.total) + " 行（" + countSummary(stats) + "）。"
        : "关闭串口观测会话 " + target.sessionId + " 失败：" + closed.message;
    return result(message, {
        ok: closed.ok, error: closed.ok ? "" : closed.message, action, sessionId: target.sessionId, port: target.port,
        closed: closed.closed, forced: closed.forced, alreadyClosed: false, closeMessage: closed.message, stats, notes: closed.notes,
    });
}
async function traceStatus(args) {
    const action = "status";
    syncTraceSessions();
    const current = currentSerialSession();
    const requestedId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
    if (requestedId !== "") {
        const known = traceSessions.get(requestedId);
        const isCurrent = current !== null && current.sessionId === requestedId;
        if (known === undefined && !isCurrent)
            return result("没有找到会话 " + requestedId + "：既不是当前串口会话，也不在 esp32_trace 登记里。", { ok: true, error: "", action, alive: false, owned: false, sessionId: requestedId, serial: null, stats: null });
        const alive = isCurrent && serialAlive(current);
        return result("会话 " + requestedId + "：" + (alive ? "串口仍打开" : "已不在运行") + (known !== undefined ? "，由 esp32_trace 打开" : "，不是 esp32_trace 打开的") + "；累计 " + String(known?.stats.total ?? 0) + " 行（" + countSummary(known?.stats ?? emptyEspTraceStats()) + "）。", {
            ok: true, error: "", action, alive, owned: known !== undefined, sessionId: requestedId, port: current?.sessionId === requestedId ? current.port : known?.port ?? null,
            serial: isCurrent && current !== null ? serialViewSummary(current) : null, stats: known?.stats ?? null, lastCursor: known?.lastCursor ?? null, lastRecordAt: known?.stats.lastRecordAt ?? null,
        });
    }
    if (current === null) {
        return result("当前没有打开的串口会话，也没有进行中的 esp32_trace 观测会话。", { ok: true, error: "", action, alive: false, owned: false, sessionId: null, serial: null, stats: null, notes: ["用 esp32_trace action=start port=COMx 开始观测"] });
    }
    const owned = traceSessions.get(current.sessionId);
    const alive = serialAlive(current);
    const notes = [];
    if (owned === undefined)
        notes.push("当前串口会话由其它工具打开（不是 esp32_trace）；本工具不会接管，也不能 poll 它。");
    if (alive)
        notes.push("persist=" + String(current.persist) + (current.persist ? "（跨 turn 保留）" : "（turn/end 时由宿主清理关闭）"));
    const message = alive
        ? (owned !== undefined ? "esp32_trace 观测会话 " + current.sessionId + "（" + current.port + " @" + String(current.settings.baudRate) + "）正在运行（state=" + current.state + "）；累计 " + String(owned.stats.total) + " 行（" + countSummary(owned.stats) + "）。" : "当前串口会话 " + current.sessionId + "（" + current.port + "）正在运行，但不是 esp32_trace 打开的；不会接管。")
        : "串口会话 " + current.sessionId + "（" + current.port + "）已断开或已关闭（state=" + current.state + ", bridgeAlive=" + String(current.bridgeAlive) + "）。";
    return result(message, {
        ok: true, error: "", action, alive, owned: owned !== undefined, sessionId: current.sessionId, port: current.port,
        serial: serialViewSummary(current), stats: owned?.stats ?? null, lastCursor: owned?.lastCursor ?? null, lastRecordAt: owned?.stats.lastRecordAt ?? null, notes,
    });
}
function espAppTraceConfigNotes(projectDir) {
    const notes = [];
    const files = ["sdkconfig", "sdkconfig.defaults"];
    let sawFile = false;
    for (const name of files) {
        const path = join(projectDir, name);
        if (!existsSync(path))
            continue;
        sawFile = true;
        try {
            const text = readFileSync(path, "utf8");
            const enabled = /^CONFIG_APPTRACE_ENABLE=y\s*$/mu.test(text);
            const destJtag = /^CONFIG_APPTRACE_DEST_JTAG=y\s*$/mu.test(text);
            if (enabled && destJtag)
                return [];
            notes.push(name + " 未见 CONFIG_APPTRACE_ENABLE=y 与 CONFIG_APPTRACE_DEST_JTAG=y 同时启用（OpenOCD JTAG apptrace 需要 menuconfig → Component config → Application Level Tracing → JTAG）；目标固件未启用时 OpenOCD 收不到数据。");
        }
        catch (error) {
            notes.push("无法读取 " + name + "：" + (error instanceof Error ? error.message : String(error)));
        }
    }
    if (!sawFile)
        notes.push("未找到 sdkconfig / sdkconfig.defaults：无法确认 CONFIG_APPTRACE_ENABLE 与 CONFIG_APPTRACE_DEST_JTAG 已启用。");
    return notes;
}
async function traceAppTrace(args, projectDir, exec) {
    const action = "apptrace";
    const traceFileArg = typeof args.traceFile === "string" ? args.traceFile.trim() : "";
    const traceFile = traceFileArg !== "" ? (isAbsolute(traceFileArg) ? traceFileArg : resolve(projectDir, traceFileArg)) : join(projectDir, ".dsh-esp32-apptrace", "apptrace.log");
    const filePathProblem = espAppTracePathProblem(traceFile);
    if (filePathProblem !== null) {
        return result(filePathProblem, { ok: false, error: "非法 traceFile", action });
    }
    const host = args.oocdHost === undefined ? "127.0.0.1" : typeof args.oocdHost === "string" ? args.oocdHost.trim() : "";
    if (host === "" || !/^[A-Za-z0-9_.\-]+$/u.test(host))
        return result("oocdHost 非法：" + JSON.stringify(args.oocdHost), { ok: false, error: "非法 oocdHost", action });
    const port = args.oocdPort === undefined ? 4444 : args.oocdPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535)
        return result("oocdPort 必须是 1–65535 的整数（OpenOCD telnet 默认 4444）。", { ok: false, error: "非法 oocdPort", action });
    if (args.sizeBytes !== undefined && args.sizeBytes !== -1 && (!Number.isInteger(args.sizeBytes) || args.sizeBytes < 1 || args.sizeBytes > 64 * 1024 * 1024)) {
        return result("sizeBytes 必须是 1–67108864 的整数，或 -1 表示不限（到 waitMs 后 stop）。", { ok: false, error: "非法 sizeBytes", action });
    }
    const waitMs = clampNumber(args.waitMs, 1000, 60_000, 8000);
    const configNotes = espAppTraceConfigNotes(projectDir);
    const outcome = await runOpenOcdAppTrace({
        host, port, filePath: traceFile, waitMs, signal: exec.signal,
        sizeBytes: args.sizeBytes === undefined ? 4096 : args.sizeBytes,
    });
    const notes = [...configNotes, ...outcome.notes, "apptrace 数据是原始二进制跟踪流：本工具只确认 OpenOCD 把字节写进了文件，未解码协议（需要官方 espytrace/sysview 工具配合 ELF）。"];
    const head = outcome.ok
        ? "OpenOCD apptrace 采集完成：" + String(outcome.bytes) + " 字节已写入 " + outcome.filePath + "（依赖 OpenOCD telnet " + host + ":" + String(port) + "；原始二进制跟踪流，未解码）。"
        : "apptrace 未成功：" + String(outcome.error ?? "未知原因");
    const message = [head, "命令：" + outcome.command, "连接：" + (outcome.connected ? "已连接" : "未连接") + " · start 被接受：" + (outcome.startAccepted ? "是" : "否") + " · 已发 stop：" + (outcome.stopIssued ? "是" : "否") + " · 字节：" + String(outcome.bytes), ...notes.map((note) => "提示：" + note), ...(outcome.transcript !== "" ? ["OpenOCD 输出（尾部）：", outcome.transcript.split("\n").slice(-10).join("\n")] : [])].join("\n");
    return result(message, {
        ok: outcome.ok, error: outcome.error ?? "", action, mode: "apptrace-openocd-telnet",
        dependency: "OpenOCD telnet esp apptrace 命令 + 固件 CONFIG_APPTRACE_ENABLE / CONFIG_APPTRACE_DEST_JTAG",
        oocdHost: host, oocdPort: port, command: outcome.command, traceFile: outcome.filePath, connected: outcome.connected,
        startAccepted: outcome.startAccepted, stopIssued: outcome.stopIssued, bytes: outcome.bytes, timedOut: outcome.timedOut,
        statusText: outcome.statusText, transcript: outcome.transcript, configNotes, notes, durationMs: outcome.durationMs,
    });
}
function esp32TraceTool(ctx) {
    return {
        name: "esp32_trace",
        description: "ESP32 实时观测。action=start：用显式串口（如 COM6）打开持续观测会话（persist=false，turn/end 会释放；也可 stop），可选 seconds 采集窗口、reset 用 RTS 复位一次，返回 sessionId、cursor 与分类后的日志记录；action=poll：按 cursor 增量读取新增行，可按 levels（panic/stack/error/warn/info/debug/boot/other）与 pattern 正则过滤，可选 seconds 等待窗口；action=stop 关闭本工具打开的会话；action=status 查看会话与累计统计。不会抢占已有串口会话。action=apptrace：通过已有的 OpenOCD telnet（默认 127.0.0.1:4444）发送官方 esp apptrace start/status/stop，把原始跟踪流写入 traceFile；依赖 OpenOCD 与固件启用 CONFIG_APPTRACE_ENABLE/CONFIG_APPTRACE_DEST_JTAG，连不上或 0 字节明确失败，不伪造成功。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                action: { type: "string", enum: ["start", "poll", "stop", "status", "apptrace"], description: "start=打开串口观测会话并等待初始窗口；poll=增量读取；stop=关闭会话；status=查询；apptrace=OpenOCD telnet 应用级跟踪。" },
                port: { type: "string", description: "ESP32 串口，例如 COM6；start 必填，不会自动选口。" },
                baudRate: { type: "integer", description: "串口波特率 50–4000000，默认 115200。" },
                seconds: { type: "number", description: "start：打开（及可选复位）后等待采集的秒数 0–30，默认 1.5；poll：读取前等待 0–30 秒，默认 0。" },
                reset: { type: "boolean", description: "start 时用 RTS 拉高 120 ms 再放开复位一次，默认 false（不主动复位）。" },
                cursor: { type: "string", description: "poll 的增量游标：上次返回的 cursor 原值；省略则返回当前读取窗口的全部行。" },
                sessionId: { type: "string", description: "stop/status 可指定会话 id；省略时用当前 esp32_trace 会话。" },
                levels: { type: "array", items: { type: "string", enum: ["panic", "stack", "error", "warn", "info", "debug", "boot", "other"] }, description: "只返回这些分类的行（省略=全部）；游标与累计统计仍按全部新增行推进。" },
                pattern: { type: "string", description: "返回行的正则过滤（不区分大小写）；非法正则在打开/读取串口前拒绝。" },
                maxLines: { type: "integer", description: "单次返回的记录条数上限 1–2000，默认 500（取最近的）。" },
                traceFile: { type: "string", description: "apptrace 输出文件路径；可含空格（命令会自动用 Tcl 花括号引用），不能含花括号或控制字符；默认 <projectDir>/.dsh-esp32-apptrace/apptrace.log。同名旧文件会先清除。" },
                oocdHost: { type: "string", description: "OpenOCD telnet 主机，默认 127.0.0.1。" },
                oocdPort: { type: "integer", description: "OpenOCD telnet 端口，默认 4444。" },
                waitMs: { type: "number", description: "apptrace 最长等待采集毫秒数 1000–60000，默认 8000。" },
                sizeBytes: { type: "integer", description: "apptrace 采集字节数上限，默认 4096；-1 表示不限（到 waitMs 后 stop）。" },
            },
            required: ["action"],
        },
        output: genericOutput,
        timeoutMs: 180_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const action = typeof args.action === "string" ? args.action.trim() : "";
            if (action === "start")
                return traceStart(ctx, args, exec);
            if (action === "poll")
                return tracePoll(ctx, args, exec);
            if (action === "stop")
                return traceStop(ctx, args, exec);
            if (action === "status")
                return traceStatus(args);
            if (action === "apptrace") {
                const projectDir = await projectDirFor(ctx, undefined, exec);
                return traceAppTrace(args, projectDir, exec);
            }
            return result("esp32_trace 需要 action：start / poll / stop / status / apptrace（收到 " + JSON.stringify(args.action) + "）。", { ok: false, error: "缺少或非法 action", action: args.action ?? null });
        },
    };
}
function parseGdbRemote(value) {
    const match = /^(?:\[([^\]]+)\]|([^:\s]+)):(\d+)$/u.exec(value.trim());
    if (match === null)
        return null;
    const host = match[1] ?? match[2] ?? "";
    const port = Number.parseInt(match[3] ?? "", 10);
    if (host === "" || !Number.isInteger(port) || port < 1 || port > 65535)
        return null;
    return { host, port };
}
function stringList(value, label) {
    if (value === undefined)
        return { ok: true, items: [] };
    if (!Array.isArray(value))
        return { ok: false, error: label + " 必须是字符串数组" };
    const items = [];
    for (const item of value) {
        if (typeof item !== "string")
            return { ok: false, error: label + " 只能包含字符串，收到：" + JSON.stringify(item) };
        const trimmed = item.trim();
        if (trimmed !== "")
            items.push(trimmed);
    }
    return { ok: true, items };
}
function formatDebugSampleMessage(sample, host, port, gdbPath, elf, index, total) {
    const lines = [];
    const tag = total > 1 ? "（采样 " + String(index + 1) + "/" + String(total) + "）" : "";
    lines.push("ESP32 GDB 观测" + tag + " @ " + host + ":" + String(port) + " · gdb " + gdbPath + " · ELF：" + (elf ?? "未加载") + " · " + String(sample.durationMs) + " ms");
    if (!sample.ok) {
        lines.push("采样失败：" + String(sample.error ?? "未知原因"));
        for (const note of sample.notes)
            lines.push("提示：" + note);
        return lines.join("\n");
    }
    lines.push("目标状态：attached=" + String(sample.attached) + " · monitor halt=" + (sample.halted === null ? "未执行" : sample.halted ? "已停住" : "未被接受") + " · monitor resume=" + (sample.resumed === null ? "未执行" : sample.resumed ? "已恢复运行" : "未确认") + " · detach=" + String(sample.detached) + " · ELF 符号=" + String(sample.elfLoaded));
    for (const value of sample.values)
        lines.push("  " + value.name + " = " + (value.ok ? String(value.value) : "错误：" + String(value.error)));
    for (const value of sample.registerValues)
        lines.push("  $" + value.name + " = " + (value.ok ? String(value.value) : "错误：" + String(value.error)));
    for (const note of sample.notes)
        lines.push("提示：" + note);
    return lines.join("\n");
}
function esp32DebugWatchTool(ctx) {
    return {
        name: "esp32_debug_watch",
        description: "对 ESP32 做短生命周期的 GDB/MI 变量与寄存器观测：必须在 port（或 gdbRemote host:port）显式给出已有 GDB server 端口（例如 esp32_debug_session / OpenOCD 的 gdb port）；本工具不启动 OpenOCD 或调试会话，也不接管别人持有的连接。每次调用用独立的 gdb --interpreter=mi2 连接，monitor halt 后求值 expressions（GDB 表达式，如 g_counter、*(unsigned int*)0x3ffb0000）和 registers（如 pc、a0、ps、excvaddr；RISC-V 如 mepc、mcause、mtval、ra、sp），默认 monitor resume 后 detach，退出 gdb。gdbPath 省略时从已安装 ESP-IDF 工具链按 target/架构选择官方 *-gdb.exe；elfPath 省略时可用 projectDir/build 下唯一 ELF。可 samples/intervalMs 重复采样（每次重新连接）。逐项返回 value 或 error，连接失败/缺端口/缺 gdb 原样报错。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                expressions: { type: "array", items: { type: "string" }, description: "GDB 表达式列表，例如 g_counter、*(unsigned int*)0x3ffb0000；需要 ELF 符号或绝对地址，单条最多 512 字符、不允许换行。" },
                registers: { type: "array", items: { type: "string" }, description: "寄存器名列表（可带或不带 $ 前缀），例如 pc、a0、a1、ps、excvaddr（Xtensa）；mepc、mcause、mtval、mstatus、ra、sp（RISC-V）。" },
                port: { type: "integer", description: "GDB server 端口 1–65535（如 3333）；必须给 port 或 gdbRemote。" },
                host: { type: "string", description: "GDB server 主机，默认 127.0.0.1；gdbRemote 给出时被覆盖。" },
                gdbRemote: { type: "string", description: "host:port 形式（如 127.0.0.1:3333 或 [::1]:3333）；等价于 host+port。" },
                gdbPath: { type: "string", description: "官方 gdb 可执行文件路径（如 xtensa-esp32-elf-gdb.exe）；省略时从 ESP-IDF 环境选择。" },
                elfPath: { type: "string", description: "ELF 符号文件路径；省略时可用 projectDir/build 下唯一 .elf；都没有则不加载 ELF（只能读寄存器/绝对地址）。" },
                projectDir: { type: "string", description: "ESP-IDF 工程目录；用于定位 ELF 与默认 gdb；省略时用会话工作目录。" },
                idfPath: { type: "string", description: "可选 ESP-IDF 根目录；省略时自动发现。" },
                resumeAfter: { type: "boolean", description: "采样后是否发送 monitor resume 让目标继续运行，默认 true；false 时是否恢复取决于 GDB server。" },
                samples: { type: "integer", description: "采样次数 1–30，默认 1；每次采样使用独立的短 GDB 连接。" },
                intervalMs: { type: "integer", description: "多次采样之间的间隔毫秒数 50–10000，默认 500。" },
                timeoutMs: { type: "integer", description: "单条 GDB 命令超时毫秒数 1000–60000，默认 15000。" },
            },
            required: [],
        },
        output: genericOutput,
        timeoutMs: 300_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            const action = "sample";
            const expressionsResult = stringList(args.expressions, "expressions");
            if (!expressionsResult.ok)
                return result("esp32_debug_watch 参数无效：" + expressionsResult.error, { ok: false, error: expressionsResult.error, action });
            const registersResult = stringList(args.registers, "registers");
            if (!registersResult.ok)
                return result("esp32_debug_watch 参数无效：" + registersResult.error, { ok: false, error: registersResult.error, action });
            const expressions = expressionsResult.items;
            const registers = registersResult.items;
            if (expressions.length === 0 && registers.length === 0) {
                return result("esp32_debug_watch 需要至少一个 expressions 或 registers 条目。", { ok: false, error: "缺少 expressions/registers", action });
            }
            if (args.port === undefined && (typeof args.gdbRemote !== "string" || args.gdbRemote.trim() === "")) {
                return result("esp32_debug_watch 需要显式 GDB server 端口：传 port（如 3333）或 gdbRemote（如 127.0.0.1:3333）。本工具不会猜端口，也不会自动启动 OpenOCD/GDB server。", { ok: false, error: "缺少 GDB server 端口（需要 port 或 gdbRemote host:port）", action });
            }
            let host = typeof args.host === "string" && args.host.trim() !== "" ? args.host.trim() : "127.0.0.1";
            let port;
            if (typeof args.gdbRemote === "string" && args.gdbRemote.trim() !== "") {
                const remote = parseGdbRemote(args.gdbRemote);
                if (remote === null)
                    return result("gdbRemote 格式非法：" + JSON.stringify(args.gdbRemote) + "（应为 host:port，例如 127.0.0.1:3333 或 [::1]:3333）。", { ok: false, error: "非法 gdbRemote", action });
                host = remote.host;
                port = remote.port;
            }
            else {
                if (typeof args.port !== "number" || !Number.isInteger(args.port) || args.port < 1 || args.port > 65535) {
                    return result("port 必须是 1–65535 的整数（收到 " + JSON.stringify(args.port) + "）。", { ok: false, error: "非法 port", action });
                }
                port = args.port;
            }
            if (!/^[A-Za-z0-9_.\-:\[\]]+$/u.test(host))
                return result("host 非法：" + JSON.stringify(args.host), { ok: false, error: "非法 host", action });
            const samples = clampNumber(args.samples, 1, 30, 1);
            if (!Number.isInteger(samples))
                return result("samples 必须是 1–30 的整数。", { ok: false, error: "非法 samples", action });
            const intervalMs = clampNumber(args.intervalMs, 50, 10_000, 500);
            const timeoutMs = clampNumber(args.timeoutMs, 1000, 60_000, 15_000);
            const projectDir = await projectDirFor(ctx, typeof args.projectDir === "string" ? args.projectDir : undefined, exec);
            const info = inspectEsp32Project(projectDir);
            let elfPath = null;
            const notes = [];
            const elfArg = typeof args.elfPath === "string" ? args.elfPath.trim() : "";
            if (elfArg !== "") {
                const candidate = isAbsolute(elfArg) ? elfArg : resolve(projectDir, elfArg);
                if (existsSync(candidate) && statSync(candidate).isFile())
                    elfPath = candidate;
                else
                    notes.push("elfPath 不存在：" + candidate + "；未加载 ELF，只能读寄存器或绝对内存地址表达式。");
            }
            else {
                const picked = pickProjectElf(info);
                if (picked.elf !== null)
                    elfPath = picked.elf;
                else if (picked.error !== null)
                    notes.push(picked.error + "；未加载 ELF。");
            }
            let gdbPath;
            const gdbArg = typeof args.gdbPath === "string" ? args.gdbPath.trim() : "";
            if (gdbArg !== "") {
                const resolvedGdb = resolveExplicitToolPath(gdbArg, projectDir);
                if (resolvedGdb.path === null)
                    return result("gdbPath " + String(resolvedGdb.error), { ok: false, error: "gdbPath 不存在", action, gdbPath: gdbArg });
                gdbPath = resolvedGdb.path;
            }
            else {
                const envRes = await resolveEspIdfToolEnv(ctx.subprocess, { idfPath: typeof args.idfPath === "string" ? args.idfPath : undefined, signal: exec.signal, timeoutMs: 60_000 });
                if (!envRes.ok) {
                    return result("未找到 ESP-IDF 工具链，无法确定默认 gdb： " + envRes.error + "。请显式传 gdbPath（例如官方工具链的 xtensa-esp32-elf-gdb.exe），或先运行 esp32_doctor 检查环境。", { ok: false, error: "未找到 gdb：" + envRes.error, action, host, port });
                }
                const arch = info.architecture ?? (elfPath !== null ? detectElfArchitecture(elfPath) : "unknown");
                const found = findEspGdb(envRes.env, arch === "unknown" ? null : arch, info.target);
                if (found === null) {
                    return result("已加载 ESP-IDF 环境（" + envRes.root + "），但 PATH 中没有适配该 target/架构的官方 gdb；请显式传 gdbPath（例如 xtensa-esp32-elf-gdb.exe）。", { ok: false, error: "PATH 中未找到官方 ESP32 gdb", action, host, port, arch, target: info.target });
                }
                gdbPath = found;
            }
            const results = [];
            let completed = 0;
            for (let index = 0; index < samples; index += 1) {
                if (exec.signal.aborted)
                    break;
                const sample = await sampleEspDebugValues({
                    gdbPath, host, port, elfPath, expressions, registers, resumeAfter: args.resumeAfter !== false,
                    timeoutMs, cwd: projectDir, signal: exec.signal,
                });
                results.push(sample);
                completed += 1;
                if (!sample.ok)
                    break;
                if (index < samples - 1)
                    await sleepMs(intervalMs);
            }
            const first = results[0];
            const ok = first !== undefined && first.ok && results.length === samples;
            const error = first === undefined ? (exec.signal.aborted ? "已取消" : "未完成任何采样") : !first.ok ? String(first.error ?? "采样失败") : results.length < samples ? "采样未全部完成" : "";
            const lines = [];
            results.forEach((sample, index) => lines.push(formatDebugSampleMessage(sample, host, port, gdbPath, elfPath, index, samples)));
            for (const note of notes)
                lines.push("提示：" + note);
            const report = {
                ok, error, action, kind: "dsh-firmware.esp32.debug-watch", gdbPath, host, port, elf: elfPath, elfDiscovered: elfPath !== null,
                expressions, registers, requestedSamples: samples, completedSamples: completed, samples: results, notes,
                values: first?.values ?? [], registerValues: first?.registerValues ?? [],
            };
            return result(lines.join("\n"), report);
        },
    };
}
/** 供 index.ts / esp32 集成方注册的 ESP32 观测工具集合（未在模块内自行注册）。 */
export function esp32ObservabilityToolDefinitions(ctx) {
    return [esp32CrashDecodeTool(ctx), esp32TraceTool(ctx), esp32DebugWatchTool(ctx)];
}
