import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LEGACY_STATE_DIR, STATE_DIR, preferStatePath, stateDir, statePath } from "../lib/state-dirs.js";
import { readToolchainConfig, toolchainConfigPath } from "../lib/data/toolchain-config.js";
import { serialConfigPath } from "../lib/data/serial-config.js";
import { ensureProjectMarker, readProjectMarker, readWorkspaceIndex, registerWorkspaceProject } from "../lib/engine/project-conf.js";
import { PROJECT_FLOW_VERSION, projectFlowPath, readProjectFlow } from "../lib/engine/flow-store.js";
import { detectStm32Project } from "../lib/providers/stm32.js";

function temp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("状态路径优先新目录；只有旧文件时继续用旧路径；两边都没有时写新路径（S491）", () => {
  const root = temp("dsh-state-dirs-");
  assert.equal(statePath(root, "flow.json"), join(root, STATE_DIR, "flow.json"));
  assert.equal(stateDir(root), join(root, STATE_DIR));

  mkdirSync(join(root, LEGACY_STATE_DIR));
  writeFileSync(join(root, LEGACY_STATE_DIR, "flow.json"), "{}\n", "utf8");
  assert.equal(statePath(root, "flow.json"), join(root, LEGACY_STATE_DIR, "flow.json"), "旧目录下的文件继续可读");
  assert.equal(statePath(root, "other.json"), join(root, STATE_DIR, "other.json"), "旧目录里没有的新文件仍写新目录");

  mkdirSync(join(root, STATE_DIR), { recursive: true });
  writeFileSync(join(root, STATE_DIR, "flow.json"), "{}\n", "utf8");
  assert.equal(statePath(root, "flow.json"), join(root, STATE_DIR, "flow.json"), "新目录存在时优先新目录");
  assert.equal(preferStatePath("new", "old"), "new");
});

test("工具链与串口配置：新目录用于全新安装，旧 ~/.dsh-stm32 配置仍能读（S491）", () => {
  const fresh = temp("dsh-config-fresh-");
  const freshEnv = { USERPROFILE: fresh, DSH_STM32_NO_CONFIG: "1" };
  assert.equal(toolchainConfigPath(freshEnv).endsWith("/.dsh-firmware/config.json"), true);
  assert.equal(serialConfigPath(freshEnv).endsWith("/.dsh-firmware/serial.json"), true);

  const legacyHome = temp("dsh-config-legacy-");
  const legacyDir = join(legacyHome, LEGACY_STATE_DIR);
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(
    join(legacyDir, "config.json"),
    JSON.stringify({ version: 1, msys64: "E:/msys64", binDirs: [], packages: [], cubeMxRoot: "", updatedAt: "" }),
    "utf8",
  );
  writeFileSync(join(legacyDir, "serial.json"), JSON.stringify({ version: 1, ports: [], updatedAt: "" }), "utf8");
  const legacyEnv = { USERPROFILE: legacyHome };
  assert.equal(toolchainConfigPath(legacyEnv), legacyHome.replace(/\\/gu, "/") + "/.dsh-stm32/config.json");
  assert.equal(serialConfigPath(legacyEnv), legacyHome.replace(/\\/gu, "/") + "/.dsh-stm32/serial.json");
  const read = readToolchainConfig(legacyEnv);
  assert.equal(read.exists, true);
  assert.equal(read.config?.msys64, "E:/msys64");
});

test("工程清单与工作区索引：旧 .dsh-stm32 可读，新工程写新目录，登记后索引落新路径（S491）", () => {
  const legacyProject = temp("dsh-marker-legacy-");
  const legacyMarkerDir = join(legacyProject, LEGACY_STATE_DIR);
  mkdirSync(legacyMarkerDir, { recursive: true });
  const marker = { schema: 1, kind: "dsh-stm32.project", name: "legacy", createdAt: "2026-12-21T00:00:00.000Z" };
  writeFileSync(join(legacyMarkerDir, "project.json"), JSON.stringify(marker), "utf8");
  assert.equal(readProjectMarker(legacyProject)?.name, "legacy");
  assert.equal(existsSync(join(legacyProject, STATE_DIR, "project.json")), false, "读旧清单不产生副本");

  const freshProject = temp("dsh-marker-fresh-");
  assert.equal(ensureProjectMarker(freshProject, "fresh"), true);
  assert.equal(existsSync(join(freshProject, STATE_DIR, "project.json")), true, "新工程清单写在新目录");
  assert.equal(existsSync(join(freshProject, LEGACY_STATE_DIR, "project.json")), false);

  const workspace = temp("dsh-workspace-legacy-");
  mkdirSync(join(workspace, "alpha"), { recursive: true });
  mkdirSync(join(workspace, LEGACY_STATE_DIR), { recursive: true });
  writeFileSync(join(workspace, LEGACY_STATE_DIR, "workspace.conf"), "version=1\nproject=alpha\n", "utf8");
  const before = readWorkspaceIndex(workspace);
  assert.equal(before.exists, true);
  assert.equal(before.projects.length, 1);
  assert.equal(before.confPath, join(workspace, LEGACY_STATE_DIR, "workspace.conf"));
  const beta = join(workspace, "beta");
  mkdirSync(beta);
  assert.equal(registerWorkspaceProject(workspace, beta), true);
  const newConf = join(workspace, STATE_DIR, "workspace.conf");
  assert.equal(existsSync(newConf), true, "从旧索引续写时写新路径");
  assert.match(readFileSync(newConf, "utf8"), /project=alpha/u, "旧索引里的工程被带入新索引");
  assert.match(readFileSync(newConf, "utf8"), /project=beta/u);
  assert.equal(existsSync(join(workspace, LEGACY_STATE_DIR, "workspace.conf")), true, "旧索引保留用于兼容");
  const after = readWorkspaceIndex(workspace);
  assert.equal(after.confPath, newConf);
  assert.equal(after.projects.length, 2);
});

test("流程文档仍从旧目录读取；provider 证据报告实际命中的旧清单路径（S491）", async () => {
  const dir = temp("dsh-flow-legacy-");
  mkdirSync(join(dir, LEGACY_STATE_DIR), { recursive: true });
  writeFileSync(
    join(dir, LEGACY_STATE_DIR, "flow.json"),
    JSON.stringify({ version: PROJECT_FLOW_VERSION, savedAt: "2026-12-21T00:00:00.000Z", flow: { nodes: [], edges: [] } }),
    "utf8",
  );
  assert.equal(projectFlowPath(dir), join(dir, LEGACY_STATE_DIR, "flow.json"));
  const read = readProjectFlow(dir);
  assert.equal(read.exists, true);
  assert.equal(read.document?.flow.nodes.length, 0);
  assert.equal(read.path, join(dir, LEGACY_STATE_DIR, "flow.json"));

  const project = temp("dsh-provider-legacy-");
  mkdirSync(join(project, LEGACY_STATE_DIR), { recursive: true });
  writeFileSync(join(project, LEGACY_STATE_DIR, "project.json"), JSON.stringify({ schema: 1, kind: "dsh-stm32.project", name: "p", createdAt: "2026-12-21T00:00:00.000Z" }), "utf8");
  const match = await detectStm32Project(project);
  assert.equal(match?.providerId, "stm32");
  assert.equal(match?.evidence.includes(".dsh-stm32/project.json"), true, "识别证据显示旧的兼容路径");
});
