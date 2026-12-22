// 创建 STM32 工程时按最终 mcu 预取对应 Keil DFP/SVD。全离线，不碰真实探针。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { formatProjectReport, outputSchema, prefetchProjectDfp } from "../lib/tools/project-create.js";
import { makeF1DfpFixture } from "./svd-dfp-fixture.mjs";

function report(overrides = {}) {
  return {
    ok: true,
    route: "register",
    targetDir: path.join(os.tmpdir(), "unused-dfp-create"),
    projectName: "demo",
    message: "骨架已建好",
    templateFiles: 10,
    driverFiles: 3,
    durationMs: 20,
    warnings: [],
    mcu: "STM32F103C8T6",
    family: "F1",
    ...overrides,
  };
}

test("建工程预取 DFP：已有该型号缓存时报告命中，不联网", async () => {
  const fixture = makeF1DfpFixture();
  try {
    const value = report();
    let calls = 0;
    await prefetchProjectDfp(value, {
      env: { ...process.env, DSH_STM32_DFP: fixture.root, DSH_STM32_ASSETS: "", DSH_STM32_OFFLINE: "" },
      fetchImpl: async () => {
        calls += 1;
        throw new Error("缓存命中时不应联网");
      },
    });
    assert.equal(calls, 0);
    assert.equal(value.dfp, "已缓存 Keil.STM32F1xx_DFP@2.4.1-test");
    assert.deepEqual(value.warnings, []);
    assert.ok(formatProjectReport(value).some((line) => line.startsWith("DFP：已缓存 Keil.STM32F1xx_DFP@2.4.1-test")));
    assert.equal(outputSchema.properties.report.properties.dfp.type, "string");
  } finally {
    fixture.cleanup();
  }
});

test("建工程预取 DFP：离线缺缓存不回滚已建工程，给警告并留待首次使用再试", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dfp-create-offline-"));
  try {
    const value = report();
    let calls = 0;
    await prefetchProjectDfp(value, {
      env: { ...process.env, DSH_STM32_DFP: path.join(root, "dfp"), DSH_STM32_CACHE: path.join(root, "cache"), DSH_STM32_ASSETS: "", DSH_STM32_OFFLINE: "1" },
      fetchImpl: async () => {
        calls += 1;
        throw new Error("离线不应联网");
      },
    });
    assert.equal(calls, 0);
    assert.equal(value.ok, true);
    assert.equal(value.dfp, "未就绪");
    assert.ok(value.warnings.some((line) => /DFP\/SVD 预取未完成/u.test(line) && /DSH_STM32_OFFLINE=1/u.test(line)));
    assert.ok(formatProjectReport(value).some((line) => line === "DFP：未就绪"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("建工程失败不触发 DFP 预取", async () => {
  const value = report({ ok: false, message: "目标目录非空" });
  let calls = 0;
  await prefetchProjectDfp(value, {
    env: { ...process.env, DSH_STM32_DFP: path.join(os.tmpdir(), "never-read"), DSH_STM32_OFFLINE: "" },
    fetchImpl: async () => {
      calls += 1;
      throw new Error("失败工程不应下载");
    },
  });
  assert.equal(calls, 0);
  assert.equal(value.dfp, undefined);
  assert.deepEqual(value.warnings, []);
});

test("stm32_project_create：HAL 与寄存器两条成功分支都调用建工程预取", () => {
  const source = fs.readFileSync(new URL("../src/tools/project-create.ts", import.meta.url), "utf8");
  assert.equal([...source.matchAll(/await prefetchProjectDfp\(/gu)].length, 2);
  assert.match(source, /await prefetchProjectDfp\(normalized, \{ signal: exec\.signal \}\);/u);
  assert.match(source, /await prefetchProjectDfp\(halReport, \{ signal: exec\.signal \}\);/u);
});
