/**
 * SVD 外设树：把按型号缓存的 Keil DFP SVD 读成「外设 → 寄存器 → 位域」。
 *
 * 所有 STM32 系列统一使用 DFP；缺缓存由 prepareSvdForChip 按型号首次下载并缓存，
 * 不再回退 F1 精简 JSON 或芯片白名单。
 *
 * SVD 本身是整族共享的，返回前统一按 CubeMX DB 的 MCU 事实裁剪。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { filterSvdDeviceByMcu, loadSvdForChip } from "../data/svd.js";
import type { ChipSvdLoad } from "../data/svd.js";
import { dfpPackNameForPart, dfpRootInfo, ensureDfpForPart, findCachedDfp } from "./dfp.js";

export { filterSvdPeripherals, svdPeripheralAvailable } from "../data/svd-filter.js";

export interface SvdField {
  name: string;
  bitOffset: number;
  bitWidth: number;
}

export interface SvdRegister {
  name: string;
  address: number;
  size: number;
  access: string;
  fields: SvdField[];
}

export interface SvdPeripheral {
  name: string;
  baseAddress: number;
  registers: SvdRegister[];
}

export interface SvdTree {
  ok: boolean;
  chip: string;
  line: string;
  family: string;
  peripherals: SvdPeripheral[];
  message: string;
  /** 数据源：dfp=已缓存 DFP；none=本机没有可用 DFP SVD。 */
  source: "dfp" | "none";
  /** 外设清单是否按本机 CubeMX DB 的 IP 事实裁剪过；none = 没找到 db，返回整族 SVD。 */
  filterSource: "db" | "none";
  /** 被裁掉、这颗芯片上不存在的外设名。 */
  hidden: string[];
}

/** .ioc 路径：优先 demo.ioc，否则工程根第一个 .ioc；找不到返回空串。 */
function iocFile(projectDir: string): string {
  const demo = join(projectDir, "demo.ioc");
  if (existsSync(demo)) return demo;
  try {
    const found = readdirSync(projectDir).find((name) => String(name).toLowerCase().endsWith(".ioc"));
    return found === undefined ? "" : join(projectDir, String(found));
  } catch {
    return "";
  }
}

function readIocValue(projectDir: string, key: string): string {
  const file = iocFile(projectDir);
  if (file === "") return "";
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return "";
  }
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const matched = new RegExp("^" + escaped + "=(.+)$", "mu").exec(text);
  return matched === null || matched[1] === undefined ? "" : matched[1].trim();
}

/** 从 .ioc 里取 MCU 型号（Mcu.CPN），取不到就返回空串。 */
export function readIocChip(projectDir: string): string {
  return readIocValue(projectDir, "Mcu.CPN");
}

/** .ioc 的 Mcu.Name（例如 STM32F103C(8-B)Tx）——CubeMX DB 的 MCU XML 文件名用它。 */
export function readIocMcuName(projectDir: string): string {
  return readIocValue(projectDir, "Mcu.Name");
}

/** 型号 → CMSIS 器件行号（STM32F103C8T6 → 103）。 */
export function lineOfChip(chip: string): string {
  const matched = /^STM32([A-Z])(\d{3})/u.exec(chip.toUpperCase());
  return matched === null || matched[2] === undefined ? "" : matched[2];
}

/** 读整棵树；寄存器/位域按需裁剪（面板一次展开一个外设也够用）。 */
export function readSvdTree(
  projectDir: string,
  options: { peripheral?: string; register?: string; env?: NodeJS.ProcessEnv } = {},
): SvdTree {
  const chip = readIocChip(projectDir);
  const line = lineOfChip(chip);
  const empty: SvdTree = {
    ok: false, chip, line, family: "", source: "none", peripherals: [], message: "", filterSource: "none", hidden: [],
  };
  if (line === "") return { ...empty, message: "从 .ioc 里没读到型号（需要 Mcu.CPN）" };

  const env = options.env ?? process.env;
  const loaded = loadSvdForChip(chip, env);
  if (loaded.device === null) {
    return { ...empty, message: loaded.failure === null ? loaded.note : loaded.failure.message };
  }

  const mcuName = readIocMcuName(projectDir);
  const filtered = mcuName === ""
    ? { device: loaded.device, hidden: [] as string[], filterSource: "none" as const }
    : filterSvdDeviceByMcu(loaded.device, mcuName, env);
  const device = filtered.device;

  const peripherals: SvdPeripheral[] = [];
  for (const item of device.peripherals) {
    if (options.peripheral !== undefined && options.peripheral !== "" && options.peripheral !== item.name) continue;
    const registers: SvdRegister[] = [];
    for (const reg of item.registers) {
      if (options.register !== undefined && options.register !== "" && options.register !== reg.name) continue;
      registers.push({
        name: reg.name,
        address: (item.baseAddress + reg.addressOffset) >>> 0,
        size: reg.size,
        access: reg.access,
        fields: reg.fields.map((field) => ({ name: field.name, bitOffset: field.bitOffset, bitWidth: field.bitWidth })),
      });
    }
    peripherals.push({ name: item.name, baseAddress: item.baseAddress, registers });
  }

  return {
    ok: true,
    chip,
    line: device.line,
    family: device.family,
    source: loaded.source,
    peripherals,
    message: "",
    filterSource: filtered.filterSource,
    hidden: filtered.hidden,
  };
}

export interface PrepareSvdOptions {
  env?: NodeJS.ProcessEnv;
  root?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface PreparedSvd {
  readonly ok: boolean;
  readonly loaded: ChipSvdLoad;
  readonly downloaded: boolean;
  readonly message: string;
}

/**
 * 按实际型号准备 SVD：本地有缓存直接读；没有则按型号找到 DFP，首次下载并缓存。
 *
 * 不维护芯片支持清单：DFP 包名与器件由型号和 Keil 发布的 PDSC 决定。
 * 离线或下载失败时保留原始错误原因；芯片级读取不再回退旧版 F1 精简表。
 */
export async function prepareSvdForChip(chip: string, options: PrepareSvdOptions = {}): Promise<PreparedSvd> {
  const baseEnv = options.env ?? process.env;
  const env = options.root === undefined ? baseEnv : { ...baseEnv, DSH_STM32_DFP: options.root };
  const before = loadSvdForChip(chip, env);
  if (before.device !== null) {
    return { ok: true, loaded: before, downloaded: false, message: "" };
  }
  const pack = dfpPackNameForPart(chip);
  if (pack === null) {
    return { ok: false, loaded: before, downloaded: false, message: "无法按型号 " + chip + " 识别对应的 DFP 包名" };
  }
  if ((env.DSH_STM32_OFFLINE ?? "").trim() === "1") {
    return {
      ok: false,
      loaded: before,
      downloaded: false,
      message: "本机还没有 " + chip + " 的 DFP SVD 缓存，且 DSH_STM32_OFFLINE=1 禁止联网；联网后首次使用会自动下载 " + pack + " 并缓存",
    };
  }
  try {
    const root = dfpRootInfo(env).root;
    const hadCache = findCachedDfp(root, pack) !== null;
    const ensured = await ensureDfpForPart(chip, {
      root,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    });
    const after = loadSvdForChip(chip, env);
    if (after.device !== null) {
      return {
        ok: true,
        loaded: after,
        downloaded: !hadCache,
        message: (hadCache ? "已缓存 " : "已下载并缓存 ") + ensured.pack + "@" + ensured.version,
      };
    }
    return {
      ok: false,
      loaded: after,
      downloaded: !hadCache,
      message: "已定位 " + ensured.pack + "@" + ensured.version + "，但没有读到 " + chip + " 可用的 SVD：" + (after.failure?.message ?? after.note),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, loaded: before, downloaded: false, message: "准备 " + chip + " 的 DFP SVD 需要下载 " + pack + "，但获取失败：" + reason };
  }
}
