// ESP32 无图形工程生命周期离线单测：sdkconfig 事务 / 官方 idf.py 工程操作 / 分区规划与 CSV 事务 / OTA 发布包。
// 全部使用合成临时目录与假 subprocess；不启动真实进程、不访问网络、不碰真实 home 缓存。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  applyConfigChanges,
  backupDirectory,
  configEntryView,
  createBackup,
  decodeConfigValue,
  diffConfigValues,
  formatConfigAssignment,
  listBackups,
  parseSdkconfig,
  planConfigTransaction,
  readBackup,
  readConfigState,
  restoreConfigBackup,
  sha256Hex,
  validateConfigKey,
  validateConfigText,
} from "../lib/engine/esp32/config-tx.js";
import {
  MAX_PARTITIONS,
  OTADATA_SIZE,
  analyzePartitionTable,
  detectProjectPartitionContext,
  inspectProjectPartitionTable,
  parseFlashSize,
  parsePartitionCsv,
  parsePartitionSize,
  planPartitions,
  resolvePartitionCsvPath,
  writePartitionTable,
} from "../lib/engine/esp32/partition.js";
import {
  ESP_CHIP_IDS,
  ESP_IMAGE_MAGIC,
  OTA_MANIFEST_SCHEMA,
  buildEspsecureVerifyArgs,
  classifySignatureOutput,
  findEspsecurePy,
  packOta,
  parseEspImageHeader,
  resolveAppImage,
  resolveOtaOutDir,
  validateImageTarget,
  verifyOta,
} from "../lib/engine/esp32/ota.js";
import {
  buildEsp32ProjectOpsPlan,
  esp32ProjectToolDefinitions,
  registerEsp32ProjectTools,
} from "../lib/tools/esp32-project-tools.js";

const EXEC = () => ({ signal: new AbortController().signal });

function makeTemp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-esp32-ops-" + prefix + "-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withEsp32Home(home) {
  const previous = process.env.DSH_ESP32_HOME;
  process.env.DSH_ESP32_HOME = home;
  return () => {
    if (previous === undefined) delete process.env.DSH_ESP32_HOME;
    else process.env.DSH_ESP32_HOME = previous;
  };
}

function fakeSubprocess(handler) {
  const spawns = [];
  return {
    spawns,
    async resolveExecutable(command) { return command; },
    spawn(spec) {
      spawns.push(spec);
      const reply = handler(spec, spawns.length - 1) ?? {};
      const stdout = reply.stdout ?? "";
      const stderr = reply.stderr ?? "";
      const exitCode = reply.exitCode ?? 0;
      return {
        done: Promise.resolve({ exitCode, signal: null }),
        collected: {
          stdout: { readFrom: () => ({ text: stdout, lossy: false, nextOffset: stdout.length }) },
          stderr: { readFrom: () => ({ text: stderr, lossy: false, nextOffset: stderr.length }) },
        },
        waitForExit: async () => ({ exitCode, signal: null }),
      };
    },
  };
}

const throwingSubprocess = () => fakeSubprocess(() => { throw new Error("离线单测不应启动真实进程"); });

function makeCtx(workdir, subprocess) {
  const tools = new Map();
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool); return () => {}; } },
    subprocess: subprocess ?? throwingSubprocess(),
    get(name) {
      if (name === "workingDirectory") return { ensure: async () => workdir };
      return undefined;
    },
    workingDirectory: { ensure: async () => workdir },
  };
  return { ctx, tools };
}

function toolByName(defs, name) {
  const tool = defs.find((item) => item.name === name);
  assert.ok(tool, "工具未定义：" + name);
  return tool;
}

/* ========================================================================== */
/* A. sdkconfig 事务                                                           */
/* ========================================================================== */

const SDK_TEXT = [
  "#",
  "# Automatically generated file. DO NOT EDIT",
  "#",
  'CONFIG_IDF_TARGET="esp32"',
  "CONFIG_ESPTOOLPY_FLASHSIZE_4MB=y",
  "# CONFIG_FREERTOS_USE_TRACE_FACILITY is not set",
  "CONFIG_ESP_TASK_WDT_TIMEOUT_S=5",
  'CONFIG_MY_STRING="line\\nwith\\ttab"',
  "custom preserved line",
  "",
].join("\n");

test("config 解析：保留注释/未知行/CRLF，解码转义字符串，识别重复键与非法赋值行", () => {
  const crlf = SDK_TEXT.replace(/\n/gu, "\r\n");
  const parsed = parseSdkconfig(crlf);
  assert.equal(parsed.eol, "\r\n");
  assert.equal(parsed.trailingNewline, true);
  assert.equal(parsed.entries.get("CONFIG_IDF_TARGET").raw, '"esp32"');
  assert.equal(parsed.entries.get("CONFIG_ESPTOOLPY_FLASHSIZE_4MB").raw, "y");
  assert.equal(parsed.entries.get("CONFIG_FREERTOS_USE_TRACE_FACILITY").kind, "unset");
  assert.equal(decodeConfigValue(parsed.entries.get("CONFIG_MY_STRING").raw).value, "line\nwith\ttab");
  assert.equal(decodeConfigValue(parsed.entries.get("CONFIG_ESP_TASK_WDT_TIMEOUT_S").raw).value, 5);
  assert.equal(decodeConfigValue('"quote \\" and \\\\ path"').value, 'quote " and \\ path');
  assert.ok(parsed.commentCount >= 3);
  assert.deepEqual(parsed.unknownLines, [9]);
  assert.equal(parsed.errors.length, 0);
  assert.ok(parsed.warnings.some((warning) => warning.includes("未知格式")));
  assert.equal(parsed.activeCount, 4);
  assert.equal(parsed.unsetCount, 1);

  const dup = parseSdkconfig("CONFIG_DUP=1\nCONFIG_DUP=2\n");
  assert.deepEqual(dup.duplicates, ["CONFIG_DUP"]);
  assert.equal(dup.entries.get("CONFIG_DUP").raw, "2");
  assert.ok(dup.warnings.some((warning) => warning.includes("重复")));

  const malformed = parseSdkconfig("CONFIG_BROKEN = 1\n");
  assert.equal(malformed.errors.length, 1);
  assert.match(malformed.errors[0], /CONFIG_BROKEN/);
  assert.equal(validateConfigText("CONFIG_BROKEN = 1\n", "sdkconfig").ok, false);
  assert.equal(validateConfigText(SDK_TEXT, "sdkconfig").ok, true);
});

test("config 格式化：键/值校验、引号与反斜杠转义、bool/int/hex/raw 与关闭标记", () => {
  assert.equal(validateConfigKey("CONFIG_IDF_TARGET").ok, true);
  for (const bad of ["FOO", "CONFIG_BAD-KEY", "CONFIG_", "CONFIG_A\nCONFIG_B", "", "CONFIG_9ABC"]) {
    assert.equal(validateConfigKey(bad).ok, false, bad);
  }
  const quoted = formatConfigAssignment("CONFIG_X", 'say "hi" \\ bye', "string");
  assert.equal(quoted.ok, true);
  assert.equal(quoted.assignment.line, 'CONFIG_X="say \\"hi\\" \\\\ bye"');
  assert.equal(decodeConfigValue(quoted.assignment.raw).value, 'say "hi" \\ bye');

  const multiline = formatConfigAssignment("CONFIG_MULTI", "a\nb\tc", "string");
  assert.equal(multiline.ok, true);
  assert.equal(multiline.assignment.raw.includes("\n"), false, "换行必须转义进字面量，不能破坏单行");
  assert.equal(decodeConfigValue(multiline.assignment.raw).value, "a\nb\tc");

  assert.equal(formatConfigAssignment("CONFIG_B", true).assignment.line, "CONFIG_B=y");
  assert.equal(formatConfigAssignment("CONFIG_B", false).assignment.line, "# CONFIG_B is not set");
  assert.equal(formatConfigAssignment("CONFIG_B", "n", "bool").assignment.line, "# CONFIG_B is not set");
  assert.equal(formatConfigAssignment("CONFIG_B", "true", "bool").assignment.line, "CONFIG_B=y");
  assert.equal(formatConfigAssignment("CONFIG_B", "maybe", "bool").ok, false);
  assert.equal(formatConfigAssignment("CONFIG_I", "42", "int").assignment.line, "CONFIG_I=42");
  assert.equal(formatConfigAssignment("CONFIG_I", "abc", "int").ok, false);
  assert.equal(formatConfigAssignment("CONFIG_H", "0X1F", "hex").assignment.line, "CONFIG_H=0x1f");
  assert.equal(formatConfigAssignment("CONFIG_H", "xyz", "hex").ok, false);
  assert.equal(formatConfigAssignment("CONFIG_AUTO", "y").assignment.raw, "y");
  assert.equal(formatConfigAssignment("CONFIG_AUTO", "n").assignment.line, "# CONFIG_AUTO is not set");
  assert.equal(formatConfigAssignment("CONFIG_AUTO", "0x1000").assignment.raw, "0x1000");
  assert.equal(formatConfigAssignment("CONFIG_AUTO", "3600").assignment.raw, "3600");
  assert.equal(formatConfigAssignment("CONFIG_AUTO", "hello world").assignment.raw, '"hello world"');
  assert.equal(formatConfigAssignment("CONFIG_RAW", "bad value", "raw").ok, false);
  assert.equal(formatConfigAssignment("CONFIG_RAW", "a\nb", "raw").ok, false);
  assert.equal(formatConfigAssignment("CONFIG_RAW", '"already quoted"', "raw").assignment.raw, '"already quoted"');
  assert.equal(formatConfigAssignment("CONFIG_RAW", "bad\n", "raw").ok, false);
});

test("config 事务计划：set/unset 保留未知行与注释、defaults 移除覆盖、非法键整批拒绝", () => {
  const plan = planConfigTransaction(SDK_TEXT, "sdkconfig", [
    { key: "CONFIG_ESP_TASK_WDT_TIMEOUT_S", value: "30", kind: "int" },
    { key: "CONFIG_FREERTOS_USE_TRACE_FACILITY", value: "true", kind: "bool" },
    { key: "CONFIG_MY_STRING", value: 'quote " and \\ backslash', kind: "string" },
    { key: "CONFIG_NEW_FLAG", value: true },
  ]);
  assert.equal(plan.ok, true);
  assert.equal(plan.errors.length, 0);
  assert.notEqual(plan.beforeHash, plan.afterHash);
  assert.match(plan.afterText, /^CONFIG_FREERTOS_USE_TRACE_FACILITY=y$/mu);
  assert.match(plan.afterText, /^CONFIG_ESP_TASK_WDT_TIMEOUT_S=30$/mu);
  assert.ok(plan.afterText.includes('CONFIG_MY_STRING="quote \\" and \\\\ backslash"'));
  assert.ok(plan.afterText.includes("custom preserved line"));
  assert.ok(plan.afterText.includes("# Automatically generated file. DO NOT EDIT"));
  assert.ok(plan.afterText.includes("CONFIG_NEW_FLAG=y"));
  const reparsed = parseSdkconfig(plan.afterText);
  assert.equal(decodeConfigValue(reparsed.entries.get("CONFIG_MY_STRING").raw).value, 'quote " and \\ backslash');
  assert.equal(reparsed.entries.get("CONFIG_NEW_FLAG").raw, "y");
  assert.equal(plan.changes.filter((change) => change.action !== "unchanged").length, 4);
  assert.equal(plan.afterHash, sha256Hex(plan.afterText));

  // 错误的键 / 值 → 整批拒绝，不产生文本变化
  const badKey = planConfigTransaction(SDK_TEXT, "sdkconfig", [{ key: "NOT_A_KEY", value: "1" }, { key: "CONFIG_OK", value: "1" }]);
  assert.equal(badKey.ok, false);
  assert.equal(badKey.afterText, SDK_TEXT);
  assert.match(badKey.errors.join("\n"), /CONFIG_/);
  const badInt = planConfigTransaction(SDK_TEXT, "sdkconfig", [{ key: "CONFIG_X", value: "abc", kind: "int" }]);
  assert.equal(badInt.ok, false);
  assert.match(badInt.errors.join("\n"), /整数/);
  const conflict = planConfigTransaction(SDK_TEXT, "sdkconfig", [{ key: "CONFIG_X", value: "y" }], ["CONFIG_X"]);
  assert.equal(conflict.ok, false);
  assert.match(conflict.errors.join("\n"), /set 与 unset/);
  const dup = planConfigTransaction(SDK_TEXT, "sdkconfig", [{ key: "CONFIG_X", value: "y" }, { key: "CONFIG_X", value: "n" }]);
  assert.equal(dup.ok, false);

  // unset：sdkconfig 写 not set；sdkconfig.defaults 移除覆盖行
  const unsetSdk = planConfigTransaction(SDK_TEXT, "sdkconfig", [], ["CONFIG_ESPTOOLPY_FLASHSIZE_4MB", "CONFIG_NOT_THERE"]);
  assert.equal(unsetSdk.ok, true);
  assert.match(unsetSdk.afterText, /^# CONFIG_ESPTOOLPY_FLASHSIZE_4MB is not set$/mu);
  assert.equal(unsetSdk.changes.find((c) => c.key === "CONFIG_NOT_THERE").action, "unchanged");
  const defaultsText = "CONFIG_ESPTOOLPY_FLASHSIZE_4MB=y\nCONFIG_FREERTOS_HZ=100\n# CONFIG_LEGACY is not set\n";
  const defaultsUnset = planConfigTransaction(defaultsText, "sdkconfig.defaults", [], ["CONFIG_FREERTOS_HZ", "CONFIG_LEGACY", "CONFIG_ABSENT"]);
  assert.equal(defaultsUnset.ok, true);
  assert.equal(defaultsUnset.afterText, "CONFIG_ESPTOOLPY_FLASHSIZE_4MB=y\n");
  assert.equal(defaultsUnset.changes.find((c) => c.key === "CONFIG_FREERTOS_HZ").action, "removed");
  const defaultsSetFalse = planConfigTransaction(defaultsText, "sdkconfig.defaults", [{ key: "CONFIG_FREERTOS_HZ", value: false }]);
  assert.equal(defaultsSetFalse.ok, true);
  assert.match(defaultsSetFalse.afterText, /^# CONFIG_FREERTOS_HZ is not set$/mu);

  // CRLF 保持
  const crlf = SDK_TEXT.replace(/\n/gu, "\r\n");
  const crlfPlan = planConfigTransaction(crlf, "sdkconfig", [{ key: "CONFIG_ESP_TASK_WDT_TIMEOUT_S", value: "7", kind: "int" }]);
  assert.equal(crlfPlan.ok, true);
  assert.ok(crlfPlan.afterText.includes("\r\n"));
  assert.equal(/[^\r]\n/u.test(crlfPlan.afterText), false, "不能混入裸 LF");

  // 空文件新建
  const fresh = planConfigTransaction("", "sdkconfig", [{ key: "CONFIG_IDF_TARGET", value: "esp32", kind: "string" }]);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.afterText, 'CONFIG_IDF_TARGET="esp32"\n');

  // diff：键级差异
  const diff = diffConfigValues(SDK_TEXT, plan.afterText);
  const keys = diff.map((change) => change.key);
  assert.ok(keys.includes("CONFIG_ESP_TASK_WDT_TIMEOUT_S"));
  assert.ok(keys.includes("CONFIG_NEW_FLAG"));
  assert.equal(diff.find((change) => change.key === "CONFIG_NEW_FLAG").action, "added");
  assert.equal(diff.find((change) => change.key === "CONFIG_ESP_TASK_WDT_TIMEOUT_S").before, "CONFIG_ESP_TASK_WDT_TIMEOUT_S=5");
  assert.equal(diff.find((change) => change.key === "CONFIG_ESP_TASK_WDT_TIMEOUT_S").after, "CONFIG_ESP_TASK_WDT_TIMEOUT_S=30");
  assert.equal(configEntryView(parseSdkconfig(SDK_TEXT).entries.get("CONFIG_IDF_TARGET")).value, "esp32");
});

test("config 写盘：默认 dry-run、expectedHash 并发保护、自动备份、原子写回读、恢复与归属校验", (t) => {
  const base = makeTemp(t, "config-write");
  const cacheRoot = join(base, "cache");
  const project = join(base, "proj");
  const other = join(base, "other");
  mkdirSync(project, { recursive: true });
  mkdirSync(other, { recursive: true });
  writeFileSync(join(project, "sdkconfig"), SDK_TEXT);
  writeFileSync(join(other, "sdkconfig"), SDK_TEXT);
  const path = join(project, "sdkconfig");
  const edit = [{ key: "CONFIG_ESP_TASK_WDT_TIMEOUT_S", value: "30", kind: "int" }];

  const state = readConfigState(project, "sdkconfig");
  assert.equal(state.exists, true);
  assert.equal(state.sha256, sha256Hex(SDK_TEXT));
  assert.equal(readConfigState(project, "sdkconfig.defaults").exists, false);
  assert.equal(readConfigState(project, "sdkconfig.defaults").sha256, null);

  const preview = applyConfigChanges({ projectDir: project, target: "sdkconfig", edits: edit, cacheRoot });
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.applied, false);
  assert.equal(preview.backupId, null);
  assert.notEqual(preview.afterHash, preview.beforeHash);
  assert.equal(readFileSync(path, "utf8"), SDK_TEXT, "dry-run 不能改文件");

  const noHash = applyConfigChanges({ projectDir: project, target: "sdkconfig", edits: edit, apply: true, cacheRoot });
  assert.equal(noHash.ok, false);
  assert.match(noHash.errors[0], /expectedHash/);
  assert.equal(readFileSync(path, "utf8"), SDK_TEXT);

  const stale = applyConfigChanges({ projectDir: project, target: "sdkconfig", edits: edit, apply: true, expectedHash: "0".repeat(64), cacheRoot });
  assert.equal(stale.ok, false);
  assert.match(stale.errors[0], /并发冲突/);
  assert.equal(readFileSync(path, "utf8"), SDK_TEXT);
  assert.equal(existsSync(join(cacheRoot, "config-backups")), false, "冲突时不应写备份或文件");

  const applied = applyConfigChanges({ projectDir: project, target: "sdkconfig", edits: edit, apply: true, expectedHash: preview.beforeHash, cacheRoot, label: "unit-set" });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.equal(applied.dryRun, false);
  assert.ok(applied.backupId);
  assert.equal(applied.afterHash, preview.afterHash);
  const updatedText = readFileSync(path, "utf8");
  assert.equal(sha256Hex(updatedText), applied.afterHash);
  assert.match(updatedText, /^CONFIG_ESP_TASK_WDT_TIMEOUT_S=30$/mu);
  assert.ok(updatedText.includes("custom preserved line"));

  const listed = listBackups({ cacheRoot, backupKind: "config", projectDir: project });
  assert.ok(listed.backups.some((item) => item.backupId === applied.backupId && item.label === "unit-set"));
  assert.deepEqual(listed.skipped, []);
  assert.equal(listed.backups.length, 1);
  const backupJsonPath = join(backupDirectory({ cacheRoot, backupKind: "config", projectDir: project }), applied.backupId + ".json");
  assert.ok(existsSync(backupJsonPath));
  assert.equal(JSON.parse(readFileSync(backupJsonPath, "utf8")).content, SDK_TEXT);

  // 恢复预览不改文件；错误哈希冲突；正确哈希恢复并自动再备份当前内容
  const restorePreview = restoreConfigBackup({ projectDir: project, backupId: applied.backupId, cacheRoot });
  assert.equal(restorePreview.ok, true);
  assert.equal(restorePreview.dryRun, true);
  assert.equal(restorePreview.unchanged, false);
  assert.equal(readFileSync(path, "utf8"), updatedText);
  assert.ok(restorePreview.changes.some((change) => change.key === "CONFIG_ESP_TASK_WDT_TIMEOUT_S"));

  const restoreConflict = restoreConfigBackup({ projectDir: project, backupId: applied.backupId, apply: true, expectedHash: "f".repeat(64), cacheRoot });
  assert.equal(restoreConflict.ok, false);
  assert.match(restoreConflict.errors[0], /并发冲突/);
  assert.equal(readFileSync(path, "utf8"), updatedText);

  const restoreNoHash = restoreConfigBackup({ projectDir: project, backupId: applied.backupId, apply: true, cacheRoot });
  assert.equal(restoreNoHash.ok, false);
  assert.match(restoreNoHash.errors[0], /expectedHash/);

  const restored = restoreConfigBackup({ projectDir: project, backupId: applied.backupId, apply: true, expectedHash: sha256Hex(updatedText), cacheRoot });
  assert.equal(restored.ok, true);
  assert.equal(restored.applied, true);
  assert.equal(readFileSync(path, "utf8"), SDK_TEXT);
  assert.ok(restored.preRestoreBackupId);
  assert.ok(listBackups({ cacheRoot, backupKind: "config", projectDir: project }).backups.some((item) => item.backupId === restored.preRestoreBackupId));

  const restoreAgain = restoreConfigBackup({ projectDir: project, backupId: applied.backupId, apply: true, expectedHash: sha256Hex(SDK_TEXT), cacheRoot });
  assert.equal(restoreAgain.ok, true);
  assert.equal(restoreAgain.unchanged, true);
  assert.equal(restoreAgain.applied, false);

  // 跨工程：备份按 projectHash 隔离，直接拿别工程的 backupId 找不到；即使把备份 JSON 复制进另一工程的
  // 备份目录，record.projectDir/projectHash 归属校验仍必须拒绝
  const foreignMissing = restoreConfigBackup({ projectDir: other, backupId: applied.backupId, apply: true, expectedHash: sha256Hex(SDK_TEXT), cacheRoot });
  assert.equal(foreignMissing.ok, false);
  assert.match(foreignMissing.errors[0], /备份不存在/);
  const otherBackupDir = backupDirectory({ cacheRoot, backupKind: "config", projectDir: other });
  mkdirSync(otherBackupDir, { recursive: true });
  writeFileSync(join(otherBackupDir, applied.backupId + ".json"), readFileSync(backupJsonPath, "utf8"));
  const foreign = restoreConfigBackup({ projectDir: other, backupId: applied.backupId, apply: true, expectedHash: sha256Hex(SDK_TEXT), cacheRoot });
  assert.equal(foreign.ok, false);
  assert.match(foreign.errors[0], /不属于当前工程/);
  assert.equal(readFileSync(join(other, "sdkconfig"), "utf8"), SDK_TEXT);
  const traversal = restoreConfigBackup({ projectDir: project, backupId: "../../evil", apply: true, cacheRoot });
  assert.equal(traversal.ok, false);
  assert.equal(existsSync(join(base, "evil.json")), false);
  const readTraversal = readBackup({ cacheRoot, backupKind: "config", projectDir: project, backupId: "../outside" });
  assert.equal(readTraversal.ok, false);

  const manual = createBackup({ cacheRoot, backupKind: "config", projectDir: project, target: "sdkconfig", content: SDK_TEXT, label: "manual" });
  const manualPath = join(backupDirectory({ cacheRoot, backupKind: "config", projectDir: project }), manual.backupId + ".json");
  const tamperedRecord = JSON.parse(readFileSync(manualPath, "utf8"));
  tamperedRecord.content += "CONFIG_TAMPER=y\n";
  writeFileSync(manualPath, JSON.stringify(tamperedRecord));
  const badBackup = readBackup({ cacheRoot, backupKind: "config", projectDir: project, backupId: manual.backupId });
  assert.equal(badBackup.ok, false);
  assert.match(badBackup.error, /SHA-256/);
  const restoreTampered = restoreConfigBackup({ projectDir: project, backupId: manual.backupId, apply: true, expectedHash: sha256Hex(SDK_TEXT), cacheRoot });
  assert.equal(restoreTampered.ok, false);
  assert.equal(readFileSync(path, "utf8"), SDK_TEXT);

  // 新建 sdkconfig.defaults：文件不存在 → 无需 expectedHash 即可 apply；随后编辑必须带哈希
  const defaultsEdit = applyConfigChanges({ projectDir: project, target: "sdkconfig.defaults", edits: [{ key: "CONFIG_ESPTOOLPY_FLASHSIZE_4MB", value: "y" }, { key: "CONFIG_FREERTOS_HZ", value: "1000", kind: "int" }], apply: true, cacheRoot });
  assert.equal(defaultsEdit.ok, true);
  assert.equal(defaultsEdit.applied, true);
  assert.equal(defaultsEdit.backupId, null);
  assert.equal(readFileSync(join(project, "sdkconfig.defaults"), "utf8"), "CONFIG_ESPTOOLPY_FLASHSIZE_4MB=y\nCONFIG_FREERTOS_HZ=1000\n");
  const defaultsAgain = applyConfigChanges({ projectDir: project, target: "sdkconfig.defaults", edits: [{ key: "CONFIG_FREERTOS_HZ", value: "100", kind: "int" }], apply: true, cacheRoot });
  assert.equal(defaultsAgain.ok, false);
  assert.match(defaultsAgain.errors[0], /expectedHash/);
  const wrongAbsent = applyConfigChanges({ projectDir: project, target: "sdkconfig.defaults", edits: [{ key: "CONFIG_FREERTOS_HZ", value: "100", kind: "int" }], apply: true, expectedHash: "absent", cacheRoot });
  assert.equal(wrongAbsent.ok, false);
  const defaultsOk = applyConfigChanges({ projectDir: project, target: "sdkconfig.defaults", edits: [{ key: "CONFIG_FREERTOS_HZ", value: "100", kind: "int" }], apply: true, expectedHash: defaultsEdit.afterHash, cacheRoot });
  assert.equal(defaultsOk.ok, true);
  assert.equal(defaultsOk.applied, true);
  assert.equal(readFileSync(join(project, "sdkconfig.defaults"), "utf8"), "CONFIG_ESPTOOLPY_FLASHSIZE_4MB=y\nCONFIG_FREERTOS_HZ=100\n");
});

/* ========================================================================== */
/* B. 分区表                                                                   */
/* ========================================================================== */

function validLayout() {
  return [
    { name: "nvs", size: "24K" },
    { name: "phy_init", size: "4K" },
    { name: "otadata", size: "8K" },
    { name: "factory", size: "1M" },
    { name: "ota_0", size: "1M" },
    { name: "ota_1", size: "1M" },
    { name: "storage", size: "512K" },
    { name: "coredump", size: "64K" },
    { name: "nvs_keys", size: "4K", flags: "encrypted" },
  ];
}

function issueCodes(result) {
  return result.issues.map((issue) => issue.code);
}

test("分区大小/Flash 解析：支持 0x/K/M/字节，拒绝小数、负数、未知单位；Flash 未知返回 null", () => {
  assert.equal(parsePartitionSize("0x6000"), 0x6000);
  assert.equal(parsePartitionSize("24K"), 0x6000);
  assert.equal(parsePartitionSize("24KB"), 0x6000);
  assert.equal(parsePartitionSize("1M"), 0x100000);
  assert.equal(parsePartitionSize("1MB"), 0x100000);
  assert.equal(parsePartitionSize("4096"), 4096);
  assert.equal(parsePartitionSize(8192), 8192);
  for (const bad of ["", "1.5M", "-1", "12X", "0x", "K", "1 M B"]) assert.equal(parsePartitionSize(bad), null, bad);
  assert.equal(parseFlashSize("4MB"), 0x400000);
  assert.equal(parseFlashSize("8M"), 0x800000);
  assert.equal(parseFlashSize("0x400000"), 0x400000);
  assert.equal(parseFlashSize("4"), null);
  assert.equal(parseFlashSize("nope"), null);
  assert.equal(parseFlashSize(undefined), null);
  assert.deepEqual(ESP_CHIP_IDS.esp32s3, 0x0009);
  assert.equal(ESP_IMAGE_MAGIC, 0xe9);
});

test("分区规划：5 类基本分区自动对齐布局在 4MB 内，CSV 往返一致；未知 Flash 不判通过", () => {
  const plan = planPartitions({ partitions: validLayout(), flashBytes: 0x400000, flashSource: "argument" });
  assert.equal(plan.ok, true, plan.errors.join("\n"));
  assert.equal(plan.errors.length, 0);
  assert.equal(plan.flashBytes, 0x400000);
  assert.equal(plan.csv.includes("# Name, Type, SubType, Offset, Size, Flags"), true);
  const byName = Object.fromEntries(plan.partitions.map((p) => [p.name, p]));
  assert.equal(plan.partitions.length, 9);
  assert.deepEqual([byName.nvs.type, byName.nvs.subtype, byName.nvs.offset, byName.nvs.size, byName.nvs.end], ["data", "nvs", 0x9000, 0x6000, 0xf000]);
  assert.deepEqual([byName.phy_init.subtype, byName.phy_init.offset, byName.phy_init.size], ["phy", 0xf000, 0x1000]);
  assert.deepEqual([byName.otadata.subtype, byName.otadata.offset, byName.otadata.size], ["ota", 0x10000, 0x2000]);
  assert.deepEqual([byName.factory.type, byName.factory.subtype, byName.factory.offset, byName.factory.size, byName.factory.end], ["app", "factory", 0x20000, 0x100000, 0x120000]);
  assert.deepEqual([byName.ota_0.subtype, byName.ota_0.offset, byName.ota_0.end], ["ota_0", 0x120000, 0x220000]);
  assert.deepEqual([byName.ota_1.subtype, byName.ota_1.offset, byName.ota_1.end], ["ota_1", 0x220000, 0x320000]);
  assert.deepEqual([byName.storage.type, byName.storage.subtype, byName.storage.offset, byName.storage.size], ["data", "spiffs", 0x320000, 0x80000]);
  assert.deepEqual([byName.coredump.subtype, byName.coredump.offset, byName.coredump.size], ["coredump", 0x3a0000, 0x10000]);
  assert.deepEqual([byName.nvs_keys.subtype, byName.nvs_keys.offset, byName.nvs_keys.flags], ["nvs_keys", 0x3b0000, ["encrypted"]]);
  assert.equal(plan.usedBytes, 0x3b1000);
  assert.equal(plan.freeBytes, 0x400000 - 0x3b1000);
  assert.equal(plan.warnings.length, 0, plan.warnings.join("\n"));

  // roundtrip：解析生成的 CSV 应得到完全相同的布局
  const analysis = analyzePartitionTable(plan.csv, { flashBytes: 0x400000, flashSource: "argument" });
  assert.equal(analysis.ok, true, analysis.errors.join("\n"));
  assert.equal(analysis.parsedRows, 9);
  assert.deepEqual(
    analysis.partitions.map((p) => [p.name, p.type, p.subtype, p.offset, p.size, p.flags.join(" ")]),
    plan.partitions.map((p) => [p.name, p.type, p.subtype, p.offset, p.size, p.flags.join(" ")]),
  );
  assert.ok(analysis.header !== null);
  // 再 gen 一次 CSV 幂等
  assert.equal(analysis.csv, plan.csv);

  // 现有 CSV 中 offset 留空 → 由官方同款规则补齐（app 对齐 0x10000）
  const csvAuto = [
    "# Name, Type, SubType, Offset, Size, Flags",
    "nvs, data, nvs, , 0x6000,",
    "phy_init, data, phy, , 0x1000,",
    "factory, app, factory, , 0x100000,",
  ].join("\n") + "\n";
  const auto = analyzePartitionTable(csvAuto, { flashBytes: 0x400000 });
  assert.equal(auto.ok, true, auto.errors.join("\n"));
  assert.deepEqual(auto.partitions.map((p) => [p.name, p.offset]), [["nvs", 0x9000], ["phy_init", 0xf000], ["factory", 0x10000]]);

  // Flash 容量未知：即使结构完整也不得判通过
  const unknown = planPartitions({ partitions: validLayout() });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.flashBytes, null);
  assert.equal(unknown.freeBytes, null);
  assert.ok(issueCodes(unknown).includes("flash_unknown"));
  const unknownAnalysis = analyzePartitionTable(plan.csv, {});
  assert.equal(unknownAnalysis.ok, false);
  assert.ok(issueCodes(unknownAnalysis).includes("flash_unknown"));
  assert.equal(unknownAnalysis.flashBytes, null);
});

test("分区校验：重叠、越界、对齐、OTA 槽关系、otadata/NVS/非法名称等规则", () => {
  const flash = 0x400000;
  // 重叠
  let plan = planPartitions({ partitions: [
    { name: "factory", type: "app", subtype: "factory", offset: "0x10000", size: "1M" },
    { name: "storage", type: "data", subtype: "spiffs", offset: "0x100000", size: "128K" },
  ], flashBytes: flash });
  assert.equal(plan.ok, false);
  assert.ok(issueCodes(plan).includes("overlap"));

  // 越界
  plan = planPartitions({ partitions: [{ name: "factory", size: "4M" }], flashBytes: flash });
  assert.equal(plan.ok, false);
  assert.ok(issueCodes(plan).includes("out_of_flash"));

  // 对齐：app offset 必须 0x10000，data offset 0x1000；app size 必须 0x1000 对齐
  plan = planPartitions({ partitions: [{ name: "factory", offset: "0x9000", size: "1M" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("offset_alignment"));
  plan = planPartitions({ partitions: [{ name: "nvs", offset: "0x9100", size: "24K" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("offset_alignment"));
  plan = planPartitions({ partitions: [{ name: "factory", size: "0x1004" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("size_alignment"));
  plan = planPartitions({ partitions: [{ name: "factory", offset: "0x8000", size: "1M" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("offset_below_table"));
  assert.ok(issueCodes(plan).includes("offset_alignment"));

  // OTA：缺 otadata
  plan = planPartitions({ partitions: [{ name: "ota_0", size: "1M" }], flashBytes: flash });
  assert.equal(plan.ok, false);
  assert.ok(issueCodes(plan).includes("ota_data_missing"));
  // OTA：槽必须从 ota_0 起连续
  plan = planPartitions({ partitions: [{ name: "otadata", size: "8K" }, { name: "ota_1", size: "1M" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("ota_slot_sequence"));
  // OTA：槽必须等大
  plan = planPartitions({ partitions: [{ name: "otadata", size: "8K" }, { name: "ota_0", size: "1M" }, { name: "ota_1", size: "2M" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("ota_slot_size"));
  // otadata 必须 0x2000 且唯一
  plan = planPartitions({ partitions: [{ name: "otadata", size: "4K" }, { name: "factory", size: "1M" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("otadata_size"));
  plan = planPartitions({ partitions: [
    { name: "otadata", size: "8K" }, { name: "otadata_b", type: "data", subtype: "ota", size: "8K" }, { name: "factory", size: "1M" },
  ], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("otadata_duplicate"));
  assert.equal(plan.ok, false);
  // otadata 不可 readonly
  plan = planPartitions({ partitions: [{ name: "otadata", size: "8K", flags: "readonly" }, { name: "factory", size: "1M" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("always_rw_readonly"));
  // 仅 OTA 槽（无 factory）合法
  plan = planPartitions({ partitions: [{ name: "otadata", size: "8K" }, { name: "ota_0", size: "1M" }, { name: "ota_1", size: "1M" }], flashBytes: flash });
  assert.equal(plan.ok, true, plan.errors.join("\n"));
  // otadata 无 OTA 槽：警告不失败
  plan = planPartitions({ partitions: [{ name: "otadata", size: "8K" }, { name: "factory", size: "1M" }], flashBytes: flash });
  assert.equal(plan.ok, true, plan.errors.join("\n"));
  assert.ok(issueCodes(plan).includes("ota_data_without_slots"));

  // NVS 读写最小 0x3000；readonly 例外
  plan = planPartitions({ partitions: [{ name: "nvs", size: "8K" }, { name: "factory", size: "1M" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("nvs_too_small"));
  assert.equal(plan.ok, false);
  plan = planPartitions({ partitions: [{ name: "nvs", size: "8K", flags: "readonly" }, { name: "factory", size: "1M" }], flashBytes: flash });
  assert.equal(plan.ok, true, plan.errors.join("\n"));

  // 其它校验
  plan = planPartitions({ partitions: [{ name: "factory", size: "1M" }, { name: "factory", size: "1M" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("duplicate_name"));
  plan = planPartitions({ partitions: [{ name: "x", type: "data", subtype: "bogus", size: "4K" }, { name: "factory", size: "1M" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("invalid_spec"));
  plan = planPartitions({ partitions: [{ name: "nvs", size: "wat" }, { name: "factory", size: "1M" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("invalid_size"));
  plan = planPartitions({ partitions: [{ name: "this_name_is_way_too_long", size: "4K" }, { name: "factory", size: "1M" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("invalid_spec"));
  plan = planPartitions({ partitions: [{ name: "misc", size: "4K" }, { name: "factory", size: "1M" }], flashBytes: flash });
  assert.ok(issueCodes(plan).includes("invalid_spec"), "无法推断 type/subtype 的未知名称必须要求显式 type/subtype");
  plan = planPartitions({ partitions: [{ name: "factory", size: "1M" }], flashBytes: flash });
  assert.equal(plan.ok, true, "仅 factory 的单 app 布局应合法");
  plan = planPartitions({ partitions: Array.from({ length: MAX_PARTITIONS + 1 }, (_, i) => ({ name: "p" + String(i), type: "data", subtype: "undefined", size: "4K" })), flashBytes: flash });
  assert.ok(issueCodes(plan).includes("too_many_partitions"));

  // 解析现有 CSV 的错误：列数不足、坏 size、变量、重复
  const badRows = parsePartitionCsv("nvs, data, nvs, 0x9000\nfactory, app, factory, 0x10000, 1M,\n");
  assert.ok(badRows.issues.some((issue) => issue.code === "csv_columns"));
  const badAnalysis = analyzePartitionTable("nvs, data, nvs, 0x9000\nfactory, app, factory, 0x10000, 1M,\n", { flashBytes: flash });
  assert.equal(badAnalysis.ok, false);
  const badSize = analyzePartitionTable("factory, app, factory, 0x10000, wat,\n", { flashBytes: flash });
  assert.equal(badSize.ok, false);
  assert.ok(badSize.issues.some((issue) => issue.code === "invalid_size"));
  const variable = analyzePartitionTable("factory, app, factory, $APP_OFFSET, 1M,\n", { flashBytes: flash });
  assert.equal(variable.ok, false);
  assert.ok(variable.issues.some((issue) => issue.code === "csv_variable"));
  const unknownType = analyzePartitionTable("weird, mystery, x, 0x9000, 4K,\nfactory, app, factory, 0x10000, 1M,\n", { flashBytes: flash });
  assert.equal(unknownType.ok, false);
});

test("分区 CSV 写盘事务：默认预览、自动备份、expectedHash 冲突、幂等、路径安全与 Flash 未知拒绝", (t) => {
  const base = makeTemp(t, "partition-write");
  const cacheRoot = join(base, "cache");
  const project = join(base, "proj");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "CMakeLists.txt"), 'include($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(part_demo)\n');
  writeFileSync(join(project, "sdkconfig"), 'CONFIG_IDF_TARGET="esp32"\nCONFIG_ESPTOOLPY_FLASHSIZE_4MB=y\n');
  const ctxInfo = detectProjectPartitionContext(project);
  assert.equal(ctxInfo.flashBytes, 0x400000);
  assert.equal(ctxInfo.flashSource, "project");
  assert.equal(ctxInfo.tableOffset, 0x8000);

  const layout = validLayout();
  let written = writePartitionTable({ projectDir: project, partitions: layout, apply: false, cacheRoot });
  assert.equal(written.ok, true, written.errors.join("\n"));
  assert.equal(written.dryRun, true);
  assert.equal(written.applied, false);
  assert.equal(written.plan.flashSource, "project");
  assert.equal(existsSync(join(project, "partitions.csv")), false);
  assert.ok(written.afterHash);

  // 新文件：不需要 expectedHash
  written = writePartitionTable({ projectDir: project, partitions: layout, apply: true, cacheRoot });
  assert.equal(written.ok, true, written.errors.join("\n"));
  assert.equal(written.applied, true);
  assert.equal(written.backupId, null);
  const firstCsv = readFileSync(join(project, "partitions.csv"), "utf8");
  assert.equal(firstCsv, written.plan.csv);
  assert.equal(written.afterHash, sha256Hex(firstCsv));

  // 已有文件但未给 expectedHash → 拒绝
  const layout2 = JSON.parse(JSON.stringify(layout));
  layout2[6].size = "256K";
  let second = writePartitionTable({ projectDir: project, partitions: layout2, apply: true, cacheRoot });
  assert.equal(second.ok, false);
  assert.match(second.errors[0], /expectedHash/);
  assert.equal(readFileSync(join(project, "partitions.csv"), "utf8"), firstCsv);
  // 过期哈希 → 并发冲突
  second = writePartitionTable({ projectDir: project, partitions: layout2, apply: true, expectedHash: "0".repeat(64), cacheRoot });
  assert.equal(second.ok, false);
  assert.match(second.errors[0], /并发冲突/);
  assert.equal(readFileSync(join(project, "partitions.csv"), "utf8"), firstCsv);
  // 正确哈希 → 写入 + 备份旧 CSV
  second = writePartitionTable({ projectDir: project, partitions: layout2, apply: true, expectedHash: written.afterHash, cacheRoot, label: "grow-test" });
  assert.equal(second.ok, true, second.errors.join("\n"));
  assert.equal(second.applied, true);
  assert.ok(second.backupId);
  assert.ok(second.backupPath && existsSync(second.backupPath));
  const backupRecord = JSON.parse(readFileSync(second.backupPath, "utf8"));
  assert.equal(backupRecord.content, firstCsv);
  assert.equal(backupRecord.backupKind, "partition");
  assert.equal(backupRecord.target, "partitions.csv");
  assert.equal(backupRecord.label, "grow-test");
  const secondCsv = readFileSync(join(project, "partitions.csv"), "utf8");
  assert.match(secondCsv, /storage\s*,\s*data,\s*spiffs\s*,\s*0x320000,\s*0x40000\s*,/u);
  assert.equal(second.afterHash, sha256Hex(secondCsv));

  // 相同内容再次写入：幂等，不再备份/写盘
  const again = writePartitionTable({ projectDir: project, partitions: layout2, apply: true, expectedHash: second.afterHash, cacheRoot });
  assert.equal(again.ok, true);
  assert.equal(again.unchanged, true);
  assert.equal(again.applied, false);
  assert.equal(again.backupId, null);

  // inspectProjectPartitionTable 读取到写好的表
  const inspected = inspectProjectPartitionTable(project);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.exists, true);
  assert.equal(inspected.analysis.partitions.length, 9);
  assert.equal(inspected.sha256, second.afterHash);

  // 路径安全
  for (const file of ["../escape.csv", "C:\\evil\\x.csv", "/tmp/evil.csv", "build/partitions.csv", "partitions.txt", "sub/../../escape.csv", "main/ota.csv", ".git/x.csv"]) {
    const bad = resolvePartitionCsvPath(project, file);
    assert.equal(bad.ok, false, file);
    const result = writePartitionTable({ projectDir: project, file, partitions: layout, apply: false, cacheRoot });
    assert.equal(result.ok, false, file);
  }
  const nested = resolvePartitionCsvPath(project, "config/partitions.csv");
  assert.equal(nested.ok, true);
  assert.equal(nested.relativePath, "config/partitions.csv");

  // Flash 未知的工程：即使 apply 也拒绝写入
  const noFlash = join(base, "noflash");
  mkdirSync(noFlash);
  writeFileSync(join(noFlash, "CMakeLists.txt"), 'include($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(noflash)\n');
  const refused = writePartitionTable({ projectDir: noFlash, partitions: layout, apply: true, cacheRoot });
  assert.equal(refused.ok, false);
  assert.ok(refused.errors.some((error) => error.includes("Flash 容量未知")));
  assert.equal(existsSync(join(noFlash, "partitions.csv")), false);
  // 显式传入 flashSize 后可以写
  const explicit = writePartitionTable({ projectDir: noFlash, partitions: layout, flashSize: "4MB", apply: true, cacheRoot });
  assert.equal(explicit.ok, true, explicit.errors.join("\n"));
  assert.equal(explicit.plan.flashSource, "argument");

  // 结构非法 → 不写盘
  const invalid = writePartitionTable({ projectDir: noFlash, file: "bad.csv", partitions: [{ name: "factory", size: "0x1004" }], flashSize: "4MB", apply: true, cacheRoot });
  assert.equal(invalid.ok, false);
  assert.equal(existsSync(join(noFlash, "bad.csv")), false);
});

/* ========================================================================== */
/* C. OTA 发布包                                                               */
/* ========================================================================== */

function makeEspImage(options = {}) {
  const size = options.size ?? 4096;
  const buffer = Buffer.alloc(size, options.fill ?? 0xab);
  buffer[0] = options.magic ?? 0xe9;
  buffer[1] = options.segmentCount ?? 3;
  buffer[2] = 2;
  buffer[3] = 0x20;
  buffer.writeUInt32LE(options.entryAddr ?? 0x40081234, 4);
  buffer.writeUInt16LE(options.chipId ?? 0x0000, 12);
  buffer[23] = 1;
  return buffer;
}

function makeOtaProject(base, options = {}) {
  const projectDir = join(base, "ota-demo");
  mkdirSync(join(projectDir, "build"), { recursive: true });
  writeFileSync(join(projectDir, "CMakeLists.txt"), "cmake_minimum_required(VERSION 3.16)\ninclude($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(demo_ota)\n");
  const target = options.target ?? "esp32";
  writeFileSync(join(projectDir, "sdkconfig"), 'CONFIG_IDF_TARGET="' + target + '"\nCONFIG_ESPTOOLPY_FLASHSIZE_4MB=y\n');
  const image = options.image ?? makeEspImage({ chipId: options.chipId ?? 0x0000 });
  writeFileSync(join(projectDir, "build", "demo_ota.bin"), image);
  if (options.flasherArgs !== false) {
    writeFileSync(join(projectDir, "build", "flasher_args.json"), JSON.stringify({
      app: { file: "demo_ota.bin", offset: "0x10000" },
      bootloader: { file: "bootloader.bin", offset: "0x1000" },
    }));
  }
  return { projectDir, image, target };
}

test("OTA 镜像头：真实字节 magic 0xE9/chip_id/entry/segment 解析，非镜像/过短/零段拒绝，target 芯片映射", () => {
  const image = makeEspImage({ chipId: 0x0009, entryAddr: 0x40381234, segmentCount: 2 });
  const header = parseEspImageHeader(image);
  assert.equal(header.valid, true);
  assert.equal(header.magicHex, "0xe9");
  assert.equal(header.magic, 0xe9);
  assert.equal(header.chipId, 0x0009);
  assert.equal(header.chipIdHex, "0x0009");
  assert.equal(header.chipName, "esp32s3");
  assert.equal(header.segmentCount, 2);
  assert.equal(header.entryAddrHex, "0x40381234");
  assert.equal(header.entryAddr, 0x40381234);
  assert.equal(header.hashAppended, true);
  assert.equal(header.bytes, 4096);

  // 官方分区表/文本都不是 ESP 镜像
  const partitionTable = Buffer.alloc(64, 0xff);
  partitionTable[0] = 0xaa;
  partitionTable[1] = 0x50;
  const bad = parseEspImageHeader(partitionTable);
  assert.equal(bad.valid, false);
  assert.match(bad.errors.join("\n"), /0xE9/);
  assert.equal(parseEspImageHeader(Buffer.from("hello world, not an image")).valid, false);
  const short = parseEspImageHeader(Buffer.from([0xe9, 1, 2, 3]));
  assert.equal(short.valid, false);
  assert.match(short.errors.join("\n"), /不足 ESP 镜像头/);
  const zeroSegments = parseEspImageHeader(makeEspImage({ segmentCount: 0 }));
  assert.equal(zeroSegments.valid, false);
  assert.match(zeroSegments.errors.join("\n"), /segment_count/);

  // target → chip id 对照
  const s3 = parseEspImageHeader(makeEspImage({ chipId: 0x0009 }));
  assert.equal(validateImageTarget(s3, "esp32s3").status, "match");
  const mismatch = validateImageTarget(s3, "esp32");
  assert.equal(mismatch.status, "mismatch");
  assert.equal(mismatch.expectedChipId, 0x0000);
  assert.match(mismatch.message, /芯片不匹配/);
  assert.equal(validateImageTarget(s3, "esp32c6").status, "mismatch");
  assert.equal(validateImageTarget(parseEspImageHeader(makeEspImage({ chipId: 0x000d })), "esp32c6").status, "match");
  assert.equal(validateImageTarget(s3, "esp32h9").status, "unknown-target");
});

test("OTA 打包：真实 app bin 逐字节复制、manifest 含 project/target/version/description/双哈希、覆盖保护与 dryRun", (t) => {
  const base = makeTemp(t, "ota-pack");
  const { projectDir, image } = makeOtaProject(base);
  const resolved = resolveAppImage(projectDir);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.source, "flasher_args.json");
  assert.equal(resolved.relativePath, "build/demo_ota.bin");
  assert.equal(resolveAppImage(projectDir, "../outside.bin").ok, false);

  // dryRun：不创建输出目录/文件
  const preview = packOta({ projectDir, version: "0.9.0", description: "preview", dryRun: true });
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.applied, false);
  assert.equal(preview.manifest.version, "0.9.0");
  assert.equal(existsSync(join(projectDir, "dist")), false);

  const packed = packOta({ projectDir, version: "1.2.3", description: "first OTA", outDir: "dist/ota", now: new Date("2026-01-02T03:04:05.000Z") });
  assert.equal(packed.ok, true, packed.error);
  assert.equal(packed.applied, true);
  assert.equal(packed.imageFile, "demo_ota-1.2.3.bin");
  assert.equal(packed.manifestFile, "demo_ota-1.2.3.manifest.json");
  assert.equal(packed.source, "flasher_args.json");
  assert.equal(packed.bytes, image.length);
  const binPath = join(projectDir, "dist", "ota", "demo_ota-1.2.3.bin");
  const manifestPath = join(projectDir, "dist", "ota", "demo_ota-1.2.3.manifest.json");
  assert.ok(existsSync(binPath));
  assert.ok(existsSync(manifestPath));
  assert.deepEqual(readFileSync(binPath), image, "发布包里的 .bin 必须是源 app .bin 的逐字节复制");
  assert.equal(packed.artifactSha256, sha256Hex(image));
  assert.equal(packed.packageSha256, sha256Hex(image));

  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.schema, OTA_MANIFEST_SCHEMA);
  assert.equal(manifest.kind, "dsh-firmware.esp32.ota");
  assert.equal(manifest.project, "demo_ota");
  assert.equal(manifest.target, "esp32");
  assert.equal(manifest.version, "1.2.3");
  assert.equal(manifest.description, "first OTA");
  assert.equal(manifest.createdAt, "2026-01-02T03:04:05.000Z");
  assert.equal(manifest.artifactSha256, sha256Hex(image));
  assert.equal(manifest.packageSha256, sha256Hex(image));
  assert.deepEqual(manifest.buildArtifact, { path: "build/demo_ota.bin", sha256: sha256Hex(image), bytes: image.length });
  assert.deepEqual(manifest.package, { file: "demo_ota-1.2.3.bin", sha256: sha256Hex(image), bytes: image.length });
  assert.equal(manifest.image.magic, "0xe9");
  assert.equal(manifest.image.chipId, "0x0000");
  assert.equal(manifest.image.chipName, "esp32");
  assert.equal(manifest.image.segmentCount, 3);
  assert.equal(manifest.image.entryAddr, "0x40081234");
  assert.equal(manifest.signing.status, "unverified");
  assert.equal(manifest.signing.verified, false);

  // 同名再打包默认拒绝覆盖
  let again = packOta({ projectDir, version: "1.2.3", outDir: "dist/ota" });
  assert.equal(again.ok, false);
  assert.match(again.error, /已存在/);
  assert.deepEqual(readFileSync(binPath), image);
  again = packOta({ projectDir, version: "1.2.3", outDir: "dist/ota", overwrite: true });
  assert.equal(again.ok, true, again.error);
  assert.equal(again.overwritten, true);

  // 不带 outDir 的默认 dist/ota 可被 verifyOta 自动发现
  const verified = verifyOta({ projectDir });
  assert.equal(verified.ok, true, verified.error);
  assert.equal(verified.manifestPath, manifestPath);
  assert.equal(verified.packagePath, binPath);
  assert.equal(verified.matchesCurrentBuild, true);
  assert.equal(verified.currentBuildAvailable, true);
  assert.equal(verified.differences.length, 0);
  assert.equal(verified.checks.packageExists, true);
  assert.equal(verified.checks.sizeMatches, true);
  assert.equal(verified.checks.sha256Matches, true);
  assert.equal(verified.checks.manifestConsistent, true);
  assert.equal(verified.checks.magicValid, true);
  assert.equal(verified.checks.chipMatchesManifest, true);
  assert.equal(verified.checks.chipMatchesTarget, true);
  assert.equal(verified.signing.status, "unverified");

  // 显式相对 manifest 路径
  const byPath = verifyOta({ projectDir, manifest: "dist/ota/demo_ota-1.2.3.manifest.json" });
  assert.equal(byPath.ok, true);
  assert.equal(byPath.manifest.version, "1.2.3");
  assert.equal(verifyOta({ projectDir, manifest: "dist/ota/nope.manifest.json" }).ok, false);

  // 非法 version
  assert.equal(packOta({ projectDir, version: "../evil" }).ok, false);
  assert.equal(packOta({ projectDir, version: "" }).ok, false);
});

test("OTA 校验：包字节篡改、manifest 篡改、非法 package.file、坏 JSON、构建漂移差异均如实报告", (t) => {
  const base = makeTemp(t, "ota-tamper");
  const { projectDir, image } = makeOtaProject(base);
  const packed = packOta({ projectDir, version: "1.2.3", description: "tamper target" });
  assert.equal(packed.ok, true);
  const binPath = packed.binPath;
  const manifestPath = packed.manifestPath;
  const originalBin = readFileSync(binPath);
  const originalManifest = readFileSync(manifestPath, "utf8");
  assert.deepEqual(originalBin, image);

  // 1) 包字节被篡改（只改 1 字节）
  const tampered = Buffer.from(originalBin);
  tampered[tampered.length - 1] ^= 0xff;
  writeFileSync(binPath, tampered);
  let verified = verifyOta({ projectDir });
  assert.equal(verified.ok, false);
  assert.equal(verified.checks.sha256Matches, false);
  assert.equal(verified.checks.sizeMatches, true);
  assert.match(verified.error, /SHA-256/);
  writeFileSync(binPath, originalBin);
  assert.equal(verifyOta({ projectDir }).ok, true);

  // 2) manifest 内 package.sha256 被篡改
  const badHash = JSON.parse(originalManifest);
  badHash.package.sha256 = "0".repeat(64);
  writeFileSync(manifestPath, JSON.stringify(badHash));
  verified = verifyOta({ projectDir });
  assert.equal(verified.ok, false);
  assert.equal(verified.checks.sha256Matches, false);
  assert.equal(verified.checks.manifestConsistent, false);
  assert.ok(verified.issues.some((issue) => issue.includes("不一致")));

  // 3) manifest.package.file 路径穿越
  const badName = JSON.parse(originalManifest);
  badName.package.file = "../evil.bin";
  writeFileSync(manifestPath, JSON.stringify(badName));
  verified = verifyOta({ projectDir });
  assert.equal(verified.ok, false);
  assert.match(verified.error, /package\.file/);

  // 4) manifest 被篡改成非法 JSON / 缺字段 / schema 不匹配
  writeFileSync(manifestPath, "{not json");
  verified = verifyOta({ projectDir });
  assert.equal(verified.ok, false);
  assert.match(verified.error, /JSON/);
  const missing = JSON.parse(originalManifest);
  delete missing.package;
  writeFileSync(manifestPath, JSON.stringify(missing));
  verified = verifyOta({ projectDir });
  assert.equal(verified.ok, false);
  assert.match(verified.error, /package/);
  const wrongSchema = JSON.parse(originalManifest);
  wrongSchema.schema = "other/schema";
  writeFileSync(manifestPath, JSON.stringify(wrongSchema));
  verified = verifyOta({ projectDir });
  assert.equal(verified.ok, false);
  assert.match(verified.error, /schema/);
  writeFileSync(manifestPath, originalManifest);

  // 5) 构建产物更新后：包本身仍一致，但报告与当前构建的差异（过期）
  const sourceBin = join(projectDir, "build", "demo_ota.bin");
  writeFileSync(sourceBin, Buffer.concat([originalBin, Buffer.from([1, 2, 3])]));
  verified = verifyOta({ projectDir });
  assert.equal(verified.ok, true, verified.error);
  assert.equal(verified.matchesCurrentBuild, false);
  assert.equal(verified.currentBuildAvailable, true);
  assert.ok(verified.differences.some((diff) => diff.field === "buildArtifact.sha256"));
  assert.ok(verified.differences.some((diff) => diff.field === "buildArtifact.bytes" && diff.current === String(originalBin.length + 3)));
  assert.ok(verified.warnings.some((warning) => warning.includes("不一致")));

  // 6) manifest 声称的 target 与包内镜像芯片不匹配
  const wrongTarget = JSON.parse(originalManifest);
  wrongTarget.target = "esp32s3";
  writeFileSync(manifestPath, JSON.stringify(wrongTarget));
  verified = verifyOta({ projectDir });
  assert.equal(verified.ok, false);
  assert.equal(verified.checks.chipMatchesTarget, false);
  assert.ok(verified.differences.some((diff) => diff.field === "target"));
});

test("OTA 拒绝非法 bin：非 0xE9、过短、芯片不匹配、bootloader bin、缺 target；正确 s3 芯片可通过", (t) => {
  // 非 0xE9
  let base = makeTemp(t, "ota-badmagic");
  let project = makeOtaProject(base, { image: makeEspImage({ magic: 0xaa }) }).projectDir;
  let result = packOta({ projectDir: project, version: "1.0.0" });
  assert.equal(result.ok, false);
  assert.match(result.error, /magic 0xE9|0xE9/);
  assert.equal(existsSync(join(project, "dist")), false);

  // 过短
  base = makeTemp(t, "ota-short");
  project = makeOtaProject(base, { image: Buffer.from([0xe9, 1, 2, 3]) }).projectDir;
  result = packOta({ projectDir: project, version: "1.0.0" });
  assert.equal(result.ok, false);
  assert.match(result.error, /不足 ESP 镜像头/);

  // target esp32 但镜像 chip_id 是 esp32s3
  base = makeTemp(t, "ota-chipmismatch");
  project = makeOtaProject(base, { chipId: 0x0009 }).projectDir;
  result = packOta({ projectDir: project, version: "1.0.0" });
  assert.equal(result.ok, false);
  assert.match(result.error, /芯片不匹配/);
  assert.equal(existsSync(join(project, "dist")), false);

  // esp32s3 target + chip_id 0x0009 通过
  base = makeTemp(t, "ota-s3");
  project = makeOtaProject(base, { target: "esp32s3", chipId: 0x0009 }).projectDir;
  result = packOta({ projectDir: project, version: "1.0.0" });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.manifest.image.chipId, "0x0009");
  assert.equal(result.manifest.image.chipName, "esp32s3");
  assert.equal(result.manifest.target, "esp32s3");

  // 显式指定 bootloader.bin 被拒绝（即使它也以 0xE9 开头）
  base = makeTemp(t, "ota-bootloader");
  project = makeOtaProject(base).projectDir;
  writeFileSync(join(project, "build", "bootloader.bin"), makeEspImage());
  result = packOta({ projectDir: project, version: "1.0.0", appBin: "build/bootloader.bin" });
  assert.equal(result.ok, false);
  assert.match(result.error, /bootloader/);
  // 显式 appBin 正确时可用，并提示与 flasher_args 不同（若不同）
  result = packOta({ projectDir: project, version: "1.0.1", appBin: "build/demo_ota.bin" });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.source, "explicit");

  // 缺 target（sdkconfig 无 CONFIG_IDF_TARGET）
  base = makeTemp(t, "ota-notarget");
  const nt = join(base, "notarget");
  mkdirSync(join(nt, "build"), { recursive: true });
  writeFileSync(join(nt, "CMakeLists.txt"), "include($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(notarget)\n");
  writeFileSync(join(nt, "build", "notarget.bin"), makeEspImage());
  result = packOta({ projectDir: nt, version: "1.0.0" });
  assert.equal(result.ok, false);
  assert.match(result.error, /target/);

  // 非 IDF 工程
  base = makeTemp(t, "ota-notidf");
  mkdirSync(join(base, "plain"), { recursive: true });
  writeFileSync(join(base, "plain", "CMakeLists.txt"), "project(plain)\n");
  result = packOta({ projectDir: join(base, "plain"), version: "1.0.0" });
  assert.equal(result.ok, false);
  assert.match(result.error, /不是 ESP-IDF 工程/);
});

test("OTA 输出目录安全：拒绝 .. 逃逸/工程根/build/系统根；显式工程外绝对目录被标记 outsideProject", (t) => {
  const base = makeTemp(t, "ota-outdir");
  const { projectDir } = makeOtaProject(base);
  const inside = resolveOtaOutDir(projectDir, "dist/ota");
  assert.equal(inside.ok, true);
  assert.equal(inside.outsideProject, false);
  assert.equal(inside.path, join(projectDir, "dist", "ota"));
  assert.equal(resolveOtaOutDir(projectDir).path, join(projectDir, "dist", "ota"));
  for (const bad of ["../escape", "dist/../../escape", ".", "", "build/out", "main/ota", "managed_components/x", ".git/x", "dist\\..\\..\\escape"]) {
    if (bad === "") continue; // 空串按默认 dist/ota
    const result = resolveOtaOutDir(projectDir, bad);
    assert.equal(result.ok, false, bad);
  }
  const external = join(base, "external-ota");
  const out = resolveOtaOutDir(projectDir, external);
  assert.equal(out.ok, true);
  assert.equal(out.outsideProject, true);
  assert.equal(resolveOtaOutDir(projectDir, resolve(projectDir, "..")).ok, false);
  if (process.platform === "win32") {
    assert.equal(resolveOtaOutDir(projectDir, "C:\\").ok, false);
    assert.equal(resolveOtaOutDir(projectDir, "C:\\Windows\\Temp\\evil-ota").ok, false);
  }
  // dryRun 到工程外目录不会创建目录；真正 pack 才创建并标记 outsideProject
  const preview = packOta({ projectDir, version: "2.0.0", outDir: external, dryRun: true });
  assert.equal(preview.ok, true, preview.error);
  assert.equal(preview.outputOutsideProject, true);
  assert.equal(existsSync(external), false);
  const packed = packOta({ projectDir, version: "2.0.0", outDir: external });
  assert.equal(packed.ok, true, packed.error);
  assert.equal(packed.outputOutsideProject, true);
  assert.ok(existsSync(join(external, "demo_ota-2.0.0.bin")));
  // 相对 outDir 逃逸在 pack 中同样被拒绝
  const escaped = packOta({ projectDir, version: "2.0.1", outDir: "../escape" });
  assert.equal(escaped.ok, false);
  assert.equal(existsSync(join(base, "escape")), false);
});

test("OTA 签名只读验证：参数与未签名判定纯函数；工具 pack/verify 用假 espsecure 如实标注 unsigned 且不调用签名/密钥命令", async (t) => {
  assert.deepEqual(buildEspsecureVerifyArgs("/x/app.bin"), ["verify_signature", "--version", "2", "/x/app.bin"]);
  assert.deepEqual(buildEspsecureVerifyArgs("/x/app.bin", "pub.pem"), ["verify_signature", "--version", "2", "--keyfile", "pub.pem", "/x/app.bin"]);
  assert.equal(classifySignatureOutput("No signature block found in image"), "unsigned");
  assert.equal(classifySignatureOutput("image is not signed"), "unsigned");
  assert.equal(classifySignatureOutput("Invalid signature"), "failed");
  assert.equal(findEspsecurePy("/definitely/missing/idf-root"), null);

  const base = makeTemp(t, "ota-sign-tool");
  const { projectDir } = makeOtaProject(base);
  const idf = makeFakeIdf(base);
  const sub = fakeSubprocess((spec) => {
    if (spec.argv.some((arg) => String(arg).toLowerCase().includes("powershell"))) {
      return { exitCode: 0, stdout: JSON.stringify({ IDF_PATH: idf.idfRoot, IDF_PYTHON_ENV_PATH: idf.envRoot, PATH: "" }) + "\n" };
    }
    if (spec.argv.some((arg) => String(arg).endsWith("espsecure.py"))) {
      return { exitCode: 1, stdout: "", stderr: "No signature block found in image" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  });
  const restoreHome = withEsp32Home(join(base, "home"));
  t.after(restoreHome);
  const { ctx } = makeCtx(projectDir, sub);
  const tool = toolByName(esp32ProjectToolDefinitions(ctx), "esp32_ota_package");
  // verify_signature --version 2 需要 PEM 公钥/私钥文件（只读）；本测试用假文件，不会生成密钥
  writeFileSync(join(projectDir, "pub.pem"), "-----BEGIN PUBLIC KEY-----\nTEST-FIXTURE-ONLY\n-----END PUBLIC KEY-----\n");

  // 未提供 keyFile：如实标注 unavailable（未验证），不调用 espsecure，也不判失败
  let out = await tool.execute({ action: "pack", version: "2.9.0", verifySignature: true, idfPath: idf.idfRoot }, EXEC());
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.signing.status, "unavailable");
  assert.equal(out.report.signing.verified, false);
  assert.match(out.report.signing.details, /keyFile/);
  assert.equal(sub.spawns.some((spec) => spec.argv.some((arg) => String(arg).endsWith("espsecure.py"))), false);
  // keyFile 不存在：同样如实 unavailable
  out = await tool.execute({ action: "pack", version: "2.9.1", verifySignature: true, keyFile: "missing.pem", idfPath: idf.idfRoot }, EXEC());
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.signing.status, "unavailable");
  assert.match(out.report.signing.details, /keyFile 不存在/);

  out = await tool.execute({ action: "pack", version: "3.0.0", verifySignature: true, keyFile: "pub.pem", idfPath: idf.idfRoot }, EXEC());
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.signing.status, "unsigned");
  assert.equal(out.report.signing.verified, false);
  assert.match(out.message, /未签名/);
  const manifest = JSON.parse(readFileSync(out.report.manifestPath, "utf8"));
  assert.equal(manifest.signing.status, "unsigned");
  assert.equal(manifest.signing.verified, false);

  const espCall = sub.spawns.find((spec) => spec.argv.some((arg) => String(arg).endsWith("espsecure.py")));
  assert.ok(espCall, "应调用 espsecure.py 做只读验证");
  assert.ok(espCall.argv.includes("verify_signature"));
  assert.ok(espCall.argv.includes("--version"));
  assert.ok(espCall.argv.includes("2"));
  assert.equal(espCall.argv.some((arg) => /sign_image|generate_signing|burn_key|efuse/i.test(String(arg))), false, "绝不能调用签名/密钥生成/eFuse 写入命令");

  // verify + verifySignature 重新只读验证
  out = await tool.execute({ action: "verify", manifest: "dist/ota/demo_ota-3.0.0.manifest.json", verifySignature: true, keyFile: "pub.pem", idfPath: idf.idfRoot }, EXEC());
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.signing.status, "unsigned");
  assert.equal(out.report.checks.sha256Matches, true);
  assert.equal(out.report.matchesCurrentBuild, true);

  // verify 不带 verifySignature（离线，不依赖 IDF）：沿用 manifest 记录并如实标注
  out = await tool.execute({ action: "verify", manifest: "dist/ota/demo_ota-3.0.0.manifest.json" }, EXEC());
  assert.equal(out.report.ok, true);
  assert.equal(out.report.signing.status, "unsigned");
  assert.equal(out.report.signing.verified, false);
});

/* ========================================================================== */
/* D. 官方 idf.py 工程操作                                                     */
/* ========================================================================== */

function makeFakeIdf(base) {
  const idfRoot = join(base, "idf");
  const envRoot = join(base, "idf-python-env");
  mkdirSync(join(idfRoot, "tools"), { recursive: true });
  writeFileSync(join(idfRoot, "tools", "idf.py"), "# fake idf.py fixture\n");
  writeFileSync(join(idfRoot, "export.ps1"), "# fake export.ps1 fixture\n");
  mkdirSync(join(idfRoot, "components", "esptool_py", "esptool"), { recursive: true });
  writeFileSync(join(idfRoot, "components", "esptool_py", "esptool", "espsecure.py"), "# fake espsecure.py fixture\n");
  mkdirSync(join(envRoot, "Scripts"), { recursive: true });
  const python = join(envRoot, "Scripts", "python.exe");
  writeFileSync(python, "");
  return { idfRoot, envRoot, python, idfPy: join(idfRoot, "tools", "idf.py") };
}

test("esp32_project_ops：命令构造、预览不启动进程、fullclean 危险确认、clean/size/fullclean 真实 argv 与输出透传", async (t) => {
  const clean = buildEsp32ProjectOpsPlan("clean");
  assert.deepEqual([...clean.idfArgs], ["clean"]);
  assert.equal(clean.display, "idf.py clean");
  assert.equal(clean.destructive, false);
  const full = buildEsp32ProjectOpsPlan("fullclean");
  assert.deepEqual([...full.idfArgs], ["fullclean"]);
  assert.equal(full.display, "idf.py fullclean");
  assert.equal(full.destructive, true);
  assert.equal(full.requiresConfirm, true);
  assert.equal(full.confirmToken, "FULLCLEAN");
  assert.deepEqual([...buildEsp32ProjectOpsPlan("size").idfArgs], ["size"]);
  assert.deepEqual([...buildEsp32ProjectOpsPlan("reconfigure").idfArgs], ["reconfigure"]);
  assert.throws(() => buildEsp32ProjectOpsPlan("nope"));

  const base = makeTemp(t, "project-ops");
  const project = join(base, "proj");
  mkdirSync(join(project, "build"), { recursive: true });
  writeFileSync(join(project, "CMakeLists.txt"), 'include($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(ops_demo)\n');

  // 预览与危险操作拒绝：完全不启动进程
  const noSpawn = throwingSubprocess();
  const toolA = toolByName(esp32ProjectToolDefinitions(makeCtx(project, noSpawn).ctx), "esp32_project_ops");
  let out = await toolA.execute({ action: "fullclean" }, EXEC());
  assert.equal(out.report.ok, true);
  assert.equal(out.report.dryRun, true);
  assert.equal(out.report.applied, false);
  assert.deepEqual(out.report.argv, ["idf.py", "fullclean"]);
  assert.equal(out.report.destructive, true);
  assert.equal(out.report.requiresConfirm, true);
  assert.equal(out.report.confirmToken, "FULLCLEAN");
  assert.equal(noSpawn.spawns.length, 0);
  out = await toolA.execute({ action: "fullclean", apply: true }, EXEC());
  assert.equal(out.report.ok, false);
  assert.equal(out.report.applied, false);
  assert.match(out.message, /FULLCLEAN/);
  assert.equal(noSpawn.spawns.length, 0, "缺确认时不得启动进程");
  out = await toolA.execute({ action: "fullclean", apply: true, confirm: "fullclean" }, EXEC());
  assert.equal(out.report.ok, false, "确认 token 必须精确匹配 FULLCLEAN");
  assert.equal(noSpawn.spawns.length, 0);
  out = await toolA.execute({ action: "size" }, EXEC());
  assert.equal(out.report.ok, true);
  assert.equal(out.report.dryRun, true);
  assert.equal(noSpawn.spawns.length, 0);

  // 真实命令路径（假 IDF 环境 + 假 subprocess）：只记录 argv / cwd / env，不起真实进程
  const idf = makeFakeIdf(base);
  const sub = fakeSubprocess((spec) => {
    if (spec.argv.some((arg) => String(arg).toLowerCase().includes("powershell"))) {
      return { exitCode: 0, stdout: JSON.stringify({ IDF_PATH: idf.idfRoot, IDF_PYTHON_ENV_PATH: idf.envRoot, PATH: "" }) + "\n" };
    }
    const args = spec.argv.slice(2);
    if (args[0] === "size") {
      return { exitCode: 0, stdout: "Total sizes:\n   DRAM .data size: 1234 bytes\nUsed static DRAM: 12345 bytes\n", stderr: "" };
    }
    if (args[0] === "fullclean") {
      rmSync(join(project, "build"), { recursive: true, force: true });
      return { exitCode: 0, stdout: "Done\n", stderr: "" };
    }
    return { exitCode: 0, stdout: "Done\n", stderr: "" };
  });
  const tool = toolByName(esp32ProjectToolDefinitions(makeCtx(project, sub).ctx), "esp32_project_ops");
  const pythonCalls = () => sub.spawns.filter((spec) => String(spec.argv[1] ?? "").endsWith("idf.py"));

  out = await tool.execute({ action: "clean", apply: true, idfPath: idf.idfRoot }, EXEC());
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.applied, true);
  assert.equal(out.report.exitCode, 0);
  assert.equal(out.report.idfArgs[0], "clean");
  assert.equal(pythonCalls().length, 1);
  assert.deepEqual(pythonCalls()[0].argv, [idf.python, idf.idfPy, "clean"]);
  assert.equal(pythonCalls()[0].cwd, resolve(project));
  assert.equal(pythonCalls()[0].env.IDF_PATH, idf.idfRoot, "必须复用 resolved env 子进程");

  out = await tool.execute({ action: "size", apply: true, idfPath: idf.idfRoot }, EXEC());
  assert.equal(out.report.ok, true, out.message);
  assert.equal(pythonCalls().length, 2);
  assert.deepEqual(pythonCalls()[1].argv, [idf.python, idf.idfPy, "size"]);
  assert.match(out.report.logTail.join("\n"), /Used static DRAM/);

  out = await tool.execute({ action: "reconfigure", apply: true, idfPath: idf.idfRoot }, EXEC());
  assert.equal(out.report.ok, true, out.message);
  assert.deepEqual(pythonCalls()[2].argv, [idf.python, idf.idfPy, "reconfigure"]);

  // fullclean 带精确确认：执行并观察到 build 目录被删除
  out = await tool.execute({ action: "fullclean", apply: true, confirm: "FULLCLEAN", idfPath: idf.idfRoot }, EXEC());
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.buildDirPresentBefore, true);
  assert.equal(out.report.buildDirPresentAfter, false);
  assert.equal(existsSync(join(project, "build")), false);
  assert.deepEqual(pythonCalls()[3].argv, [idf.python, idf.idfPy, "fullclean"]);

  // build 已删：size 提前失败，不再启动进程
  const before = sub.spawns.length;
  out = await tool.execute({ action: "size", apply: true, idfPath: idf.idfRoot }, EXEC());
  assert.equal(out.report.ok, false);
  assert.match(out.message, /build/);
  assert.equal(sub.spawns.length, before);

  // 失败退出码透传
  const failSub = fakeSubprocess((spec) => {
    if (spec.argv.some((arg) => String(arg).toLowerCase().includes("powershell"))) {
      return { exitCode: 0, stdout: JSON.stringify({ IDF_PATH: idf.idfRoot, IDF_PYTHON_ENV_PATH: idf.envRoot, PATH: "" }) + "\n" };
    }
    return { exitCode: 2, stdout: "", stderr: "CMake Error: something broke\n" };
  });
  const failTool = toolByName(esp32ProjectToolDefinitions(makeCtx(project, failSub).ctx), "esp32_project_ops");
  out = await failTool.execute({ action: "clean", apply: true, idfPath: idf.idfRoot }, EXEC());
  assert.equal(out.report.ok, false);
  assert.equal(out.report.exitCode, 2);
  assert.match(out.report.logTail.join("\n"), /CMake Error/);

  // 非 IDF 工程：预览也报错
  const plain = join(base, "plain");
  mkdirSync(plain, { recursive: true });
  writeFileSync(join(plain, "CMakeLists.txt"), "project(plain)\n");
  const plainTool = toolByName(esp32ProjectToolDefinitions(makeCtx(plain, throwingSubprocess()).ctx), "esp32_project_ops");
  out = await plainTool.execute({ action: "clean" }, EXEC());
  assert.equal(out.report.ok, false);
  assert.match(out.message, /不是 ESP-IDF 工程|未识别为 ESP-IDF 工程/);
});

/* ========================================================================== */
/* E. 工具入口：esp32_config / esp32_partition / esp32_ota_package / schema     */
/* ========================================================================== */

test("esp32_config 工具：get/set 预览与 apply/restore/list/diff/validate(offline) 全链路，file 目标与非法输入可读报错", async (t) => {
  const base = makeTemp(t, "tool-config");
  const project = join(base, "proj");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "CMakeLists.txt"), 'include($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(cfg_demo)\n');
  writeFileSync(join(project, "sdkconfig"), SDK_TEXT);
  const restoreHome = withEsp32Home(join(base, "esp32-home"));
  t.after(restoreHome);
  const { ctx } = makeCtx(project);
  const tool = toolByName(esp32ProjectToolDefinitions(ctx), "esp32_config");
  const exec = EXEC();

  let out = await tool.execute({ action: "get", key: "CONFIG_IDF_TARGET" }, exec);
  assert.equal(out.report.ok, true);
  assert.equal(out.report.entries.length, 1);
  assert.equal(out.report.entries[0].value, "esp32");
  assert.equal(out.report.sha256, sha256Hex(SDK_TEXT));
  assert.match(out.message, /CONFIG_IDF_TARGET/);
  out = await tool.execute({ action: "get", prefix: "CONFIG_ESPTOOLPY_" }, exec);
  assert.equal(out.report.count, 1);
  out = await tool.execute({ action: "get", key: "BAD_KEY" }, exec);
  assert.equal(out.report.ok, false);
  out = await tool.execute({ action: "get", file: "other.cfg" }, exec);
  assert.equal(out.report.ok, false);
  assert.match(out.message, /sdkconfig/);

  // set 默认只预览
  out = await tool.execute({ action: "set", key: "CONFIG_ESP_TASK_WDT_TIMEOUT_S", value: "30", valueKind: "int" }, exec);
  assert.equal(out.report.ok, true);
  assert.equal(out.report.applied, false);
  assert.equal(out.report.dryRun, true);
  assert.equal(out.report.afterHash, sha256Hex(planConfigTransaction(SDK_TEXT, "sdkconfig", [{ key: "CONFIG_ESP_TASK_WDT_TIMEOUT_S", value: "30", kind: "int" }]).afterText));
  assert.equal(readFileSync(join(project, "sdkconfig"), "utf8"), SDK_TEXT);

  // apply 缺 expectedHash → 拒绝
  out = await tool.execute({ action: "set", entries: [{ key: "CONFIG_ESP_TASK_WDT_TIMEOUT_S", value: "30", valueKind: "int" }], apply: true }, exec);
  assert.equal(out.report.ok, false);
  assert.equal(out.report.applied, false);
  assert.equal(readFileSync(join(project, "sdkconfig"), "utf8"), SDK_TEXT);

  // apply 带正确哈希
  out = await tool.execute({ action: "set", entries: [{ key: "CONFIG_ESP_TASK_WDT_TIMEOUT_S", value: "30", valueKind: "int" }, { key: "CONFIG_NEW_FLAG", value: true }], apply: true, expectedHash: sha256Hex(SDK_TEXT) }, exec);
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.applied, true);
  assert.ok(out.report.backupId);
  const updated = readFileSync(join(project, "sdkconfig"), "utf8");
  assert.match(updated, /^CONFIG_ESP_TASK_WDT_TIMEOUT_S=30$/mu);
  assert.match(updated, /^CONFIG_NEW_FLAG=y$/mu);
  assert.match(out.message, /已写入/);

  // restore（要求 apply + expectedHash）
  out = await tool.execute({ action: "restore", backupId: out.report.backupId, apply: true, expectedHash: sha256Hex(updated) }, exec);
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.applied, true);
  assert.equal(readFileSync(join(project, "sdkconfig"), "utf8"), SDK_TEXT);

  // list
  out = await tool.execute({ action: "list" }, exec);
  assert.equal(out.report.ok, true);
  assert.ok(out.report.count >= 2);

  // diff 跨文件
  writeFileSync(join(project, "sdkconfig.defaults"), "CONFIG_ESP_TASK_WDT_TIMEOUT_S=10\n");
  out = await tool.execute({ action: "diff" }, exec);
  assert.equal(out.report.ok, true);
  assert.equal(out.report.mode, "files");
  assert.ok(out.report.changes.some((change) => change.key === "CONFIG_ESP_TASK_WDT_TIMEOUT_S" && change.after === "CONFIG_ESP_TASK_WDT_TIMEOUT_S=10"));

  // diff 候选变更（未写盘）
  out = await tool.execute({ action: "diff", entries: [{ key: "CONFIG_X", value: "hello world" }] }, exec);
  assert.equal(out.report.ok, true);
  assert.equal(out.report.mode, "candidate");
  assert.ok(out.report.changes.some((change) => change.key === "CONFIG_X" && change.after === 'CONFIG_X="hello world"'));

  // validate：offline 不依赖真 IDF
  out = await tool.execute({ action: "validate", offline: true }, exec);
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.reconfigure.skipped, true);

  // validate 非 offline 但无 IDF 环境：可读失败并保留离线检查结果（用无 IDF 的机器环境不可控，因此只断言结构）
  out = await tool.execute({ action: "set", key: "CONFIG_X", value: "bad\nvalue", valueKind: "raw" }, exec);
  assert.equal(out.report.ok, false);
  out = await tool.execute({ action: "set", key: "CONFIG_X", value: "hello\nworld", valueKind: "string" }, exec);
  assert.equal(out.report.ok, true);
  out = await tool.execute({ action: "unset", keys: ["CONFIG_NEW_FLAG"] }, exec);
  assert.equal(out.report.ok, true);

  // 未知 action
  out = await tool.execute({ action: "explode" }, exec);
  assert.equal(out.report.ok, false);
});

test("esp32_partition 工具：plan/write 预览与 apply/list/validate、Flash 未知提示与 schema 字节限制", async (t) => {
  const base = makeTemp(t, "tool-partition");
  const project = join(base, "proj");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "CMakeLists.txt"), 'include($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(part_demo)\n');
  writeFileSync(join(project, "sdkconfig"), 'CONFIG_IDF_TARGET="esp32"\nCONFIG_ESPTOOLPY_FLASHSIZE_4MB=y\n');
  const restoreHome = withEsp32Home(join(base, "home"));
  t.after(restoreHome);
  const tool = toolByName(esp32ProjectToolDefinitions(makeCtx(project).ctx), "esp32_partition");
  const exec = EXEC();

  let out = await tool.execute({ action: "plan", partitions: validLayout() }, exec);
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.flashBytes, 0x400000);
  assert.equal(out.report.flashSource, "project");
  assert.equal(out.report.partitions.length, 9);
  assert.match(out.report.csv, /# Name, Type, SubType, Offset, Size, Flags/);
  assert.match(out.message, /分区规划通过/);

  // 未知 Flash：不判通过
  const noFlashProj = join(base, "noflash");
  mkdirSync(noFlashProj, { recursive: true });
  writeFileSync(join(noFlashProj, "CMakeLists.txt"), 'include($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(noflash)\n');
  const noFlashTool = toolByName(esp32ProjectToolDefinitions(makeCtx(noFlashProj).ctx), "esp32_partition");
  out = await noFlashTool.execute({ action: "plan", partitions: validLayout() }, exec);
  assert.equal(out.report.ok, false);
  assert.equal(out.report.flashBytes, null);
  assert.ok(out.report.issues.some((issue) => issue.code === "flash_unknown"));
  assert.match(out.message, /Flash 容量未知/);
  const csvForNoFlash = out.report.csv;

  // list 在 CSV 尚不存在时可读失败
  out = await tool.execute({ action: "list" }, exec);
  assert.equal(out.report.ok, false);
  assert.equal(out.report.exists, false);

  // write 预览 → 默认不写盘
  out = await tool.execute({ action: "write", partitions: validLayout() }, exec);
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.dryRun, true);
  assert.equal(out.report.applied, false);
  assert.equal(existsSync(join(project, "partitions.csv")), false);

  // write apply（新文件无需 expectedHash）
  out = await tool.execute({ action: "write", partitions: validLayout(), apply: true }, exec);
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.applied, true);
  assert.equal(out.report.backupId, null);
  assert.ok(existsSync(join(project, "partitions.csv")));
  const firstHash = out.report.afterHash;

  // list 读取成功
  out = await tool.execute({ action: "list" }, exec);
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.exists, true);
  assert.equal(out.report.partitions.length, 9);
  assert.equal(out.report.sha256, firstHash);

  // write 修改必须带 expectedHash
  const changed = JSON.parse(JSON.stringify(validLayout()));
  changed[6].size = "256K";
  out = await tool.execute({ action: "write", partitions: changed, apply: true }, exec);
  assert.equal(out.report.ok, false);
  assert.match(out.report.errors[0], /expectedHash/);
  out = await tool.execute({ action: "write", partitions: changed, apply: true, expectedHash: firstHash }, exec);
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.applied, true);
  assert.ok(out.report.backupId);

  // 重叠 → 报告 issues / 可读失败
  out = await tool.execute({
    action: "plan",
    partitions: [
      { name: "factory", type: "app", subtype: "factory", offset: "0x10000", size: "1M" },
      { name: "storage", type: "data", subtype: "spiffs", offset: "0x100000", size: "128K" },
    ],
  }, exec);
  assert.equal(out.report.ok, false);
  assert.ok(out.report.issues.some((issue) => issue.code === "overlap"));
  assert.match(out.message, /重叠/);

  // Flash 未知工程的已有 CSV：list 不判通过并明确提示
  writeFileSync(join(noFlashProj, "partitions.csv"), csvForNoFlash);
  out = await noFlashTool.execute({ action: "list" }, exec);
  assert.equal(out.report.ok, false);
  assert.equal(out.report.exists, true);
  assert.equal(out.report.flashBytes, null);
  assert.match(out.message, /Flash 容量未知/);
  // 显式传 flashSize 后可通过
  out = await noFlashTool.execute({ action: "validate", flashSize: "4MB" }, exec);
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.flashSource, "argument");
});

test("esp32_ota_package 工具：pack/verify 报告、dryRun 不写盘、缺 version/manifest 可读失败", async (t) => {
  const base = makeTemp(t, "tool-ota");
  const { projectDir } = makeOtaProject(base);
  const restoreHome = withEsp32Home(join(base, "home"));
  t.after(restoreHome);
  const tool = toolByName(esp32ProjectToolDefinitions(makeCtx(projectDir).ctx), "esp32_ota_package");
  const exec = EXEC();

  let out = await tool.execute({ action: "pack", version: "1.0.0", description: "tool test" }, exec);
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.applied, true);
  assert.equal(out.report.dryRun, false);
  assert.equal(out.report.signing.status, "unverified");
  assert.equal(out.report.signing.verified, false);
  assert.match(out.message, /OTA 发布包已生成/);
  assert.match(out.message, /未验证签名/);
  assert.match(out.message, /SHA-256/);
  assert.ok(existsSync(join(projectDir, "dist", "ota", "demo_ota-1.0.0.bin")));

  out = await tool.execute({ action: "verify", manifest: "dist/ota/demo_ota-1.0.0.manifest.json" }, exec);
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.checks.sha256Matches, true);
  assert.equal(out.report.matchesCurrentBuild, true);
  assert.equal(out.report.signing.status, "unverified");
  assert.match(out.message, /OTA 发布包校验通过/);

  // dryRun 不写盘
  out = await tool.execute({ action: "pack", version: "1.1.0", dryRun: true }, exec);
  assert.equal(out.report.ok, true, out.message);
  assert.equal(out.report.dryRun, true);
  assert.equal(out.report.applied, false);
  assert.equal(existsSync(join(projectDir, "dist", "ota", "demo_ota-1.1.0.bin")), false);
  assert.match(out.message, /打包预览/);

  // 缺 version
  out = await tool.execute({ action: "pack" }, exec);
  assert.equal(out.report.ok, false);
  assert.match(out.message, /version/);

  // 重复 pack 默认拒绝覆盖
  out = await tool.execute({ action: "pack", version: "1.0.0" }, exec);
  assert.equal(out.report.ok, false);
  assert.match(out.report.error, /已存在/);

  // verify 找不到 manifest
  out = await tool.execute({ action: "verify", manifest: "dist/ota/missing.manifest.json" }, exec);
  assert.equal(out.report.ok, false);
  assert.match(out.message, /未通过|不存在/);

  // 未知 action
  out = await tool.execute({ action: "sign" }, exec);
  assert.equal(out.report.ok, false);
});

test("esp32ProjectToolDefinitions：4 个工具名唯一、schema 闭合且只用宿主允许关键字、可注册、输出渲染一致", () => {
  const { ctx, tools } = makeCtx("D:\\__dsh_none__");
  const defs = esp32ProjectToolDefinitions(ctx);
  assert.deepEqual(defs.map((tool) => tool.name), ["esp32_config", "esp32_project_ops", "esp32_partition", "esp32_ota_package"]);
  assert.equal(new Set(defs.map((tool) => tool.name)).size, 4);
  assert.deepEqual(esp32ProjectToolDefinitions(ctx).map((tool) => tool.name), defs.map((tool) => tool.name));

  const allowed = new Set(["type", "oneOf", "properties", "required", "additionalProperties", "items", "enum", "const", "description", "title", "default", "examples"]);
  const walkSchema = (schema, path) => {
    assert.ok(schema !== null && typeof schema === "object", path + " 应为 schema 对象");
    for (const key of Object.keys(schema)) assert.ok(allowed.has(key), path + " 使用了宿主不允许的关键字 " + key);
    if (schema.properties !== undefined) {
      for (const [key, value] of Object.entries(schema.properties)) walkSchema(value, path + ".properties." + key);
    }
    if (schema.items !== undefined) walkSchema(schema.items, path + ".items");
    if (Array.isArray(schema.oneOf)) schema.oneOf.forEach((branch, index) => walkSchema(branch, path + ".oneOf[" + String(index) + "]"));
    if (schema.type === "object") assert.equal(typeof schema.additionalProperties, "boolean", path + " 缺少 additionalProperties:boolean");
  };
  for (const def of defs) {
    assert.equal(def.name.startsWith("esp32_"), true);
    assert.equal(typeof def.description, "string");
    assert.ok(def.description.length > 20);
    assert.equal(def.parameters.type, "object");
    assert.equal(def.parameters.additionalProperties, false);
    assert.deepEqual(def.parameters.required, ["action"]);
    walkSchema(def.parameters, def.name + ".parameters");
    walkSchema(def.output.schema, def.name + ".output");
    assert.equal(typeof def.execute, "function");
    assert.equal(typeof def.output.render, "function");
    assert.deepEqual(def.output.render({}, { message: "hello", report: {} }), [{ type: "text", text: "hello" }]);
    assert.equal(typeof def.timeoutMs, "number");
  }
  registerEsp32ProjectTools(ctx);
  assert.deepEqual([...tools.keys()], defs.map((tool) => tool.name));
});
