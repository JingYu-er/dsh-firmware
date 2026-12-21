/**
 * ESP32 外设树：读取 Espressif 官方 SVD。
 *
 * 数据来源：https://github.com/espressif/svd（Apache-2.0）。官方 SVD 仍为
 * in-progress，可能缺少外设、寄存器或位域；不根据手册手写或补造缺失项。
 * SVD 不随插件打包，首次按 target 下载到用户状态目录，之后复用本机缓存。
 * 解析复用 STM32 DFP 的零依赖解析器，输出结构与调试台「外设树」一致。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { parseSvdXml, type XmlSvdDocument } from "../../data/svd-xml.js";
import { statePath } from "../../state-dirs.js";
import { inspectEsp32Project } from "./project.js";

export const ESPRESSIF_SVD_REPO = "espressif/svd";
/** 固定到调研时官方仓 main 的提交，避免同一 target 在不同机器上因 main 变化而得到不同的寄存器表。 */
export const ESPRESSIF_SVD_REF = "be20aa12560889d6125d144cdb48cf615ac17628";
export const ESPRESSIF_SVD_LICENSE = "Apache-2.0";
const DOWNLOAD_TIMEOUT_MS = 30_000;

export interface Esp32SvdField {
  name: string;
  bitOffset: number;
  bitWidth: number;
}

export interface Esp32SvdRegister {
  name: string;
  address: number;
  size: number;
  access: string;
  fields: Esp32SvdField[];
}

export interface Esp32SvdPeripheral {
  name: string;
  baseAddress: number;
  registers: Esp32SvdRegister[];
}

export interface Esp32SvdTree {
  ok: boolean;
  chip: string;
  line: string;
  family: string;
  peripherals: Esp32SvdPeripheral[];
  message: string;
  source: "espressif-svd" | "none";
  filterSource: "none";
  hidden: string[];
}

export function espressifSvdUrl(target: string): string {
  return espressifSvdUrls(target)[2] ?? "";
}

/** 与现有数据下载相同：优先 jsDelivr 镜像，最后回落 GitHub raw。 */
export function espressifSvdUrls(target: string): string[] {
  const rel = "svd/" + target + ".svd";
  return [
    "https://cdn.jsdelivr.net/gh/" + ESPRESSIF_SVD_REPO + "@" + ESPRESSIF_SVD_REF + "/" + rel,
    "https://fastly.jsdelivr.net/gh/" + ESPRESSIF_SVD_REPO + "@" + ESPRESSIF_SVD_REF + "/" + rel,
    "https://raw.githubusercontent.com/" + ESPRESSIF_SVD_REPO + "/" + ESPRESSIF_SVD_REF + "/" + rel,
  ];
}

function homeOf(env: NodeJS.ProcessEnv): string {
  const configured = (env.USERPROFILE ?? env.HOME ?? "").trim();
  return configured !== "" ? configured : homedir();
}

/** 用户级缓存路径；跟随新的 .dsh-firmware 状态目录，并兼容已有旧目录。 */
export function esp32SvdCachePath(target: string, env: NodeJS.ProcessEnv = process.env): string {
  return statePath(homeOf(env), "esp32-svd", ESPRESSIF_SVD_REF.slice(0, 12), target + ".svd");
}

interface ParsedCache {
  path: string;
  size: number;
  mtimeMs: number;
  doc: XmlSvdDocument;
}

let parsedCache: ParsedCache | null = null;

/** 测试用：丢弃内存中的解析结果。 */
export function resetEsp32SvdCache(): void {
  parsedCache = null;
}

function readCachedXml(path: string): string | null {
  try {
    const text = readFileSync(path, "utf8");
    return text.includes("<device") && text.includes("<peripherals") ? text : null;
  } catch {
    return null;
  }
}

function parseCached(path: string, text: string): XmlSvdDocument | null {
  try {
    const stat = statSync(path);
    if (parsedCache !== null && parsedCache.path === path && parsedCache.size === stat.size && parsedCache.mtimeMs === stat.mtimeMs) {
      return parsedCache.doc;
    }
    const doc = parseSvdXml(text);
    if (doc.peripherals.length === 0) return null;
    parsedCache = { path, size: stat.size, mtimeMs: stat.mtimeMs, doc };
    return doc;
  } catch {
    return null;
  }
}

async function downloadSvd(target: string, path: string, signal?: AbortSignal): Promise<{ text: string | null; error: string }> {
  const errors: string[] = [];
  let allNotFound = true;
  for (const url of espressifSvdUrls(target)) {
    const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    try {
      const response = await fetch(url, { signal: combined, redirect: "follow", headers: { "User-Agent": "dsh-stm32", Accept: "*/*" } });
      if (!response.ok) {
        if (response.status !== 404 && response.status !== 410) allNotFound = false;
        errors.push("HTTP " + response.status + " " + url);
        continue;
      }
      const text = await response.text();
      if (!text.includes("<device") || !text.includes("<peripherals") || parseSvdXml(text).peripherals.length === 0) {
        allNotFound = false;
        errors.push("内容格式不符合预期：" + url);
        continue;
      }
      mkdirSync(dirname(path), { recursive: true });
      const tmp = path + ".tmp-" + process.pid + "-" + Date.now();
      try {
        writeFileSync(tmp, text, "utf8");
        renameSync(tmp, path);
      } finally {
        if (existsSync(tmp)) rmSync(tmp, { force: true });
      }
      return { text, error: "" };
    } catch (error) {
      allNotFound = false;
      const reason = error instanceof Error ? error.message : String(error);
      errors.push(reason + " " + url);
    }
  }
  if (allNotFound) {
    return {
      text: null,
      error: "Espressif 官方 SVD 仓库暂无 " + target + ".svd，外设树暂不可用（官方数据尚未覆盖此 target）",
    };
  }
  const last = errors[errors.length - 1] ?? "未知错误";
  return { text: null, error: "下载 Espressif 官方 SVD 失败（" + target + "）：" + last };
}

/** 把 XML 裁成调试台所需的外设 → 寄存器 → 位域结构；可按外设、寄存器过滤。 */
export function mapEsp32SvdTree(doc: XmlSvdDocument, target: string, options: { peripheral?: string; register?: string } = {}): Esp32SvdTree {
  const peripherals: Esp32SvdPeripheral[] = [];
  for (const item of doc.peripherals) {
    if (options.peripheral !== undefined && options.peripheral !== "" && options.peripheral !== item.name) continue;
    const registers: Esp32SvdRegister[] = [];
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
    peripherals.push({ name: item.name, baseAddress: (item.baseAddress) >>> 0, registers });
  }
  return {
    ok: true, chip: doc.device || target, line: target, family: "ESP32", peripherals,
    message: "", source: "espressif-svd", filterSource: "none", hidden: [],
  };
}

/**
 * 读取当前 ESP-IDF 工程的外设树。target 来自工程事实（sdkconfig / sdkconfig.defaults，
 * 与调试台识别一致）；未识别的工程沿用控制台默认的经典 ESP32。无缓存且需要联网时
 * 只下载官方 SVD；失败以可读消息返回，不抛异常，不影响调试会话。
 */
export async function readEsp32SvdTree(
  projectDir: string,
  options: { peripheral?: string; register?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<Esp32SvdTree> {
  const env = options.env ?? process.env;
  const info = inspectEsp32Project(projectDir);
  const target = (info.target ?? "esp32").trim().toLowerCase();
  const empty: Esp32SvdTree = {
    ok: false, chip: target, line: target, family: "ESP32", peripherals: [],
    message: "", source: "none", filterSource: "none", hidden: [],
  };
  if (!/^[a-z0-9]+$/u.test(target)) return { ...empty, message: "ESP32 target 名称不合法：" + target };

  const path = esp32SvdCachePath(target, env);
  let text = readCachedXml(path);
  if (text === null) {
    const fetched = await downloadSvd(target, path, options.signal);
    if (fetched.text === null) return { ...empty, message: fetched.error };
    text = fetched.text;
  }
  const doc = parseCached(path, text);
  if (doc === null) return { ...empty, message: "Espressif SVD 解析失败（" + path + "）" };
  return mapEsp32SvdTree(doc, target, { peripheral: options.peripheral, register: options.register });
}
