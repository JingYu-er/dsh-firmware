/**
 * ESP32 分区表规划 / 解析 / 校验 / CSV 事务（不手写二进制分区表）。
 *
 * 规则对齐 ESP-IDF 官方 `components/partition_table/gen_esp32part.py`：
 * - app 分区偏移按 0x10000 对齐、大小按 0x1000 对齐；data 分区偏移按 0x1000 对齐。
 * - 分区从分区表之后（默认 0x8000 + 0x1000 = 0x9000）开始，不得重叠、不得越出 Flash。
 * - data/ota（otadata）必须唯一且大小恰为 0x2000；读写下 NVS 至少 0x3000（否则须 readonly）。
 * - 有 OTA app 槽时必须存在 otadata，OTA 槽从 ota_0 起连续且等大。
 * - Flash 容量未知时不判通过（ok=false，issue code = flash_unknown）。
 * CSV 写盘前自动备份到 ESP32 专属缓存的 partition-backups/<projectHash>/。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { inspectEsp32Project } from "./project.js";
import {
  atomicWriteFile,
  backupDirectory,
  checkExpectedHash,
  createBackup,
  sha256Hex,
} from "./config-tx.js";
import type { EnvRecord } from "./environment.js";

export const PARTITION_TABLE_OFFSET_DEFAULT = 0x8000;
export const PARTITION_TABLE_SIZE_DEFAULT = 0x1000;
export const OTADATA_SIZE = 0x2000;
export const NVS_MIN_RW_SIZE = 0x3000;
export const APP_OFFSET_ALIGN = 0x10000;
export const DATA_OFFSET_ALIGN = 0x1000;
export const APP_SIZE_ALIGN = 0x1000;
export const MAX_PARTITIONS = 95;

export type FlashSource = "argument" | "project" | "unknown";

export interface PartitionSpec {
  readonly name: string;
  readonly type?: string;
  readonly subtype?: string;
  readonly offset?: string | number;
  readonly size: string | number;
  readonly flags?: string | readonly string[];
}

export interface PartitionIssue {
  readonly severity: "error" | "warning" | "info";
  readonly code: string;
  readonly message: string;
  readonly partition?: string;
}

export interface PlannedPartition {
  readonly name: string;
  readonly type: "app" | "data";
  readonly subtype: string;
  readonly typeId: number;
  readonly subtypeId: number;
  readonly offset: number;
  readonly offsetHex: string;
  readonly size: number;
  readonly sizeHex: string;
  readonly end: number;
  readonly endHex: string;
  readonly flags: readonly string[];
  readonly offsetSpecified: boolean;
}

export interface PartitionPlan {
  readonly ok: boolean;
  readonly partitions: readonly PlannedPartition[];
  readonly csv: string;
  readonly issues: readonly PartitionIssue[];
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly tableOffset: number;
  readonly tableSize: number;
  readonly flashBytes: number | null;
  readonly flashSource: FlashSource;
  readonly usedBytes: number;
  readonly freeBytes: number | null;
}

/* -------------------------------------------------------------------------- */
/* 类型/子类型与数值解析                                                       */
/* -------------------------------------------------------------------------- */

const APP_SUBTYPES: Record<string, number> = { factory: 0x00, test: 0x20 };
for (let slot = 0; slot < 16; slot += 1) APP_SUBTYPES["ota_" + String(slot)] = 0x10 + slot;

const DATA_SUBTYPES: Record<string, number> = {
  ota: 0x00,
  phy: 0x01,
  nvs: 0x02,
  coredump: 0x03,
  nvs_keys: 0x04,
  efuse: 0x05,
  undefined: 0x06,
  esphttpd: 0x80,
  fat: 0x81,
  spiffs: 0x82,
  littlefs: 0x83,
  tee_ota: 0x90,
};

const SUBTYPE_ALIASES: Record<string, string> = {
  phy_init: "phy",
  phy: "phy",
  nvs_key: "nvs_keys",
  nvs_keys: "nvs_keys",
  ota_data: "ota",
  otadata: "ota",
  ota: "ota",
  tee_ota: "tee_ota",
};

const KNOWN_FLAGS = new Set(["encrypted", "readonly"]);

export function subtypeNameFor(type: "app" | "data", id: number): string | null {
  const table = type === "app" ? APP_SUBTYPES : DATA_SUBTYPES;
  for (const [name, value] of Object.entries(table)) {
    if (value === id) return name;
  }
  return null;
}

/** 解析大小/偏移：支持纯字节数、0x 十六进制、K/KB/KiB、M/MB/MiB（1024 进制）；非法返回 null。 */
export function parsePartitionSize(value: string | number): number | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "") return null;
  if (/^0x[0-9a-fA-F]+$/u.test(text)) {
    const parsed = Number.parseInt(text, 16);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  if (/^\d+$/u.test(text)) {
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  const match = /^(\d+)\s*(K|KB|KiB|M|MB|MiB)$/iu.exec(text);
  if (match === null) return null;
  const base = Number(match[1]);
  const unit = (match[2] ?? "").toLowerCase();
  const multiplier = unit.startsWith("m") ? 1024 * 1024 : 1024;
  const parsed = base * multiplier;
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** 解析 Flash 容量（"4MB" / "8M" / 字节数 / 0x 十六进制）；小于 0x10000 或非法返回 null。 */
export function parseFlashSize(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0x10000 ? value : null;
  }
  const text = value.trim();
  if (text === "") return null;
  let bytes: number;
  if (/^0x[0-9a-fA-F]+$/u.test(text)) {
    bytes = Number.parseInt(text, 16);
  } else {
    const match = /^(\d+)\s*(K|KB|KiB|M|MB|MiB)?$/iu.exec(text);
    if (match === null) return null;
    const base = Number(match[1]);
    const unit = (match[2] ?? "").toLowerCase();
    if (unit.startsWith("k")) bytes = base * 1024;
    else if (unit.startsWith("m")) bytes = base * 1024 * 1024;
    else bytes = base;
  }
  return Number.isSafeInteger(bytes) && bytes >= 0x10000 ? bytes : null;
}

export function formatFlashSize(bytes: number): string {
  if (bytes % (1024 * 1024) === 0) return String(bytes / (1024 * 1024)) + "MB";
  if (bytes % 1024 === 0) return String(bytes / 1024) + "KB";
  return String(bytes) + "B";
}

function hex(value: number): string {
  return "0x" + value.toString(16);
}

function alignUp(value: number, alignment: number): number {
  const remainder = value % alignment;
  return remainder === 0 ? value : value + (alignment - remainder);
}

function parseType(raw: string | undefined): "app" | "data" | null {
  if (raw === undefined) return null;
  const text = raw.trim().toLowerCase();
  if (text === "app" || text === "0x0" || text === "0x00" || text === "0") return "app";
  if (text === "data" || text === "storage" || text === "0x1" || text === "0x01" || text === "1") return "data";
  return null;
}

function inferFromName(name: string): { type: "app" | "data"; subtype: string } | null {
  const lower = name.toLowerCase();
  if (lower === "factory") return { type: "app", subtype: "factory" };
  if (lower === "test") return { type: "app", subtype: "test" };
  const otaMatch = /^ota_(\d+)$/u.exec(lower);
  if (otaMatch !== null) {
    const slot = Number(otaMatch[1]);
    if (slot >= 0 && slot <= 15) return { type: "app", subtype: "ota_" + String(slot) };
    return null;
  }
  if (lower === "nvs") return { type: "data", subtype: "nvs" };
  if (lower === "phy_init" || lower === "phy") return { type: "data", subtype: "phy" };
  if (lower === "nvs_keys" || lower === "nvs_key") return { type: "data", subtype: "nvs_keys" };
  if (lower === "coredump") return { type: "data", subtype: "coredump" };
  if (lower === "otadata" || lower === "ota_data") return { type: "data", subtype: "ota" };
  if (lower === "storage") return { type: "data", subtype: "spiffs" };
  return null;
}

function normalizeFlags(flags: string | readonly string[] | undefined): { ok: true; flags: string[] } | { ok: false; error: string } {
  const rawList = typeof flags === "string" ? flags.split(/\s+/u) : Array.isArray(flags) ? flags.flatMap((item) => String(item).split(/\s+/u)) : [];
  const result: string[] = [];
  for (const token of rawList) {
    const flag = token.trim();
    if (flag === "") continue;
    if (!/^[a-z][a-z0-9_]*$/u.test(flag)) return { ok: false, error: "flag 非法：" + token.trim() };
    if (!result.includes(flag)) result.push(flag);
  }
  return { ok: true, flags: result };
}

interface ResolvedSpec {
  readonly type: "app" | "data";
  readonly subtype: string;
  readonly typeId: number;
  readonly subtypeId: number;
  readonly flags: string[];
}

function resolveSpec(spec: PartitionSpec): { ok: true; resolved: ResolvedSpec } | { ok: false; error: string } {
  const name = typeof spec.name === "string" ? spec.name.trim() : "";
  const nameCheck = /^[A-Za-z0-9_]{1,15}$/u.test(name);
  if (!nameCheck) return { ok: false, error: "分区名非法（只能是 1-15 位字母/数字/下划线）：" + String(spec.name).slice(0, 40) };
  const rawType = spec.type === undefined ? "" : String(spec.type).trim().toLowerCase();
  const inferred = inferFromName(name);
  let type: "app" | "data";
  if (rawType === "") {
    if (inferred === null) return { ok: false, error: "无法从名称推断 type/subtype，请显式给出 type 与 subtype（例如 data + spiffs 或 app + factory）" };
    type = inferred.type;
  } else if (rawType === "storage") {
    type = "data";
  } else {
    const parsed = parseType(rawType);
    if (parsed === null) return { ok: false, error: "不支持的 type：" + String(spec.type) + "（支持 app / data；storage 作为 data+spiffs 简写）" };
    type = parsed;
  }

  let subtype: string;
  const rawSubtype = spec.subtype === undefined ? "" : String(spec.subtype).trim().toLowerCase();
  if (rawSubtype === "") {
    if (inferred !== null && inferred.type === type) subtype = inferred.subtype;
    else if (type === "data") subtype = rawType === "storage" ? "spiffs" : "undefined";
    else return { ok: false, error: "app 分区必须给出 subtype（factory / test / ota_0..ota_15）" };
  } else if (/^0x[0-9a-fA-F]+$/u.test(rawSubtype) || /^\d+$/u.test(rawSubtype)) {
    const numeric = Number.parseInt(rawSubtype, /^0x/u.test(rawSubtype) ? 16 : 10);
    const name = subtypeNameFor(type, numeric);
    if (name === null) return { ok: false, error: "未知的 " + type + " subtype 数值：" + rawSubtype };
    subtype = name;
  } else {
    subtype = SUBTYPE_ALIASES[rawSubtype] ?? rawSubtype;
  }

  const table = type === "app" ? APP_SUBTYPES : DATA_SUBTYPES;
  const subtypeId = table[subtype];
  if (subtypeId === undefined) {
    return { ok: false, error: "不支持的 " + type + " subtype：" + String(spec.subtype ?? subtype) + "（可用：" + Object.keys(table).join(", ") + "）" };
  }
  const flagsResult = normalizeFlags(spec.flags);
  if (!flagsResult.ok) return { ok: false, error: flagsResult.error };
  return {
    ok: true,
    resolved: {
      type,
      subtype,
      typeId: type === "app" ? 0x00 : 0x01,
      subtypeId,
      flags: flagsResult.flags,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 规划与校验                                                                  */
/* -------------------------------------------------------------------------- */

export interface PlanPartitionsInput {
  readonly partitions: readonly PartitionSpec[];
  readonly flashBytes?: number | null;
  readonly flashSource?: FlashSource;
  readonly tableOffset?: number;
  readonly tableSize?: number;
}

function renderCsv(partitions: readonly PlannedPartition[]): string {
  const lines: string[] = ["# ESP-IDF Partition Table", "# Name, Type, SubType, Offset, Size, Flags"];
  const nameWidth = Math.max(4, ...partitions.map((p) => p.name.length));
  const subtypeWidth = Math.max(7, ...partitions.map((p) => p.subtype.length));
  for (const partition of partitions) {
    const flagsText = partition.flags.join(" ");
    lines.push(
      [
        partition.name.padEnd(nameWidth),
        partition.type.padEnd(4),
        partition.subtype.padEnd(subtypeWidth),
        partition.offsetHex.padEnd(8),
        partition.sizeHex.padEnd(8),
        flagsText,
      ].join(", ").replace(/,\s*$/u, ","),
    );
  }
  return lines.join("\n") + "\n";
}

export function planPartitions(input: PlanPartitionsInput): PartitionPlan {
  const issues: PartitionIssue[] = [];
  const push = (severity: PartitionIssue["severity"], code: string, message: string, partition?: string): void => {
    issues.push(partition === undefined ? { severity, code, message } : { severity, code, message, partition });
  };

  const tableOffset = input.tableOffset ?? PARTITION_TABLE_OFFSET_DEFAULT;
  const tableSize = input.tableSize ?? PARTITION_TABLE_SIZE_DEFAULT;
  if (!Number.isSafeInteger(tableOffset) || tableOffset <= 0 || tableOffset % DATA_OFFSET_ALIGN !== 0) {
    push("error", "table_offset", "分区表偏移非法（需按 0x1000 对齐的正整数）：" + String(tableOffset));
  }
  if (!Number.isSafeInteger(tableSize) || tableSize <= 0 || tableSize % DATA_OFFSET_ALIGN !== 0) {
    push("error", "table_size", "分区表长度非法（需按 0x1000 对齐的正整数）：" + String(tableSize));
  }
  const firstAllowed = tableOffset + tableSize;

  const flashKnown = typeof input.flashBytes === "number" && Number.isSafeInteger(input.flashBytes) && input.flashBytes > 0;
  const flashBytes = flashKnown ? (input.flashBytes as number) : null;
  const flashSource: FlashSource = flashKnown ? (input.flashSource ?? "argument") : "unknown";
  if (!flashKnown) {
    push("error", "flash_unknown", "Flash 容量未知：无法验证分区边界。请传 flashSize（例如 4MB），或在工程 sdkconfig / sdkconfig.defaults 中配置 CONFIG_ESPTOOLPY_FLASHSIZE_*");
  } else if (flashBytes !== null && flashBytes <= firstAllowed) {
    push("error", "flash_too_small", "Flash 容量 " + formatFlashSize(flashBytes) + " 放不下分区表本身（分区表占用到 " + hex(firstAllowed) + "）");
  }

  const specs = Array.isArray(input.partitions) ? input.partitions : [];
  if (specs.length === 0) push("error", "no_partitions", "分区列表为空");
  if (specs.length > MAX_PARTITIONS) push("error", "too_many_partitions", "分区数量 " + String(specs.length) + " 超过 ESP-IDF 上限 " + String(MAX_PARTITIONS));

  const planned: PlannedPartition[] = [];
  const seenNames = new Set<string>();
  let cursor = firstAllowed;

  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index] as PartitionSpec;
    const label = typeof spec.name === "string" && spec.name.trim() !== "" ? spec.name.trim() : "#" + String(index + 1);
    const resolvedResult = resolveSpec(spec);
    if (!resolvedResult.ok) {
      push("error", "invalid_spec", label + "：" + resolvedResult.error, label);
      continue;
    }
    const resolved = resolvedResult.resolved;

    if (seenNames.has(label)) push("error", "duplicate_name", "分区名重复：" + label, label);
    seenNames.add(label);

    for (const flag of resolved.flags) {
      if (!KNOWN_FLAGS.has(flag)) push("warning", "unknown_flag", label + "：未知 flag \"" + flag + "\"（ESP-IDF 已知 only encrypted / readonly，生成二进制时可能被拒绝）", label);
    }

    const size = parsePartitionSize(spec.size);
    if (size === null || size <= 0) {
      push("error", "invalid_size", label + "：size 无法解析或不是正数（支持 0x6000、24K、1M 或纯字节数）：" + String(spec.size), label);
      continue;
    }
    if (resolved.type === "app") {
      if (size % APP_SIZE_ALIGN !== 0) push("error", "size_alignment", label + "：app 分区大小 " + hex(size) + " 未按 " + hex(APP_SIZE_ALIGN) + " 对齐", label);
      if (size < 0x10000) push("warning", "app_small", label + "：app 分区小于 64KB，可能装不下任何应用镜像", label);
    } else if (size % DATA_OFFSET_ALIGN !== 0) {
      push("warning", "data_size_unaligned", label + "：data 分区大小 " + hex(size) + " 未按 0x1000 对齐；自动布局的下一分区会向上对齐，可能留下间隙", label);
    }

    const offsetAlignment = resolved.type === "app" ? APP_OFFSET_ALIGN : DATA_OFFSET_ALIGN;
    const hasExplicitOffset = spec.offset !== undefined && spec.offset !== null && String(spec.offset).trim() !== "";
    let offset: number | null = null;
    let offsetSpecified = false;
    if (hasExplicitOffset) {
      const parsedOffset = parsePartitionSize(spec.offset as string | number);
      if (parsedOffset === null || parsedOffset <= 0) {
        push("error", "invalid_offset", label + "：offset 无法解析或不是正数：" + String(spec.offset), label);
        continue;
      }
      offsetSpecified = true;
      offset = parsedOffset;
      if (offset % offsetAlignment !== 0) push("error", "offset_alignment", label + "：offset " + hex(offset) + " 未按 " + hex(offsetAlignment) + " 对齐（" + resolved.type + " 分区）", label);
      if (offset < firstAllowed) push("error", "offset_below_table", label + "：offset " + hex(offset) + " 落在分区表区域内（需 >= " + hex(firstAllowed) + "）", label);
    } else {
      offset = alignUp(Math.max(cursor, firstAllowed), offsetAlignment);
    }
    const end = offset + size;

    for (const other of planned) {
      if (offset < other.end && end > other.offset) {
        push("error", "overlap", label + " [" + hex(offset) + ", " + hex(end) + ") 与 " + other.name + " [" + other.offsetHex + ", " + other.endHex + ") 重叠", label);
      }
    }
    if (planned.length > 0 && offsetSpecified) {
      const cursorAfter = alignUp(cursor, offsetAlignment);
      if (offset > cursorAfter) push("info", "gap", label + "：与上一分区之间留有间隙 " + hex(offset - cursor) + " 字节（从 " + hex(cursor) + " 到 " + hex(offset) + "）", label);
    }
    if (flashBytes !== null && end > flashBytes) {
      push("error", "out_of_flash", label + "：结束地址 " + hex(end) + " 超出 Flash 容量 " + formatFlashSize(flashBytes) + "（" + hex(flashBytes) + "）", label);
    }

    const partition: PlannedPartition = {
      name: label,
      type: resolved.type,
      subtype: resolved.subtype,
      typeId: resolved.typeId,
      subtypeId: resolved.subtypeId,
      offset,
      offsetHex: hex(offset),
      size,
      sizeHex: hex(size),
      end,
      endHex: hex(end),
      flags: resolved.flags,
      offsetSpecified,
    };
    planned.push(partition);
    cursor = Math.max(cursor, end);
  }

  // ---- 分区语义 / OTA 槽关系 ----
  const appPartitions = planned.filter((p) => p.type === "app");
  const otaData = planned.filter((p) => p.type === "data" && p.subtype === "ota");
  if (planned.length > 0 && appPartitions.length === 0) push("error", "no_app", "分区表中没有任何 app 分区（至少需要一个 factory 或 ota_N）");
  if (otaData.length > 1) {
    push("error", "otadata_duplicate", "data/ota（otadata）分区只能有一个，实际 " + String(otaData.length) + " 个：" + otaData.map((p) => p.name).join(", "));
  }
  for (const partition of otaData) {
    if (partition.size !== OTADATA_SIZE) push("error", "otadata_size", partition.name + "：otadata 分区大小必须为 " + hex(OTADATA_SIZE) + "，实际 " + hex(partition.size), partition.name);
  }
  for (const partition of planned) {
    if (partition.type === "data" && partition.subtype === "nvs" && partition.size < NVS_MIN_RW_SIZE && !partition.flags.includes("readonly")) {
      push("error", "nvs_too_small", partition.name + "：读写 NVS 分区至少 " + hex(NVS_MIN_RW_SIZE) + "（当前 " + hex(partition.size) + "）；要么增大，要么加 readonly flag", partition.name);
    }
    if (partition.type === "data" && (partition.subtype === "ota" || partition.subtype === "coredump") && partition.flags.includes("readonly")) {
      push("error", "always_rw_readonly", partition.name + "：data/" + partition.subtype + " 分区始终可读写，不能标 readonly", partition.name);
    }
    if (partition.type === "data" && partition.subtype === "nvs_keys" && !partition.flags.includes("encrypted")) {
      push("warning", "nvs_keys_unencrypted", partition.name + "：nvs_keys 分区未标 encrypted（仅在启用 Flash 加密时需要；本工具不做加密配置）", partition.name);
    }
    if (partition.type === "data" && partition.subtype === "coredump" && partition.size < 0x10000) {
      push("warning", "coredump_small", partition.name + "：coredump 分区小于 64KB，可能不足以保存完整核心转储", partition.name);
    }
  }

  const otaSlots = appPartitions
    .filter((p) => /^ota_(\d+)$/u.test(p.subtype))
    .map((p) => ({ partition: p, slot: Number(/^ota_(\d+)$/u.exec(p.subtype)?.[1] ?? "-1") }))
    .sort((a, b) => a.slot - b.slot);
  if (otaSlots.length > 0) {
    for (let i = 0; i < otaSlots.length; i += 1) {
      const current = otaSlots[i]!;
      if (current.slot !== i) {
        push("error", "ota_slot_sequence", "OTA app 槽必须从 ota_0 起连续编号，当前槽：" + otaSlots.map((item) => item.partition.subtype).join(", "));
        break;
      }
    }
    const sizes = new Set(otaSlots.map((item) => item.partition.size));
    if (sizes.size > 1) {
      push("error", "ota_slot_size", "所有 OTA app 槽必须等大，当前：" + otaSlots.map((item) => item.partition.name + "=" + item.partition.sizeHex).join(", "));
    }
    if (otaData.length === 0) {
      push("error", "ota_data_missing", "存在 OTA app 槽（" + otaSlots.map((item) => item.partition.name).join(", ") + "）但缺少 data/ota 分区（otadata，大小 " + hex(OTADATA_SIZE) + "）");
    }
    const factory = appPartitions.find((p) => p.subtype === "factory");
    if (factory !== undefined && otaSlots[0] !== undefined && factory.size !== otaSlots[0].partition.size) {
      push("warning", "factory_size_differs", "factory 分区大小 " + hex(factory.size) + " 与 OTA 槽大小 " + otaSlots[0].partition.sizeHex + " 不同（不阻止构建，但 OTA 切换/回滚时需自行确认容量）", factory.name);
    }
  } else if (otaData.length === 1) {
    push("warning", "ota_data_without_slots", "存在 otadata 分区但没有 ota_N app 槽（仅 factory 布局不需要 otadata）");
  }

  const errors = issues.filter((issue) => issue.severity === "error").map((issue) => issue.code + "：" + issue.message);
  const warnings = issues.filter((issue) => issue.severity === "warning").map((issue) => issue.code + "：" + issue.message);
  const usedBytes = planned.reduce((max, p) => Math.max(max, p.end), firstAllowed);
  return {
    ok: errors.length === 0 && flashKnown,
    partitions: planned,
    csv: renderCsv(planned),
    issues,
    errors,
    warnings,
    tableOffset,
    tableSize,
    flashBytes,
    flashSource,
    usedBytes,
    freeBytes: flashBytes === null ? null : Math.max(0, flashBytes - usedBytes),
  };
}

/* -------------------------------------------------------------------------- */
/* 现有 CSV 解析与分析                                                         */
/* -------------------------------------------------------------------------- */

export interface ParsedPartitionCsv {
  readonly rows: PartitionSpec[];
  readonly issues: PartitionIssue[];
  readonly comments: string[];
  readonly header: string | null;
}

export function parsePartitionCsv(text: string): ParsedPartitionCsv {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const rows: PartitionSpec[] = [];
  const issues: PartitionIssue[] = [];
  const comments: string[] = [];
  let header: string | null = null;
  const lines = source.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = (lines[index] ?? "").trim();
    if (line === "") continue;
    if (line.startsWith("#")) {
      comments.push(line);
      if (/^#\s*Name\s*,\s*Type\s*,\s*SubType\s*,\s*Offset\s*,\s*Size\s*,\s*Flags\s*$/iu.test(line)) header = line;
      continue;
    }
    if (line.includes("$")) {
      issues.push({ severity: "error", code: "csv_variable", message: "第 " + String(lineNumber) + " 行包含 $ 变量展开，本工具不支持；请写显式数值" });
      continue;
    }
    const fields = line.split(",").map((item) => item.trim());
    while (fields.length > 6 && (fields[fields.length - 1] ?? "") === "") fields.pop();
    if (fields.length < 5) {
      issues.push({ severity: "error", code: "csv_columns", message: "第 " + String(lineNumber) + " 行少于 5 列（Name, Type, SubType, Offset, Size[, Flags]）：" + line.slice(0, 80) });
      continue;
    }
    if (fields.length > 6) {
      issues.push({ severity: "error", code: "csv_columns", message: "第 " + String(lineNumber) + " 行多于 6 列：" + line.slice(0, 80) });
      continue;
    }
    const [name = "", type = "", subtype = "", offset = "", size = "", flags = ""] = fields;
    if (size === "") {
      issues.push({ severity: "error", code: "csv_size", message: "第 " + String(lineNumber) + " 行缺少 Size：" + line.slice(0, 80) });
      continue;
    }
    if (type === "") {
      issues.push({ severity: "error", code: "csv_type", message: "第 " + String(lineNumber) + " 行缺少 Type：" + line.slice(0, 80) });
      continue;
    }
    rows.push({ name, type, subtype, ...(offset === "" ? {} : { offset }), size, flags });
  }
  return { rows, issues, comments, header };
}

export interface PartitionAnalysis {
  readonly ok: boolean;
  readonly partitions: readonly PlannedPartition[];
  readonly csv: string;
  readonly issues: readonly PartitionIssue[];
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly flashBytes: number | null;
  readonly flashSource: FlashSource;
  readonly tableOffset: number;
  readonly tableSize: number;
  readonly usedBytes: number;
  readonly freeBytes: number | null;
  readonly parsedRows: number;
  readonly header: string | null;
}

export function analyzePartitionTable(
  text: string,
  options: { flashBytes?: number | null; flashSource?: FlashSource; tableOffset?: number; tableSize?: number } = {},
): PartitionAnalysis {
  const parsed = parsePartitionCsv(text);
  const plan = planPartitions({
    partitions: parsed.rows,
    flashBytes: options.flashBytes ?? null,
    flashSource: options.flashSource ?? "unknown",
    ...(options.tableOffset === undefined ? {} : { tableOffset: options.tableOffset }),
    ...(options.tableSize === undefined ? {} : { tableSize: options.tableSize }),
  });
  const issues: PartitionIssue[] = [...parsed.issues, ...plan.issues];
  const parseErrors = parsed.issues.filter((issue) => issue.severity === "error").map((issue) => issue.code + "：" + issue.message);
  const errors = [...parseErrors, ...plan.errors];
  const ok = plan.ok && parseErrors.length === 0;
  return {
    ok,
    partitions: plan.partitions,
    csv: plan.csv,
    issues,
    errors,
    warnings: plan.warnings,
    flashBytes: plan.flashBytes,
    flashSource: plan.flashSource,
    tableOffset: plan.tableOffset,
    tableSize: plan.tableSize,
    usedBytes: plan.usedBytes,
    freeBytes: plan.freeBytes,
    parsedRows: parsed.rows.length,
    header: parsed.header,
  };
}

/* -------------------------------------------------------------------------- */
/* 工程集成：探测 Flash / 分区表偏移、读取现有 CSV、事务写盘                    */
/* -------------------------------------------------------------------------- */

export interface ProjectPartitionContext {
  readonly flashBytes: number | null;
  readonly flashSource: FlashSource;
  readonly tableOffset: number;
}

/** 从工程 sdkconfig（优先）/sdkconfig.defaults 读取 Flash 容量与分区表偏移；未知则返回 null。 */
export function detectProjectPartitionContext(projectDir: string): ProjectPartitionContext {
  const dir = resolve(projectDir);
  let flashBytes: number | null = null;
  try {
    const info = inspectEsp32Project(dir);
    if (info.flashSize !== null) flashBytes = parseFlashSize(info.flashSize);
  } catch { /* 工程不可读时按未知处理 */ }
  let tableOffset = PARTITION_TABLE_OFFSET_DEFAULT;
  for (const name of ["sdkconfig", "sdkconfig.defaults"]) {
    try {
      const text = readFileSync(join(dir, name), "utf8");
      const match = /^\s*CONFIG_PARTITION_TABLE_OFFSET\s*=\s*(0x[0-9a-fA-F]+|\d+)\s*$/mu.exec(text);
      if (match !== null && match[1] !== undefined) {
        const parsed = Number.parseInt(match[1], /^0x/iu.test(match[1]) ? 16 : 10);
        if (Number.isSafeInteger(parsed) && parsed > 0 && parsed % DATA_OFFSET_ALIGN === 0) {
          tableOffset = parsed;
          break;
        }
      }
    } catch { /* 文件不存在 */ }
  }
  return { flashBytes, flashSource: flashBytes === null ? "unknown" : "project", tableOffset };
}

const FORBIDDEN_CSV_ROOTS = new Set(["build", ".git", "managed_components", "components", "main", ".dsh-firmware", "node_modules"]);

/** 解析工程内 CSV 相对路径：必须是相对路径、不得逃出工程、不得写进 build 等生成目录。 */
export function resolvePartitionCsvPath(projectDir: string, file?: string): { ok: true; path: string; relativePath: string } | { ok: false; error: string } {
  const dir = resolve(projectDir);
  const raw = typeof file === "string" && file.trim() !== "" ? file.trim() : "partitions.csv";
  if (raw.includes("\u0000")) return { ok: false, error: "CSV 路径包含 NUL 字符" };
  if (isAbsolute(raw) || /^[A-Za-z]:/u.test(raw)) return { ok: false, error: "CSV 路径必须是工程内相对路径（不允许绝对路径）：" + raw };
  const normalized = raw.replace(/\\/gu, "/");
  const segments = normalized.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0 || segments.some((segment) => segment === "..")) return { ok: false, error: "CSV 路径不得为空或包含 ..：" + raw };
  if (FORBIDDEN_CSV_ROOTS.has((segments[0] ?? "").toLowerCase())) return { ok: false, error: "CSV 不得写进生成/受保护目录（" + segments[0] + "）：" + raw };
  if (!normalized.toLowerCase().endsWith(".csv")) return { ok: false, error: "分区表文件必须是 .csv：" + raw };
  const path = resolve(dir, normalized);
  const rel = relative(dir, path);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return { ok: false, error: "CSV 路径越出工程目录：" + raw };
  if (existsSync(path) && statSync(path).isDirectory()) return { ok: false, error: "目标路径是目录而不是文件：" + path };
  return { ok: true, path, relativePath: rel.replace(/\\/gu, "/") };
}

export interface ProjectPartitionInspection {
  readonly ok: boolean;
  readonly error: string;
  readonly projectDir: string;
  readonly file: string;
  readonly path: string;
  readonly exists: boolean;
  readonly sha256: string | null;
  readonly bytes: number;
  readonly analysis: PartitionAnalysis;
}

export function inspectProjectPartitionTable(
  projectDir: string,
  options: { file?: string; flashSize?: string; flashBytes?: number; tableOffset?: number } = {},
): ProjectPartitionInspection {
  const dir = resolve(projectDir);
  const pathInfo = resolvePartitionCsvPath(dir, options.file);
  const file = pathInfo.ok ? pathInfo.relativePath : (options.file ?? "partitions.csv");
  if (!pathInfo.ok) {
    return {
      ok: false, error: pathInfo.error, projectDir: dir, file, path: "", exists: false, sha256: null, bytes: 0,
      analysis: analyzePartitionTable("", {}),
    };
  }
  const path = pathInfo.path;
  let exists = false;
  let text = "";
  try { const st = statSync(path); exists = st.isFile(); if (exists) { text = readFileSync(path, "utf8"); } } catch { exists = false; }
  const ctx = detectProjectPartitionContext(dir);
  let flashBytes: number | null = options.flashBytes ?? null;
  let flashSource: FlashSource = "unknown";
  if (flashBytes !== null) flashSource = "argument";
  else if (options.flashSize !== undefined && options.flashSize.trim() !== "") {
    flashBytes = parseFlashSize(options.flashSize);
    if (flashBytes === null) {
      return {
        ok: false, error: "flashSize 无法解析（示例：4MB / 8MB）：" + options.flashSize, projectDir: dir, file, path, exists: true,
        sha256: exists ? sha256Hex(text) : null, bytes: Buffer.byteLength(text, "utf8"),
        analysis: { ok: false, partitions: [], csv: "", issues: [], errors: ["flashSize 无法解析：" + options.flashSize], warnings: [], flashBytes: null, flashSource: "unknown", tableOffset: ctx.tableOffset, tableSize: PARTITION_TABLE_SIZE_DEFAULT, usedBytes: 0, freeBytes: null, parsedRows: 0, header: null },
      };
    }
    flashSource = "argument";
  } else { flashBytes = ctx.flashBytes; flashSource = ctx.flashSource; }
  const analysis = analyzePartitionTable(text, {
    flashBytes, flashSource,
    tableOffset: options.tableOffset ?? ctx.tableOffset,
  });
  return {
    ok: exists && analysis.ok,
    error: !exists ? "分区表 CSV 不存在：" + path : analysis.ok ? "" : (analysis.errors[0] ?? "分区表校验未通过"),
    projectDir: dir, file, path, exists,
    sha256: exists ? sha256Hex(text) : null,
    bytes: exists ? Buffer.byteLength(text, "utf8") : 0,
    analysis,
  };
}

export interface WritePartitionOptions {
  readonly projectDir: string;
  readonly file?: string;
  readonly partitions: readonly PartitionSpec[];
  /** 显式 Flash 容量（例如 "4MB"）；省略时从工程 sdkconfig/sdkconfig.defaults 探测。 */
  readonly flashSize?: string;
  readonly flashBytes?: number | null;
  readonly tableOffset?: number;
  readonly tableSize?: number;
  /** 默认 false（只预览不写盘）；真正写入必须显式 true。 */
  readonly apply?: boolean;
  /** 目标 CSV 已存在时必填：当前文件内容 SHA-256。 */
  readonly expectedHash?: string;
  readonly cacheRoot?: string;
  readonly env?: EnvRecord;
  readonly label?: string;
}

export interface PartitionWriteResult {
  readonly ok: boolean;
  readonly applied: boolean;
  readonly dryRun: boolean;
  readonly unchanged: boolean;
  readonly projectDir: string;
  readonly file: string;
  readonly path: string;
  readonly beforeHash: string | null;
  readonly afterHash: string;
  readonly beforeExists: boolean;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  readonly backupId: string | null;
  readonly backupPath: string | null;
  readonly plan: PartitionPlan;
  readonly issues: readonly PartitionIssue[];
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

export function writePartitionTable(options: WritePartitionOptions): PartitionWriteResult {
  const dir = resolve(options.projectDir);
  const dryRun = options.apply !== true;
  const pathInfo = resolvePartitionCsvPath(dir, options.file);
  if (!pathInfo.ok) {
    const plan = planPartitions({ partitions: [], flashBytes: null, flashSource: "unknown" });
    return {
      ok: false, applied: false, dryRun, unchanged: false, projectDir: dir, file: options.file ?? "partitions.csv", path: "",
      beforeHash: null, afterHash: "", beforeExists: false, bytesBefore: 0, bytesAfter: 0, backupId: null, backupPath: null,
      plan, issues: plan.issues, errors: [pathInfo.error], warnings: [],
    };
  }
  const { path, relativePath: file } = pathInfo;
  let beforeExists = false;
  let beforeText = "";
  let beforeHash: string | null = null;
  try {
    const st = statSync(path);
    if (st.isFile()) { beforeExists = true; beforeText = readFileSync(path, "utf8"); beforeHash = sha256Hex(beforeText); }
  } catch { beforeExists = false; }

  const ctx = detectProjectPartitionContext(dir);
  let flashBytes: number | null;
  let flashSource: FlashSource;
  let flashError: string | null = null;
  if (options.flashBytes !== undefined && options.flashBytes !== null) {
    if (Number.isSafeInteger(options.flashBytes) && options.flashBytes > 0) { flashBytes = options.flashBytes; flashSource = "argument"; }
    else { flashBytes = null; flashSource = "unknown"; flashError = "flashBytes 非法：" + String(options.flashBytes); }
  } else if (options.flashSize !== undefined && options.flashSize.trim() !== "") {
    flashBytes = parseFlashSize(options.flashSize);
    flashSource = flashBytes === null ? "unknown" : "argument";
    if (flashBytes === null) flashError = "flashSize 无法解析（示例：4MB / 8MB）：" + options.flashSize;
  } else {
    flashBytes = ctx.flashBytes;
    flashSource = ctx.flashSource;
  }
  const plan = planPartitions({
    partitions: options.partitions,
    flashBytes,
    flashSource,
    tableOffset: options.tableOffset ?? ctx.tableOffset,
    ...(options.tableSize === undefined ? {} : { tableSize: options.tableSize }),
  });
  const errors = [...(flashError === null ? [] : [flashError]), ...plan.errors];
  const base = {
    dryRun, projectDir: dir, file, path, beforeHash, beforeExists,
    bytesBefore: Buffer.byteLength(beforeText, "utf8"),
    plan, issues: plan.issues, warnings: plan.warnings,
  };
  if (errors.length > 0) {
    return {
      ...base, ok: false, applied: false, unchanged: false, afterHash: "", bytesAfter: base.bytesBefore,
      backupId: null, backupPath: null, errors,
    };
  }
  const afterHash = sha256Hex(plan.csv);
  const bytesAfter = Buffer.byteLength(plan.csv, "utf8");
  const unchanged = beforeHash === afterHash;
  if (dryRun) {
    return { ...base, ok: true, applied: false, unchanged, afterHash, bytesAfter, backupId: null, backupPath: null, errors: [] };
  }
  const expected = checkExpectedHash(beforeHash, options.expectedHash);
  if (!expected.ok) {
    return { ...base, ok: false, applied: false, unchanged, afterHash, bytesAfter, backupId: null, backupPath: null, errors: [expected.error] };
  }
  if (unchanged) {
    return { ...base, ok: true, applied: false, unchanged: true, afterHash, bytesAfter, backupId: null, backupPath: null, errors: [] };
  }
  let backupId: string | null = null;
  let backupPath: string | null = null;
  try {
    if (beforeExists) {
      const record = createBackup({
        cacheRoot: options.cacheRoot, env: options.env, backupKind: "partition", projectDir: dir,
        target: file, content: beforeText, label: options.label ?? "auto-pre-write",
      });
      backupId = record.backupId;
      backupPath = join(backupDirectory({ cacheRoot: options.cacheRoot, env: options.env, backupKind: "partition", projectDir: dir }), record.backupId + ".json");
    }
    atomicWriteFile(path, plan.csv);
    const reread = readFileSync(path, "utf8");
    if (sha256Hex(reread) !== afterHash) {
      return { ...base, ok: false, applied: false, unchanged: false, afterHash, bytesAfter, backupId, backupPath, errors: ["写入后回读校验失败：CSV 哈希与预期不一致"] };
    }
    return { ...base, ok: true, applied: true, unchanged: false, afterHash, bytesAfter, backupId, backupPath, errors: [] };
  } catch (error) {
    return {
      ...base, ok: false, applied: false, unchanged: false, afterHash, bytesAfter, backupId, backupPath,
      errors: ["写入失败：" + (error instanceof Error ? error.message : String(error))],
    };
  }
}
