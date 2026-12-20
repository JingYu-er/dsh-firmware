/**
 * ESP32 OTA 发布包（打包 / 校验）。
 *
 * - 只复制真实构建出的 app .bin（优先 build/flasher_args.json 的 app 文件），
 *   绝不凭空构造 ESP 镜像头；第一字节必须是 magic 0xE9，且 chip id 必须与工程 target 匹配。
 * - 生成 manifest JSON：project / target / version / description / 构建产物 SHA-256 / 包 SHA-256
 *   / 镜像头摘要 / 签名验证状态（不做签名，不生成密钥，不写 eFuse）。
 * - 输出目录：相对路径必须留在工程内且不得写入 build 等生成目录；绝对路径仅接受明确的
 *   安全绝对目录（非盘根、非用户主目录本身、非工程祖先、非系统目录），并回报 outsideProject。
 * - 校验已有 manifest 与包内 .bin 的字节数 / SHA-256 / magic / chip，并对比当前构建产物差异。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse as parsePath, relative, resolve } from "node:path";
import { inspectEsp32Project } from "./project.js";
import { relativeInside, sha256Hex } from "./config-tx.js";

export const ESP_IMAGE_MAGIC = 0xe9;
export const ESP_IMAGE_HEADER_BYTES = 24;
export const OTA_MANIFEST_SCHEMA = "dsh-firmware.esp32.ota-manifest/1";
export const OTA_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u;

/** ESP-IDF `esp_image_header_t.chip_id`（与 esp_app_format.h 的 esp_chip_id_t 枚举一致）。 */
export const ESP_CHIP_IDS: Readonly<Record<string, number>> = {
  esp32: 0x0000,
  esp32s2: 0x0002,
  esp32c3: 0x0005,
  esp32s3: 0x0009,
  esp32c2: 0x000c,
  esp32c6: 0x000d,
  esp32h2: 0x0010,
  esp32p4: 0x0012,
  esp32c61: 0x0014,
  esp32c5: 0x0017,
  esp32h21: 0x0019,
  esp32h4: 0x001c,
};

const CHIP_NAMES: Readonly<Record<number, string>> = Object.fromEntries(
  Object.entries(ESP_CHIP_IDS).map(([name, id]) => [id, name]),
);

export function chipNameForId(id: number): string | null {
  return CHIP_NAMES[id] ?? null;
}

function isRegularFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hex4(value: number): string {
  return "0x" + value.toString(16).toUpperCase().padStart(4, "0");
}

function hex32(value: number): string {
  return "0x" + (value >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

/* -------------------------------------------------------------------------- */
/* ESP 镜像头解析                                                              */
/* -------------------------------------------------------------------------- */

export interface EspImageHeaderInfo {
  readonly valid: boolean;
  readonly bytes: number;
  readonly magic: number;
  readonly magicHex: string;
  readonly segmentCount: number;
  readonly entryAddr: number;
  readonly entryAddrHex: string;
  readonly chipId: number;
  readonly chipIdHex: string;
  readonly chipName: string | null;
  readonly hashAppended: boolean;
  readonly errors: readonly string[];
}

/** 只读解析 ESP-IDF 镜像头前 24 字节（magic 0xE9 / segment_count / entry_addr / chip_id）。 */
export function parseEspImageHeader(buffer: Buffer): EspImageHeaderInfo {
  const errors: string[] = [];
  const bytes = buffer.length;
  const magic = bytes > 0 ? (buffer[0] as number) : -1;
  const magicHex = magic >= 0 ? "0x" + magic.toString(16).padStart(2, "0") : "";
  if (bytes < ESP_IMAGE_HEADER_BYTES) {
    errors.push("文件只有 " + String(bytes) + " 字节，不足 ESP 镜像头 " + String(ESP_IMAGE_HEADER_BYTES) + " 字节");
    return {
      valid: false, bytes, magic, magicHex, segmentCount: 0, entryAddr: 0, entryAddrHex: "0x00000000",
      chipId: 0, chipIdHex: "0x0000", chipName: null, hashAppended: false, errors,
    };
  }
  if (magic !== ESP_IMAGE_MAGIC) {
    errors.push("不是 ESP 应用镜像：首字节 " + (magic >= 0 ? magicHex : "（空）") + " != magic 0xE9");
  }
  const segmentCount = buffer[1] as number;
  if (segmentCount === 0) errors.push("镜像头 segment_count = 0，不是有效 ESP 镜像");
  const entryAddr = buffer.readUInt32LE(4);
  const chipId = buffer.readUInt16LE(12);
  const hashAppended = buffer[23] === 1;
  return {
    valid: errors.length === 0,
    bytes,
    magic,
    magicHex,
    segmentCount,
    entryAddr,
    entryAddrHex: hex32(entryAddr),
    chipId,
    chipIdHex: hex4(chipId),
    chipName: chipNameForId(chipId),
    hashAppended,
    errors,
  };
}

export function validateImageTarget(
  header: EspImageHeaderInfo,
  target: string,
): { status: "match" | "mismatch" | "unknown-target"; expectedChipId: number | null; message: string } {
  const key = target.trim().toLowerCase();
  const expected = ESP_CHIP_IDS[key];
  if (expected === undefined) {
    return { status: "unknown-target", expectedChipId: null, message: "未知 target \"" + target + "\"：没有内置 chip id 对照表，芯片校验未验证（镜像头 chip_id=" + header.chipIdHex + "）" };
  }
  if (header.chipId !== expected) {
    return { status: "mismatch", expectedChipId: expected, message: "镜像芯片不匹配：target " + key + " 需要 chip_id " + hex4(expected) + "，镜像头是 " + header.chipIdHex + (header.chipName === null ? "" : "（" + header.chipName + "）") };
  }
  return { status: "match", expectedChipId: expected, message: "镜像芯片与 target 一致：" + key + "（chip_id " + hex4(expected) + "）" };
}

/* -------------------------------------------------------------------------- */
/* 构建产物 app .bin 定位                                                       */
/* -------------------------------------------------------------------------- */

export type AppBinSource = "explicit" | "flasher_args.json" | "project_name" | "flash_args" | "build_scan" | "none";

export interface AppImageResolution {
  readonly ok: boolean;
  readonly error: string;
  readonly path: string;
  readonly relativePath: string;
  readonly source: AppBinSource;
  readonly notes: readonly string[];
}

interface BuildAppCandidate {
  readonly path: string;
  readonly offset?: string;
  readonly origin: string;
}

function readFlasherApp(buildDir: string, projectDir: string): { candidate: BuildAppCandidate | null; error: string } {
  const jsonPath = join(buildDir, "flasher_args.json");
  if (!isRegularFile(jsonPath)) return { candidate: null, error: "" };
  try {
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { candidate: null, error: "flasher_args.json 不是对象" };
    const app = (parsed as { app?: unknown }).app;
    let file: unknown;
    let offset: unknown;
    if (typeof app === "string") file = app;
    else if (app !== null && typeof app === "object" && !Array.isArray(app)) {
      file = (app as { file?: unknown }).file;
      offset = (app as { offset?: unknown }).offset;
    }
    if (typeof file !== "string" || file.trim() === "") return { candidate: null, error: "flasher_args.json 没有 app.file" };
    const filePath = isAbsolute(file) ? resolve(file) : resolve(buildDir, file);
    if (relativeInside(projectDir, filePath) === null) return { candidate: null, error: "flasher_args.json 的 app.file 指向工程之外：" + file };
    if (!isRegularFile(filePath)) return { candidate: null, error: "flasher_args.json 的 app.file 不存在：" + file };
    return { candidate: { path: filePath, offset: typeof offset === "string" ? offset : undefined, origin: "flasher_args.json" }, error: "" };
  } catch (error) {
    return { candidate: null, error: "flasher_args.json 解析失败：" + errorMessage(error) };
  }
}

function readFlashArgs(buildDir: string, projectDir: string): BuildAppCandidate[] {
  const argsPath = join(buildDir, "flash_args");
  const result: BuildAppCandidate[] = [];
  if (!isRegularFile(argsPath)) return result;
  try {
    for (const rawLine of readFileSync(argsPath, "utf8").split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (line === "" || line.startsWith("#") || line.startsWith("--")) continue;
      const match = /^(0x[0-9a-fA-F]+|\d+)\s+(.+\.bin)\s*$/u.exec(line);
      if (match === null) continue;
      const offsetText = match[1] ?? "";
      const file = match[2] ?? "";
      const path = isAbsolute(file) ? resolve(file) : resolve(buildDir, file);
      if (relativeInside(projectDir, path) === null) continue;
      if (!isRegularFile(path)) continue;
      result.push({ path, offset: offsetText.toLowerCase(), origin: "flash_args" });
    }
  } catch { /* 读不到就按候选为空处理 */ }
  return result;
}

function looksLikeNonAppBin(path: string): boolean {
  const name = basename(path).toLowerCase();
  return name.includes("bootloader") || name.includes("partition") || name.includes("otadata");
}

export function resolveAppImage(projectDir: string, explicit?: string): AppImageResolution {
  const dir = resolve(projectDir);
  const info = inspectEsp32Project(dir);
  const buildDir = join(dir, "build");
  const notes: string[] = [];
  const fail = (error: string): AppImageResolution => ({ ok: false, error, path: "", relativePath: "", source: "none", notes });

  if (explicit !== undefined && explicit.trim() !== "") {
    const candidate = isAbsolute(explicit) ? resolve(explicit) : resolve(dir, explicit);
    if (relativeInside(dir, candidate) === null) return fail("appBin 必须是工程目录内的文件：" + explicit);
    if (!isRegularFile(candidate)) return fail("指定的 appBin 不存在或不是文件：" + explicit);
    const flasher = readFlasherApp(buildDir, dir);
    if (flasher.candidate !== null && resolve(flasher.candidate.path) !== candidate) {
      notes.push("显式 appBin 与 build/flasher_args.json 的 app 文件不同（" + relative(dir, candidate).replace(/\\/gu, "/") + " vs " + relative(dir, flasher.candidate.path).replace(/\\/gu, "/") + "），将以显式文件为准");
    }
    return { ok: true, error: "", path: candidate, relativePath: relative(dir, candidate).replace(/\\/gu, "/"), source: "explicit", notes };
  }

  if (!isDirectory(buildDir)) return fail("尚未构建：build 目录不存在，请先执行 esp32_build 或传 appBin");

  const flasher = readFlasherApp(buildDir, dir);
  if (flasher.candidate !== null) {
    return { ok: true, error: "", path: flasher.candidate.path, relativePath: relative(dir, flasher.candidate.path).replace(/\\/gu, "/"), source: "flasher_args.json", notes };
  }
  if (flasher.error !== "") notes.push(flasher.error);

  if (info.projectName !== null) {
    const candidate = join(buildDir, info.projectName + ".bin");
    if (isRegularFile(candidate)) {
      return { ok: true, error: "", path: candidate, relativePath: relative(dir, candidate).replace(/\\/gu, "/"), source: "project_name", notes };
    }
  }

  const flashArgsCandidates = readFlashArgs(buildDir, dir);
  if (flashArgsCandidates.length > 0) {
    const appOffset = (() => {
      try {
        const parsed = JSON.parse(readFileSync(join(buildDir, "flasher_args.json"), "utf8")) as { app?: unknown };
        const appValue = parsed.app;
        if (appValue !== null && typeof appValue === "object" && !Array.isArray(appValue)) {
          const offset = (appValue as { offset?: unknown }).offset;
          return typeof offset === "string" ? offset.toLowerCase() : undefined;
        }
        return undefined;
      } catch { return undefined; }
    })();
    const byOffset = appOffset === undefined ? undefined : flashArgsCandidates.find((c) => c.offset !== undefined && Number.parseInt(c.offset, 16) === Number.parseInt(appOffset, 16));
    if (byOffset !== undefined) {
      return { ok: true, error: "", path: byOffset.path, relativePath: relative(dir, byOffset.path).replace(/\\/gu, "/"), source: "flash_args", notes };
    }
    const remaining = flashArgsCandidates.filter((c) => !looksLikeNonAppBin(c.path));
    if (remaining.length === 1 && remaining[0] !== undefined) {
      return { ok: true, error: "", path: remaining[0].path, relativePath: relative(dir, remaining[0].path).replace(/\\/gu, "/"), source: "flash_args", notes };
    }
  }

  const topLevelBins = info.artifacts.bin.slice().sort();
  const remaining = topLevelBins.filter((p) => !looksLikeNonAppBin(p));
  if (remaining.length === 1 && remaining[0] !== undefined) {
    return { ok: true, error: "", path: remaining[0], relativePath: relative(dir, remaining[0]).replace(/\\/gu, "/"), source: "build_scan", notes };
  }
  const candidates = [...new Set([...flashArgsCandidates.map((c) => relative(dir, c.path).replace(/\\/gu, "/")), ...topLevelBins.map((p) => relative(dir, p).replace(/\\/gu, "/"))])];
  return {
    ok: false,
    error: "无法唯一确定 app .bin：build/flasher_args.json、工程名 <project>.bin 与 flash_args 均未给出唯一候选" + (candidates.length > 0 ? "（候选：" + candidates.join(", ") + "）" : "") + "；请先 esp32_build 或显式传 appBin",
    path: "", relativePath: "", source: "none", notes,
  };
}

/* -------------------------------------------------------------------------- */
/* 输出目录解析                                                                */
/* -------------------------------------------------------------------------- */

export interface OutDirResolution {
  readonly ok: boolean;
  readonly error: string;
  readonly path: string;
  readonly relativePath: string;
  readonly outsideProject: boolean;
}

const PROTECTED_OUT_ROOTS = new Set(["build", ".git", "managed_components", "components", "main", ".dsh-firmware", "node_modules"]);

function isUnder(root: string, candidate: string): boolean {
  return relativeInside(root, candidate) !== null;
}

/** 解析并校验 OTA 输出目录：工程内子目录（安全相对路径）或明确的绝对目录。 */
export function resolveOtaOutDir(projectDir: string, outDir?: string): OutDirResolution {
  const dir = resolve(projectDir);
  const raw = outDir === undefined || outDir === null || outDir.trim() === "" ? "dist/ota" : outDir.trim();
  const fail = (error: string): OutDirResolution => ({ ok: false, error, path: "", relativePath: "", outsideProject: false });
  if (raw.includes("\u0000")) return fail("outDir 包含 NUL 字符");
  const absoluteLike = isAbsolute(raw) || /^[A-Za-z]:[\\/]/u.test(raw) || raw.startsWith("\\\\");
  if (absoluteLike) {
    const target = resolve(raw);
    const root = parsePath(target).root;
    if (target === resolve(root)) return fail("outDir 不能是磁盘根目录：" + target);
    if (target === resolve(homedir())) return fail("outDir 不能是用户主目录本身，请指定专用子目录：" + target);
    if (target === dir || isUnder(target, dir)) return fail("outDir 不能是工程目录本身或其祖先目录：" + target);
    const systemDirs = [process.env["SystemRoot"] ?? "C:\\Windows", process.env["ProgramFiles"] ?? "C:\\Program Files", process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)"];
    for (const systemDir of systemDirs) {
      if (systemDir !== "" && (target === resolve(systemDir) || isUnder(systemDir, target))) return fail("outDir 不能落在系统目录内：" + target);
    }
    if (existsSync(target) && !isDirectory(target)) return fail("outDir 已存在但不是目录：" + target);
    const rel = relativeInside(dir, target);
    return { ok: true, error: "", path: target, relativePath: rel === null ? target : rel.replace(/\\/gu, "/"), outsideProject: rel === null };
  }
  const target = resolve(dir, raw);
  const rel = relativeInside(dir, target);
  if (rel === null) return fail("outDir 必须是工程目录内的子目录（不能是工程根目录，也不能通过 .. 逃出工程）：" + raw);
  const normalizedRel = rel.replace(/\\/gu, "/");
  const firstSegment = (normalizedRel.split("/")[0] ?? "").toLowerCase();
  if (PROTECTED_OUT_ROOTS.has(firstSegment)) return fail("outDir 不得落在生成/受保护目录（" + firstSegment + "）内：" + raw);
  if (existsSync(target) && !isDirectory(target)) return fail("outDir 已存在但不是目录：" + target);
  return { ok: true, error: "", path: target, relativePath: normalizedRel, outsideProject: false };
}

/* -------------------------------------------------------------------------- */
/* 签名（只读验证；不生成密钥、不写 eFuse、不签名）                             */
/* -------------------------------------------------------------------------- */

export type SigningStatus = "unverified" | "verified" | "unsigned" | "failed" | "unavailable";

export interface OtaSigningRecord {
  readonly status: SigningStatus;
  /** 仅 status === "verified" 时为 true；unverified/unsigned/unavailable/failed 都为 false。 */
  readonly verified: boolean;
  readonly method: string;
  readonly details: string;
}

export function defaultUnverifiedSigning(): OtaSigningRecord {
  return {
    status: "unverified",
    verified: false,
    method: "none",
    details: "未执行签名验证；本工具不生成密钥、不签名、不写 eFuse。可传 verifySignature:true 用已安装的 espsecure.py 只读验证已有签名。",
  };
}

export function findEspsecurePy(idfRoot: string): string | null {
  const candidates = [
    join(idfRoot, "components", "esptool_py", "esptool", "espsecure.py"),
    join(idfRoot, "tools", "esptool_py", "espsecure.py"),
  ];
  for (const candidate of candidates) if (isRegularFile(candidate)) return candidate;
  return null;
}

/** espsecure.py verify_signature（v2）的参数；只读验证，不含任何签名/密钥生成子命令。 */
export function buildEspsecureVerifyArgs(imagePath: string, keyFile?: string): string[] {
  const args = ["verify_signature", "--version", "2"];
  if (keyFile !== undefined && keyFile.trim() !== "") args.push("--keyfile", keyFile.trim());
  args.push(imagePath);
  return args;
}

/** 解析 espsecure 非零退出的输出：明确未签名 → unsigned，其它 → failed。 */
export function classifySignatureOutput(output: string): "unsigned" | "failed" {
  if (/No signature|not signed|unsigned|signature block.{0,24}(missing|not found|absent)|image is not signed/iu.test(output)) return "unsigned";
  return "failed";
}

/* -------------------------------------------------------------------------- */
/* manifest 类型与打包                                                         */
/* -------------------------------------------------------------------------- */

export interface OtaManifestImage {
  readonly magic: string;
  readonly segmentCount: number;
  readonly entryAddr: string;
  readonly chipId: string;
  readonly chipName: string;
  readonly hashAppended: boolean;
}

export interface OtaManifest {
  readonly schema: typeof OTA_MANIFEST_SCHEMA;
  readonly kind: "dsh-firmware.esp32.ota";
  readonly project: string;
  readonly target: string;
  readonly version: string;
  readonly description: string;
  readonly createdAt: string;
  readonly artifactSha256: string;
  readonly packageSha256: string;
  readonly buildArtifact: { readonly path: string; readonly sha256: string; readonly bytes: number };
  readonly package: { readonly file: string; readonly sha256: string; readonly bytes: number };
  readonly image: OtaManifestImage;
  readonly signing: OtaSigningRecord;
  readonly generator: "dsh-firmware esp32_ota_package";
}

export interface OtaPackOptions {
  readonly projectDir: string;
  readonly version: string;
  readonly description?: string;
  readonly outDir?: string;
  readonly appBin?: string;
  readonly overwrite?: boolean;
  readonly dryRun?: boolean;
  /** 工具层如已执行只读签名验证，可把结果传入以便写进 manifest。 */
  readonly signing?: OtaSigningRecord;
  readonly now?: Date;
}

export interface OtaPackResult {
  readonly ok: boolean;
  readonly error: string;
  readonly applied: boolean;
  readonly dryRun: boolean;
  readonly projectDir: string;
  readonly projectName: string;
  readonly target: string;
  readonly outDir: string;
  readonly outputOutsideProject: boolean;
  readonly imageFile: string;
  readonly manifestFile: string;
  readonly binPath: string;
  readonly manifestPath: string;
  readonly bytes: number;
  readonly artifactSha256: string;
  readonly packageSha256: string;
  readonly manifest: OtaManifest | null;
  readonly signing: OtaSigningRecord;
  readonly source: AppBinSource;
  readonly sourcePath: string;
  readonly notes: readonly string[];
  readonly warnings: readonly string[];
  readonly errors: readonly string[];
  readonly overwritten: boolean;
}

function sanitizeProjectName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9_.-]+/gu, "_").replace(/^[._]+/u, "");
  return cleaned === "" ? "esp32-app" : cleaned.slice(0, 64);
}

function emptyPackResult(projectDir: string, message: string): OtaPackResult {
  const signing = defaultUnverifiedSigning();
  return {
    ok: false, error: message, applied: false, dryRun: true, projectDir, projectName: "", target: "", outDir: "", outputOutsideProject: false,
    imageFile: "", manifestFile: "", binPath: "", manifestPath: "", bytes: 0, artifactSha256: "", packageSha256: "",
    manifest: null, signing, source: "none", sourcePath: "", notes: [], warnings: [], errors: [message], overwritten: false,
  };
}

export function packOta(options: OtaPackOptions): OtaPackResult {
  const projectDir = resolve(options.projectDir);
  if (!isDirectory(projectDir)) return emptyPackResult(projectDir, "工程目录不存在：" + projectDir);
  const info = inspectEsp32Project(projectDir);
  if (!info.idfProject) return emptyPackResult(projectDir, "不是 ESP-IDF 工程（根 CMakeLists.txt 未引用 IDF project.cmake）：" + projectDir);
  if (info.target === null) return emptyPackResult(projectDir, "无法确定工程 target：sdkconfig / sdkconfig.defaults 缺少 CONFIG_IDF_TARGET");
  const target = info.target.toLowerCase();
  const projectName = sanitizeProjectName(info.projectName ?? basename(projectDir));

  const version = typeof options.version === "string" ? options.version.trim() : "";
  if (!OTA_VERSION_RE.test(version)) {
    return emptyPackResult(projectDir, "version 非法（1-64 位字母/数字/._+-，且不能以符号开头；会用于文件名）：" + String(options.version));
  }
  let description = typeof options.description === "string" ? options.description.trim() : "";
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(description)) return emptyPackResult(projectDir, "description 含不允许的控制字符");
  if (description.length > 500) return emptyPackResult(projectDir, "description 过长（最多 500 字符）");

  const outDirInfo = resolveOtaOutDir(projectDir, options.outDir);
  if (!outDirInfo.ok) return emptyPackResult(projectDir, outDirInfo.error);

  const app = resolveAppImage(projectDir, options.appBin);
  if (!app.ok) return emptyPackResult(projectDir, app.error);
  if (looksLikeNonAppBin(app.path)) return emptyPackResult(projectDir, "解析到的 app 镜像是 bootloader/partition-table/otadata 一类的 bin，拒绝当作 OTA 应用镜像：" + app.relativePath);

  let buffer: Buffer;
  try { buffer = readFileSync(app.path); } catch (error) { return emptyPackResult(projectDir, "读取 app 镜像失败：" + errorMessage(error)); }
  const header = parseEspImageHeader(buffer);
  if (!header.valid) return emptyPackResult(projectDir, "app 镜像校验失败：" + header.errors.join("；"));
  const chip = validateImageTarget(header, target);
  if (chip.status === "mismatch") return emptyPackResult(projectDir, chip.message);
  const warnings: string[] = [];
  if (chip.status === "unknown-target") warnings.push(chip.message);
  const signing: OtaSigningRecord = options.signing ?? defaultUnverifiedSigning();
  if (signing.status === "failed") return emptyPackResult(projectDir, "签名验证失败，拒绝打包：" + signing.details);

  const artifactSha256 = sha256Hex(buffer);
  const base = projectName + "-" + version;
  const imageFile = base + ".bin";
  const manifestFile = base + ".manifest.json";
  const binPath = join(outDirInfo.path, imageFile);
  const manifestPath = join(outDirInfo.path, manifestFile);
  const manifest: OtaManifest = {
    schema: OTA_MANIFEST_SCHEMA,
    kind: "dsh-firmware.esp32.ota",
    project: projectName,
    target,
    version,
    description,
    createdAt: (options.now ?? new Date()).toISOString(),
    artifactSha256,
    packageSha256: artifactSha256,
    buildArtifact: { path: app.relativePath, sha256: artifactSha256, bytes: buffer.length },
    package: { file: imageFile, sha256: artifactSha256, bytes: buffer.length },
    image: {
      magic: header.magicHex,
      segmentCount: header.segmentCount,
      entryAddr: header.entryAddrHex,
      chipId: header.chipIdHex,
      chipName: header.chipName ?? "unknown",
      hashAppended: header.hashAppended,
    },
    signing,
    generator: "dsh-firmware esp32_ota_package",
  };
  const manifestText = JSON.stringify(manifest, null, 2) + "\n";
  const dryRun = options.dryRun === true;
  const notes = [...app.notes];
  const succeed = (applied: boolean, overwritten: boolean): OtaPackResult => ({
    ok: true, error: "", applied, dryRun, projectDir, projectName, target, outDir: outDirInfo.path,
    outputOutsideProject: outDirInfo.outsideProject, imageFile, manifestFile, binPath, manifestPath,
    bytes: buffer.length, artifactSha256, packageSha256: artifactSha256, manifest, signing, source: app.source,
    sourcePath: app.relativePath, notes, warnings, errors: [], overwritten,
  });
  if (dryRun) return succeed(false, false);

  const binExists = existsSync(binPath);
  const manifestExists = existsSync(manifestPath);
  if ((binExists || manifestExists) && options.overwrite !== true) {
    return {
      ...succeed(false, false),
      ok: false, error: "输出文件已存在（" + [binExists ? imageFile : "", manifestExists ? manifestFile : ""].filter((x) => x !== "").join(", ") + "）；如需覆盖请显式传 overwrite:true 或更换 version/outDir",
      errors: ["输出文件已存在，未覆盖"],
    };
  }
  const overwritten = binExists || manifestExists;
  try {
    mkdirSync(outDirInfo.path, { recursive: true });
    const suffix = ".dsh-tmp-" + String(process.pid) + "-" + String(Date.now());
    const tmpBin = binPath + suffix;
    const tmpManifest = manifestPath + suffix;
    try {
      writeFileSync(tmpBin, buffer);
      renameSync(tmpBin, binPath);
      writeFileSync(tmpManifest, manifestText, "utf8");
      renameSync(tmpManifest, manifestPath);
    } finally {
      try { rmSync(tmpBin, { force: true }); } catch { /* 已 rename */ }
      try { rmSync(tmpManifest, { force: true }); } catch { /* 已 rename */ }
    }
    const written = readFileSync(binPath);
    if (sha256Hex(written) !== artifactSha256) {
      return { ...succeed(false, overwritten), ok: false, error: "写入后回读校验失败：包内镜像哈希与源构建产物不一致", errors: ["回读哈希不一致"] };
    }
    return succeed(true, overwritten);
  } catch (error) {
    return { ...succeed(false, overwritten), ok: false, error: "写入 OTA 发布包失败：" + errorMessage(error), errors: [errorMessage(error)] };
  }
}

/* -------------------------------------------------------------------------- */
/* 校验已有发布包                                                              */
/* -------------------------------------------------------------------------- */

export interface OtaVerifyOptions {
  readonly projectDir: string;
  /** 已有 manifest 路径：绝对路径或相对工程目录（也会在 outDir 下查找）。 */
  readonly manifest?: string;
  readonly outDir?: string;
  readonly signing?: OtaSigningRecord;
}

export interface OtaDifference {
  readonly field: string;
  readonly manifest: string;
  readonly current: string;
}

export interface OtaVerifyChecks {
  readonly packageExists: boolean;
  readonly sizeMatches: boolean;
  readonly sha256Matches: boolean;
  readonly artifactMatchesPackage: boolean;
  readonly manifestConsistent: boolean;
  readonly magicValid: boolean;
  readonly chipMatchesManifest: boolean;
  readonly chipMatchesTarget: boolean;
}

export interface OtaVerifyResult {
  readonly ok: boolean;
  readonly error: string;
  readonly projectDir: string;
  readonly manifestPath: string;
  readonly packagePath: string;
  readonly manifest: OtaManifest | null;
  readonly checks: OtaVerifyChecks;
  readonly issues: readonly string[];
  readonly warnings: readonly string[];
  readonly differences: readonly OtaDifference[];
  readonly matchesCurrentBuild: boolean;
  readonly currentBuildPath: string;
  readonly currentBuildSha256: string;
  readonly currentBuildAvailable: boolean;
  readonly signing: OtaSigningRecord;
  readonly source: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateManifestShape(value: unknown): { ok: true; manifest: OtaManifest } | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: "manifest 顶层不是 JSON 对象" };
  const requiredStrings: Array<[string, unknown]> = [
    ["schema", value["schema"]], ["kind", value["kind"]], ["project", value["project"]], ["target", value["target"]],
    ["version", value["version"]], ["description", value["description"]], ["createdAt", value["createdAt"]],
    ["artifactSha256", value["artifactSha256"]], ["packageSha256", value["packageSha256"]],
  ];
  for (const [field, item] of requiredStrings) if (typeof item !== "string") return { ok: false, error: "manifest 缺少字符串字段 " + field };
  if (value["schema"] !== OTA_MANIFEST_SCHEMA) return { ok: false, error: "manifest schema 不匹配：期望 " + OTA_MANIFEST_SCHEMA + "，实际 " + String(value["schema"]) };
  if (value["kind"] !== "dsh-firmware.esp32.ota") return { ok: false, error: "manifest kind 不匹配：" + String(value["kind"]) };
  if (typeof value["version"] !== "string" || !OTA_VERSION_RE.test(value["version"])) return { ok: false, error: "manifest version 非法：" + String(value["version"]) };
  const artifact = value["buildArtifact"];
  const pkg = value["package"];
  const image = value["image"];
  const signing = value["signing"];
  if (!isRecord(artifact) || typeof artifact["path"] !== "string" || typeof artifact["sha256"] !== "string" || typeof artifact["bytes"] !== "number") {
    return { ok: false, error: "manifest.buildArtifact 字段不完整" };
  }
  if (!isRecord(pkg) || typeof pkg["file"] !== "string" || typeof pkg["sha256"] !== "string" || typeof pkg["bytes"] !== "number") {
    return { ok: false, error: "manifest.package 字段不完整" };
  }
  if (!isRecord(image) || typeof image["magic"] !== "string" || typeof image["chipId"] !== "string" || typeof image["segmentCount"] !== "number" || typeof image["entryAddr"] !== "string") {
    return { ok: false, error: "manifest.image 字段不完整" };
  }
  if (!isRecord(signing) || typeof signing["status"] !== "string" || typeof signing["verified"] !== "boolean" || typeof signing["method"] !== "string" || typeof signing["details"] !== "string") {
    return { ok: false, error: "manifest.signing 字段不完整" };
  }
  const statuses: readonly SigningStatus[] = ["unverified", "verified", "unsigned", "failed", "unavailable"];
  if (!statuses.includes(signing["status"] as SigningStatus)) return { ok: false, error: "manifest.signing.status 非法：" + String(signing["status"]) };
  return { ok: true, manifest: value as unknown as OtaManifest };
}

function emptyChecks(): OtaVerifyChecks {
  return {
    packageExists: false, sizeMatches: false, sha256Matches: false, artifactMatchesPackage: false,
    manifestConsistent: false, magicValid: false, chipMatchesManifest: false, chipMatchesTarget: false,
  };
}

function findManifestPath(projectDir: string, options: OtaVerifyOptions): { ok: true; path: string; source: string } | { ok: false; error: string } {
  if (options.manifest !== undefined && options.manifest.trim() !== "") {
    const raw = options.manifest.trim();
    const candidates: string[] = [];
    if (isAbsolute(raw) || /^[A-Za-z]:[\\/]/u.test(raw)) candidates.push(resolve(raw));
    else {
      candidates.push(resolve(projectDir, raw));
      if (options.outDir !== undefined && options.outDir.trim() !== "") {
        const out = resolveOtaOutDir(projectDir, options.outDir);
        if (out.ok) candidates.push(resolve(out.path, raw));
      }
    }
    for (const candidate of candidates) if (isRegularFile(candidate)) return { ok: true, path: candidate, source: candidates.length > 1 && candidate !== candidates[0] ? "outDir" : "manifest" };
    return { ok: false, error: "manifest 不存在：" + raw + "（查找过：" + candidates.join(" | ") + "）" };
  }
  const out = resolveOtaOutDir(projectDir, options.outDir ?? "dist/ota");
  if (!out.ok) return { ok: false, error: out.error };
  if (!isDirectory(out.path)) return { ok: false, error: "未找到 OTA 发布目录：" + out.path + "（请先 pack 或传 manifest）" };
  const manifests = readdirSync(out.path).filter((name) => name.endsWith(".manifest.json")).sort();
  if (manifests.length === 0) return { ok: false, error: "发布目录下没有 *.manifest.json：" + out.path };
  if (manifests.length > 1) return { ok: false, error: "发布目录下有多个 manifest，请用 manifest 明确指定：" + manifests.slice(0, 8).join(", ") };
  return { ok: true, path: join(out.path, manifests[0] as string), source: "outDir" };
}

export function verifyOta(options: OtaVerifyOptions): OtaVerifyResult {
  const projectDir = resolve(options.projectDir);
  const signingDefault = options.signing ?? defaultUnverifiedSigning();
  const failResult = (message: string, extra: Partial<OtaVerifyResult> = {}): OtaVerifyResult => ({
    ok: false, error: message, projectDir, manifestPath: extra.manifestPath ?? "", packagePath: extra.packagePath ?? "",
    manifest: null, checks: emptyChecks(), issues: [message], warnings: [], differences: [], matchesCurrentBuild: false,
    currentBuildPath: "", currentBuildSha256: "", currentBuildAvailable: false, signing: signingDefault, source: "",
  });
  if (!isDirectory(projectDir)) return failResult("工程目录不存在：" + projectDir);
  const located = findManifestPath(projectDir, options);
  if (!located.ok) return failResult(located.error);
  const manifestPath = located.path;
  let raw: string;
  try { raw = readFileSync(manifestPath, "utf8"); } catch (error) { return failResult("读取 manifest 失败：" + errorMessage(error), { manifestPath }); }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (error) { return failResult("manifest 不是合法 JSON：" + errorMessage(error), { manifestPath }); }
  const shape = validateManifestShape(parsed);
  if (!shape.ok) return failResult(shape.error, { manifestPath });
  const manifest = shape.manifest;
  const issues: string[] = [];
  const warnings: string[] = [];
  const differences: OtaDifference[] = [];
  const manifestDir = dirname(manifestPath);

  // ---- 包文件路径安全（manifest 可能被篡改，package.file 只允许同目录 .bin 文件名） ----
  const packageFile = manifest.package.file;
  if (packageFile === "" || basename(packageFile) !== packageFile || packageFile.includes("..") || packageFile.includes("/") || packageFile.includes("\\") || isAbsolute(packageFile) || !packageFile.toLowerCase().endsWith(".bin")) {
    return failResult("manifest.package.file 必须是同目录下的 .bin 文件名（不得含路径分隔符或 ..）：" + packageFile, { manifestPath });
  }
  const packagePath = resolve(manifestDir, packageFile);
  if (relativeInside(manifestDir, packagePath) === null) return failResult("manifest.package.file 解析后越出 manifest 所在目录：" + packageFile, { manifestPath });

  let packageExists = false;
  let buffer: Buffer | null = null;
  try { if (isRegularFile(packagePath)) { packageExists = true; buffer = readFileSync(packagePath); } } catch { packageExists = false; }
  if (!packageExists || buffer === null) issues.push("发布包内的 app 镜像不存在：" + packageFile + "（" + packagePath + "）");

  let sizeMatches = false;
  let sha256Matches = false;
  let header: EspImageHeaderInfo | null = null;
  if (buffer !== null) {
    sizeMatches = buffer.length === manifest.package.bytes;
    sha256Matches = sha256Hex(buffer) === manifest.package.sha256.toLowerCase();
    header = parseEspImageHeader(buffer);
    if (!sizeMatches) issues.push("包内镜像大小与 manifest 不一致：manifest " + String(manifest.package.bytes) + " 字节，实际 " + String(buffer.length) + " 字节");
    if (!sha256Matches) issues.push("包内镜像 SHA-256 与 manifest 不一致：manifest " + manifest.package.sha256 + "，实际 " + sha256Hex(buffer));
    if (!header.valid) issues.push("包内镜像头校验失败：" + header.errors.join("；"));
  }

  const manifestConsistent = manifest.artifactSha256.toLowerCase() === manifest.buildArtifact.sha256.toLowerCase()
    && manifest.packageSha256.toLowerCase() === manifest.package.sha256.toLowerCase()
    && manifest.buildArtifact.sha256.toLowerCase() === manifest.package.sha256.toLowerCase()
    && manifest.buildArtifact.bytes === manifest.package.bytes;
  if (!manifestConsistent) issues.push("manifest 内部字段不一致：artifactSha256 / packageSha256 / buildArtifact.sha256 / package.sha256 / bytes 必须互相对应");

  let magicValid = false;
  let chipMatchesManifest = false;
  let chipMatchesTarget = false;
  if (header !== null) {
    magicValid = header.valid;
    chipMatchesManifest = header.magicHex.toLowerCase() === manifest.image.magic.toLowerCase()
      && header.chipIdHex.toLowerCase() === manifest.image.chipId.toLowerCase()
      && header.segmentCount === manifest.image.segmentCount
      && header.entryAddrHex.toLowerCase() === manifest.image.entryAddr.toLowerCase()
      && (manifest.image.chipName === "unknown" || header.chipName === null || header.chipName === manifest.image.chipName);
    if (!chipMatchesManifest) issues.push("包内镜像头与 manifest.image 摘要不一致（magic/segmentCount/entryAddr/chipId/chipName）");
    const targetCheck = validateImageTarget(header, manifest.target);
    chipMatchesTarget = targetCheck.status === "match";
    if (targetCheck.status === "mismatch") issues.push(targetCheck.message);
    if (targetCheck.status === "unknown-target") warnings.push(targetCheck.message);
  }

  // ---- 与当前工程 / 当前构建产物对比（差异不算包损坏） ----
  const info = inspectEsp32Project(projectDir);
  const projectName = sanitizeProjectName(info.projectName ?? basename(projectDir));
  if (manifest.project !== projectName) {
    differences.push({ field: "project", manifest: manifest.project, current: projectName });
    warnings.push("manifest.project (" + manifest.project + ") 与当前工程名 (" + projectName + ") 不同");
  }
  const currentTarget = info.target === null ? "" : info.target.toLowerCase();
  if (currentTarget !== "" && manifest.target !== currentTarget) {
    differences.push({ field: "target", manifest: manifest.target, current: currentTarget });
    warnings.push("manifest.target (" + manifest.target + ") 与当前工程 target (" + currentTarget + ") 不同");
  }

  let currentBuildAvailable = false;
  let currentBuildPath = "";
  let currentBuildSha256 = "";
  let matchesCurrentBuild = false;
  const declaredBuildPath = resolve(projectDir, manifest.buildArtifact.path);
  if (relativeInside(projectDir, declaredBuildPath) !== null && isRegularFile(declaredBuildPath)) {
    currentBuildPath = declaredBuildPath;
  } else {
    const resolved = resolveAppImage(projectDir);
    if (resolved.ok) currentBuildPath = resolved.path;
  }
  if (currentBuildPath !== "" && isRegularFile(currentBuildPath)) {
    try {
      const currentBuf = readFileSync(currentBuildPath);
      currentBuildAvailable = true;
      currentBuildSha256 = sha256Hex(currentBuf);
      matchesCurrentBuild = currentBuildSha256 === manifest.buildArtifact.sha256.toLowerCase() && currentBuf.length === manifest.buildArtifact.bytes;
      if (!matchesCurrentBuild) {
        differences.push({ field: "buildArtifact.sha256", manifest: manifest.buildArtifact.sha256, current: currentBuildSha256 });
        differences.push({ field: "buildArtifact.bytes", manifest: String(manifest.buildArtifact.bytes), current: String(currentBuf.length) });
        warnings.push("当前构建产物与 manifest 不一致（发布包可能已过期，或构建已更新）：" + relative(projectDir, currentBuildPath).replace(/\\/gu, "/"));
      }
    } catch { currentBuildAvailable = false; }
  } else {
    warnings.push("当前工程没有可对比的构建产物（build 未构建或已清理），仅校验了 manifest 与发布包的一致性");
  }

  const signing = options.signing ?? manifest.signing;
  if (signing.status === "failed") issues.push("签名验证失败：" + signing.details);

  const checks: OtaVerifyChecks = {
    packageExists, sizeMatches, sha256Matches, artifactMatchesPackage: manifestConsistent, manifestConsistent,
    magicValid, chipMatchesManifest, chipMatchesTarget,
  };
  const integrityOk = packageExists && sizeMatches && sha256Matches && manifestConsistent && magicValid && chipMatchesManifest
    && (chipMatchesTarget || header !== null && validateImageTarget(header, manifest.target).status === "unknown-target")
    && signing.status !== "failed";
  return {
    ok: integrityOk,
    error: integrityOk ? "" : (issues[0] ?? "OTA 发布包校验未通过"),
    projectDir,
    manifestPath,
    packagePath,
    manifest,
    checks,
    issues,
    warnings,
    differences,
    matchesCurrentBuild,
    currentBuildPath,
    currentBuildSha256,
    currentBuildAvailable,
    signing,
    source: located.source,
  };
}
