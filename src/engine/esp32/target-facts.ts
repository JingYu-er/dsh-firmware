/**
 * ESP32 target 只读事实：从已安装的官方 ESP-IDF / esptool 源文件现场派生。
 *
 * 这里保存的是某个 IDF 版本下 target 的编译期声明值，不是实测芯片能力表，也不代表
 * 本插件已在该芯片上做过硬件验收。事实只来自真实源文件；无法解析时报告原因，不补默认值。
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { esp32CacheRoot } from "./environment.js";
import type { EnvRecord } from "./environment.js";

export interface EspTargetSourceFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface EspTargetMemoryRegion {
  readonly name: string;
  readonly lowMacro: string;
  readonly highMacro: string;
  readonly start: number;
  readonly end: number;
  readonly sizeBytes: number;
}

export interface EspTargetFacts {
  readonly schema: 1;
  readonly kind: "dsh-firmware.esp32.target-facts";
  readonly target: string;
  readonly idfVersion: string;
  readonly idfRoot: string;
  readonly supportedByInstalledIdf: true;
  /** true 表示只出现在已安装 IDF 的 PREVIEW_TARGETS，不属于正式支持列表。 */
  readonly preview: boolean;
  readonly architecture: string;
  readonly toolchainPrefix: string;
  readonly socCaps: Readonly<Record<string, number>>;
  readonly unparsedSocCapMacros: readonly string[];
  readonly memory: readonly EspTargetMemoryRegion[];
  readonly sources: readonly EspTargetSourceFile[];
  readonly generatedAt: string;
  readonly integrity: { readonly algorithm: "sha256"; readonly digest: string };
}

export type EspTargetFactsResult =
  | { readonly ok: true; readonly facts: EspTargetFacts }
  | { readonly ok: false; readonly error: string; readonly issues: readonly string[] };

export interface EsptoolTargetAlias {
  readonly target: string;
  readonly module: string;
  readonly family: string;
  readonly aliases: readonly string[];
  readonly source: string;
  readonly sha256: string;
}

export interface EsptoolTargetMap {
  readonly targets: readonly EsptoolTargetAlias[];
  readonly skipped: readonly string[];
}

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** 与对象键插入顺序无关的确定性 JSON，供缓存完整性校验使用。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((item) => canonicalJson(item)).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

function withoutIntegrity(facts: EspTargetFacts | Omit<EspTargetFacts, "integrity">): Record<string, unknown> {
  const { integrity: _integrity, ...payload } = facts as EspTargetFacts;
  return payload;
}

export function espTargetFactsDigest(facts: EspTargetFacts | Omit<EspTargetFacts, "integrity">): string {
  return sha256(canonicalJson(withoutIntegrity(facts)));
}

/** 从官方 tools/cmake/version.cmake 读取语义版本，返回 vMAJOR.MINOR.PATCH。 */
export function parseIdfCmakeVersion(text: string): string | null {
  const part = (name: string): string | undefined => new RegExp("set\\(" + name + "\\s+(\\d+)\\)", "u").exec(text)?.[1];
  const major = part("IDF_VERSION_MAJOR");
  const minor = part("IDF_VERSION_MINOR");
  const patch = part("IDF_VERSION_PATCH");
  return major !== undefined && minor !== undefined && patch !== undefined ? "v" + major + "." + minor + "." + patch : null;
}

/** 读取 idf_py_actions/constants.py 里的字符串列表，不用手写 target 名称。 */
export function parsePythonStringList(text: string, variable: string): string[] {
  const body = new RegExp("^" + variable + "\\s*=\\s*\\[([\\s\\S]*?)\\]", "mu").exec(text)?.[1];
  if (body === undefined) return [];
  return [...body.matchAll(/['"]([A-Za-z0-9_-]+)['"]/gu)].map((match) => match[1]!).filter((item, index, all) => all.indexOf(item) === index);
}

/** 只计算字面量整数（含 U/L 后缀、括号、十六进制与二进制）；变量表达式一律不执行。 */
export function parseCIntegerLiteral(input: string): number | null {
  let text = input.trim();
  for (let changed = true; changed;) {
    changed = false;
    const withoutSuffix = text.replace(/[uUlL]+$/u, "").trim();
    if (withoutSuffix !== text) { text = withoutSuffix; changed = true; }
    if (text.startsWith("(") && text.endsWith(")")) {
      let depth = 0;
      let wrapsWhole = true;
      for (let index = 0; index < text.length; index++) {
        if (text[index] === "(") depth++;
        else if (text[index] === ")") depth--;
        if (depth === 0 && index < text.length - 1) { wrapsWhole = false; break; }
      }
      if (wrapsWhole && depth === 0) { text = text.slice(1, -1).trim(); changed = true; }
    }
  }
  let value: number;
  if (/^0[xX][0-9a-fA-F]+$/u.test(text)) value = Number.parseInt(text.slice(2), 16);
  else if (/^0[bB][01]+$/u.test(text)) value = Number.parseInt(text.slice(2), 2);
  else if (/^[0-9]+$/u.test(text)) value = Number.parseInt(text, 10);
  else return null;
  return Number.isSafeInteger(value) ? value : null;
}

function stripCComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/\/\/[^\r\n]*/gu, " ");
}

/** 解析 soc_caps.h 的数值事实；不能安全求值的宏名保留在 unparsed 中。 */
export function parseSocCapabilityMacros(text: string): { values: Record<string, number>; unparsed: string[] } {
  const raw: Record<string, number> = {};
  const unparsed: string[] = [];
  for (const line of stripCComments(text).replace(/\\\r?\n/gu, " ").split(/\r?\n/u)) {
    const match = /^\s*#define\s+(SOC_[A-Z0-9_]+)\s+(.+)$/u.exec(line);
    if (match === null || match[1] === undefined || match[2] === undefined) continue;
    const value = parseCIntegerLiteral(match[2]);
    if (value === null) unparsed.push(match[1]);
    else raw[match[1]] = value;
  }
  const values: Record<string, number> = {};
  for (const key of Object.keys(raw).sort()) values[key] = raw[key]!;
  return { values, unparsed: unparsed.sort() };
}

/** 从 soc.h 的 *_LOW / *_HIGH 地址常量派生内存地址区间，不把区间擅自解释为可用容量。 */
export function parseSocMemoryRegions(text: string): EspTargetMemoryRegion[] {
  const constants = new Map<string, number>();
  for (const line of stripCComments(text).split(/\r?\n/u)) {
    const match = /^\s*#define\s+(SOC_[A-Z0-9_]+)\s+(.+)$/u.exec(line);
    if (match === null || match[1] === undefined || match[2] === undefined) continue;
    const value = parseCIntegerLiteral(match[2]);
    if (value !== null) constants.set(match[1], value);
  }
  const regions: EspTargetMemoryRegion[] = [];
  for (const lowMacro of [...constants.keys()].sort()) {
    if (!lowMacro.endsWith("_LOW")) continue;
    const highMacro = lowMacro.slice(0, -4) + "_HIGH";
    const start = constants.get(lowMacro)!;
    const end = constants.get(highMacro);
    if (end === undefined || end < start) continue;
    regions.push({ name: lowMacro.slice(4, -4), lowMacro, highMacro, start, end, sizeBytes: end - start });
  }
  return regions.sort((a, b) => a.start - b.start || a.name.localeCompare(b.name));
}

function readRequired(root: string, relative: string, issues: string[]): Buffer | null {
  const path = join(root, ...relative.split("/"));
  try {
    return readFileSync(path);
  } catch (error) {
    issues.push(relative + "：" + (error instanceof Error ? error.message : String(error)));
    return null;
  }
}

/** 现场读取 ESP-IDF 的 target 定义、编译工具链前缀、soc_caps.h、soc.h。失败不套用其它 target。 */
export function deriveEspTargetFacts(idfRootInput: string, target: string, now = new Date()): EspTargetFactsResult {
  const issues: string[] = [];
  const root = resolve(idfRootInput);
  if (!/^[a-z][a-z0-9]*$/u.test(target)) return { ok: false, error: "非法 ESP-IDF target：" + target, issues: ["target 只能是小写字母与数字"] };
  if (!existsSync(root)) return { ok: false, error: "ESP-IDF 目录不存在：" + root, issues: ["未找到 IDF 根目录"] };
  const files = [
    "tools/cmake/version.cmake",
    "tools/idf_py_actions/constants.py",
    "tools/cmake/toolchain-" + target + ".cmake",
    "components/soc/" + target + "/include/soc/soc_caps.h",
    "components/soc/" + target + "/include/soc/soc.h",
  ];
  const buffers = files.map((relative) => readRequired(root, relative, issues));
  if (buffers.some((item) => item === null)) return { ok: false, error: "ESP32 target 事实源不完整：" + issues.join("；"), issues };
  const [versionBuffer, constantsBuffer, toolchainBuffer, capsBuffer, socBuffer] = buffers as Buffer[];
  const idfVersion = parseIdfCmakeVersion(versionBuffer!.toString("utf8"));
  if (idfVersion === null) issues.push("无法从 tools/cmake/version.cmake 解析 IDF_VERSION_MAJOR/MINOR/PATCH");
  const constantsText = constantsBuffer!.toString("utf8");
  const supported = parsePythonStringList(constantsText, "SUPPORTED_TARGETS");
  const previewTargets = parsePythonStringList(constantsText, "PREVIEW_TARGETS");
  if (supported.length === 0) issues.push("无法从 idf_py_actions/constants.py 解析 SUPPORTED_TARGETS");
  else if (!supported.includes(target) && !previewTargets.includes(target)) issues.push("已安装 ESP-IDF 的正式/预览列表均不含 target：" + target + "；正式列表：" + supported.join(", ") + "；预览列表：" + previewTargets.join(", "));
  const prefix = /set\s*\(\s*_CMAKE_TOOLCHAIN_PREFIX\s+([A-Za-z0-9_.-]+)\s*\)/u.exec(toolchainBuffer!.toString("utf8"))?.[1] ?? null;
  if (prefix === null) issues.push("无法从 toolchain-" + target + ".cmake 解析 _CMAKE_TOOLCHAIN_PREFIX");
  const architecture = prefix?.startsWith("xtensa-") ? "xtensa" : prefix?.startsWith("riscv") ? "riscv" : prefix?.split("-")[0] ?? null;
  if (architecture === null) issues.push("无法判断 target 架构");
  const caps = parseSocCapabilityMacros(capsBuffer!.toString("utf8"));
  if (Object.keys(caps.values).length === 0) issues.push("soc_caps.h 未解析出任何数值宏");
  const memory = parseSocMemoryRegions(socBuffer!.toString("utf8"));
  if (memory.length === 0) issues.push("soc.h 未解析出成对的 *_LOW / *_HIGH 内存地址区间");
  if (issues.length > 0 || idfVersion === null || prefix === null || architecture === null) {
    return { ok: false, error: "无法从已安装 ESP-IDF 派生 " + target + " 事实：" + issues.join("；"), issues };
  }
  const sources: EspTargetSourceFile[] = files.map((path, index) => ({ path, bytes: buffers[index]!.length, sha256: sha256(buffers[index]!) }));
  const payload: Omit<EspTargetFacts, "integrity"> = {
    schema: 1,
    kind: "dsh-firmware.esp32.target-facts",
    target,
    idfVersion,
    idfRoot: root,
    supportedByInstalledIdf: true,
    preview: !supported.includes(target) && previewTargets.includes(target),
    architecture,
    toolchainPrefix: prefix,
    socCaps: caps.values,
    unparsedSocCapMacros: caps.unparsed,
    memory,
    sources,
    generatedAt: now.toISOString(),
  };
  const facts: EspTargetFacts = { ...payload, integrity: { algorithm: "sha256", digest: espTargetFactsDigest(payload) } };
  return { ok: true, facts };
}

function validFactsShape(value: unknown): value is EspTargetFacts {
  if (value === null || typeof value !== "object") return false;
  const item = value as Partial<EspTargetFacts>;
  return item.schema === 1 && item.kind === "dsh-firmware.esp32.target-facts" && typeof item.target === "string" && typeof item.idfVersion === "string"
    && typeof item.idfRoot === "string" && typeof item.architecture === "string" && typeof item.toolchainPrefix === "string"
    && typeof item.preview === "boolean" && item.socCaps !== null && typeof item.socCaps === "object" && Array.isArray(item.sources) && Array.isArray(item.memory)
    && item.integrity !== null && typeof item.integrity === "object" && item.integrity.algorithm === "sha256" && typeof item.integrity.digest === "string";
}

export function targetFactsDir(env: EnvRecord = process.env): string {
  return join(esp32CacheRoot(env), "targets");
}

export function targetFactsPath(idfVersion: string, target: string, env: EnvRecord = process.env): string {
  const safeVersion = idfVersion.replace(/[^A-Za-z0-9._-]/gu, "_");
  const safeTarget = target.replace(/[^A-Za-z0-9_-]/gu, "_");
  return join(targetFactsDir(env), safeVersion, safeTarget + ".json");
}

export function writeEspTargetFacts(facts: EspTargetFacts, env: EnvRecord = process.env): string {
  const path = targetFactsPath(facts.idfVersion, facts.target, env);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(facts, null, 2) + "\n", "utf8");
  return path;
}

/** 检查缓存自身摘要，并可对照指定 IDF 根重新哈希源文件，发现篡改、旧代码生成或源已变更。 */
export function verifyEspTargetFacts(facts: EspTargetFacts, expectedRoot = facts.idfRoot): string[] {
  const issues: string[] = [];
  if (facts.integrity.digest !== espTargetFactsDigest(facts)) issues.push("target 事实完整性摘要不匹配");
  const root = resolve(expectedRoot);
  if (root !== resolve(facts.idfRoot)) issues.push("事实来源 IDF 根目录不同：" + facts.idfRoot + " → " + root);
  const versionFile = readRequired(root, "tools/cmake/version.cmake", issues);
  if (versionFile !== null) {
    const current = parseIdfCmakeVersion(versionFile.toString("utf8"));
    if (current !== null && current !== facts.idfVersion) issues.push("IDF 版本已变化：" + facts.idfVersion + " → " + current);
  }
  for (const source of facts.sources) {
    const path = join(root, ...source.path.split("/"));
    try {
      const bytes = readFileSync(path);
      if (bytes.length !== source.bytes || sha256(bytes) !== source.sha256) issues.push("事实源已变化：" + source.path);
    } catch {
      issues.push("事实源不存在：" + source.path);
    }
  }
  return issues;
}

export function readEspTargetFactsCache(env: EnvRecord = process.env): { entries: EspTargetFacts[]; errors: string[] } {
  const root = targetFactsDir(env);
  const entries: EspTargetFacts[] = [];
  const errors: string[] = [];
  if (!existsSync(root)) return { entries, errors };
  for (const version of readdirSync(root).sort()) {
    const versionDir = join(root, version);
    let isDir = false;
    try { isDir = statSync(versionDir).isDirectory(); } catch { /* 坏条目 */ }
    if (!isDir) continue;
    for (const name of readdirSync(versionDir).filter((item) => item.endsWith(".json")).sort()) {
      const path = join(versionDir, name);
      try {
        const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
        if (!validFactsShape(value)) { errors.push(name + "：不是有效的 ESP32 target 事实"); continue; }
        const issues = verifyEspTargetFacts(value);
        if (issues.length > 0) errors.push(name + "：" + issues.join("；"));
        else entries.push(value);
      } catch (error) {
        errors.push(name + "：" + (error instanceof Error ? error.message : String(error)));
      }
    }
  }
  return { entries, errors };
}

/** 命中要求完整性、版本和当前源文件哈希都匹配；坏缓存或源变化时重新派生并覆盖。 */
export function getOrDeriveEspTargetFacts(
  idfRootInput: string,
  target: string,
  options: { refresh?: boolean; env?: EnvRecord; now?: Date } = {},
): { ok: true; facts: EspTargetFacts; file: string; cacheHit: boolean; previousIssues: string[] } | { ok: false; error: string; issues: readonly string[] } {
  const env = options.env ?? process.env;
  const root = resolve(idfRootInput);
  const versionText = readRequired(root, "tools/cmake/version.cmake", []);
  const currentVersion = versionText === null ? null : parseIdfCmakeVersion(versionText.toString("utf8"));
  const cachedPath = currentVersion === null ? null : targetFactsPath(currentVersion, target, env);
  const previousIssues: string[] = [];
  if (options.refresh !== true && cachedPath !== null && existsSync(cachedPath)) {
    try {
      const cached = JSON.parse(readFileSync(cachedPath, "utf8")) as unknown;
      if (!validFactsShape(cached)) previousIssues.push("缓存格式无效");
      else {
        const issues = verifyEspTargetFacts(cached, root);
        if (issues.length === 0) return { ok: true, facts: cached, file: cachedPath, cacheHit: true, previousIssues };
        previousIssues.push(...issues);
      }
    } catch (error) {
      previousIssues.push("缓存不可读：" + (error instanceof Error ? error.message : String(error)));
    }
  }
  const derived = deriveEspTargetFacts(root, target, options.now ?? new Date());
  if (!derived.ok) return derived;
  const file = writeEspTargetFacts(derived.facts, env);
  return { ok: true, facts: derived.facts, file, cacheHit: false, previousIssues };
}

/** 只读命中已有缓存；供 project_info/build/flash 的只读校验使用，不触发写盘。 */
export function readCachedEspTargetFacts(
  idfRootInput: string,
  target: string,
  env: EnvRecord = process.env,
): { facts: EspTargetFacts | null; file: string | null; error: string | null } {
  const root = resolve(idfRootInput);
  const versionBuffer = readRequired(root, "tools/cmake/version.cmake", []);
  const version = versionBuffer === null ? null : parseIdfCmakeVersion(versionBuffer.toString("utf8"));
  if (version === null) return { facts: null, file: null, error: "无法读取已安装 IDF 版本" };
  const file = targetFactsPath(version, target, env);
  if (!existsSync(file)) return { facts: null, file: null, error: "尚无 " + version + " / " + target + " 的 target 事实缓存；先运行 esp32_target_facts refresh" };
  try {
    const cached = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!validFactsShape(cached)) return { facts: null, file, error: "target 事实缓存格式无效" };
    const issues = verifyEspTargetFacts(cached, root);
    if (issues.length > 0) return { facts: null, file, error: issues.join("；") };
    return { facts: cached, file, error: null };
  } catch (error) {
    return { facts: null, file, error: "target 事实缓存不可读：" + (error instanceof Error ? error.message : String(error)) };
  }
}

/** 从 IDF Python 环境定位 esptool 的 targets 目录；不运行 Python，也不猜包版本。 */
export function findEsptoolTargetsDir(env: EnvRecord): string | null {
  const roots: string[] = [];
  const pythonEnv = env["IDF_PYTHON_ENV_PATH"];
  if (pythonEnv !== undefined && pythonEnv.trim() !== "") roots.push(resolve(pythonEnv));
  const toolsPath = env["IDF_TOOLS_PATH"];
  if (toolsPath !== undefined && toolsPath.trim() !== "") {
    const envRoot = join(resolve(toolsPath), "python_env");
    try {
      for (const child of readdirSync(envRoot)) roots.push(join(envRoot, child));
    } catch { /* 没有 python_env 时只检查显式 IDF_PYTHON_ENV_PATH */ }
  }
  const candidates: string[] = [];
  for (const root of [...new Set(roots)]) {
    candidates.push(join(root, "Lib", "site-packages", "esptool", "targets"));
    try {
      for (const library of readdirSync(join(root, "lib"))) {
        if (library.startsWith("python")) candidates.push(join(root, "lib", library, "site-packages", "esptool", "targets"));
      }
    } catch { /* 非 Windows 布局仅在目录存在时添加 */ }
  }
  return candidates.find((candidate) => existsSync(join(candidate, "__init__.py"))) ?? null;
}

/** 仅解析官方 esptool 模块里声明过的芯片/封装名称，不按前缀猜 target。 */
export function extractEsptoolNames(source: string): { family: string; aliases: string[] } | null {
  const family = /^\s*CHIP_NAME\s*=\s*["']([^"']+)["']/mu.exec(source)?.[1]?.trim();
  if (family === undefined || family === "") return null;
  const block = /^\s*chip_name\s*=\s*\{([\s\S]*?)\}\s*\.get\s*\(/mu.exec(source)?.[1];
  const aliases = [family];
  if (block !== undefined) {
    for (const match of block.matchAll(/["']([^"']+)["']/gu)) if (match[1] !== undefined) aliases.push(match[1]);
  }
  return { family, aliases: aliases.filter((item, index, all) => all.indexOf(item) === index) };
}

function normalizeChipName(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

/** 遍历已安装 esptool targets 目录；每个 target 只读自己的源文件并保留来源哈希。 */
export function loadEsptoolTargetMap(targetsDir: string, targets: readonly string[]): EsptoolTargetMap {
  const result: EsptoolTargetAlias[] = [];
  const skipped: string[] = [];
  for (const target of targets) {
    const sourcePath = join(targetsDir, target + ".py");
    try {
      const source = readFileSync(sourcePath, "utf8");
      const parsed = extractEsptoolNames(source);
      if (parsed === null) { skipped.push(target + "：未找到 CHIP_NAME"); continue; }
      result.push({ target, module: target + ".py", family: parsed.family, aliases: parsed.aliases, source: sourcePath, sha256: sha256(source) });
    } catch {
      skipped.push(target + "：未找到 targets/" + target + ".py");
    }
  }
  return { targets: result, skipped };
}

export type ChipTargetResolution =
  | { readonly ok: true; readonly target: string; readonly alias: string; readonly family: string; readonly module: string }
  | { readonly ok: false; readonly error: string };

/** 用官方 esptool 名称集合把 "ESP32-D0WDQ6" 等封装名归一到 IDF target。 */
export function resolveEsptoolChipTarget(chip: string, map: EsptoolTargetMap): ChipTargetResolution {
  const needle = normalizeChipName(chip);
  const matches: Array<{ info: EsptoolTargetAlias; alias: string }> = [];
  for (const info of map.targets) for (const alias of info.aliases) if (normalizeChipName(alias) === needle) matches.push({ info, alias });
  const targets = [...new Set(matches.map((item) => item.info.target))];
  if (targets.length === 1) {
    const found = matches[0]!;
    return { ok: true, target: found.info.target, alias: found.alias, family: found.info.family, module: found.info.module };
  }
  if (targets.length > 1) return { ok: false, error: "esptool 名称同时对应多个 target：" + targets.join(", ") };
  return { ok: false, error: "已安装 esptool 未声明芯片名 " + JSON.stringify(chip) + "，不按前缀猜 target" };
}
