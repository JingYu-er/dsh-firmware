// ESP32 target 官方源派生、缓存完整性、esptool 名称归一化与工程/板卡一致性校验。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  canonicalJson,
  deriveEspTargetFacts,
  extractEsptoolNames,
  findEsptoolTargetsDir,
  getOrDeriveEspTargetFacts,
  loadEsptoolTargetMap,
  parseCIntegerLiteral,
  parseIdfCmakeVersion,
  parsePythonStringList,
  parseSocCapabilityMacros,
  parseSocMemoryRegions,
  readCachedEspTargetFacts,
  readEspTargetFactsCache,
  resolveEsptoolChipTarget,
  verifyEspTargetFacts,
} from "../lib/engine/esp32/target-facts.js";
import { inspectEsp32Project } from "../lib/engine/esp32/project.js";
import { assessEsp32Consistency, formatEsp32Consistency, pluginValidatedEspTarget } from "../lib/engine/esp32/consistency.js";
import { compilerExecutableCandidates, discoverEspTargetCatalog, espTargetListing, formatEspTargetCatalog } from "../lib/engine/esp32/target-catalog.js";
import { esp32ToolDefinitions } from "../lib/tools/esp32.js";
import { clearEsp32Cache, writeIdfCatalog } from "../lib/engine/esp32/facts.js";

function put(root, relative, text) {
  const path = join(root, ...relative.split("/"));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
  return path;
}

function idfFixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "dsh-esp32-target-facts-"));
  put(root, "tools/idf.py", "# fixture only\n");
  put(root, "export.ps1", "# fixture only\n");
  put(root, "tools/cmake/version.cmake", "set(IDF_VERSION_MAJOR 9)\nset(IDF_VERSION_MINOR 8)\nset(IDF_VERSION_PATCH 7)\n");
  put(root, "tools/idf_py_actions/constants.py", "SUPPORTED_TARGETS = [\n    'esp32',\n]\nPREVIEW_TARGETS = ['esp32s3', 'linux']\n");
  const caps = [
    "#define SOC_CPU_CORES_NUM               2",
    "#define SOC_CPU_HAS_FPU                 1",
    "#define SOC_GPIO_PIN_COUNT              40",
    "#define SOC_UART_NUM                (3)",
    "#define SOC_I2C_NUM                (2U)",
    "#define SOC_WIFI_SUPPORTED              1",
    "#define SOC_BT_SUPPORTED                0",
    "#define SOC_DERIVED_EXPR (SOC_UART_NUM + 1)",
    "// #define SOC_COMMENTED 99",
  ].join("\n") + "\n";
  const soc = [
    "#define SOC_DRAM_LOW            0x3FFAE000",
    "#define SOC_DRAM_HIGH           0x40000000",
    "#define SOC_IRAM_LOW            (0x40080000UL)",
    "#define SOC_IRAM_HIGH           (0x400AA000UL)",
    "#define SOC_ONLY_LOW            0x50000000",
  ].join("\n") + "\n";
  for (const target of ["esp32", "esp32s3"]) {
    put(root, `tools/cmake/toolchain-${target}.cmake`, `set(_CMAKE_TOOLCHAIN_PREFIX ${target === "esp32" ? "xtensa-esp32-elf-" : "riscv32-esp-elf-"} )\n`);
    put(root, `components/soc/${target}/include/soc/soc_caps.h`, caps);
    put(root, `components/soc/${target}/include/soc/soc.h`, soc);
  }
  if (options.noCaps) rmSync(join(root, "components", "soc", "esp32", "include", "soc", "soc_caps.h"));
  return root;
}

test("C 字面量只解析安全数值；表达式、负数、版本与 Python 列表均不按猜测补值", () => {
  assert.equal(parseCIntegerLiteral("((3))"), 3);
  assert.equal(parseCIntegerLiteral("(2U)"), 2);
  assert.equal(parseCIntegerLiteral("0x2AUL"), 0x2a);
  assert.equal(parseCIntegerLiteral("0b1010"), 10);
  assert.equal(parseCIntegerLiteral("SOC_OTHER + 1"), null);
  assert.equal(parseCIntegerLiteral("(-1)"), null);
  assert.equal(parseCIntegerLiteral("1.5"), null);
  assert.equal(parseIdfCmakeVersion("set(IDF_VERSION_MAJOR 5)\nset(IDF_VERSION_MINOR 5)\nset(IDF_VERSION_PATCH 7)\n"), "v5.5.7");
  assert.equal(parseIdfCmakeVersion("set(IDF_VERSION_MAJOR 5)"), null);
  assert.deepEqual(parsePythonStringList("SUPPORTED_TARGETS = [\n 'esp32', # comment\n \"esp32s3\",\n]\n", "SUPPORTED_TARGETS"), ["esp32", "esp32s3"]);
});

test("soc_caps / soc.h 解析保留官方数值与地址区间，不执行未知宏，不把地址区间当可用容量", () => {
  const caps = parseSocCapabilityMacros("#define SOC_UART_NUM (3) // c\n#define SOC_I2C_NUM (2U) /* block */\n#define SOC_DERIVED (SOC_UART_NUM + 1)\n");
  assert.deepEqual(caps.values, { SOC_I2C_NUM: 2, SOC_UART_NUM: 3 });
  assert.deepEqual(caps.unparsed, ["SOC_DERIVED"]);
  const regions = parseSocMemoryRegions("#define SOC_DRAM_LOW 0x3FFAE000\n#define SOC_DRAM_HIGH 0x40000000\n#define SOC_IRAM_LOW (0x40080000UL)\n#define SOC_IRAM_HIGH (0x400AA000UL)\n#define SOC_ONLY_LOW 0x1234\n");
  assert.deepEqual(regions.map((item) => [item.name, item.start, item.end, item.sizeBytes]), [["DRAM", 0x3ffae000, 0x40000000, 0x52000], ["IRAM", 0x40080000, 0x400aa000, 0x2a000]]);
});

test("从合成官方 IDF 源派生 target 事实：正式与预览标记准确、带版本/架构/源哈希/完整性摘要；未知目标或缺失源拒绝且不套经典 esp32", (t) => {
  const root = idfFixture();
  const missing = idfFixture({ noCaps: true });
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(missing, { recursive: true, force: true }); });
  const result = deriveEspTargetFacts(root, "esp32", new Date("2026-12-20T01:02:03.000Z"));
  assert.equal(result.ok, true);
  const facts = result.facts;
  assert.equal(facts.kind, "dsh-firmware.esp32.target-facts");
  assert.equal(facts.target, "esp32");
  assert.equal(facts.idfVersion, "v9.8.7");
  assert.equal(facts.architecture, "xtensa");
  assert.equal(facts.toolchainPrefix, "xtensa-esp32-elf-");
  assert.equal(facts.socCaps.SOC_UART_NUM, 3);
  assert.equal(facts.socCaps.SOC_BT_SUPPORTED, 0);
  assert.deepEqual(facts.unparsedSocCapMacros, ["SOC_DERIVED_EXPR"]);
  assert.equal(facts.memory.find((item) => item.name === "IRAM").sizeBytes, 0x2a000);
  assert.equal(facts.sources.length, 5);
  assert.ok(facts.sources.every((item) => /^[a-f0-9]{64}$/u.test(item.sha256) && item.bytes > 0));
  assert.match(facts.integrity.digest, /^[a-f0-9]{64}$/u);
  assert.deepEqual(verifyEspTargetFacts(facts), []);
  const again = deriveEspTargetFacts(root, "esp32", new Date("2026-12-20T01:02:03.000Z"));
  assert.deepEqual(again.facts, facts, "同样源与生成时间得到确定性摘要");
  const preview = deriveEspTargetFacts(root, "esp32s3");
  assert.equal(preview.ok, true);
  assert.equal(preview.facts.preview, true);
  assert.equal(preview.facts.architecture, "riscv");
  assert.equal(facts.preview, false);
  const unknown = deriveEspTargetFacts(root, "esp32h9");
  assert.equal(unknown.ok, false);
  assert.match(unknown.error, /事实源不完整/u);
  for (const relative of ["tools/cmake/toolchain-esp32s3.cmake", "components/soc/esp32s3/include/soc/soc_caps.h", "components/soc/esp32s3/include/soc/soc.h"]) {
    put(root, relative.replace("esp32s3", "esp32h9"), readFileSync(join(root, ...relative.split("/")), "utf8"));
  }
  const unlisted = deriveEspTargetFacts(root, "esp32h9");
  assert.equal(unlisted.ok, false);
  assert.match(unlisted.error, /正式\/预览列表均不含 target：esp32h9/u);
  assert.equal(deriveEspTargetFacts(missing, "esp32").ok, false);
  assert.equal(deriveEspTargetFacts(root, "../esp32").ok, false);
});

test("型号矩阵从官方列表/target 文件动态发现：正式与预览、架构、工具链候选、不把预览或 IDF 支持当实机验收", (t) => {
  const root = idfFixture();
  const home = mkdtempSync(join(tmpdir(), "dsh-esp32-catalog-"));
  put(home, "bin/riscv32-esp-elf-gcc.exe", "fixture compiler");
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  assert.equal(espTargetListing(root, "esp32"), "supported");
  assert.equal(espTargetListing(root, "esp32s3"), "preview");
  assert.equal(espTargetListing(root, "mystery"), "unknown");
  assert.deepEqual(compilerExecutableCandidates("riscv", "riscv32-esp-elf-"), ["riscv32-esp-elf-gcc.exe", "riscv32-esp-elf-gcc"]);
  const discovered = discoverEspTargetCatalog(root, { PATH: join(home, "bin") });
  assert.equal(discovered.ok, true);
  assert.deepEqual(discovered.catalog.preview, ["esp32s3"], "Linux 主机预览不是可探测 MCU target");
  assert.deepEqual(discovered.catalog.nonHardwareTargets, ["linux"]);
  assert.deepEqual(discovered.catalog.entries.map((item) => [item.target, item.preview, item.architecture, item.compilerAvailable]), [["esp32", false, "xtensa", false], ["esp32s3", true, "riscv", true]]);
  assert.deepEqual(discovered.catalog.validatedTargets, ["esp32"]);
  assert.equal(discovered.catalog.entries.find((item) => item.target === "esp32s3").hardwareValidated, false);
  assert.match(formatEspTargetCatalog(discovered.catalog).join("\n"), /官方列表说明 IDF 是否定义该 target，不代表本插件已实机验收/u);
});

test("target 缓存按 IDF 版本/target 分文件；命中、源变更自动重建、篡改检测与 clear 清理成立", (t) => {
  const root = idfFixture();
  const home = mkdtempSync(join(tmpdir(), "dsh-esp32-target-cache-"));
  const env = { USERPROFILE: home, DSH_ESP32_HOME: join(home, "esp32") };
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const first = getOrDeriveEspTargetFacts(root, "esp32", { env, now: new Date("2026-12-20T00:00:00Z") });
  assert.equal(first.ok, true);
  assert.equal(first.cacheHit, false);
  assert.equal(first.file, join(home, "esp32", "targets", "v9.8.7", "esp32.json"));
  const second = getOrDeriveEspTargetFacts(root, "esp32", { env });
  assert.equal(second.ok, true);
  assert.equal(second.cacheHit, true);
  assert.equal(second.facts.integrity.digest, first.facts.integrity.digest);
  assert.equal(readCachedEspTargetFacts(root, "esp32", env).facts.integrity.digest, first.facts.integrity.digest);

  // 同一完整性摘要的规范 JSON 与键顺序无关。
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  const capsPath = join(root, "components", "soc", "esp32", "include", "soc", "soc_caps.h");
  writeFileSync(capsPath, readFileSync(capsPath, "utf8") + "#define SOC_EXTRA 1\n");
  assert.match(readCachedEspTargetFacts(root, "esp32", env).error, /事实源已变化/u);
  const refreshed = getOrDeriveEspTargetFacts(root, "esp32", { env, now: new Date("2026-12-20T00:01:00Z") });
  assert.equal(refreshed.cacheHit, false);
  assert.ok(refreshed.previousIssues.some((item) => item.includes("事实源已变化")));
  assert.notEqual(refreshed.facts.integrity.digest, first.facts.integrity.digest);
  assert.equal(getOrDeriveEspTargetFacts(root, "esp32", { env, refresh: true }).cacheHit, false);

  const cachePath = first.file;
  const tampered = JSON.parse(readFileSync(cachePath, "utf8"));
  tampered.socCaps.SOC_UART_NUM = 99;
  writeFileSync(cachePath, JSON.stringify(tampered));
  const corrupt = readEspTargetFactsCache(env);
  assert.equal(corrupt.entries.length, 0);
  assert.ok(corrupt.errors.some((item) => item.includes("完整性摘要不匹配")));
  const repaired = getOrDeriveEspTargetFacts(root, "esp32", { env });
  assert.equal(repaired.cacheHit, false);
  assert.ok(repaired.previousIssues.includes("target 事实完整性摘要不匹配"));
  assert.equal(readEspTargetFactsCache(env).entries.length, 1);
  assert.equal(clearEsp32Cache(env).removed, 1, "target 事实与旧元数据都在 ESP32 专属缓存内；此夹具只派生过一个 target 文件");
  assert.equal(readEspTargetFactsCache(env).entries.length, 0);
});

test("esptool 官方模块名集合归一化实际芯片，支持封装名；未知名称/畸形源不按前缀猜", (t) => {
  const base = mkdtempSync(join(tmpdir(), "dsh-esptool-map-"));
  const pythonEnv = join(base, "python_env", "idf9");
  const targets = join(pythonEnv, "Lib", "site-packages", "esptool", "targets");
  mkdirSync(targets, { recursive: true });
  put(base, "python_env/idf9/Lib/site-packages/esptool/targets/__init__.py", "CHIP_DEFS = {}\n");
  put(base, "python_env/idf9/Lib/site-packages/esptool/targets/esp32.py", 'class ESP32ROM:\n    CHIP_NAME = "ESP32"\n    chip_name = {\n      0: "ESP32-S3-LOOKALIKE" if x else "ESP32-D0WDQ6",\n      1: "ESP32-PICO-D4",\n    }.get(k, "unknown ESP32")\n');
  put(base, "python_env/idf9/Lib/site-packages/esptool/targets/esp32s3.py", 'class ESP32S3ROM:\n    CHIP_NAME = "ESP32-S3"\n    chip_name = {0: "ESP32-S3 (QFN56)", 1: "ESP32-S3-PICO-1 (LGA56)"}.get(k)\n');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  assert.equal(findEsptoolTargetsDir({ IDF_TOOLS_PATH: base }), targets);
  assert.equal(findEsptoolTargetsDir({ IDF_PYTHON_ENV_PATH: pythonEnv }), targets);
  assert.equal(findEsptoolTargetsDir({}), null);
  assert.deepEqual(extractEsptoolNames('CHIP_NAME = "ESP32"\nchip_name = {0: "A", 1: "B" if x else "C"}.get(k, "unknown")\n'), { family: "ESP32", aliases: ["ESP32", "A", "B", "C"] });
  assert.equal(extractEsptoolNames("no names"), null);
  const map = loadEsptoolTargetMap(targets, ["esp32", "esp32s3", "esp32c9"]);
  assert.equal(map.targets.length, 2);
  assert.ok(map.skipped.some((item) => item.startsWith("esp32c9")));
  assert.equal(resolveEsptoolChipTarget("ESP32-D0WDQ6", map).target, "esp32");
  assert.equal(resolveEsptoolChipTarget("esp32-pico-d4", map).target, "esp32");
  assert.equal(resolveEsptoolChipTarget("ESP32-S3 (QFN56)", map).target, "esp32s3");
  assert.equal(resolveEsptoolChipTarget("ESP32-S3", map).target, "esp32s3");
  assert.equal(resolveEsptoolChipTarget("ESP32-S2", map).ok, false, "不能把 S2 前缀匹配成经典 ESP32");
  assert.equal(resolveEsptoolChipTarget("ESP32", map).ok, true);
  const ambiguous = { targets: [...map.targets, { ...map.targets[0], target: "fake", module: "fake.py", aliases: ["ESP32-D0WDQ6"] }], skipped: [] };
  assert.match(resolveEsptoolChipTarget("ESP32-D0WDQ6", ambiguous).error, /同时对应多个 target/u);
});

test("工程解析新增架构与 Flash 配置优先级（sdkconfig 覆盖 defaults；注释不算）", (t) => {
  const base = mkdtempSync(join(tmpdir(), "dsh-esp32-config-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  put(base, "CMakeLists.txt", "include($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(cfg)\n");
  put(base, "sdkconfig.defaults", "CONFIG_IDF_TARGET=\"esp32\"\nCONFIG_ESPTOOLPY_FLASHSIZE_2MB=y\n");
  let info = inspectEsp32Project(base);
  assert.equal(info.target, "esp32");
  assert.equal(info.targetSource, "sdkconfig.defaults");
  assert.equal(info.flashSize, "2MB");
  assert.equal(info.flashSizeSource, "sdkconfig.defaults");
  put(base, "sdkconfig", '# CONFIG_IDF_TARGET="esp32s3"\nCONFIG_IDF_TARGET="esp32"\nCONFIG_IDF_TARGET_ARCH="xtensa"\nCONFIG_ESPTOOLPY_FLASHSIZE="4MB"\nCONFIG_ESPTOOLPY_FLASHSIZE_4MB=y\n');
  info = inspectEsp32Project(base);
  assert.equal(info.architecture, "xtensa");
  assert.equal(info.flashSize, "4MB");
  assert.equal(info.flashSizeSource, "sdkconfig");
  assert.equal(info.targetSource, "sdkconfig");
});

test("一致性校验：一致/未验证/明确不一致区分；s3 只有官方事实不算插件实机验收", (t) => {
  const root = idfFixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const derived = deriveEspTargetFacts(root, "esp32");
  assert.equal(derived.ok, true);
  const facts = derived.facts;
  const board = { chip: "ESP32-D0WDQ6", target: "esp32", flashSizeMb: 4, port: "COM6", probedAt: "2026-12-20T00:00:00Z" };
  const good = assessEsp32Consistency({ projectTarget: "esp32", projectArchitecture: "xtensa", configuredFlashSize: "4MB", targetFacts: facts, observedBoards: [board] });
  assert.equal(good.status, "consistent");
  assert.equal(good.ok, true);
  assert.equal(good.pluginHardwareValidated, true);
  assert.deepEqual(good.checks.map((item) => item.status), ["pass", "pass", "pass", "pass"]);
  assert.match(formatEsp32Consistency(good).join("\n"), /实际探测板卡 ESP32-D0WDQ6 归一化为 esp32/u);

  const empty = assessEsp32Consistency({ projectTarget: "esp32", projectArchitecture: "xtensa", configuredFlashSize: "4MB", targetFacts: null, targetFactsError: "尚未派生", observedBoards: [] });
  assert.equal(empty.status, "partial");
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.checks.filter((item) => item.status === "unverified").map((item) => item.id), ["project-target", "board-target", "flash-size"]);
  assert.ok(empty.unverified.some((item) => item.includes("尚未派生")));

  const mismatch = assessEsp32Consistency({ projectTarget: "esp32", projectArchitecture: "riscv", configuredFlashSize: "2MB", targetFacts: facts, observedBoards: [{ ...board, target: "esp32s3" }] });
  assert.equal(mismatch.status, "inconsistent");
  assert.equal(mismatch.pluginHardwareValidated, true);
  assert.ok(mismatch.warnings.some((item) => item.includes("工程架构 riscv") && item.includes("声明 xtensa")));
  assert.ok(mismatch.warnings.some((item) => item.includes("停止烧录") && item.includes("ESP32-D0WDQ6 → esp32s3")));
  assert.ok(mismatch.warnings.some((item) => item.includes("工程 2MB") && item.includes("实际板卡 4MB")));
  assert.ok(formatEsp32Consistency(mismatch).some((line) => line.startsWith("[不一致]")));

  const unresolved = assessEsp32Consistency({ projectTarget: "esp32", configuredFlashSize: null, targetFacts: facts, observedBoards: [{ chip: "ESP32-D0WDQ6", target: null, flashSizeMb: null }] });
  assert.equal(unresolved.status, "partial");
  assert.equal(unresolved.checks.find((item) => item.id === "board-target").status, "unverified");
  assert.equal(unresolved.checks.find((item) => item.id === "flash-size").status, "unverified");
  const s3 = assessEsp32Consistency({ projectTarget: "esp32s3", targetFacts: { ...facts, target: "esp32s3", architecture: "riscv" }, projectArchitecture: "riscv", configuredFlashSize: "8MB", observedBoards: [{ chip: "ESP32-S3 (QFN56)", target: "esp32s3", flashSizeMb: 8 }] });
  assert.equal(s3.status, "consistent");
  assert.equal(s3.pluginHardwareValidated, false);
  assert.match(formatEsp32Consistency(s3).join("\n"), /尚未在 dsh-firmware 真机验收范围内/u);
  assert.equal(pluginValidatedEspTarget("esp32"), true);
  assert.equal(pluginValidatedEspTarget("esp32s3"), false);
});

test("esp32_target_facts 工具写入并复用缓存，esp32_assets verify 校验摘要和当前源；消息不把官方事实冒充实机验收", async (t) => {
  const root = idfFixture();
  const home = mkdtempSync(join(tmpdir(), "dsh-esp32-target-tool-"));
  const previous = { home: process.env.DSH_ESP32_HOME, profile: process.env.USERPROFILE };
  process.env.DSH_ESP32_HOME = join(home, "esp32");
  process.env.USERPROFILE = home;
  t.after(() => {
    if (previous.home === undefined) delete process.env.DSH_ESP32_HOME; else process.env.DSH_ESP32_HOME = previous.home;
    if (previous.profile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previous.profile;
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  const ctx = { tools: { register() {} }, subprocess: {}, get() {} };
  const defs = esp32ToolDefinitions(ctx);
  const factsTool = defs.find((tool) => tool.name === "esp32_target_facts");
  const assetsTool = defs.find((tool) => tool.name === "esp32_assets");
  const first = await factsTool.execute({ idfPath: root, target: "esp32", refresh: true }, { signal: new AbortController().signal });
  assert.equal(first.report.ok, true);
  assert.equal(first.report.facts.target, "esp32");
  assert.equal(first.report.facts.idfVersion, "v9.8.7");
  assert.equal(first.report.cacheHit, false);
  assert.ok(existsSync(first.report.file));
  assert.match(first.message, /不代表 dsh-firmware 已实机验收/u);
  assert.match(first.message, /CPU：2 核 · FPU/u);
  assert.match(first.message, /资源计数：GPIO 40 · UART 3 · I2C 2/u);
  assert.match(first.message, /无线能力：Wi-Fi/u);
  assert.match(first.message, /未求值的表达式宏 1 个/u);
  const second = await factsTool.execute({ idfPath: root, target: "esp32" }, { signal: new AbortController().signal });
  assert.equal(second.report.cacheHit, true);
  assert.equal(second.report.facts.integrity.digest, first.report.facts.integrity.digest);
  writeIdfCatalog({ schema: 1, kind: "dsh-firmware.esp32.idf-cache", root, version: "v9.8.7", targets: ["esp32"], updatedAt: "2026-12-20T00:00:00.000Z" }, process.env);
  const listed = await assetsTool.execute({ action: "list" }, { signal: new AbortController().signal });
  assert.equal(listed.report.ok, true);
  assert.equal(listed.report.targetFacts.length, 1);
  assert.match(listed.message, /target 事实：esp32 · IDF v9\.8\.7/u);
  const verified = await assetsTool.execute({ action: "verify" }, { signal: new AbortController().signal });
  assert.equal(verified.report.ok, true);
  assert.match(verified.message, /1 个 target 事实/u);
  const bad = await factsTool.execute({ idfPath: root, target: "../esp32" }, { signal: new AbortController().signal });
  assert.equal(bad.report.ok, false);
  assert.match(bad.message, /非法 ESP-IDF target/u);
});
