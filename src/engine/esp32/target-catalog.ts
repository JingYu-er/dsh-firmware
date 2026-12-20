/**
 * ESP32 型号矩阵：从已安装 IDF 的官方列表与 target 文件动态发现，不维护手写兼容名单。
 * 型号在官方列表里表示 IDF 支持，不等于本插件已在该芯片上做过实机验收。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  findEsptoolTargetsDir,
  loadEsptoolTargetMap,
  parseIdfCmakeVersion,
  parsePythonStringList,
  readCachedEspTargetFacts,
  type EsptoolTargetAlias,
} from "./target-facts.js";
import { findExecutableInPath, type EnvRecord } from "./environment.js";

/** 只有实机验收证据的 target 才能写在这里；它是验证声明，不是型号支持白名单。 */
export const ESP32_HARDWARE_VALIDATED_TARGETS: readonly string[] = ["esp32"];

export interface EspTargetCatalogEntry {
  readonly target: string;
  readonly listing: "supported" | "preview";
  readonly preview: boolean;
  readonly architecture: string | null;
  readonly toolchainPrefix: string | null;
  readonly toolchainFilePresent: boolean;
  readonly socFilesPresent: boolean;
  readonly readyForBuild: boolean;
  readonly compilerAvailable: boolean;
  readonly compilerPath: string | null;
  readonly probeAliases: readonly string[];
  readonly probeModule: string | null;
  readonly probeModuleSha256: string | null;
  readonly factsCached: boolean;
  readonly hardwareValidated: boolean;
}

export interface EspTargetCatalog {
  readonly idfRoot: string;
  readonly idfVersion: string;
  readonly supported: readonly string[];
  readonly preview: readonly string[];
  readonly nonHardwareTargets: readonly string[];
  readonly entries: readonly EspTargetCatalogEntry[];
  readonly validatedTargets: readonly string[];
  readonly esptoolMissing: readonly string[];
}

export type EspTargetCatalogResult = { readonly ok: true; readonly catalog: EspTargetCatalog } | { readonly ok: false; readonly error: string };

/** 从官方工具链前缀与架构选候选 GCC 文件名，最终是否存在仍以 export 后 PATH 为准。 */
export function compilerExecutableCandidates(architecture: string | null, prefix: string | null): string[] {
  const names: string[] = [];
  if (prefix !== null && prefix !== "") names.push(prefix + "gcc.exe", prefix + "gcc");
  if (architecture === "xtensa") names.push("xtensa-esp-elf-gcc.exe", "xtensa-esp32-elf-gcc.exe");
  if (architecture === "riscv") names.push("riscv32-esp-elf-gcc.exe");
  return [...new Set(names)];
}

/** 单个 target 在已安装 IDF 中属于正式、预览还是未列出。只读 constants.py。 */
export function espTargetListing(idfRoot: string, target: string): "supported" | "preview" | "unknown" {
  try {
    const text = readFileSync(join(idfRoot, "tools", "idf_py_actions", "constants.py"), "utf8");
    if (parsePythonStringList(text, "SUPPORTED_TARGETS").includes(target)) return "supported";
    if (parsePythonStringList(text, "PREVIEW_TARGETS").includes(target)) return "preview";
  } catch { /* 安装源不完整按 unknown */ }
  return "unknown";
}

/** 从官方 toolchain-<target>.cmake 的 _CMAKE_TOOLCHAIN_PREFIX 取架构，不按型号字面猜。 */
export function architectureFromToolchainPrefix(prefix: string | null): string | null {
  if (prefix === null || prefix === "") return null;
  if (prefix.startsWith("xtensa-")) return "xtensa";
  if (prefix.startsWith("riscv-") || prefix.startsWith("riscv32-") || prefix.startsWith("riscv64-")) return "riscv";
  return prefix.split("-")[0] ?? null;
}

function toolchainPrefix(text: string): string | null {
  return /set\s*\(\s*_CMAKE_TOOLCHAIN_PREFIX\s+([A-Za-z0-9_.-]+)\s*\)/u.exec(text)?.[1] ?? null;
}

/**
 * 读 constants.py 得到正式/预览列表，再按每个 target 自己的官方文件判断可发现性。
 * `env` 必须是已经 export 过的环境才能拿到 esptool 包；未提供时 probeAliases 为空但不影响型号列表。
 */
export function discoverEspTargetCatalog(idfRootInput: string, env: EnvRecord = process.env): EspTargetCatalogResult {
  const root = resolve(idfRootInput);
  try {
    const version = parseIdfCmakeVersion(readFileSync(join(root, "tools", "cmake", "version.cmake"), "utf8"));
    if (version === null) return { ok: false, error: "无法从 tools/cmake/version.cmake 读取 IDF 版本" };
    const constants = readFileSync(join(root, "tools", "idf_py_actions", "constants.py"), "utf8");
    const supported = parsePythonStringList(constants, "SUPPORTED_TARGETS");
    const preview = parsePythonStringList(constants, "PREVIEW_TARGETS");
    if (supported.length === 0) return { ok: false, error: "无法从 idf_py_actions/constants.py 解析 SUPPORTED_TARGETS" };
    const targetsDir = findEsptoolTargetsDir(env);
    const map = targetsDir === null ? { targets: [], skipped: [] } : loadEsptoolTargetMap(targetsDir, supported.concat(preview));
    const aliasesByTarget = new Map<string, EsptoolTargetAlias>();
    for (const item of map.targets) aliasesByTarget.set(item.target, item);
    const nonHardwareTargets: string[] = [];
    const entries: EspTargetCatalogEntry[] = [];
    for (const [listing, names] of [["supported", supported], ["preview", preview]] as const) {
      for (const target of [...new Set(names)].sort()) {
        // IDF 的 PREVIEW_TARGETS 还包含 Linux 主机构建（不是 MCU、没有可探测的芯片事实）。
        if (target === "linux") {
          nonHardwareTargets.push(target);
          continue;
        }
        const toolchainPath = join(root, "tools", "cmake", "toolchain-" + target + ".cmake");
        const capsPath = join(root, "components", "soc", target, "include", "soc", "soc_caps.h");
        const socPath = join(root, "components", "soc", target, "include", "soc", "soc.h");
        const toolchainFilePresent = existsSync(toolchainPath);
        const socFilesPresent = existsSync(capsPath) && existsSync(socPath);
        if (!toolchainFilePresent && !socFilesPresent) {
          nonHardwareTargets.push(target);
          continue;
        }
        let prefix: string | null = null;
        try { prefix = toolchainFilePresent ? toolchainPrefix(readFileSync(toolchainPath, "utf8")) : null; } catch { prefix = null; }
        const architecture = architectureFromToolchainPrefix(prefix);
        const alias = aliasesByTarget.get(target);
        const cached = readCachedEspTargetFacts(root, target, env).facts !== null;
        const compilerPath = findExecutableInPath(env as Record<string, string>, compilerExecutableCandidates(architecture, prefix));
        entries.push({
          target, listing, preview: listing === "preview", architecture, toolchainPrefix: prefix,
          toolchainFilePresent, socFilesPresent, readyForBuild: toolchainFilePresent && socFilesPresent && architecture !== null,
          compilerAvailable: compilerPath !== null, compilerPath,
          probeAliases: alias?.aliases ?? [], probeModule: alias?.module ?? null, probeModuleSha256: alias?.sha256 ?? null,
          factsCached: cached, hardwareValidated: ESP32_HARDWARE_VALIDATED_TARGETS.includes(target),
        });
      }
    }
    return {
      ok: true,
      catalog: {
        idfRoot: root, idfVersion: version, supported, preview: entries.filter((item) => item.preview).map((item) => item.target), nonHardwareTargets, entries,
        validatedTargets: entries.filter((item) => item.hardwareValidated).map((item) => item.target),
        esptoolMissing: map.targets.length === 0 ? ["未找到可用的 esptool targets 模块，请先 export IDF 环境或运行 esp32_doctor"] : supported.concat(preview).filter((target) => !nonHardwareTargets.includes(target) && !aliasesByTarget.has(target)),
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function formatEspTargetCatalog(catalog: EspTargetCatalog): string[] {
  const lines = [
    "ESP32 型号矩阵 · IDF " + catalog.idfVersion + " · 正式 " + catalog.supported.length + " · 预览 " + catalog.preview.length + (catalog.nonHardwareTargets.length > 0 ? " · 非硬件预览 " + catalog.nonHardwareTargets.join(", ") : ""),
    "官方列表说明 IDF 是否定义该 target，不代表本插件已实机验收。已实机验收：" + (catalog.validatedTargets.length > 0 ? catalog.validatedTargets.join(", ") : "无"),
  ];
  for (const entry of catalog.entries) {
    lines.push(
      "  " + entry.target + " · " + (entry.preview ? "预览（未正式支持）" : "正式") + " · " + (entry.architecture ?? "架构未知")
      + " · " + (entry.readyForBuild ? "官方文件齐备" : "官方文件不完整")
      + " · " + (entry.compilerAvailable ? "编译器已安装" : "编译器未安装")
      + " · 可归一化探测名 " + entry.probeAliases.length + " 个"
      + (entry.factsCached ? " · 事实已缓存" : " · 事实未缓存")
      + (entry.hardwareValidated ? " · 已实机验收" : " · 未实机验收"),
    );
  }
  if (catalog.esptoolMissing.length > 0) lines.push("esptool 名称证据缺失：" + catalog.esptoolMissing.join(", "));
  return lines;
}
