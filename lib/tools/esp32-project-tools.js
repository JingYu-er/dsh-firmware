/**
 * ESP32 无图形工程生命周期工具：sdkconfig 事务、官方 idf.py 工程操作、
 * 分区表规划/校验/CSV 写入、OTA 发布包生成与校验。
 *
 * 导出 `esp32ProjectToolDefinitions(ctx)` 供主入口注册；不直接依赖其它工具文件，
 * 复用 engine/esp32 的 environment / project / config-tx / partition / ota。
 */
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { runCapture } from "../engine/subprocess-runner.js";
import { esp32CacheRoot, exportEspIdfEnvironment, findEspIdf, idfPython, isFound, mergedEnvironment, runIdfPy, } from "../engine/esp32/environment.js";
import { inspectEsp32Project, outputTail } from "../engine/esp32/project.js";
import { applyConfigChanges, configEntryView, createBackup, diffConfigValues, isConfigTarget, listBackups, planConfigTransaction, readConfigState, restoreConfigBackup, summarizeBackup, validateConfigKey, validateConfigText, } from "../engine/esp32/config-tx.js";
import { detectProjectPartitionContext, formatFlashSize, inspectProjectPartitionTable, parseFlashSize, planPartitions, writePartitionTable, } from "../engine/esp32/partition.js";
import { buildEspsecureVerifyArgs, classifySignatureOutput, findEspsecurePy, packOta, resolveAppImage, verifyOta, } from "../engine/esp32/ota.js";
/* -------------------------------------------------------------------------- */
/* 通用                                                                        */
/* -------------------------------------------------------------------------- */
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
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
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
        catch { /* 宿主工作目录不可用时退回进程 cwd，报告里保留实际路径 */ }
    }
    return process.cwd();
}
async function resolveIdfWithEnvironment(ctx, idfPath, exec, timeoutMs = 60_000) {
    const found = findEspIdf(idfPath);
    if (!isFound(found))
        return { ok: false, error: found.error };
    const environment = await exportEspIdfEnvironment(ctx.subprocess, found, { signal: exec.signal, timeoutMs });
    if (!environment.ok)
        return { ok: false, error: environment.error };
    return { ok: true, location: found, env: environment.env };
}
const VALUE_KIND_ENUM = ["auto", "string", "int", "hex", "bool", "raw"];
const STRING_OR_NUMBER_OR_BOOLEAN = {
    oneOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }],
};
/* -------------------------------------------------------------------------- */
/* 1. esp32_config                                                             */
/* -------------------------------------------------------------------------- */
function esp32ConfigTool(ctx) {
    return {
        name: "esp32_config",
        description: "ESP32 无图形 sdkconfig 事务（不涉及图形外设/时钟配置）：get 读取，set/unset 修改 sdkconfig 或 sdkconfig.defaults（保留注释/未知行；默认只预览，显式 apply:true 且目标存在时必须带 expectedHash 才写盘；写前自动备份），diff 比较候选变更或 sdkconfig/defaults，backup/list/restore 管理 ESP32 专属缓存里的文本备份（restore 校验归属与哈希），validate 可选调用官方 idf.py reconfigure（offline:true 可只离线校验）。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                action: { type: "string", enum: ["get", "set", "unset", "diff", "backup", "list", "restore", "validate"], description: "要执行的操作。" },
                projectDir: { type: "string", description: "ESP-IDF 工程目录；省略时取会话工作目录。" },
                file: { type: "string", enum: ["sdkconfig", "sdkconfig.defaults"], description: "目标配置文件，默认 sdkconfig。" },
                key: { type: "string", description: "get：按单个 CONFIG_ 键过滤；set/unset：配合 value 设置或取消单个键。" },
                prefix: { type: "string", description: "get：按键前缀过滤，例如 CONFIG_ESPTOOLPY_。" },
                entries: {
                    type: "array",
                    description: "set/diff：要设置的键值列表；与单个 key+value 二选一。",
                    items: {
                        type: "object",
                        additionalProperties: false,
                        properties: {
                            key: { type: "string", description: "完整键名（CONFIG_ 开头）。" },
                            value: STRING_OR_NUMBER_OR_BOOLEAN,
                            valueKind: { type: "string", enum: VALUE_KIND_ENUM, description: "值解释方式，默认 auto。" },
                        },
                        required: ["key", "value"],
                    },
                },
                value: { ...STRING_OR_NUMBER_OR_BOOLEAN, description: "set：单个键的值。auto 下 y/n/m、整数、0x 十六进制按裸值，其余按字符串加引号；string 强制加引号并转义；bool 可用 true/false/y/n/1/0。" },
                valueKind: { type: "string", enum: VALUE_KIND_ENUM, description: "set：单个键的值解释方式，默认 auto。" },
                keys: { type: "array", items: { type: "string" }, description: "unset/diff：要取消的 CONFIG_ 键列表；sdkconfig 写成 \"# CONFIG_X is not set\"，sdkconfig.defaults 移除覆盖行。" },
                apply: { type: "boolean", description: "set/unset/restore：默认 false（只预览，不写盘）；true 才真正写入。目标文件已存在时必须同时提供 expectedHash（当前内容 SHA-256）；文件不存在可省略或传 \"absent\"。" },
                expectedHash: { type: "string", description: "并发保护：目标文件当前内容的 SHA-256（由 get/diff/预览返回）。" },
                backupId: { type: "string", description: "restore：要恢复的备份 ID（来自 backup 或自动备份）。" },
                label: { type: "string", description: "备份标签（backup / 写入前自动备份用，可选）。" },
                offline: { type: "boolean", description: "validate：true 时只做离线语法检查，不调用 idf.py reconfigure。" },
                idfPath: { type: "string", description: "validate：可选 ESP-IDF 根目录。" },
                timeoutMs: { type: "number", description: "validate：idf.py reconfigure 超时毫秒，默认 120000。" },
            },
            required: ["action"],
        },
        output: genericOutput,
        timeoutMs: 300_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            try {
                const projectDir = await projectDirFor(ctx, args.projectDir, exec);
                const target = args.file === undefined ? "sdkconfig" : isConfigTarget(args.file) ? args.file : null;
                if (target === null)
                    return result("file 只能是 sdkconfig 或 sdkconfig.defaults：" + String(args.file), { ok: false, error: "非法 file 参数" });
                const action = typeof args.action === "string" ? args.action : "";
                const cacheRoot = esp32CacheRoot();
                if (action === "get") {
                    const state = readConfigState(projectDir, target);
                    const all = [...state.parsed.entries.values()].sort((a, b) => a.lineNumber - b.lineNumber).map(configEntryView);
                    let entries = all;
                    if (args.key !== undefined) {
                        const check = validateConfigKey(args.key);
                        if (!check.ok)
                            return result("get 的 key 非法：" + check.error, { ok: false, error: check.error, projectDir, file: target });
                        entries = all.filter((entry) => entry.key === check.key);
                    }
                    if (args.prefix !== undefined && args.prefix.trim() !== "") {
                        const prefix = args.prefix.trim();
                        if (!prefix.startsWith("CONFIG_"))
                            return result("prefix 必须以 CONFIG_ 开头：" + prefix, { ok: false, error: "非法 prefix", projectDir, file: target });
                        entries = entries.filter((entry) => entry.key.startsWith(prefix));
                    }
                    const lines = [
                        state.exists ? target + "：" + String(all.length) + " 项配置（匹配 " + String(entries.length) + " 项）" : target + "：尚不存在（" + state.path + "）",
                        "SHA-256：" + (state.sha256 ?? "（文件不存在）") + " · " + state.bytes + " B",
                    ];
                    for (const entry of entries.slice(0, 40))
                        lines.push("  " + entry.key + " = " + JSON.stringify(entry.value) + (entry.kind === "unset" ? "  [not set]" : ""));
                    if (entries.length > 40)
                        lines.push("  … 其余 " + String(entries.length - 40) + " 项见 report.entries");
                    for (const warning of state.parsed.warnings)
                        lines.push("提示：" + warning);
                    return result(lines.join("\n"), {
                        ok: state.parsed.errors.length === 0, error: state.parsed.errors[0] ?? "", projectDir, file: target, path: state.path,
                        exists: state.exists, sha256: state.sha256 ?? "", bytes: state.bytes, entryCount: all.length, count: entries.length,
                        entries, duplicates: [...state.parsed.duplicates], unknownLines: [...state.parsed.unknownLines],
                        warnings: [...state.parsed.warnings], errors: [...state.parsed.errors],
                    });
                }
                if (action === "set" || action === "unset") {
                    const edits = [];
                    const unsetKeys = [];
                    if (action === "set") {
                        if (Array.isArray(args.entries) && args.entries.length > 0) {
                            for (const item of args.entries) {
                                if (item === null || typeof item !== "object")
                                    return result("entries 的每一项必须是 {key, value} 对象", { ok: false, error: "entries 格式非法" });
                                edits.push({ key: String(item.key ?? ""), value: item.value, ...(item.valueKind === undefined ? {} : { kind: item.valueKind }) });
                            }
                        }
                        else if (args.key !== undefined && args.value !== undefined) {
                            edits.push({ key: args.key, value: args.value, kind: (args.valueKind ?? "auto") });
                        }
                        else {
                            return result("set 需要 entries:[{key,value}] 或 key + value。", { ok: false, error: "缺少要设置的内容", projectDir, file: target });
                        }
                        if (Array.isArray(args.keys))
                            for (const key of args.keys)
                                unsetKeys.push(String(key));
                    }
                    else {
                        if (Array.isArray(args.keys) && args.keys.length > 0)
                            for (const key of args.keys)
                                unsetKeys.push(String(key));
                        else if (args.key !== undefined)
                            unsetKeys.push(args.key);
                        else
                            return result("unset 需要 keys:[...] 或 key。", { ok: false, error: "缺少要取消的键", projectDir, file: target });
                    }
                    const applied = applyConfigChanges({
                        projectDir, target, edits, unsetKeys, apply: args.apply === true,
                        ...(args.expectedHash === undefined ? {} : { expectedHash: args.expectedHash }),
                        cacheRoot, ...(args.label === undefined ? {} : { label: args.label }),
                    });
                    const lines = [];
                    if (applied.ok && applied.dryRun)
                        lines.push("预览（未写盘）：" + target + " 将变更 " + String(applied.changes.filter((c) => c.action !== "unchanged").length) + " 项；确认后传 apply:true 并带 expectedHash。");
                    else if (applied.ok && applied.unchanged)
                        lines.push("无需修改：" + target + " 已与目标一致。");
                    else if (applied.ok && applied.applied)
                        lines.push("已写入 " + target + "（原子写 + 回读校验通过）" + (applied.backupId === null ? "" : "；写前备份 " + applied.backupId));
                    else
                        lines.push("未写入：" + (applied.errors[0] ?? "事务失败"));
                    for (const change of applied.changes)
                        lines.push("  " + change.action + " " + change.key + "：" + (change.before || "（无）") + " → " + (change.after || "（无）"));
                    lines.push("beforeHash：" + (applied.beforeHash ?? "（不存在）") + " · afterHash：" + applied.afterHash);
                    for (const warning of applied.warnings)
                        lines.push("提示：" + warning);
                    return result(lines.join("\n"), { ...applied });
                }
                if (action === "diff") {
                    const hasCandidate = (Array.isArray(args.entries) && args.entries.length > 0) || (Array.isArray(args.keys) && args.keys.length > 0) || (args.key !== undefined && args.value !== undefined);
                    if (hasCandidate) {
                        const state = readConfigState(projectDir, target);
                        const edits = [];
                        const unsetKeys = [];
                        if (Array.isArray(args.entries)) {
                            for (const item of args.entries)
                                edits.push({ key: String(item.key ?? ""), value: item.value, ...(item.valueKind === undefined ? {} : { kind: item.valueKind }) });
                        }
                        else if (args.key !== undefined && args.value !== undefined) {
                            edits.push({ key: args.key, value: args.value, kind: (args.valueKind ?? "auto") });
                        }
                        if (Array.isArray(args.keys))
                            for (const key of args.keys)
                                unsetKeys.push(String(key));
                        const plan = planConfigTransaction(state.text, target, edits, unsetKeys);
                        const lines = [plan.ok ? "候选变更预览（未写盘）：" + String(plan.changes.filter((c) => c.action !== "unchanged").length) + " 项" : "候选变更非法：" + plan.errors.join("；")];
                        for (const change of plan.changes)
                            if (change.action !== "unchanged")
                                lines.push("  " + change.action + " " + change.key + "：" + (change.before || "（无）") + " → " + (change.after || "（无）"));
                        lines.push("beforeHash：" + (state.sha256 ?? "（不存在）") + " · afterHash：" + plan.afterHash);
                        return result(lines.join("\n"), {
                            ok: plan.ok, error: plan.errors[0] ?? "", projectDir, file: target, path: state.path, mode: "candidate",
                            beforeHash: plan.beforeHash, afterHash: plan.afterHash, beforeFileHash: state.sha256 ?? "",
                            changes: plan.changes, unchangedKeys: plan.unchangedKeys, warnings: plan.warnings, errors: plan.errors,
                        });
                    }
                    const other = target === "sdkconfig" ? "sdkconfig.defaults" : "sdkconfig";
                    const from = readConfigState(projectDir, target);
                    const to = readConfigState(projectDir, other);
                    const changes = diffConfigValues(from.text, to.text);
                    const lines = ["比较 " + target + " → " + other + "：差异 " + String(changes.length) + " 项" + (to.exists ? "" : "（" + other + " 不存在）")];
                    for (const change of changes.slice(0, 60))
                        lines.push("  " + change.key + "：" + (change.before || "（无）") + " → " + (change.after || "（无）"));
                    return result(lines.join("\n"), {
                        ok: true, error: "", projectDir, file: target, otherFile: other, mode: "files",
                        beforeHash: from.sha256 ?? "", afterHash: to.sha256 ?? "", changes, unchangedKeys: [], warnings: [], errors: [],
                    });
                }
                if (action === "backup") {
                    const state = readConfigState(projectDir, target);
                    if (!state.exists)
                        return result("没有可备份的 " + target + "：" + state.path, { ok: false, error: "目标文件不存在", projectDir, file: target });
                    const record = createBackup({ cacheRoot, backupKind: "config", projectDir, target, content: state.text, label: args.label ?? "manual" });
                    return result("已备份 " + target + " → " + record.backupId + "（" + String(record.bytes) + " B，SHA-256 " + record.sha256.slice(0, 16) + "…）", {
                        ok: true, error: "", projectDir, file: target, ...summarizeBackup(record),
                    });
                }
                if (action === "list") {
                    const listed = listBackups({ cacheRoot, backupKind: "config", projectDir });
                    const lines = ["config 备份 " + String(listed.backups.length) + " 个" + (listed.skipped.length > 0 ? "（跳过无法解析的 " + String(listed.skipped.length) + " 个文件）" : "")];
                    for (const item of listed.backups.slice(0, 20))
                        lines.push("  " + item.backupId + " · " + item.target + " · " + item.label + " · " + item.createdAt + " · " + String(item.bytes) + " B");
                    return result(lines.join("\n"), { ok: true, error: "", projectDir, backups: listed.backups, skipped: listed.skipped, count: listed.backups.length });
                }
                if (action === "restore") {
                    if (typeof args.backupId !== "string" || args.backupId.trim() === "")
                        return result("restore 需要 backupId（来自 list）。", { ok: false, error: "缺少 backupId", projectDir });
                    const restored = restoreConfigBackup({
                        projectDir, backupId: args.backupId.trim(),
                        ...(args.file === undefined ? {} : { target }),
                        apply: args.apply === true,
                        ...(args.expectedHash === undefined ? {} : { expectedHash: args.expectedHash }),
                        cacheRoot, ...(args.label === undefined ? {} : { label: args.label }),
                    });
                    const lines = [];
                    if (!restored.ok)
                        lines.push("恢复失败：" + (restored.errors[0] ?? "未知错误"));
                    else if (restored.dryRun)
                        lines.push("恢复预览（未写盘）：" + restored.target + " 将回到备份 " + restored.backupId + " 的内容；确认后传 apply:true 并带 expectedHash。");
                    else if (restored.unchanged)
                        lines.push("无需恢复：" + restored.target + " 已经是该备份的内容。");
                    else if (restored.applied)
                        lines.push("已恢复 " + restored.target + " ← 备份 " + restored.backupId + (restored.preRestoreBackupId === null ? "" : "；恢复前已再备份 " + restored.preRestoreBackupId));
                    for (const change of restored.changes)
                        lines.push("  " + change.action + " " + change.key + "：" + (change.before || "（无）") + " → " + (change.after || "（无）"));
                    lines.push("beforeHash：" + (restored.beforeHash ?? "（不存在）") + " · afterHash：" + restored.afterHash);
                    return result(lines.join("\n"), { ...restored });
                }
                if (action === "validate") {
                    const state = readConfigState(projectDir, target);
                    const validation = validateConfigText(state.text, target);
                    if (!validation.ok) {
                        return result("离线语法检查失败：" + validation.errors.join("；"), {
                            ok: false, error: validation.errors[0] ?? "语法错误", projectDir, file: target, offline: validation,
                            reconfigure: { skipped: true, exitCode: 0, logTail: [] },
                        });
                    }
                    const offlineSummary = "离线语法检查通过：" + target + "（活动 " + String(validation.activeCount) + " · not set " + String(validation.unsetCount) + " · 未知行 " + String(validation.unknownLines.length) + "）";
                    if (args.offline === true) {
                        return result(offlineSummary + "\n未调用 idf.py reconfigure（offline:true）。", {
                            ok: true, error: "", projectDir, file: target, offline: validation, reconfigure: { skipped: true, exitCode: 0, logTail: [] },
                            warnings: [...validation.warnings],
                        });
                    }
                    const info = inspectEsp32Project(projectDir);
                    if (!info.idfProject) {
                        return result("离线语法检查通过，但目标目录不是 ESP-IDF 工程，无法运行 idf.py reconfigure：" + projectDir + "；可传 offline:true 仅做离线检查。", {
                            ok: false, error: "不是 ESP-IDF 工程", projectDir, file: target, offline: validation, reconfigure: { skipped: true, exitCode: 0, logTail: [] },
                        });
                    }
                    const resolved = await resolveIdfWithEnvironment(ctx, args.idfPath, exec);
                    if (!resolved.ok) {
                        return result(offlineSummary + "\nESP-IDF 环境不可用，未运行 idf.py reconfigure：" + resolved.error + "\n可传 offline:true 只做离线检查。", {
                            ok: false, error: resolved.error, projectDir, file: target, offline: validation, reconfigure: { skipped: true, exitCode: 0, logTail: [] },
                        });
                    }
                    const timeoutMs = typeof args.timeoutMs === "number" && args.timeoutMs >= 10_000 ? Math.min(args.timeoutMs, 1_800_000) : 120_000;
                    const started = Date.now();
                    const outcome = await runIdfPy(ctx.subprocess, resolved.location, resolved.env, ["reconfigure"], { cwd: projectDir, timeoutMs, signal: exec.signal });
                    const ok = outcome.exitCode === 0 && !outcome.timedOut && outcome.spawnError === null && !outcome.aborted;
                    const after = readConfigState(projectDir, target);
                    const logTail = outputTail(outcome.stdout, outcome.stderr, 24);
                    return result((ok ? "idf.py reconfigure 成功" : "idf.py reconfigure 失败：" + (outcome.spawnError ?? (outcome.timedOut ? "超时" : "退出码 " + String(outcome.exitCode)))) + "\n" + offlineSummary, {
                        ok, error: ok ? "" : outcome.spawnError ?? "reconfigure 失败", projectDir, file: target, offline: validation,
                        reconfigure: { skipped: false, exitCode: outcome.exitCode ?? -1, timedOut: outcome.timedOut, aborted: outcome.aborted, spawnError: outcome.spawnError ?? "", logTail, durationMs: Date.now() - started },
                        beforeHash: state.sha256 ?? "", afterHash: after.sha256 ?? "", warnings: [...validation.warnings],
                    });
                }
                return result("不认识的 action：" + action + "（可用 get/set/unset/diff/backup/list/restore/validate）", { ok: false, error: "非法 action", projectDir });
            }
            catch (error) {
                return result("esp32_config 失败：" + errorMessage(error), { ok: false, error: errorMessage(error) });
            }
        },
    };
}
const PROJECT_OPS = {
    clean: {
        idfArgs: ["clean"], display: "idf.py clean", destructive: false, requiresConfirm: false, confirmToken: null,
        defaultTimeoutMs: 180_000, summary: "清理构建对象（保留 CMake 缓存/配置，相当于 ninja clean）",
    },
    fullclean: {
        idfArgs: ["fullclean"], display: "idf.py fullclean", destructive: true, requiresConfirm: true, confirmToken: "FULLCLEAN",
        defaultTimeoutMs: 180_000, summary: "删除整个 build 目录（不可恢复；需 apply:true 且 confirm:\"FULLCLEAN\"）",
    },
    size: {
        idfArgs: ["size"], display: "idf.py size", destructive: false, requiresConfirm: false, confirmToken: null,
        defaultTimeoutMs: 180_000, summary: "调用官方镜像大小分析（读取现有 build，不会删除产物）",
    },
    reconfigure: {
        idfArgs: ["reconfigure"], display: "idf.py reconfigure", destructive: false, requiresConfirm: false, confirmToken: null,
        defaultTimeoutMs: 600_000, summary: "重新配置 CMake 工程（官方 idf.py reconfigure）",
    },
};
/** 纯函数：返回要执行的官方 idf.py 子命令与安全属性；可离线单测。 */
export function buildEsp32ProjectOpsPlan(action) {
    const entry = PROJECT_OPS[action];
    if (entry === undefined)
        throw new Error("不支持的工程操作：" + String(action));
    return { action, ...entry, idfArgs: [...entry.idfArgs] };
}
function esp32ProjectOpsTool(ctx) {
    return {
        name: "esp32_project_ops",
        description: "封装官方 idf.py 工程操作：clean（清理构建对象）、fullclean（删除整个 build，危险）、size（镜像大小分析）、reconfigure（重新配置）。默认只预览（dryRun）返回将执行的命令、不启动任何进程；真正执行需 apply:true，fullclean 还必须 confirm:\"FULLCLEAN\"。不修改 sdkconfig 或源码。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                action: { type: "string", enum: ["clean", "fullclean", "size", "reconfigure"], description: "要执行的官方 idf.py 操作。" },
                projectDir: { type: "string", description: "ESP-IDF 工程目录；省略时取会话工作目录。" },
                apply: { type: "boolean", description: "默认 false：只预览命令（dryRun），不启动进程；true 才真正运行。" },
                confirm: { type: "string", description: "fullclean 危险确认：apply:true 时必须精确传 \"FULLCLEAN\"。" },
                idfPath: { type: "string", description: "可选 ESP-IDF 根目录。" },
                timeoutMs: { type: "number", description: "命令超时毫秒（10000-1800000），默认按操作取 180000/600000。" },
            },
            required: ["action"],
        },
        output: genericOutput,
        timeoutMs: 1_000_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            try {
                const projectDir = await projectDirFor(ctx, args.projectDir, exec);
                const action = args.action;
                if (action !== "clean" && action !== "fullclean" && action !== "size" && action !== "reconfigure") {
                    return result("不支持的 action：" + String(action) + "（可用 clean/fullclean/size/reconfigure）", { ok: false, error: "非法 action", projectDir });
                }
                const plan = buildEsp32ProjectOpsPlan(action);
                const info = inspectEsp32Project(projectDir);
                if (!info.idfProject) {
                    return result("未识别为 ESP-IDF 工程（需要根 CMakeLists.txt 引用 project.cmake）：" + projectDir, { ok: false, error: "不是 ESP-IDF 工程", projectDir, action });
                }
                const argv = ["idf.py", ...plan.idfArgs];
                const baseReport = {
                    action, projectDir, argv, idfArgs: [...plan.idfArgs], display: plan.display, destructive: plan.destructive,
                    requiresConfirm: plan.requiresConfirm, confirmToken: plan.confirmToken ?? "", summary: plan.summary,
                    buildDirPresentBefore: info.buildDirPresent,
                };
                if (args.apply !== true) {
                    return result("预览（dryRun，未启动进程）：" + plan.display + "\n  cwd：" + projectDir + "\n  说明：" + plan.summary + "\n  build 目录当前" + (info.buildDirPresent ? "存在" : "不存在") +
                        (plan.requiresConfirm ? "\n  危险操作：真正执行需 apply:true 且 confirm:\"FULLCLEAN\"。" : "\n  真正执行请传 apply:true。"), { ok: true, error: "", dryRun: true, applied: false, ...baseReport });
                }
                if (plan.requiresConfirm && args.confirm !== plan.confirmToken) {
                    return result("拒绝执行 fullclean：它会删除整个 build 目录。必须同时传 apply:true 与 confirm:\"FULLCLEAN\"（当前 confirm=" + JSON.stringify(args.confirm ?? null) + "）；未启动任何进程。", { ok: false, error: "fullclean 缺少危险确认 confirm:\"FULLCLEAN\"", dryRun: false, applied: false, ...baseReport });
                }
                if (action === "size" && !info.buildDirPresent) {
                    return result("尚无 build 目录，无法执行 idf.py size；请先 esp32_build。", { ok: false, error: "缺少 build 目录", dryRun: false, applied: false, ...baseReport });
                }
                const timeoutMs = typeof args.timeoutMs === "number" && args.timeoutMs >= 10_000 ? Math.min(args.timeoutMs, 1_800_000) : plan.defaultTimeoutMs;
                const resolved = await resolveIdfWithEnvironment(ctx, args.idfPath, exec);
                if (!resolved.ok) {
                    return result("ESP-IDF 环境不可用，未执行 " + plan.display + "：" + resolved.error, { ok: false, error: resolved.error, dryRun: false, applied: false, ...baseReport });
                }
                const started = Date.now();
                const outcome = await runIdfPy(ctx.subprocess, resolved.location, resolved.env, plan.idfArgs, { cwd: projectDir, timeoutMs, signal: exec.signal });
                const durationMs = Date.now() - started;
                const ok = outcome.exitCode === 0 && !outcome.timedOut && !outcome.aborted && outcome.spawnError === null;
                const after = inspectEsp32Project(projectDir);
                const logTail = outputTail(outcome.stdout, outcome.stderr, 40);
                const lines = [
                    (ok ? "idf.py " + action + " 成功" : "idf.py " + action + " 失败：" + (outcome.spawnError ?? (outcome.timedOut ? "超时" : "退出码 " + String(outcome.exitCode)))) + " · " + (durationMs / 1000).toFixed(1) + " s",
                    "命令：" + plan.display + " · cwd：" + projectDir,
                ];
                if (plan.destructive)
                    lines.push("build 目录：执行前" + (info.buildDirPresent ? "存在" : "不存在") + " → 执行后" + (after.buildDirPresent ? "存在" : "已删除/不存在"));
                if (!ok)
                    lines.push(...logTail.slice(-16));
                else if (action === "size")
                    lines.push(...logTail.slice(-24));
                return result(lines.join("\n"), {
                    ok, error: ok ? "" : outcome.spawnError ?? (outcome.timedOut ? "超时" : "idf.py " + action + " 退出码 " + String(outcome.exitCode)),
                    dryRun: false, applied: true, ...baseReport, exitCode: outcome.exitCode ?? -1, timedOut: outcome.timedOut, aborted: outcome.aborted,
                    spawnError: outcome.spawnError ?? "", durationMs, logTail, buildDirPresentAfter: after.buildDirPresent,
                });
            }
            catch (error) {
                return result("esp32_project_ops 失败：" + errorMessage(error), { ok: false, error: errorMessage(error) });
            }
        },
    };
}
function normalizeSpecArgs(raw) {
    if (!Array.isArray(raw))
        return { ok: false, error: "partitions 必须是数组：[{name, type?, subtype?, offset?, size, flags?}]" };
    const specs = [];
    for (let index = 0; index < raw.length; index += 1) {
        const item = raw[index];
        if (item === null || typeof item !== "object" || Array.isArray(item))
            return { ok: false, error: "partitions[" + String(index) + "] 必须是对象" };
        const spec = item;
        specs.push({
            name: String(spec.name ?? ""),
            ...(spec.type === undefined || spec.type === "" ? {} : { type: String(spec.type) }),
            ...(spec.subtype === undefined || spec.subtype === "" ? {} : { subtype: String(spec.subtype) }),
            ...(spec.offset === undefined || spec.offset === "" ? {} : { offset: spec.offset }),
            size: spec.size === undefined ? "" : spec.size,
            ...(spec.flags === undefined || spec.flags === "" ? {} : { flags: String(spec.flags) }),
        });
    }
    return { ok: true, specs };
}
function formatPlannedLines(partitions, flashBytes, flashSource) {
    const lines = [];
    for (const p of partitions) {
        lines.push("  " + p.name.padEnd(12) + " " + (p.type + "/" + p.subtype).padEnd(14) + " offset " + p.offsetHex.padEnd(8) + " size " + p.sizeHex.padEnd(8) + " end " + p.endHex + (p.flags.length > 0 ? " [" + p.flags.join(" ") + "]" : ""));
    }
    lines.push(flashBytes === null ? "  Flash 容量：未知（边界未验证，不判通过）" : "  Flash 容量：" + formatFlashSize(flashBytes) + "（" + flashSource + "）");
    return lines;
}
async function runIdfPartitionTable(ctx, projectDir, idfPath, exec, timeoutMs) {
    const base = { ok: false, error: "", exitCode: 0, timedOut: false, aborted: false, spawnError: "", argv: ["idf.py", "partition-table"], display: "idf.py partition-table", durationMs: 0, logTail: [], binaries: [] };
    const info = inspectEsp32Project(projectDir);
    if (!info.idfProject)
        return { ...base, error: "不是 ESP-IDF 工程，无法运行 idf.py partition-table" };
    const resolved = await resolveIdfWithEnvironment(ctx, idfPath, exec);
    if (!resolved.ok)
        return { ...base, error: "ESP-IDF 环境不可用：" + resolved.error };
    const started = Date.now();
    const outcome = await runIdfPy(ctx.subprocess, resolved.location, resolved.env, ["partition-table"], { cwd: projectDir, timeoutMs, signal: exec.signal });
    const ok = outcome.exitCode === 0 && !outcome.timedOut && !outcome.aborted && outcome.spawnError === null;
    const binaries = [];
    try {
        const dir = join(projectDir, "build", "partition_table");
        for (const name of ["partition-table.bin"]) {
            const path = join(dir, name);
            if (existsSync(path) && statSync(path).isFile())
                binaries.push({ path, relativePath: relative(projectDir, path).replace(/\\/gu, "/"), bytes: statSync(path).size });
        }
    }
    catch { /* 产物扫描失败不影响命令结果 */ }
    return {
        ...base, ok, error: ok ? "" : outcome.spawnError ?? (outcome.timedOut ? "idf.py partition-table 超时" : "idf.py partition-table 退出码 " + String(outcome.exitCode)),
        exitCode: outcome.exitCode ?? -1, timedOut: outcome.timedOut, aborted: outcome.aborted, spawnError: outcome.spawnError ?? "",
        durationMs: Date.now() - started, logTail: outputTail(outcome.stdout, outcome.stderr, 32), binaries,
    };
}
function analysisReport(projectDir, file, path, exists, sha256, bytes, analysis, action) {
    return {
        ok: analysis.ok, error: analysis.errors[0] ?? "", action, projectDir, file, path, exists, sha256: sha256 ?? "", bytes,
        partitions: analysis.partitions, issues: analysis.issues, errors: analysis.errors, warnings: analysis.warnings,
        flashBytes: analysis.flashBytes, flashSource: analysis.flashSource, tableOffset: analysis.tableOffset, tableSize: analysis.tableSize,
        usedBytes: analysis.usedBytes, freeBytes: analysis.freeBytes, parsedRows: analysis.parsedRows, header: analysis.header ?? "",
        csv: analysis.csv,
    };
}
function esp32PartitionTool(ctx) {
    return {
        name: "esp32_partition",
        description: "ESP32 无图形分区表工具（不写二进制分区表）：plan 规划并生成 CSV；list/validate 解析并校验现有 CSV（对齐/重叠/边界/OTA 槽与 otadata/otadata 0x2000/NVS 最小 0x3000/app 槽连续等大）；write 事务写 CSV（默认预览，apply:true 且已有文件时必须带 expectedHash，写前自动备份到 ESP32 缓存 partition-backups/）；idf-check 或 write 时 verifyWithIdf:true 调用官方 idf.py partition-table 做官方校验。大小支持字节/0x/K/M；Flash 容量未知时不判通过。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                action: { type: "string", enum: ["plan", "list", "validate", "write", "idf-check"], description: "plan 规划；list/validate 分析现有 CSV；write 生成并写入 CSV；idf-check 运行官方 idf.py partition-table。" },
                projectDir: { type: "string", description: "ESP-IDF 工程目录；省略时取会话工作目录。" },
                file: { type: "string", description: "工程内 CSV 相对路径，默认 partitions.csv；不允许绝对路径、..、或写进 build 等目录。" },
                partitions: {
                    type: "array",
                    description: "plan/write 的分区列表，按顺序自动分配未给 offset 的分区。name 例：nvs、phy_init、nvs_keys、otadata、factory、ota_0、ota_1、storage、coredump；type 可省略并由名称推断，或传 app/data；storage 作为 data+spiffs 简写。",
                    items: {
                        type: "object",
                        additionalProperties: false,
                        properties: {
                            name: { type: "string", description: "分区名（1-15 位字母/数字/下划线）。" },
                            type: { type: "string", description: "app / data；省略时按名称推断，storage 简写为 data+spiffs。" },
                            subtype: { type: "string", description: "app: factory/test/ota_0..ota_15；data: ota/phy/nvs/coredump/nvs_keys/fat/spiffs/littlefs/undefined 等。" },
                            offset: { oneOf: [{ type: "string" }, { type: "number" }], description: "可选，显式起始地址（如 0x10000）；省略则顺序自动对齐分配。" },
                            size: { oneOf: [{ type: "string" }, { type: "number" }], description: "分区大小，支持 0x6000、24K、1M、4096 等。" },
                            flags: { type: "string", description: "可选 flags：encrypted / readonly（空格分隔）。" },
                        },
                        required: ["name", "size"],
                    },
                },
                flashSize: { type: "string", description: "Flash 容量，例如 4MB / 8MB；省略时从工程 sdkconfig/sdkconfig.defaults 的 CONFIG_ESPTOOLPY_FLASHSIZE_* 探测，未知时不判通过。" },
                tableOffset: { type: "number", description: "可选：分区表起始偏移（默认 0x8000，或工程 CONFIG_PARTITION_TABLE_OFFSET）。" },
                apply: { type: "boolean", description: "write：默认 false 仅预览；true 才写 CSV（已有文件时必须带 expectedHash）。" },
                expectedHash: { type: "string", description: "write：目标 CSV 当前内容 SHA-256；文件不存在可省略或传 \"absent\"。" },
                verifyWithIdf: { type: "boolean", description: "write 成功后是否再运行官方 idf.py partition-table 校验（需要可用的 ESP-IDF 环境）。" },
                idfPath: { type: "string", description: "可选 ESP-IDF 根目录。" },
                label: { type: "string", description: "write 前自动备份的标签（可选）。" },
            },
            required: ["action"],
        },
        output: genericOutput,
        timeoutMs: 600_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            try {
                const projectDir = await projectDirFor(ctx, args.projectDir, exec);
                const action = typeof args.action === "string" ? args.action : "";
                const file = args.file ?? "partitions.csv";
                const cacheRoot = esp32CacheRoot();
                if (action === "plan") {
                    const normalized = normalizeSpecArgs(args.partitions);
                    if (!normalized.ok)
                        return result(normalized.error, { ok: false, error: normalized.error, projectDir, file });
                    const ctxInfo = detectProjectPartitionContext(projectDir);
                    let flashBytes = ctxInfo.flashBytes;
                    let flashSource = ctxInfo.flashSource;
                    if (args.flashSize !== undefined && args.flashSize.trim() !== "") {
                        const parsed = parseFlashSize(args.flashSize);
                        if (parsed === null)
                            return result("flashSize 无法解析（示例：4MB / 8MB）：" + args.flashSize, { ok: false, error: "非法 flashSize", projectDir, file });
                        flashBytes = parsed;
                        flashSource = "argument";
                    }
                    const plan = planPartitions({ partitions: normalized.specs, flashBytes, flashSource, tableOffset: args.tableOffset ?? ctxInfo.tableOffset });
                    const lines = [plan.ok ? "分区规划通过：" + String(plan.partitions.length) + " 个分区" : "分区规划未通过：" + (plan.errors[0] ?? "未知错误"), ...formatPlannedLines(plan.partitions, plan.flashBytes, plan.flashSource)];
                    for (const warning of plan.warnings)
                        lines.push("提示：" + warning);
                    for (const error of plan.errors)
                        lines.push("错误：" + error);
                    lines.push("--- CSV 预览（未写盘）---", plan.csv.trimEnd());
                    return result(lines.join("\n"), {
                        ok: plan.ok, error: plan.errors[0] ?? "", action: "plan", projectDir, file, partitions: plan.partitions, issues: plan.issues,
                        errors: plan.errors, warnings: plan.warnings, flashBytes: plan.flashBytes, flashSource: plan.flashSource,
                        tableOffset: plan.tableOffset, tableSize: plan.tableSize, usedBytes: plan.usedBytes, freeBytes: plan.freeBytes, csv: plan.csv,
                    });
                }
                if (action === "list" || action === "validate") {
                    const inspected = inspectProjectPartitionTable(projectDir, {
                        file, ...(args.flashSize === undefined ? {} : { flashSize: args.flashSize }),
                        ...(args.tableOffset === undefined ? {} : { tableOffset: args.tableOffset }),
                    });
                    const analysis = inspected.analysis;
                    const lines = [];
                    if (!inspected.exists)
                        lines.push("分区表 CSV 尚不存在：" + inspected.path);
                    else if (inspected.error === "" || analysis.partitions.length > 0)
                        lines.push((analysis.ok ? "分区表校验通过：" : "分区表校验未通过：") + inspected.file + "（" + String(analysis.partitions.length) + " 个分区）");
                    if (inspected.error !== "" && analysis.partitions.length === 0 && inspected.exists)
                        lines.push("错误：" + inspected.error);
                    if (analysis.partitions.length > 0)
                        lines.push(...formatPlannedLines(analysis.partitions, analysis.flashBytes, analysis.flashSource));
                    for (const warning of analysis.warnings)
                        lines.push("提示：" + warning);
                    for (const error of analysis.errors)
                        lines.push("错误：" + error);
                    if (analysis.flashBytes === null)
                        lines.push("注意：Flash 容量未知，无法验证分区边界，因此不判通过；请传 flashSize（如 4MB）或在 sdkconfig 配好 CONFIG_ESPTOOLPY_FLASHSIZE_*。");
                    return result(lines.join("\n"), { ...analysisReport(projectDir, inspected.file, inspected.path, inspected.exists, inspected.sha256, inspected.bytes, analysis, action) });
                }
                if (action === "write") {
                    const normalized = normalizeSpecArgs(args.partitions);
                    if (!normalized.ok)
                        return result(normalized.error, { ok: false, error: normalized.error, projectDir, file });
                    if (args.tableOffset !== undefined && (!Number.isSafeInteger(args.tableOffset) || args.tableOffset <= 0))
                        return result("tableOffset 必须是正的安全整数（字节）", { ok: false, error: "非法 tableOffset", projectDir, file });
                    const written = writePartitionTable({
                        projectDir, file, partitions: normalized.specs,
                        ...(args.flashSize === undefined ? {} : { flashSize: args.flashSize }),
                        ...(args.tableOffset === undefined ? {} : { tableOffset: args.tableOffset }),
                        apply: args.apply === true,
                        ...(args.expectedHash === undefined ? {} : { expectedHash: args.expectedHash }),
                        cacheRoot, ...(args.label === undefined ? {} : { label: args.label }),
                    });
                    const lines = [];
                    if (written.dryRun && written.ok)
                        lines.push("预览（未写盘）：" + written.file + " 生成内容校验通过；真正写入需 apply:true" + (written.beforeExists ? " 并带 expectedHash=" + String(written.beforeHash) : "") + "。");
                    else if (written.ok && written.unchanged && !written.dryRun)
                        lines.push("无需写入：" + written.file + " 已与生成内容一致。");
                    else if (written.ok && written.applied)
                        lines.push("已写入分区表 CSV：" + written.path + "（原子写 + 回读校验通过；官方二进制分区表仍由 idf.py 构建生成）" + (written.backupId === null ? "" : "；写前备份 " + written.backupId));
                    else
                        lines.push("未写入：" + (written.errors[0] ?? written.errors[0] ?? "失败"));
                    if (written.plan.partitions.length > 0)
                        lines.push(...formatPlannedLines(written.plan.partitions, written.plan.flashBytes, written.plan.flashSource));
                    for (const warning of written.warnings)
                        lines.push("提示：" + warning);
                    for (const error of written.errors)
                        lines.push("错误：" + error);
                    let idfCheck = null;
                    if (written.ok && written.applied && args.verifyWithIdf === true) {
                        const timeoutMs = 180_000;
                        idfCheck = await runIdfPartitionTable(ctx, projectDir, args.idfPath, exec, timeoutMs);
                        lines.push(idfCheck.ok ? "官方 idf.py partition-table 校验通过" : "官方 idf.py partition-table 校验失败：" + idfCheck.error);
                        if (idfCheck.logTail.length > 0 && !idfCheck.ok)
                            lines.push(...idfCheck.logTail.slice(-12));
                    }
                    else if (written.ok && args.verifyWithIdf === true) {
                        lines.push("提示：仅在真正写入 CSV 后才运行 idf.py partition-table；本次未运行。");
                    }
                    const overallOk = written.ok && (idfCheck === null || idfCheck.ok);
                    return result(lines.join("\n"), {
                        ...written, ok: overallOk, error: idfCheck !== null && !idfCheck.ok ? idfCheck.error : (written.errors[0] ?? ""), action: "write",
                        idfCheck,
                        partitions: written.plan.partitions, issues: written.plan.issues, flashBytes: written.plan.flashBytes,
                        flashSource: written.plan.flashSource, csv: written.plan.csv,
                    });
                }
                if (action === "idf-check") {
                    const check = await runIdfPartitionTable(ctx, projectDir, args.idfPath, exec, 180_000);
                    const lines = [check.ok ? "官方 idf.py partition-table 成功（已在 build 下生成真实二进制分区表）" : "官方 idf.py partition-table 失败：" + check.error, "命令：" + check.display + " · cwd：" + projectDir];
                    for (const binary of check.binaries)
                        lines.push("  产物：" + binary.relativePath + "（" + String(binary.bytes) + " B）");
                    if (!check.ok)
                        lines.push(...check.logTail.slice(-16));
                    return result(lines.join("\n"), { ...check, action: "idf-check", projectDir, file });
                }
                return result("不认识的 action：" + action + "（可用 plan/list/validate/write/idf-check）", { ok: false, error: "非法 action", projectDir });
            }
            catch (error) {
                return result("esp32_partition 失败：" + errorMessage(error), { ok: false, error: errorMessage(error) });
            }
        },
    };
}
/* -------------------------------------------------------------------------- */
/* 4. esp32_ota_package                                                        */
/* -------------------------------------------------------------------------- */
function unavailableSigning(details) {
    return { status: "unavailable", verified: false, method: "espsecure.py verify_signature --version 2", details };
}
/** 只读调用 espsecure.py verify_signature（v2）验证已有签名；绝不调用签名/密钥生成/eFuse 写入子命令。 */
async function runSignatureCheck(ctx, projectDir, imagePath, idfPath, keyFile, exec) {
    const method = "espsecure.py verify_signature --version 2";
    if (keyFile === undefined || keyFile.trim() === "") {
        return unavailableSigning("verify_signature --version 2 需要提供 keyFile（PEM 公钥或私钥，只读）；本工具不生成密钥、不签名、不写 eFuse。未做签名验证。");
    }
    const keyPath = isAbsolute(keyFile) ? resolve(keyFile) : resolve(projectDir, keyFile);
    if (!existsSync(keyPath) || !statSync(keyPath).isFile()) {
        return unavailableSigning("keyFile 不存在或不是文件（只读验证用，不会生成密钥）：" + keyFile);
    }
    const resolved = await resolveIdfWithEnvironment(ctx, idfPath, exec);
    if (!resolved.ok)
        return unavailableSigning("ESP-IDF 环境不可用，未做签名验证：" + resolved.error);
    const espsecure = findEspsecurePy(resolved.location.root);
    if (espsecure === null)
        return unavailableSigning("未在 ESP-IDF 中找到 espsecure.py（期望 components/esptool_py/esptool/espsecure.py），未做签名验证");
    const python = idfPython(resolved.env);
    if (python === null)
        return unavailableSigning("ESP-IDF Python 环境不可用（IDF_PYTHON_ENV_PATH 无效），未做签名验证");
    const runEspsecure = (verifyArgv) => runCapture(ctx.subprocess, {
        argv: [python, espsecure, ...verifyArgv], cwd: projectDir, env: mergedEnvironment(resolved.env), timeoutMs: 120_000, signal: exec.signal, maxBytes: 1024 * 1024,
    });
    const argv = buildEspsecureVerifyArgs(imagePath, keyPath);
    let outcome = await runEspsecure(argv);
    let output = (outcome.stdout + "\n" + outcome.stderr).trim();
    // 旧版 esptool 用 verify_signature，较新 esptool 5 CLI 用 verify-signature；遇到“无此命令”时用连字符形式重试一次。
    if (outcome.exitCode !== 0 && outcome.spawnError === null && !outcome.timedOut && /No such command|Invalid command|not a valid command|No such option.*verify_signature/iu.test(output)) {
        const kebab = [...argv];
        kebab[0] = "verify-signature";
        outcome = await runEspsecure(kebab);
        output = (outcome.stdout + "\n" + outcome.stderr).trim();
    }
    if (outcome.spawnError !== null || outcome.timedOut || outcome.aborted) {
        return unavailableSigning("espsecure.py 未能完成只读签名验证：" + (outcome.spawnError ?? (outcome.timedOut ? "超时" : "被中止")));
    }
    if (outcome.exitCode === 0) {
        return { status: "verified", verified: true, method, details: "espsecure.py verify_signature --version 2 返回 0：镜像已有签名且验证通过（只读操作，未生成/写入任何密钥或 eFuse）" };
    }
    const classified = classifySignatureOutput(output);
    if (classified === "unsigned") {
        return { status: "unsigned", verified: false, method, details: "espsecure.py 报告镜像未签名（未生成/写入任何密钥或 eFuse）" };
    }
    const tail = output.split(/\r?\n/u).filter((line) => line.trim() !== "").slice(-6).join(" | ");
    return { status: "failed", verified: false, method, details: "espsecure.py verify_signature 非零退出（" + String(outcome.exitCode ?? "null") + "）：" + tail.slice(0, 600) };
}
function signingSummary(signing) {
    const label = signing.status === "verified" ? "已验证签名"
        : signing.status === "unsigned" ? "未签名（espsecure 只读验证确认）"
            : signing.status === "failed" ? "签名验证失败"
                : signing.status === "unavailable" ? "签名验证不可用（未验证）"
                    : "未验证签名";
    return label + "：" + signing.details;
}
function esp32OtaPackageTool(ctx) {
    return {
        name: "esp32_ota_package",
        description: "从已构建的 ESP-IDF 工程生成/校验 OTA 发布包：pack 定位真实 app .bin（优先 build/flasher_args.json 的 app 文件），校验首字节 magic 0xE9、镜像头 chip_id 与工程 target 一致、文件大小与 SHA-256，原子复制到输出目录并生成 manifest.json（project/target/version/description/构建产物 SHA-256/包 SHA-256）；verify 校验已有 manifest 与包内文件一致性并报告与当前构建产物的差异。不构造镜像头、不签名、不生成密钥、不写 eFuse；可选 verifySignature:true 只用 espsecure.py verify_signature 做已有签名的只读验证，未验证/未签名会如实标注。",
        parameters: {
            type: "object",
            additionalProperties: false,
            properties: {
                action: { type: "string", enum: ["pack", "verify"], description: "pack 生成发布包；verify 校验已有 manifest 与包文件。" },
                projectDir: { type: "string", description: "已构建的 ESP-IDF 工程目录；省略时取会话工作目录。" },
                version: { type: "string", description: "pack 必填：发布版本（1-64 位字母/数字/._+-，用于文件名与 manifest）。" },
                description: { type: "string", description: "pack 可选：版本描述（最多 500 字符）。" },
                outDir: { type: "string", description: "发布输出目录；默认 dist/ota。相对路径必须留在工程内且不能是工程根或 build 等受保护目录；绝对路径必须是明确的非系统/非根/非工程祖先目录（会回报 outputOutsideProject）。" },
                appBin: { type: "string", description: "pack 可选：显式指定工程内的 app .bin（默认自动从 build/flasher_args.json、<project>.bin、build/flash_args 解析）。" },
                overwrite: { type: "boolean", description: "pack：目标文件已存在时是否覆盖，默认 false（拒绝覆盖）。" },
                manifest: { type: "string", description: "verify 可选：已有 manifest 路径（绝对路径，或相对工程目录/outDir 的路径）；省略时在 outDir（默认 dist/ota）下查找唯一的 *.manifest.json。" },
                dryRun: { type: "boolean", description: "pack：true 只预览生成的 manifest 与路径，不写文件。" },
                verifySignature: { type: "boolean", description: "仅只读调用 espsecure.py verify_signature --version 2 验证已有签名；不签名、不生成密钥、不写 eFuse。" },
                keyFile: { type: "string", description: "verifySignature 需要：验证用 PEM 公钥或私钥文件（只读，相对工程目录或绝对路径）；不生成密钥、不签名、不写 eFuse。" },
                idfPath: { type: "string", description: "verifySignature 时可选：ESP-IDF 根目录（用于定位 espsecure.py 与 IDF Python）。" },
            },
            required: ["action"],
        },
        output: genericOutput,
        timeoutMs: 300_000,
        isConcurrencySafe: () => false,
        execute: async (args, exec) => {
            try {
                const projectDir = await projectDirFor(ctx, args.projectDir, exec);
                const action = typeof args.action === "string" ? args.action : "";
                if (action === "pack") {
                    if (typeof args.version !== "string" || args.version.trim() === "") {
                        return result("pack 需要 version（例如 1.0.0）。", { ok: false, error: "缺少 version", projectDir });
                    }
                    let signing;
                    if (args.verifySignature === true) {
                        const resolvedApp = resolveAppImage(projectDir, args.appBin);
                        if (resolvedApp.ok)
                            signing = await runSignatureCheck(ctx, projectDir, resolvedApp.path, args.idfPath, args.keyFile, exec);
                        else
                            signing = unavailableSigning("未能定位 app 镜像，未做签名验证：" + resolvedApp.error);
                    }
                    const packed = packOta({
                        projectDir, version: args.version,
                        ...(args.description === undefined ? {} : { description: args.description }),
                        ...(args.outDir === undefined ? {} : { outDir: args.outDir }),
                        ...(args.appBin === undefined ? {} : { appBin: args.appBin }),
                        overwrite: args.overwrite === true,
                        dryRun: args.dryRun === true,
                        ...(signing === undefined ? {} : { signing }),
                    });
                    const lines = [];
                    if (!packed.ok)
                        lines.push("OTA 打包失败：" + packed.error);
                    else if (packed.dryRun)
                        lines.push("打包预览（未写盘）：" + packed.projectName + " " + packed.manifest.version + " · target " + packed.target + " · " + String(packed.bytes) + " B");
                    else
                        lines.push("OTA 发布包已生成：" + packed.imageFile + " + " + packed.manifestFile + "（" + String(packed.bytes) + " B）" + (packed.overwritten ? " · 已覆盖旧文件" : ""));
                    if (packed.ok) {
                        lines.push("输出目录：" + packed.outDir + (packed.outputOutsideProject ? "（工程外显式绝对目录）" : ""));
                        lines.push("源构建产物：" + packed.sourcePath + "（" + packed.source + "）");
                        lines.push("构建产物 SHA-256：" + packed.artifactSha256);
                        lines.push("包镜像 SHA-256：" + packed.packageSha256);
                        lines.push("镜像头：magic " + packed.manifest.image.magic + " · chip_id " + packed.manifest.image.chipId + "（" + packed.manifest.image.chipName + "）· segments " + String(packed.manifest.image.segmentCount));
                        lines.push(signingSummary(packed.signing));
                        for (const warning of packed.warnings)
                            lines.push("提示：" + warning);
                        for (const note of packed.notes)
                            lines.push("说明：" + note);
                    }
                    return result(lines.join("\n"), { action: "pack", ...packed });
                }
                if (action === "verify") {
                    const verified = verifyOta({
                        projectDir,
                        ...(args.manifest === undefined ? {} : { manifest: args.manifest }),
                        ...(args.outDir === undefined ? {} : { outDir: args.outDir }),
                    });
                    let merged = verified;
                    if (args.verifySignature === true && verified.packagePath !== "" && existsSync(verified.packagePath)) {
                        const signing = await runSignatureCheck(ctx, projectDir, verified.packagePath, args.idfPath, args.keyFile, exec);
                        const ok = verified.ok && signing.status !== "failed";
                        merged = {
                            ...verified, signing, ok,
                            error: ok ? "" : (signing.status === "failed" ? "签名验证失败：" + signing.details : verified.error),
                            issues: signing.status === "failed" ? [...verified.issues, "签名验证失败：" + signing.details] : verified.issues,
                            warnings: signing.status === "unavailable" ? [...verified.warnings, "签名验证不可用：" + signing.details] : verified.warnings,
                        };
                    }
                    const lines = [];
                    if (merged.ok)
                        lines.push("OTA 发布包校验通过：" + merged.manifest.project + " " + merged.manifest.version + " · target " + merged.manifest.target);
                    else
                        lines.push("OTA 发布包校验未通过：" + merged.error);
                    if (merged.manifestPath !== "")
                        lines.push("manifest：" + merged.manifestPath);
                    if (merged.packagePath !== "")
                        lines.push("包镜像：" + merged.packagePath);
                    if (merged.manifest !== null) {
                        lines.push("包镜像 SHA-256：" + merged.manifest.package.sha256 + " · " + String(merged.manifest.package.bytes) + " B");
                        const c = merged.checks;
                        lines.push("检查：文件存在=" + String(c.packageExists) + " 大小=" + String(c.sizeMatches) + " SHA-256=" + String(c.sha256Matches) + " manifest 自洽=" + String(c.manifestConsistent) + " magic=" + String(c.magicValid) + " chip=manifest=" + String(c.chipMatchesManifest) + " chip=target=" + String(c.chipMatchesTarget));
                    }
                    if (merged.currentBuildAvailable)
                        lines.push("当前构建产物：" + merged.currentBuildPath + " · SHA-256 " + merged.currentBuildSha256 + (merged.matchesCurrentBuild ? "（与 manifest 一致）" : "（与 manifest 不一致，发布包可能已过期）"));
                    else
                        lines.push("当前构建产物：不可用或尚未构建（仅校验了 manifest 与包的一致性）");
                    for (const diff of merged.differences)
                        lines.push("差异 " + diff.field + "：manifest=" + diff.manifest + " → 当前=" + diff.current);
                    for (const warning of merged.warnings)
                        lines.push("提示：" + warning);
                    for (const issue of merged.issues)
                        lines.push("问题：" + issue);
                    lines.push(signingSummary(merged.signing));
                    return result(lines.join("\n"), { action: "verify", ...merged });
                }
                return result("不认识的 action：" + action + "（可用 pack / verify）", { ok: false, error: "非法 action", projectDir });
            }
            catch (error) {
                return result("esp32_ota_package 失败：" + errorMessage(error), { ok: false, error: errorMessage(error) });
            }
        },
    };
}
/* -------------------------------------------------------------------------- */
/* 汇总导出                                                                    */
/* -------------------------------------------------------------------------- */
export function esp32ProjectToolDefinitions(ctx) {
    return [esp32ConfigTool(ctx), esp32ProjectOpsTool(ctx), esp32PartitionTool(ctx), esp32OtaPackageTool(ctx)];
}
export function registerEsp32ProjectTools(ctx) {
    for (const tool of esp32ProjectToolDefinitions(ctx))
        ctx.tools.register(tool);
}
