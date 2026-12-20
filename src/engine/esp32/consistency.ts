/**
 * ESP32 工程、已探测板卡与官方 target 事实的一致性提示。
 *
 * 这些检查只报告证据差异，不自动切换 target、修改 sdkconfig 或阻止编译/烧录。
 */

import type { EspTargetFacts } from "./target-facts.js";
import type { Esp32BoardFacts } from "./facts.js";

export interface Esp32ObservedBoard {
  readonly chip: string;
  readonly target?: string | null;
  readonly flashSizeMb?: number | null;
  readonly port?: string | null;
  readonly probedAt?: string | null;
  readonly source?: "live-probe" | "cache" | "doctor-probe";
}

export interface Esp32ConsistencyInput {
  readonly projectTarget: string | null;
  readonly projectArchitecture?: string | null;
  readonly configuredFlashSize?: string | null;
  readonly targetFacts?: EspTargetFacts | null;
  readonly targetFactsError?: string | null;
  readonly observedBoards?: readonly Esp32ObservedBoard[];
}

export interface Esp32ConsistencyCheck {
  readonly id: "project-target" | "architecture" | "board-target" | "flash-size";
  readonly status: "pass" | "warning" | "unverified";
  readonly message: string;
  readonly expected?: string | number | null;
  readonly actual?: string | number | readonly string[] | null;
}

export interface Esp32ConsistencyReport {
  readonly status: "consistent" | "inconsistent" | "partial";
  readonly ok: boolean;
  readonly pluginHardwareValidated: boolean;
  readonly checks: readonly Esp32ConsistencyCheck[];
  readonly warnings: readonly string[];
  readonly unverified: readonly string[];
}

function normalizedFlash(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const match = /^(\d+)\s*MB$/iu.exec(value.trim());
  return match === null ? null : String(Number(match[1])) + "MB";
}

export function boardFactsToObserved(board: Esp32BoardFacts, source: "live-probe" | "cache" | "doctor-probe", port?: string): Esp32ObservedBoard {
  return {
    chip: board.chip,
    target: board.target ?? null,
    flashSizeMb: board.flash?.sizeMb ?? null,
    port: port ?? board.source?.port ?? null,
    probedAt: board.probedAt ?? null,
    source,
  };
}

/** 仅做过实机验收的 ESP32 target 是经典 esp32；其它 target 可读官方事实但明确标注未实机验收。 */
export function pluginValidatedEspTarget(target: string | null): boolean {
  return target === "esp32";
}

/**
 * 评估三类一致性：工程 target/架构与官方事实、实际板卡 target、配置与实测 Flash。
 * 缺事实时返回 unverified 并说明原因，不用默认值补成通过。
 */
export function assessEsp32Consistency(input: Esp32ConsistencyInput): Esp32ConsistencyReport {
  const checks: Esp32ConsistencyCheck[] = [];
  const target = input.projectTarget;
  const facts = input.targetFacts ?? null;
  if (target === null || target === "") {
    checks.push({ id: "project-target", status: "unverified", message: "工程没有可识别的 CONFIG_IDF_TARGET，无法核对官方 target 事实。" });
  } else if (facts === null) {
    checks.push({ id: "project-target", status: "unverified", message: "尚未取得 " + target + " 的官方 target 事实" + (input.targetFactsError ? "：" + input.targetFactsError : "；先运行 esp32_target_facts refresh"), expected: target, actual: null });
  } else if (facts.target !== target) {
    checks.push({ id: "project-target", status: "warning", message: "工程 target 与所读事实不一致：工程 " + target + "，事实 " + facts.target + "。", expected: target, actual: facts.target });
  } else {
    checks.push({ id: "project-target", status: "pass", message: "工程 target " + target + " 与已安装 ESP-IDF " + facts.idfVersion + " 的官方事实一致。" + (facts.preview ? "该 target 在 IDF 中标记为预览（PREVIEW_TARGETS），不是正式支持。" : ""), expected: target, actual: facts.target });
    if (input.projectArchitecture === null || input.projectArchitecture === undefined || input.projectArchitecture === "") {
      checks.push({ id: "architecture", status: "unverified", message: "工程配置未记录 CONFIG_IDF_TARGET_ARCH，跳过架构对照。", expected: facts.architecture, actual: null });
    } else if (input.projectArchitecture.toLowerCase() !== facts.architecture.toLowerCase()) {
      checks.push({ id: "architecture", status: "warning", message: "工程架构 " + input.projectArchitecture + " 与 IDF " + facts.idfVersion + " 对 " + target + " 的声明 " + facts.architecture + " 不一致。", expected: facts.architecture, actual: input.projectArchitecture });
    } else {
      checks.push({ id: "architecture", status: "pass", message: "工程架构 " + input.projectArchitecture + " 与官方 target 事实一致。", expected: facts.architecture, actual: input.projectArchitecture });
    }
  }

  const boards = input.observedBoards ?? [];
  if (boards.length === 0) {
    checks.push({ id: "board-target", status: "unverified", message: "尚无实际探测的板卡事实；连接板子后运行 esp32_probe，或由 esp32_doctor 同时传 port，不能从工程 target 推断板子型号。", expected: target, actual: null });
  } else if (target === null || target === "") {
    checks.push({ id: "board-target", status: "unverified", message: "板卡已记录，但工程未声明 target，无法判断是否一致。", expected: null, actual: boards.map((board) => board.target ?? "未归一化") });
  } else {
    const unresolved = boards.filter((board) => board.target === null || board.target === undefined || board.target === "");
    const targets = [...new Set(boards.map((board) => board.target ?? "未归一化").filter((item): item is string => item !== null))];
    const mismatched = boards.filter((board) => typeof board.target === "string" && board.target !== "" && board.target !== target);
    if (mismatched.length > 0) {
      const mapping = boards.map((board) => board.chip + " → " + (board.target || "未归一化")).join("、");
      checks.push({ id: "board-target", status: "warning", message: "实际探测的板卡 target 与工程不一致：工程 " + target + "，板卡 " + mapping + "。请停止烧录并核对工程 target 与接入板卡。", expected: target, actual: boards.map((board) => board.chip + (board.target ? " → " + board.target : " → target 未归一化")) });
    } else if (unresolved.length > 0) {
      checks.push({ id: "board-target", status: "unverified", message: "有 " + unresolved.length + " 块板卡的事实未记录归一化 target；重新运行 esp32_probe 后再核对。", expected: target, actual: unresolved.map((board) => board.chip) });
    } else {
      checks.push({ id: "board-target", status: "pass", message: "实际探测板卡 " + boards.map((board) => board.chip).join("、") + " 归一化为 " + target + "，与工程 target 一致。", expected: target, actual: target });
    }
  }

  const configuredFlash = normalizedFlash(input.configuredFlashSize);
  if (configuredFlash === null) {
    checks.push({ id: "flash-size", status: "unverified", message: "工程未配置可读的 CONFIG_ESPTOOLPY_FLASHSIZE，无法核对实际 Flash 容量。" });
  } else if (boards.length === 0) {
    checks.push({ id: "flash-size", status: "unverified", message: "工程配置 Flash " + configuredFlash + "，尚无实际探测的板卡容量可对照。", expected: configuredFlash, actual: null });
  } else {
    const actualSizes = [...new Set(boards.map((board) => board.flashSizeMb).filter((item): item is number => typeof item === "number" && Number.isFinite(item) && item > 0).map((item) => String(item) + "MB"))];
    if (actualSizes.length === 0) {
      checks.push({ id: "flash-size", status: "unverified", message: "实际板卡探测记录没有 Flash 容量，无法核对工程配置 " + configuredFlash + "。", expected: configuredFlash, actual: null });
    } else if (actualSizes.some((item) => item !== configuredFlash)) {
      checks.push({ id: "flash-size", status: "warning", message: "Flash 配置与实测不一致：工程 " + configuredFlash + "，实际板卡 " + actualSizes.join("、") + "。编译可能成功，但容量不足或映射不符会导致启动/空间告警；请确认后修改工程配置。", expected: configuredFlash, actual: actualSizes.join("、") });
    } else {
      checks.push({ id: "flash-size", status: "pass", message: "工程 Flash 配置 " + configuredFlash + " 与实际探测容量一致。", expected: configuredFlash, actual: configuredFlash });
    }
  }

  const warnings = checks.filter((check) => check.status === "warning").map((check) => check.message);
  const unverified = checks.filter((check) => check.status === "unverified").map((check) => check.message);
  const status = warnings.length > 0 ? "inconsistent" : unverified.length > 0 ? "partial" : "consistent";
  return { status, ok: status === "consistent", pluginHardwareValidated: pluginValidatedEspTarget(target), checks, warnings, unverified };
}

export function formatEsp32Consistency(report: Esp32ConsistencyReport): string[] {
  const lines: string[] = [];
  for (const check of report.checks) {
    const label = check.status === "pass" ? "一致" : check.status === "warning" ? "不一致" : "未验证";
    lines.push("[" + label + "] " + check.message);
  }
  if (report.pluginHardwareValidated === false) lines.push("[范围] 这些事实来自已安装 ESP-IDF；该 target 尚未在 dsh-firmware 真机验收范围内。");
  return lines;
}
