/**
 * ESP32 无图形 sdkconfig 事务（sdkconfig / sdkconfig.defaults）。
 *
 * 设计要点：
 * - 纯文本编辑，逐行保留注释、空行与未知行；只改涉及到的键所在的行。
 * - 写入前必须校验键与值；apply 默认关闭（dry-run），真正写入要显式 apply:true。
 * - 目标文件已存在时 apply/restore 必须给出 expectedHash（当前内容 SHA-256），
 *   不一致直接按并发冲突拒绝，不写任何字节。
 * - 覆盖前自动在 ESP32 专属缓存目录做备份：<cache>/config-backups/<projectHash>/。
 * - 原子写：同目录临时文件 + rename；回读校验 SHA-256。
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { esp32CacheRoot } from "./environment.js";
export const CONFIG_TARGETS = ["sdkconfig", "sdkconfig.defaults"];
export function isConfigTarget(value) {
    return value === "sdkconfig" || value === "sdkconfig.defaults";
}
/* -------------------------------------------------------------------------- */
/* 通用：哈希 / 原子写 / 路径归属                                              */
/* -------------------------------------------------------------------------- */
export function sha256Hex(data) {
    return createHash("sha256").update(data).digest("hex");
}
/** 同目录临时文件 + rename，避免写一半留下损坏的 sdkconfig / CSV。 */
export function atomicWriteFile(path, data) {
    const directory = dirname(path);
    mkdirSync(directory, { recursive: true });
    const temp = join(directory, "." + basename(path) + ".dsh-tmp-" + String(process.pid) + "-" + randomBytes(6).toString("hex"));
    try {
        writeFileSync(temp, data);
        renameSync(temp, path);
    }
    finally {
        try {
            rmSync(temp, { force: true });
        }
        catch { /* rename 成功后临时文件已不存在 */ }
    }
}
/** child 在 root 之内（不含 root 本身）时返回相对路径；否则返回 null。 */
export function relativeInside(root, child) {
    const rel = relative(resolve(root), resolve(child));
    if (rel === "" || rel === "." || rel.startsWith("..") || isAbsolute(rel))
        return null;
    return rel;
}
function isRegularFile(path) {
    try {
        return statSync(path).isFile();
    }
    catch {
        return false;
    }
}
function isDirectory(path) {
    try {
        return statSync(path).isDirectory();
    }
    catch {
        return false;
    }
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
export const CONFIG_VALUE_KINDS = ["auto", "string", "int", "hex", "bool", "raw"];
const CONFIG_KEY_RE = /^CONFIG_[A-Za-z_][A-Za-z0-9_]*$/u;
export function validateConfigKey(rawKey) {
    if (typeof rawKey !== "string")
        return { ok: false, error: "配置键必须是字符串" };
    const key = rawKey.trim();
    if (key === "")
        return { ok: false, error: "配置键不能为空" };
    if (!key.startsWith("CONFIG_"))
        return { ok: false, error: "配置键必须以 CONFIG_ 开头：" + key };
    if (key.length > 128)
        return { ok: false, error: "配置键过长（最多 128 字符）：" + key.slice(0, 48) + "…" };
    if (!CONFIG_KEY_RE.test(key))
        return { ok: false, error: "配置键只能包含字母、数字、下划线（CONFIG_ 之后不能以数字开头）：" + key };
    return { ok: true, key };
}
/** 解析 Kconfig 风格的双引号字符串字面量（raw 以 " 开头）；非法返回 null。 */
function parseKconfigQuoted(raw, start) {
    if (raw[start] !== '"')
        return null;
    let out = "";
    let i = start + 1;
    while (i < raw.length) {
        const ch = raw[i];
        if (ch === '"')
            return { text: out, end: i + 1 };
        if (ch === "\\") {
            const next = raw[i + 1];
            if (next === undefined)
                return null;
            if (next === "n")
                out += "\n";
            else if (next === "r")
                out += "\r";
            else if (next === "t")
                out += "\t";
            else if (next === "\\")
                out += "\\";
            else if (next === '"')
                out += '"';
            else
                out += next;
            i += 2;
            continue;
        }
        out += ch;
        i += 1;
    }
    return null;
}
/** 把任意字符串编码为 Kconfig 双引号字面量；控制字符（除 \n \r \t）拒绝。 */
export function quoteKconfigString(text) {
    let out = "";
    for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0;
        if (ch === "\\")
            out += "\\\\";
        else if (ch === '"')
            out += "\\\"";
        else if (ch === "\n")
            out += "\\n";
        else if (ch === "\r")
            out += "\\r";
        else if (ch === "\t")
            out += "\\t";
        else if (code < 0x20 || code === 0x7f)
            return { ok: false, error: "字符串值包含不支持的控制字符（U+" + code.toString(16).padStart(4, "0") + "）" };
        else
            out += ch;
    }
    return { ok: true, raw: '"' + out + '"' };
}
function normalizeInteger(text) {
    if (!/^-?\d+$/u.test(text))
        return { ok: false, error: "不是十进制整数：" + text };
    try {
        const value = BigInt(text);
        if (value < -(2n ** 63n) || value > 2n ** 63n - 1n)
            return { ok: false, error: "整数超出 64 位有符号范围：" + text };
        return { ok: true, raw: value.toString() };
    }
    catch {
        return { ok: false, error: "不是合法的十进制整数：" + text };
    }
}
function normalizeHex(text) {
    const match = /^(?:0[xX])?([0-9a-fA-F]+)$/u.exec(text);
    if (match === null)
        return { ok: false, error: "不是合法的十六进制数：" + text };
    return { ok: true, raw: "0x" + (match[1] ?? "").toLowerCase() };
}
/**
 * 把键与值格式化为 sdkconfig 赋值行。
 * - `# CONFIG_X is not set` / bool false / "n" 表示关闭；
 * - auto：y/n/m 与整数、0x 十六进制按裸值，其余按字符串加引号；已带完整双引号的字面量原样保留；
 * - string 强制加引号并转义；raw 原样写入但校验语法；int/hex/bool 强类型校验。
 */
export function formatConfigAssignment(rawKey, value, kind = "auto") {
    const keyCheck = validateConfigKey(rawKey);
    if (!keyCheck.ok)
        return keyCheck;
    const key = keyCheck.key;
    if (!CONFIG_VALUE_KINDS.includes(kind))
        return { ok: false, error: "不认识的值类型：" + String(kind) + "（可用 auto/string/int/hex/bool/raw）" };
    const unsetResult = () => ({
        ok: true,
        assignment: { key, raw: null, unset: true, line: "# " + key + " is not set" },
    });
    const activeResult = (raw) => ({
        ok: true,
        assignment: { key, raw, unset: false, line: key + "=" + raw },
    });
    if (typeof value === "boolean") {
        if (kind === "string")
            return quoteAndWrap(key, String(value));
        return value ? activeResult("y") : unsetResult();
    }
    if (typeof value === "number") {
        if (!Number.isFinite(value) || !Number.isInteger(value))
            return { ok: false, error: key + " 的数值必须是有限整数" };
        if (kind === "string")
            return quoteAndWrap(key, String(value));
        if (kind === "bool") {
            if (value === 1)
                return activeResult("y");
            if (value === 0)
                return unsetResult();
            return { ok: false, error: key + " 的 bool 值只接受 true/false/y/n/1/0" };
        }
        if (kind === "hex")
            return { ok: false, error: key + " 的 hex 值请用字符串给出，例如 \"0x1000\"" };
        return activeResult(String(value));
    }
    if (typeof value !== "string")
        return { ok: false, error: key + " 的值必须是 string/number/boolean" };
    const text = value;
    function quoteAndWrap(k, str) {
        const quoted = quoteKconfigString(str);
        if (!quoted.ok)
            return { ok: false, error: k + "：" + quoted.error };
        return { ok: true, assignment: { key: k, raw: quoted.raw, unset: false, line: k + "=" + quoted.raw } };
    }
    switch (kind) {
        case "string":
            return quoteAndWrap(key, text);
        case "int": {
            const normalized = normalizeInteger(text.trim());
            if (!normalized.ok)
                return { ok: false, error: key + "：" + normalized.error };
            return activeResult(normalized.raw);
        }
        case "hex": {
            const normalized = normalizeHex(text.trim());
            if (!normalized.ok)
                return { ok: false, error: key + "：" + normalized.error };
            return activeResult(normalized.raw);
        }
        case "bool": {
            const lower = text.trim().toLowerCase();
            if (lower === "y" || lower === "true" || lower === "1")
                return activeResult("y");
            if (lower === "n" || lower === "false" || lower === "0")
                return unsetResult();
            return { ok: false, error: key + " 的 bool 值只接受 y/n/true/false/1/0：" + text };
        }
        case "raw": {
            if (text === "" || text !== text.trim())
                return { ok: false, error: key + " 的 raw 值不能为空或带首尾空白" };
            if (/[\r\n\u0000]/u.test(text))
                return { ok: false, error: key + " 的 raw 值不能包含换行或 NUL" };
            if (text.startsWith('"')) {
                const parsed = parseKconfigQuoted(text, 0);
                if (parsed === null || parsed.end !== text.length)
                    return { ok: false, error: key + " 的 raw 值双引号字面量不完整或转义非法" };
                return activeResult(text);
            }
            if (/^[A-Za-z0-9_.+\/:@-]+$/u.test(text))
                return activeResult(text);
            return { ok: false, error: key + " 的 raw 值只能是不含空白的裸值或完整的双引号字面量：" + text };
        }
        case "auto": {
            if (text === "y")
                return activeResult("y");
            if (text === "n")
                return unsetResult();
            if (text === "m")
                return activeResult("m");
            if (/^-?\d+$/u.test(text)) {
                const normalized = normalizeInteger(text);
                if (!normalized.ok)
                    return { ok: false, error: key + "：" + normalized.error };
                return activeResult(normalized.raw);
            }
            if (/^0[xX][0-9a-fA-F]+$/u.test(text)) {
                const normalized = normalizeHex(text);
                if (!normalized.ok)
                    return { ok: false, error: key + "：" + normalized.error };
                return activeResult(normalized.raw);
            }
            if (text.startsWith('"')) {
                const parsed = parseKconfigQuoted(text, 0);
                if (parsed !== null && parsed.end === text.length)
                    return activeResult(text);
            }
            return quoteAndWrap(key, text);
        }
    }
}
const ACTIVE_LINE_RE = /^\s*(CONFIG_[A-Za-z_][A-Za-z0-9_]*)=(.*)$/u;
const UNSET_LINE_RE = /^\s*#\s*(CONFIG_[A-Za-z_][A-Za-z0-9_]*) is not set\s*$/u;
function classifyLine(line) {
    const unset = UNSET_LINE_RE.exec(line);
    if (unset !== null)
        return { type: "unset", key: unset[1] ?? "" };
    const active = ACTIVE_LINE_RE.exec(line);
    if (active !== null)
        return { type: "active", key: active[1] ?? "", raw: active[2] ?? "" };
    if (line.trim() === "")
        return { type: "blank" };
    if (line.trimStart().startsWith("#"))
        return { type: "comment" };
    return { type: "other" };
}
export function parseSdkconfig(text) {
    let source = text;
    const bom = source.startsWith("\uFEFF");
    if (bom)
        source = source.slice(1);
    const eol = source.includes("\r\n") ? "\r\n" : "\n";
    const trailingNewline = source.endsWith("\n");
    const lines = source === "" ? [] : source.split(/\r?\n/u);
    if (lines.length > 0 && lines[lines.length - 1] === "" && trailingNewline)
        lines.pop();
    const entries = new Map();
    const ordered = [];
    const counts = new Map();
    const unknownLines = [];
    const errors = [];
    const warnings = [];
    let activeCount = 0;
    let unsetCount = 0;
    let commentCount = 0;
    let blankCount = 0;
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        const lineNumber = index + 1;
        const classified = classifyLine(line);
        if (classified.type === "active") {
            const state = { key: classified.key, kind: "active", raw: classified.raw, line, lineNumber };
            entries.set(classified.key, state);
            ordered.push(state);
            counts.set(classified.key, (counts.get(classified.key) ?? 0) + 1);
            activeCount += 1;
        }
        else if (classified.type === "unset") {
            const state = { key: classified.key, kind: "unset", raw: null, line, lineNumber };
            entries.set(classified.key, state);
            ordered.push(state);
            counts.set(classified.key, (counts.get(classified.key) ?? 0) + 1);
            unsetCount += 1;
        }
        else if (classified.type === "comment") {
            commentCount += 1;
        }
        else if (classified.type === "blank") {
            blankCount += 1;
        }
        else {
            unknownLines.push(lineNumber);
            if (/^\s*CONFIG_[A-Za-z0-9_]*/u.test(line) && line.includes("=")) {
                errors.push("第 " + String(lineNumber) + " 行看起来像配置赋值但格式非法：" + line.trim().slice(0, 80));
            }
        }
    }
    const duplicates = [];
    for (const [key, count] of counts) {
        if (count > 1)
            duplicates.push(key);
    }
    if (duplicates.length > 0)
        warnings.push("存在重复定义的键（以最后一处为准，编辑时只保留一处）：" + duplicates.join(", "));
    if (unknownLines.length > 0)
        warnings.push("保留了 " + String(unknownLines.length) + " 行未知格式内容（第 " + unknownLines.slice(0, 12).join(",") + " 行）");
    return {
        lines, entries, ordered, duplicates, unknownLines, activeCount, unsetCount, commentCount, blankCount,
        bom, eol, trailingNewline, errors, warnings,
    };
}
/** 解码活动赋值的原始值，供 get / 报告展示。 */
export function decodeConfigValue(raw) {
    if (raw === "y")
        return { type: "bool", value: true };
    if (raw === "n")
        return { type: "bool", value: false };
    if (raw === "m")
        return { type: "raw", value: "m" };
    if (/^-?\d+$/u.test(raw)) {
        const number = Number(raw);
        return { type: "int", value: Number.isSafeInteger(number) ? number : raw };
    }
    if (/^0[xX][0-9a-fA-F]+$/u.test(raw)) {
        const number = Number(raw);
        return { type: "hex", value: Number.isSafeInteger(number) ? number : raw };
    }
    if (raw.startsWith('"')) {
        const parsed = parseKconfigQuoted(raw, 0);
        if (parsed !== null && parsed.end === raw.length)
            return { type: "string", value: parsed.text };
    }
    return { type: "raw", value: raw };
}
/** 某个键状态的展示行；不存在返回 ""。 */
export function stateLine(state) {
    if (state === undefined)
        return "";
    return state.kind === "unset" ? "# " + state.key + " is not set" : state.key + "=" + (state.raw ?? "");
}
/** 按有效键状态比较两份文本（键集合增删改）。 */
export function diffConfigValues(beforeText, afterText) {
    const before = parseSdkconfig(beforeText);
    const after = parseSdkconfig(afterText);
    const changes = [];
    const seen = new Set();
    for (const state of before.ordered) {
        const key = state.key;
        if (seen.has(key))
            continue;
        seen.add(key);
        const beforeLine = stateLine(before.entries.get(key));
        const afterLine = stateLine(after.entries.get(key));
        if (beforeLine !== afterLine) {
            changes.push({ key, action: after.entries.has(key) ? "updated" : "removed", before: beforeLine, after: afterLine });
        }
    }
    for (const state of after.ordered) {
        const key = state.key;
        if (seen.has(key))
            continue;
        seen.add(key);
        if (!before.entries.has(key))
            changes.push({ key, action: "added", before: "", after: stateLine(after.entries.get(key)) });
    }
    return changes;
}
function serializeLines(lines, parsed, originalText) {
    if (lines.length === 0)
        return "";
    const newline = parsed.trailingNewline || originalText === "" ? parsed.eol : "";
    return (parsed.bom ? "\uFEFF" : "") + lines.join(parsed.eol) + newline;
}
/**
 * 计算一次 set/unset 事务（纯函数，不读写磁盘）。
 * `unsetKeys` 语义：sdkconfig 写成 `# CONFIG_X is not set`；sdkconfig.defaults 直接移除覆盖行。
 */
export function planConfigTransaction(text, target, edits, unsetKeys = []) {
    const parsed = parseSdkconfig(text);
    const beforeHash = sha256Hex(text);
    const errors = [...parsed.errors];
    const warnings = [...parsed.warnings];
    const changes = [];
    const unchangedKeys = [];
    const fail = () => ({
        target, ok: false, beforeHash, afterHash: beforeHash, beforeText: text, afterText: text,
        changes: [], unchangedKeys: [], errors, warnings, duplicateKeys: parsed.duplicates, unknownLines: parsed.unknownLines,
    });
    const seenKeys = new Set();
    const formattedEdits = [];
    for (const edit of edits) {
        const formatted = formatConfigAssignment(edit.key, edit.value, edit.kind ?? "auto");
        if (!formatted.ok) {
            errors.push(formatted.error);
            continue;
        }
        const key = formatted.assignment.key;
        if (seenKeys.has(key)) {
            errors.push("同一事务里重复设置同一个键：" + key);
            continue;
        }
        seenKeys.add(key);
        formattedEdits.push({ key, assignment: formatted.assignment });
    }
    const normalizedUnsets = [];
    for (const rawKey of unsetKeys) {
        const check = validateConfigKey(rawKey);
        if (!check.ok) {
            errors.push(check.error);
            continue;
        }
        if (seenKeys.has(check.key)) {
            errors.push("同一事务里同时 set 与 unset 同一个键：" + check.key);
            continue;
        }
        seenKeys.add(check.key);
        normalizedUnsets.push(check.key);
    }
    if (errors.length > 0)
        return fail();
    const lines = [...parsed.lines];
    const indicesForKey = (key) => {
        const result = [];
        for (let i = 0; i < lines.length; i += 1) {
            const c = classifyLine(lines[i] ?? "");
            if ((c.type === "active" || c.type === "unset") && c.key === key)
                result.push(i);
        }
        return result;
    };
    const currentState = (key) => {
        const scan = parseSdkconfig(serializeLines(lines, parsed, text));
        return scan.entries.get(key);
    };
    for (const item of formattedEdits) {
        const { key, assignment } = item;
        const before = stateLine(currentState(key));
        const indices = indicesForKey(key);
        const current = currentState(key);
        const same = current !== undefined && ((assignment.unset && current.kind === "unset") || (!assignment.unset && current.kind === "active" && current.raw === assignment.raw));
        if (same) {
            unchangedKeys.push(key);
            changes.push({ key, action: "unchanged", before, after: before });
            continue;
        }
        if (indices.length === 0) {
            lines.push(assignment.line);
            changes.push({ key, action: "added", before: "", after: assignment.line });
        }
        else {
            lines[indices[0]] = assignment.line;
            for (let n = indices.length - 1; n >= 1; n -= 1)
                lines.splice(indices[n], 1);
            changes.push({ key, action: "updated", before, after: assignment.line });
        }
    }
    for (const key of normalizedUnsets) {
        const before = stateLine(currentState(key));
        const indices = indicesForKey(key);
        const current = currentState(key);
        if (target === "sdkconfig") {
            const marker = "# " + key + " is not set";
            if (indices.length === 0 || (indices.length === 1 && current?.kind === "unset")) {
                unchangedKeys.push(key);
                changes.push({ key, action: "unchanged", before, after: before });
                continue;
            }
            if (indices.length > 0) {
                lines[indices[0]] = marker;
                for (let n = indices.length - 1; n >= 1; n -= 1)
                    lines.splice(indices[n], 1);
            }
            else {
                lines.push(marker);
            }
            changes.push({ key, action: "updated", before, after: marker });
        }
        else {
            if (indices.length === 0) {
                unchangedKeys.push(key);
                changes.push({ key, action: "unchanged", before: "", after: "" });
                continue;
            }
            for (let n = indices.length - 1; n >= 0; n -= 1)
                lines.splice(indices[n], 1);
            changes.push({ key, action: "removed", before, after: "" });
        }
    }
    const afterText = serializeLines(lines, parsed, text);
    return {
        target,
        ok: true,
        beforeHash,
        afterHash: sha256Hex(afterText),
        beforeText: text,
        afterText,
        changes,
        unchangedKeys,
        errors,
        warnings,
        duplicateKeys: parsed.duplicates,
        unknownLines: parsed.unknownLines,
    };
}
export function configFilePath(projectDir, target) {
    return join(resolve(projectDir), target);
}
export function readConfigState(projectDir, target) {
    const dir = resolve(projectDir);
    const path = join(dir, target);
    if (existsSync(path) && isDirectory(path))
        throw new Error(target + " 是目录而不是文件：" + path);
    const exists = isRegularFile(path);
    const text = exists ? readFileSync(path, "utf8") : "";
    const parsed = parseSdkconfig(text);
    return {
        projectDir: dir,
        target,
        path,
        exists,
        text,
        sha256: exists ? sha256Hex(text) : null,
        bytes: exists ? Buffer.byteLength(text, "utf8") : 0,
        parsed,
    };
}
export function checkExpectedHash(currentHash, expectedHash) {
    const expected = typeof expectedHash === "string" ? expectedHash.trim().toLowerCase() : "";
    if (currentHash === null) {
        if (expected !== "" && expected !== "absent") {
            return { ok: false, error: "目标文件当前不存在，但 expectedHash 不是 \"absent\"：" + String(expectedHash) + "（可能已被其它操作创建或删除）" };
        }
        return { ok: true };
    }
    if (expected === "") {
        return { ok: false, error: "目标文件已存在，写入前必须提供 expectedHash（当前内容 SHA-256：" + currentHash + "）；请先 get 读取当前哈希后再提交，避免覆盖并发修改" };
    }
    if (expected !== currentHash) {
        return { ok: false, error: "并发冲突：expectedHash " + expected + " 与当前文件 SHA-256 " + currentHash + " 不一致，未写入任何内容" };
    }
    return { ok: true };
}
export const BACKUP_ID_RE = /^[0-9A-Za-z][0-9A-Za-z_-]{5,80}$/u;
const BACKUP_KINDS = ["config", "partition"];
function resolveCacheRoot(options) {
    if (options.cacheRoot !== undefined && options.cacheRoot.trim() !== "")
        return resolve(options.cacheRoot);
    return esp32CacheRoot(options.env ?? process.env);
}
/** 工程路径指纹（Windows 路径大小写不敏感），备份目录按它隔离。 */
export function projectHashFor(projectDir) {
    const normalized = resolve(projectDir).replace(/\\/gu, "/");
    return sha256Hex(process.platform === "win32" ? normalized.toLowerCase() : normalized).slice(0, 24);
}
export function backupDirectory(options) {
    const root = resolveCacheRoot(options);
    const folder = options.backupKind === "config" ? "config-backups" : "partition-backups";
    return join(root, folder, projectHashFor(options.projectDir));
}
function backupStamp(date) {
    const iso = date.toISOString();
    return iso.slice(0, 19).replace(/[-:]/gu, "").replace("T", "-");
}
export function createBackup(options) {
    const projectDir = resolve(options.projectDir);
    const directory = backupDirectory(options);
    mkdirSync(directory, { recursive: true });
    const sha256 = sha256Hex(options.content);
    const bytes = Buffer.byteLength(options.content, "utf8");
    const stamp = backupStamp(options.now ?? new Date());
    let backupId = "";
    let record = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
        backupId = stamp + "-" + randomBytes(4).toString("hex");
        record = {
            schema: 1,
            kind: "dsh-firmware.esp32.backup",
            backupKind: options.backupKind,
            backupId,
            projectDir,
            projectHash: projectHashFor(projectDir),
            target: options.target,
            label: options.label ?? "manual",
            createdAt: (options.now ?? new Date()).toISOString(),
            sha256,
            bytes,
            content: options.content,
        };
        const path = join(directory, backupId + ".json");
        if (!existsSync(path)) {
            atomicWriteFile(path, JSON.stringify(record, null, 2) + "\n");
            return record;
        }
    }
    throw new Error("无法生成唯一备份 ID（重试 8 次仍冲突）");
}
export function summarizeBackup(record) {
    return {
        backupId: record.backupId,
        backupKind: record.backupKind,
        target: record.target,
        label: record.label,
        createdAt: record.createdAt,
        sha256: record.sha256,
        bytes: record.bytes,
    };
}
export function listBackups(options) {
    const directory = backupDirectory(options);
    const backups = [];
    const skipped = [];
    if (!isDirectory(directory))
        return { backups, skipped };
    for (const name of readdirSync(directory)) {
        if (!name.endsWith(".json"))
            continue;
        const path = join(directory, name);
        try {
            const parsed = JSON.parse(readFileSync(path, "utf8"));
            if (parsed.schema !== 1 || parsed.kind !== "dsh-firmware.esp32.backup" || parsed.backupKind !== options.backupKind ||
                typeof parsed.backupId !== "string" || typeof parsed.target !== "string" || typeof parsed.label !== "string" ||
                typeof parsed.createdAt !== "string" || typeof parsed.sha256 !== "string" || typeof parsed.bytes !== "number" ||
                typeof parsed.content !== "string" || typeof parsed.projectHash !== "string" ||
                parsed.projectHash !== projectHashFor(options.projectDir) || parsed.backupId + ".json" !== name) {
                skipped.push(name);
                continue;
            }
            backups.push(summarizeBackup(parsed));
        }
        catch {
            skipped.push(name);
        }
    }
    backups.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return { backups, skipped };
}
export function readBackup(options) {
    const backupId = typeof options.backupId === "string" ? options.backupId.trim() : "";
    if (!BACKUP_ID_RE.test(backupId))
        return { ok: false, error: "backupId 格式非法：" + String(options.backupId).slice(0, 80) };
    const directory = backupDirectory(options);
    const path = resolve(directory, backupId + ".json");
    const rel = relative(resolve(directory), path);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel) || rel.includes("/") || rel.includes("\\")) {
        return { ok: false, error: "backupId 解析后的路径越出备份目录，已拒绝" };
    }
    if (!isRegularFile(path))
        return { ok: false, error: "备份不存在：" + backupId };
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(path, "utf8"));
    }
    catch (error) {
        return { ok: false, error: "备份文件不是合法 JSON：" + errorMessage(error) };
    }
    if (parsed.schema !== 1 || parsed.kind !== "dsh-firmware.esp32.backup")
        return { ok: false, error: "备份文件 schema/kind 不匹配" };
    if (parsed.backupKind !== options.backupKind)
        return { ok: false, error: "备份类型不匹配：期望 " + options.backupKind + "，实际 " + String(parsed.backupKind) };
    if (typeof parsed.content !== "string" || typeof parsed.sha256 !== "string" || typeof parsed.bytes !== "number" || typeof parsed.projectHash !== "string" || typeof parsed.target !== "string" || typeof parsed.backupId !== "string" || typeof parsed.label !== "string" || typeof parsed.createdAt !== "string") {
        return { ok: false, error: "备份记录字段不完整" };
    }
    const projectDir = resolve(options.projectDir);
    if (typeof parsed.projectDir !== "string" || resolve(parsed.projectDir) !== projectDir) {
        return { ok: false, error: "备份归属校验失败：该备份不属于当前工程 " + projectDir };
    }
    if (parsed.projectHash !== projectHashFor(projectDir))
        return { ok: false, error: "备份归属校验失败：projectHash 与当前工程不一致" };
    if (parsed.backupId !== backupId)
        return { ok: false, error: "备份记录中的 backupId 与文件名不一致" };
    if (options.target !== undefined && parsed.target !== options.target)
        return { ok: false, error: "备份目标不匹配：期望 " + options.target + "，实际 " + parsed.target };
    const actualSha = sha256Hex(parsed.content);
    if (actualSha !== parsed.sha256)
        return { ok: false, error: "备份内容 SHA-256 与其记录不一致，备份可能已损坏" };
    if (Buffer.byteLength(parsed.content, "utf8") !== parsed.bytes)
        return { ok: false, error: "备份内容长度与其记录不一致，备份可能已损坏" };
    return { ok: true, record: parsed, path };
}
export function applyConfigChanges(options) {
    const projectDir = resolve(options.projectDir);
    const target = options.target;
    const path = configFilePath(projectDir, target);
    const state = readConfigState(projectDir, target);
    const unsetKeys = options.unsetKeys ?? [];
    const plan = planConfigTransaction(state.text, target, options.edits, unsetKeys);
    const dryRun = options.apply !== true;
    const base = {
        dryRun, projectDir, target, path,
        beforeHash: state.sha256,
        changes: plan.changes,
        unchangedKeys: plan.unchangedKeys,
        warnings: plan.warnings,
        bytesBefore: state.bytes,
    };
    if (!plan.ok) {
        return {
            ...base, ok: false, applied: false, unchanged: false, afterHash: plan.afterHash,
            errors: plan.errors, backupId: null, bytesAfter: state.bytes,
        };
    }
    const semanticChanges = plan.changes.filter((change) => change.action !== "unchanged");
    const unchanged = semanticChanges.length === 0 || plan.afterHash === plan.beforeHash;
    if (dryRun) {
        return {
            ...base, ok: true, applied: false, unchanged, afterHash: plan.afterHash,
            errors: [], backupId: null, bytesAfter: Buffer.byteLength(plan.afterText, "utf8"),
        };
    }
    const expected = checkExpectedHash(state.sha256, options.expectedHash);
    if (!expected.ok) {
        return {
            ...base, ok: false, applied: false, unchanged, afterHash: plan.afterHash,
            errors: [expected.error], backupId: null, bytesAfter: state.bytes,
        };
    }
    if (unchanged) {
        return {
            ...base, ok: true, applied: false, unchanged: true, afterHash: state.sha256 ?? plan.afterHash,
            errors: [], backupId: null, bytesAfter: state.bytes,
        };
    }
    let backupId = null;
    try {
        if (state.exists) {
            const label = options.label ?? (options.edits.length > 0 && unsetKeys.length > 0 ? "auto-edit" : options.edits.length > 0 ? "auto-set" : "auto-unset");
            const record = createBackup({
                cacheRoot: options.cacheRoot, env: options.env, backupKind: "config", projectDir, target, content: state.text, label,
            });
            backupId = record.backupId;
        }
        atomicWriteFile(path, plan.afterText);
        const reread = readFileSync(path, "utf8");
        if (sha256Hex(reread) !== plan.afterHash) {
            return {
                ...base, ok: false, applied: false, unchanged: false, afterHash: plan.afterHash,
                errors: ["写入后回读校验失败：文件哈希与预期不一致"], backupId, bytesAfter: state.bytes,
            };
        }
        return {
            ...base, ok: true, applied: true, unchanged: false, afterHash: plan.afterHash,
            errors: [], backupId, bytesAfter: Buffer.byteLength(plan.afterText, "utf8"),
        };
    }
    catch (error) {
        return {
            ...base, ok: false, applied: false, unchanged: false, afterHash: plan.afterHash,
            errors: ["写入失败：" + errorMessage(error)], backupId, bytesAfter: state.bytes,
        };
    }
}
export function restoreConfigBackup(options) {
    const projectDir = resolve(options.projectDir);
    const loaded = readBackup({ cacheRoot: options.cacheRoot, env: options.env, backupKind: "config", projectDir, backupId: options.backupId });
    const fallbackTarget = isConfigTarget(options.target) ? options.target : "sdkconfig";
    const fallbackPath = configFilePath(projectDir, fallbackTarget);
    if (!loaded.ok) {
        return {
            ok: false, applied: false, dryRun: options.apply !== true, unchanged: false, projectDir,
            target: fallbackTarget, path: fallbackPath, beforeHash: null, afterHash: "",
            changes: [], unchangedKeys: [], warnings: [], errors: [loaded.error], backupId: options.backupId,
            bytesBefore: 0, bytesAfter: 0, backupPath: null, preRestoreBackupId: null,
        };
    }
    const record = loaded.record;
    if (!isConfigTarget(record.target)) {
        return {
            ok: false, applied: false, dryRun: options.apply !== true, unchanged: false, projectDir,
            target: fallbackTarget, path: fallbackPath, beforeHash: null, afterHash: "", changes: [], unchangedKeys: [],
            warnings: [], errors: ["备份记录里的目标不是 sdkconfig / sdkconfig.defaults：" + record.target], backupId: record.backupId,
            bytesBefore: 0, bytesAfter: 0, backupPath: loaded.path, preRestoreBackupId: null,
        };
    }
    const target = record.target;
    const path = configFilePath(projectDir, target);
    if (options.target !== undefined && options.target !== target) {
        return {
            ok: false, applied: false, dryRun: options.apply !== true, unchanged: false, projectDir, target, path,
            beforeHash: null, afterHash: record.sha256, changes: [], unchangedKeys: [], warnings: [],
            errors: ["备份目标不匹配：备份属于 " + target + "，请求恢复的是 " + options.target], backupId: record.backupId,
            bytesBefore: 0, bytesAfter: 0, backupPath: loaded.path, preRestoreBackupId: null,
        };
    }
    const state = readConfigState(projectDir, target);
    const changes = diffConfigValues(state.text, record.content);
    const unchanged = state.exists && state.sha256 === record.sha256;
    const dryRun = options.apply !== true;
    const base = {
        projectDir, target, path, dryRun, unchanged, beforeHash: state.sha256, afterHash: record.sha256,
        changes, unchangedKeys: [], warnings: [], bytesBefore: state.bytes, bytesAfter: record.bytes,
        backupId: record.backupId, backupPath: loaded.path,
    };
    if (dryRun) {
        return { ...base, ok: true, applied: false, errors: [], preRestoreBackupId: null };
    }
    const expected = checkExpectedHash(state.sha256, options.expectedHash);
    if (!expected.ok) {
        return { ...base, ok: false, applied: false, errors: [expected.error], preRestoreBackupId: null };
    }
    if (unchanged) {
        return { ...base, ok: true, applied: false, errors: [], preRestoreBackupId: null };
    }
    let preRestoreBackupId = null;
    try {
        if (state.exists) {
            preRestoreBackupId = createBackup({
                cacheRoot: options.cacheRoot, env: options.env, backupKind: "config", projectDir, target,
                content: state.text, label: options.label ?? "auto-pre-restore",
            }).backupId;
        }
        atomicWriteFile(path, record.content);
        const reread = readFileSync(path, "utf8");
        if (sha256Hex(reread) !== record.sha256) {
            return { ...base, ok: false, applied: false, errors: ["恢复后回读校验失败：文件哈希与备份不一致"], preRestoreBackupId };
        }
        return { ...base, ok: true, applied: true, errors: [], preRestoreBackupId };
    }
    catch (error) {
        return { ...base, ok: false, applied: false, errors: ["恢复失败：" + errorMessage(error)], preRestoreBackupId };
    }
}
export function configEntryView(state) {
    if (state.kind === "unset") {
        return { key: state.key, kind: "unset", line: state.lineNumber, raw: null, value: false, valueType: "unset" };
    }
    const decoded = decodeConfigValue(state.raw ?? "");
    return { key: state.key, kind: "active", line: state.lineNumber, raw: state.raw, value: decoded.value, valueType: decoded.type };
}
export function validateConfigText(text, target) {
    const parsed = parseSdkconfig(text);
    const errors = [...parsed.errors];
    // defaults 里的 `# CONFIG_X is not set` 是合法覆盖写法，与 sdkconfig 一样只统计，不报错。
    const unsetCount = parsed.unsetCount;
    const warnings = [...parsed.warnings];
    if (target === "sdkconfig" && parsed.activeCount === 0 && parsed.unsetCount === 0 && parsed.unknownLines.length === 0 && text.trim() !== "") {
        warnings.push("文件中没有任何 CONFIG_ 配置项");
    }
    return {
        ok: errors.length === 0,
        target, errors, warnings, activeCount: parsed.activeCount, unsetCount,
        unknownLines: parsed.unknownLines, duplicates: parsed.duplicates,
    };
}
