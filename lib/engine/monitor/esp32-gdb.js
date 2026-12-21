/**
 * ESP32 Monitor 的 OpenOCD + GDB MI 内存后端。
 *
 * ESP32 没有 STM32 OpenOCD Tcl 的 mdb 快读路径。这里使用独立的
 * Esp32DebugEngine 会话：每次采样先 interrupt，批量读取 GDB/MI 内存，
 * 再恢复目标运行。它属于 snapshot 模式，不能宣称非侵入读取。
 *
 * 调试台、Agent 调试工具与 Monitor 共用同一块探针；启动前检查
 * esp32DebugEngine 是否已有会话，避免两个引擎同时占用 J-Link。
 */
import { ESP32_DEBUG_MAX_COMMANDS, ESP32_DEBUG_MAX_TTL_MS, Esp32DebugEngine, esp32DebugEngine, resolveEsp32DebugLaunch, } from "../esp32/debug.js";
import { buildMdbBatches, MONITOR_OWNER } from "./openocd.js";
export const ESP32_MONITOR_BACKEND_ID = "esp32-gdb";
export const ESP32_MONITOR_LABEL = "ESP32 OpenOCD GDB";
/** Monitor 独占的 ESP32 引擎；不借用调试台/Agent 调试会话。 */
export const esp32MonitorEngine = new Esp32DebugEngine();
/** 调试台/调试工具启动前用它判断画布是否正占用 ESP32 探针。 */
export function isEsp32MonitorActive() {
    return esp32MonitorEngine.status().active;
}
export function esp32MonitorConflictMessage() {
    return "ESP32 Monitor 正在占用探针：先到画布停止采样，再开始调试。";
}
function errorText(error) {
    return error instanceof Error ? error.message : String(error);
}
function validateAddressSize(address, size) {
    if (!Number.isInteger(address) || address < 0 || address > 0xffffffff) {
        throw new Error("无效的 ESP32 内存地址：" + String(address));
    }
    if (!Number.isInteger(size) || size <= 0 || size > 1024 * 1024) {
        throw new Error("无效的 ESP32 内存读取长度：" + String(size));
    }
}
export function esp32MemoryReadCommand(address, size) {
    validateAddressSize(address, size);
    return "-data-read-memory-bytes 0x" + address.toString(16) + " " + String(size);
}
/**
 * 解析 GDB/MI `-data-read-memory-bytes` 的 `memory` 结果。
 * 返回的 Buffer 以 offset=0 为起点；分块结果的空洞保持 0 字节。
 */
export function parseGdbMiMemoryData(data) {
    if (data === null || typeof data !== "object")
        return null;
    const memory = data["memory"];
    if (!Array.isArray(memory) || memory.length === 0)
        return null;
    const chunks = [];
    let total = 0;
    for (const entry of memory) {
        if (entry === null || typeof entry !== "object")
            return null;
        const record = entry;
        const contents = typeof record["contents"] === "string" ? record["contents"].replace(/\s+/gu, "") : "";
        if (!/^(?:[0-9a-fA-F]{2})+$/u.test(contents))
            return null;
        const rawOffset = record["offset"];
        const offset = rawOffset === undefined ? 0 : Number(rawOffset);
        if (!Number.isInteger(offset) || offset < 0)
            return null;
        const bytes = Buffer.from(contents, "hex");
        chunks.push({ offset, bytes });
        total = Math.max(total, offset + bytes.length);
    }
    if (total <= 0)
        return null;
    const output = Buffer.alloc(total);
    for (const chunk of chunks)
        output.set(chunk.bytes, chunk.offset);
    return output;
}
function failureMessage(report, fallback) {
    return report.errors.find((item) => item.trim() !== "") ?? (report.message.trim() !== "" ? report.message : fallback);
}
function sessionIsAlive(engine, sessionId) {
    const status = engine.status();
    return status.active && status.sessionId === sessionId;
}
/** 读取完成或写入完成后，把由 Monitor 自己 pause 的目标恢复运行。 */
async function resumeIfStopped(engine, sessionId, timeoutMs) {
    if (!sessionIsAlive(engine, sessionId))
        return;
    if (engine.status().state === "running")
        return;
    const resumed = await engine.eval({
        sessionId,
        commands: ["continue"],
        mode: "cli",
        timeoutMs,
        stopWaitMs: 0,
    });
    if (!resumed.ok || resumed.state !== "running") {
        throw new Error("恢复 ESP32 目标运行失败：" + failureMessage(resumed, "未能继续运行"));
    }
}
function createEngineConnection(engine, sessionId, target, timeoutMs) {
    let closed = false;
    const ensureOpen = () => {
        if (closed)
            throw new Error("ESP32 Monitor 连接已关闭");
        if (!sessionIsAlive(engine, sessionId))
            throw new Error("ESP32 Monitor 调试会话已结束或已被释放");
    };
    const readRegions = async (regions, signal) => {
        ensureOpen();
        const result = new Map();
        if (regions.length === 0)
            return result;
        const batches = buildMdbBatches(regions);
        let failure = null;
        try {
            for (let offset = 0; offset < batches.length; offset += ESP32_DEBUG_MAX_COMMANDS) {
                ensureOpen();
                if (signal?.aborted === true)
                    throw new Error("ESP32 Monitor 内存读取已取消");
                const chunk = batches.slice(offset, offset + ESP32_DEBUG_MAX_COMMANDS);
                const commands = chunk.map((batch) => esp32MemoryReadCommand(batch.address, batch.size));
                const report = await engine.eval({
                    sessionId,
                    commands,
                    mode: "mi",
                    timeoutMs,
                    stopWaitMs: 0,
                }, signal);
                if (!report.ok)
                    throw new Error(failureMessage(report, "GDB 内存读取失败"));
                for (let index = 0; index < chunk.length; index += 1) {
                    const batch = chunk[index];
                    if (batch === undefined)
                        continue;
                    const entry = report.results[index];
                    if (entry === undefined || entry.className === "error") {
                        throw new Error("GDB 内存读取失败 @0x" + batch.address.toString(16) + "：" + (entry?.data["msg"] ? String(entry.data["msg"]) : "无结果"));
                    }
                    const parsed = parseGdbMiMemoryData(entry.data);
                    if (parsed === null) {
                        throw new Error("GDB 内存读取结果不完整 @0x" + batch.address.toString(16) + "（期望 " + String(batch.size) + " 字节）");
                    }
                    for (const region of batch.regions) {
                        if (region.offset + region.size > parsed.length) {
                            const names = batch.regions.map((item) => item.name).join("、");
                            throw new Error("GDB 内存读取结果不完整：" + names + "（期望 " + String(batch.size) + " 字节，实际 " + String(parsed.length) + " 字节）");
                        }
                        result.set(region.name, Buffer.from(parsed.subarray(region.offset, region.offset + region.size)));
                    }
                }
            }
        }
        catch (error) {
            failure = error;
        }
        try {
            await resumeIfStopped(engine, sessionId, timeoutMs);
        }
        catch (error) {
            if (failure === null)
                failure = error;
        }
        if (failure !== null)
            throw failure instanceof Error ? failure : new Error(String(failure));
        ensureOpen();
        return result;
    };
    const writeMemory = async (address, data, signal) => {
        ensureOpen();
        if (!Buffer.isBuffer(data))
            throw new Error("ESP32 Monitor 写入数据必须是 Buffer");
        if (data.length === 0)
            return;
        if (data.length > 64)
            throw new Error("ESP32 Monitor 单次写入不能超过 64 字节");
        if (address < 0 || !Number.isInteger(address) || address > 0xffffffff)
            throw new Error("无效的 ESP32 内存写入地址：" + String(address));
        const command = "-data-write-memory-bytes 0x" + address.toString(16) + ' "' + data.toString("hex") + '"';
        let failure = null;
        try {
            const report = await engine.eval({
                sessionId,
                commands: [command],
                mode: "mi",
                timeoutMs,
                stopWaitMs: 0,
            }, signal);
            if (!report.ok)
                throw new Error(failureMessage(report, "GDB 内存写入失败"));
            const entry = report.results[0];
            if (entry === undefined || entry.className === "error") {
                throw new Error("GDB 内存写入失败：" + (entry?.data["msg"] ? String(entry.data["msg"]) : "无结果"));
            }
        }
        catch (error) {
            failure = error;
        }
        try {
            await resumeIfStopped(engine, sessionId, timeoutMs);
        }
        catch (error) {
            if (failure === null)
                failure = error;
        }
        if (failure !== null)
            throw failure instanceof Error ? failure : new Error(String(failure));
        ensureOpen();
    };
    return {
        backend: ESP32_MONITOR_BACKEND_ID,
        target,
        async readMemory(address, size, signal) {
            const map = await readRegions([{ name: "memory", address, size }], signal);
            return map.get("memory") ?? Buffer.alloc(0);
        },
        readRegions,
        readSnapshotRegions: readRegions,
        writeMemory,
        isAlive() {
            return !closed && sessionIsAlive(engine, sessionId);
        },
        async close() {
            if (closed)
                return;
            closed = true;
            if (sessionIsAlive(engine, sessionId))
                await engine.stop("Monitor 停止");
        },
    };
}
export function createEsp32GdbMonitorBackend(deps = {}) {
    const engine = deps.engine ?? esp32MonitorEngine;
    const consoleEngine = deps.consoleEngine ?? esp32DebugEngine;
    const resolveLaunch = deps.resolveLaunch ?? resolveEsp32DebugLaunch;
    const evalTimeoutMs = deps.evalTimeoutMs ?? 15_000;
    return {
        id: ESP32_MONITOR_BACKEND_ID,
        label: ESP32_MONITOR_LABEL,
        async open(context) {
            const consoleStatus = consoleEngine.status();
            if (consoleStatus.active) {
                throw new Error("ESP32 调试会话正在占用探针：先关闭调试台或 esp32_debug_session，再开始 Monitor");
            }
            const request = {
                projectDir: context.projectDir,
                ...(context.symbolProvider === "json-symbols" || context.elfPath === "" ? {} : { elfPath: context.elfPath }),
                ...(context.configFile === undefined || context.configFile === "" ? {} : { openocdConfig: context.configFile }),
                ...(context.adapterSpeed === undefined || context.adapterSpeed <= 0
                    ? {}
                    : { openocdArgs: ["-c", "adapter speed " + String(Math.round(context.adapterSpeed))] }),
            };
            let launch;
            try {
                launch = await resolveLaunch(context.subprocess, request, context.signal);
            }
            catch (error) {
                throw new Error("ESP32 调试环境解析失败：" + errorText(error));
            }
            if (!launch.ok)
                throw new Error("ESP32 调试环境不可用：" + launch.error);
            let started;
            try {
                started = await engine.start(launch.value, {
                    owner: MONITOR_OWNER,
                    idleTtlMs: ESP32_DEBUG_MAX_TTL_MS,
                    hardTtlMs: ESP32_DEBUG_MAX_TTL_MS,
                    ...(context.signal === undefined ? {} : { signal: context.signal }),
                });
            }
            catch (error) {
                throw new Error("启动 ESP32 Monitor 会话失败：" + errorText(error));
            }
            if (!started.ok)
                throw new Error(started.errors.find((item) => item.trim() !== "") ?? started.message);
            const sessionId = started.sessionId;
            try {
                await resumeIfStopped(engine, sessionId, evalTimeoutMs);
            }
            catch (error) {
                await engine.stop("ESP32 Monitor 启动后未能恢复目标").catch(() => undefined);
                throw new Error("ESP32 Monitor 启动后未能恢复目标：" + errorText(error));
            }
            return createEngineConnection(engine, sessionId, started.target, evalTimeoutMs);
        },
    };
}
export const esp32GdbBackend = createEsp32GdbMonitorBackend();
