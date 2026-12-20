// 多 provider 公共 firmware_*：自动分派、显式选择、schema 合并、拒绝歧义、引用计数卸载。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import {
  ESP32_PUBLIC_TOOL_NAMES,
  FIRMWARE_PROVIDER_API_VERSION,
  FirmwareProviderRegistry,
  PUBLIC_ROUTER_SELECTOR,
  STM32_PUBLIC_TOOL_NAMES,
  createBuiltinProviderRegistry,
  validateCandidateArguments,
} from "../lib/providers/index.js";
import { instrumentContext } from "../lib/engine/tool-events.js";

const signal = new AbortController().signal;

function captureHost(options = {}) {
  const tools = new Map();
  const removed = [];
  const ctx = {
    tools: {
      register(definition) {
        if (options.refuse?.includes(definition.name)) throw new Error("host refused " + definition.name);
        if (tools.has(definition.name)) throw new Error("duplicate " + definition.name);
        tools.set(definition.name, definition);
        return () => {
          if (tools.get(definition.name) === definition) tools.delete(definition.name);
          removed.push(definition.name);
        };
      },
    },
    subprocess: {},
    get(name) {
      if (name === "workingDirectory" && options.cwd !== undefined) return { ensure: async () => options.cwd };
      return undefined;
    },
  };
  return { ctx, tools, removed };
}

const outputSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    message: { type: "string" },
    who: { type: "string" },
    echo: { type: "object", additionalProperties: true },
  },
  required: ["message", "who", "echo"],
};

function makeProviders(options = {}) {
  const calls = { alpha: [], beta: [] };
  const detect = (id, dir) => {
    const name = basename(dir);
    if (id === "alpha" && (name === "alpha" || name === "mixed")) return { providerId: id, confidence: 0.9, evidence: [] };
    if (id === "beta" && (name === "beta" || name === "mixed")) {
      return { providerId: id, confidence: name === "mixed" ? (options.betaMixedConfidence ?? 0.9) : (options.betaConfidence ?? 0.9), evidence: [] };
    }
    return null;
  };
  const alpha = {
    apiVersion: FIRMWARE_PROVIDER_API_VERSION,
    id: "alpha",
    displayName: "Alpha MCU",
    vendor: "Alpha",
    description: "dummy alpha",
    capabilities: ["build"],
    publicToolNames: { alpha_run: "firmware_run" },
    legacyPublicAliases: true,
    async detectProject(dir) {
      if (options.alphaDetectThrows) throw new Error("alpha detector exploded");
      return detect("alpha", dir);
    },
    register(ctx) {
      ctx.tools.register({
        name: "alpha_run",
        description: "alpha raw",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            projectDir: { type: "string", description: "alpha project dir" },
            level: { type: "number", description: "alpha numeric level" },
          },
          required: [],
        },
        output: { schema: outputSchema, render: (_args, value) => [{ type: "text", text: "ALPHA:" + value.message }] },
        isConcurrencySafe: () => true,
        timeoutMs: 1000,
        async execute(args) {
          calls.alpha.push({ ...(args ?? {}) });
          return { message: "ok", who: "alpha", echo: { ...(args ?? {}) } };
        },
      });
    },
  };
  const beta = {
    apiVersion: FIRMWARE_PROVIDER_API_VERSION,
    id: "beta",
    displayName: "Beta MCU",
    vendor: "Beta",
    description: "dummy beta",
    capabilities: ["build"],
    publicToolNames: { beta_run: "firmware_run" },
    async detectProject(dir) {
      return detect("beta", dir);
    },
    register(ctx) {
      ctx.tools.register({
        name: "beta_run",
        description: "beta raw",
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            projectDir: { type: "string", description: "beta project dir" },
            port: { type: "string", description: "beta COM port" },
            level: { type: "string", description: "beta textual level" },
          },
          required: ["port"],
        },
        output: { schema: outputSchema, render: (_args, value) => [{ type: "text", text: "BETA:" + value.message }] },
        isConcurrencySafe: () => true,
        timeoutMs: 2000,
        async execute(args) {
          calls.beta.push({ ...(args ?? {}) });
          return { message: "ok", who: "beta", echo: { ...(args ?? {}) } };
        },
      });
    },
  };
  return { alpha, beta, calls };
}

test("内置 ESP32 声明 doctor/build/flash 与调试三件套公共映射；合并 schema 表达 port 冲突并保留共享调试路由", () => {
  assert.deepEqual(ESP32_PUBLIC_TOOL_NAMES, {
    esp32_doctor: "firmware_doctor", esp32_build: "firmware_build", esp32_flash: "firmware_flash",
    esp32_debug_session: "firmware_debug_session", esp32_debug_eval: "firmware_debug_eval", esp32_debug_stop: "firmware_debug_stop",
  });
  for (const [source, publicName] of Object.entries(STM32_PUBLIC_TOOL_NAMES)) {
    assert.equal(Object.prototype.hasOwnProperty.call(ESP32_PUBLIC_TOOL_NAMES, source), false);
    assert.ok(publicName.startsWith("firmware_"));
  }
  const { ctx, tools } = captureHost();
  const activations = createBuiltinProviderRegistry().activate(instrumentContext(ctx));
  assert.deepEqual(activations.map((item) => [item.providerId, item.tools.length]), [["stm32", 51], ["esp32", 27]]);
  assert.equal(tools.size, 78);
  for (const name of ["firmware_debug_session", "firmware_debug_eval", "firmware_debug_stop"]) {
    assert.deepEqual(tools.get(name).parameters.properties[PUBLIC_ROUTER_SELECTOR].enum, ["stm32", "esp32"]);
  }
  assert.equal(tools.has("firmware_debug_watch"), false, "esp32_debug_watch 尚无同义共享名，保留原生名");
  const doctor = tools.get("firmware_doctor");
  assert.deepEqual(doctor.parameters.properties[PUBLIC_ROUTER_SELECTOR].enum, ["stm32", "esp32"]);
  assert.deepEqual(doctor.parameters.properties.port.oneOf.map((branch) => branch.type), ["number", "string"]);
  assert.equal(doctor.parameters.properties.port.type, undefined, "oneOf 不能与 type 并列");
  assert.equal(doctor.output.schema.oneOf.length, 2);
  assert.deepEqual(doctor.output.schema.oneOf.map((branch) => branch.properties.provider.const), ["stm32", "esp32"]);
  const flash = tools.get("firmware_flash");
  assert.deepEqual(flash.parameters.required, [], "port 只有 ESP32 必填，公共入口不能强迫 STM32 传 port");
  assert.ok(flash.parameters.properties.port, "ESP32 flash 的 port 必须在合并 schema 中");
  const serial = tools.get("firmware_serial");
  assert.equal(serial.parameters.properties.provider, undefined, "单一声明芯片无关工具不包路由");
  assert.equal(tools.has("stm32_serial"), true);
  for (const name of ["firmware_doctor", "firmware_build", "firmware_flash"]) {
    assert.equal(tools.get(name).description.includes("stm32_" + name.slice("firmware_".length)), false);
  }
  assert.equal(tools.get("stm32_build").description.startsWith("旧工具名 stm32_build"), true);
  assert.equal(tools.get("esp32_build").description.startsWith("旧工具名"), false, "ESP32 原生名是正式名称");
  for (const activation of activations) activation.dispose();
  assert.equal(tools.size, 0);
});

test("按真实工程识别自动分派，并返回保留原生字段的 provider 标记；显式选择覆盖检测", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "dsh-firmware-router-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const name of ["alpha", "beta", "mixed", "empty"]) mkdirSync(join(base, name));
  const { alpha, beta, calls } = makeProviders();
  const { ctx, tools } = captureHost();
  new FirmwareProviderRegistry([alpha, beta]).activate(ctx);
  const run = tools.get("firmware_run");
  assert.ok(run);
  assert.equal(run.timeoutMs, 2000, "路由超时取候选最大值");

  let value = await run.execute({ projectDir: join(base, "alpha"), level: 3 }, { signal });
  assert.deepEqual(value, { message: "ok", who: "alpha", echo: { projectDir: join(base, "alpha"), level: 3 }, provider: "alpha" });
  assert.equal(calls.alpha.length, 1);
  assert.equal("provider" in calls.alpha[0], false, "显式选择器不转发给原生实现");
  assert.equal(validateCandidateArguments(value, { parameters: run.output.schema }).length, 0);

  value = await run.execute({ projectDir: join(base, "beta"), port: "COM6", level: "high" }, { signal });
  assert.equal(value.provider, "beta");
  assert.deepEqual(calls.beta[0], { projectDir: join(base, "beta"), port: "COM6", level: "high" });
  assert.equal(run.output.render({}, value)[0].text, "BETA:ok");

  value = await run.execute({ provider: "beta", projectDir: join(base, "alpha"), port: "COM9" }, { signal });
  assert.equal(value.provider, "beta", "显式选择优先于目录检测");
  assert.equal(calls.alpha.length, 1, "覆盖检测时不得调用另一家");
  assert.equal(validateCandidateArguments(value, { parameters: run.output.schema }).length, 0);
  assert.equal(run.output.render({}, value)[0].text, "BETA:ok");
});

test("参数不符合已识别工程时拒绝而非转投另一家；重名工程、未知目录和错误参数不盲选", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "dsh-firmware-router-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const name of ["alpha", "beta", "empty"]) mkdirSync(join(base, name));
  const { alpha, beta, calls } = makeProviders();
  const { ctx, tools } = captureHost();
  new FirmwareProviderRegistry([alpha, beta]).activate(ctx);
  const run = tools.get("firmware_run");

  await assert.rejects(run.execute({ projectDir: join(base, "alpha"), port: "COM6" }, { signal }), /工程识别为 alpha，但参数不兼容：不支持的参数 port/);
  await assert.rejects(run.execute({ projectDir: join(base, "beta"), level: "high" }, { signal }), /工程识别为 beta，但参数不兼容：缺少必填参数 port/);
  await assert.rejects(run.execute({ projectDir: join(base, "beta"), level: 42, port: "COM6" }, { signal }), /level 应为 string/);
  await assert.rejects(run.execute({ provider: "beta", projectDir: join(base, "beta") }, { signal }), /不接受这些参数：缺少必填参数 port/);
  await assert.rejects(run.execute({ provider: "gamma", projectDir: join(base, "beta"), port: "COM6" }, { signal }), /provider=gamma 当前不可用；可用：alpha\/beta/);
  await assert.rejects(run.execute({ provider: 7 }, { signal }), /provider 必须是 alpha\/beta 之一/);
  await assert.rejects(run.execute({ projectDir: join(base, "empty"), bogus: true }, { signal }), /参数也不符合任何候选/);
  assert.equal(calls.alpha.length + calls.beta.length, 0, "拒绝路径不得触发任何候选副作用");

  // 无工程线索时，参数形状只匹配 beta（必填 port、不接受 alpha 的 port），才允许按参数选。
  const byPort = await run.execute({ projectDir: join(base, "empty"), port: "COM6" }, { signal });
  assert.equal(byPort.provider, "beta");
  // 两边参数都合法但没有工程事实：稳定回退首个声明者（内置即 STM32），保持旧行为。
  const fallback = await run.execute({ projectDir: join(base, "empty"), level: 2 }, { signal });
  assert.equal(fallback.provider, "alpha");
  await assert.rejects(run.execute({ provider: "beta", projectDir: join(base, "empty") }, { signal }), /缺少必填参数 port/);
  assert.equal(calls.beta.length, 1);
  assert.equal(calls.alpha.length, 1);

  const tied = makeProviders({ betaMixedConfidence: 0.9 });
  const tieHost = captureHost();
  new FirmwareProviderRegistry([tied.alpha, tied.beta]).activate(tieHost.ctx);
  await assert.rejects(tieHost.tools.get("firmware_run").execute({ projectDir: join(base, "mixed"), port: "COM6" }, { signal }), /工程同时匹配多个 provider（(?:alpha@0.9、beta@0.9|beta@0.9、alpha@0.9)）/);
  assert.equal(tied.calls.alpha.length + tied.calls.beta.length, 0);

  const higher = makeProviders({ betaMixedConfidence: 0.99 });
  const higherHost = captureHost();
  new FirmwareProviderRegistry([higher.alpha, higher.beta]).activate(higherHost.ctx);
  const winner = await higherHost.tools.get("firmware_run").execute({ projectDir: join(base, "mixed"), port: "COM6" }, { signal });
  assert.equal(winner.provider, "beta", "两个线索同时存在但置信度不同，选唯一最高者");
});

test("工作目录缺省取宿主 workingDirectory；识别异常和取消都拒绝并保留原因", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "dsh-firmware-router-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, "beta"));
  const good = makeProviders();
  const { ctx, tools } = captureHost({ cwd: join(base, "beta") });
  new FirmwareProviderRegistry([good.alpha, good.beta]).activate(ctx);
  const byCwd = await tools.get("firmware_run").execute({ port: "COM6" }, { signal });
  assert.equal(byCwd.provider, "beta");

  const broken = makeProviders({ alphaDetectThrows: true });
  const brokenHost = captureHost();
  new FirmwareProviderRegistry([broken.alpha, broken.beta]).activate(brokenHost.ctx);
  await assert.rejects(brokenHost.tools.get("firmware_run").execute({ projectDir: join(base, "beta"), port: "COM6" }, { signal }), /工程识别不完整（alpha：alpha detector exploded）；请显式传 provider/);
  assert.equal(broken.calls.alpha.length + broken.calls.beta.length, 0);
  // 用户明确指定时，不依赖 detectProject。
  const explicit = await brokenHost.tools.get("firmware_run").execute({ provider: "alpha", projectDir: join(base, "beta"), level: 1 }, { signal });
  assert.equal(explicit.provider, "alpha");

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(tools.get("firmware_run").execute({ port: "COM6" }, { signal: aborted.signal }), /调用已取消/);
});

test("共享路由卸载采用候选引用计数：先退任意一家，另一家仍可自动路由且不能选已退者", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "dsh-firmware-router-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const name of ["alpha", "beta"]) mkdirSync(join(base, name));
  for (const order of [["first", "second"], ["second", "first"]]) {
    const { alpha, beta, calls } = makeProviders();
    const { ctx, tools } = captureHost();
    const activations = new FirmwareProviderRegistry([alpha, beta]).activate(ctx);
    assert.equal(tools.size, 3, "两个原生名 + 一个共享路由器");
    const [first, second] = order[0] === "first" ? activations : [activations[1], activations[0]];
    first.dispose();
    if (first.providerId === "alpha") {
      assert.equal(tools.has("alpha_run"), false);
      assert.equal(tools.has("beta_run"), true);
      assert.equal(tools.has("firmware_run"), true, "beta 仍活跃，公共入口不能消失");
      const value = await tools.get("firmware_run").execute({ projectDir: join(base, "beta"), port: "COM6" }, { signal });
      assert.equal(value.provider, "beta");
      await assert.rejects(tools.get("firmware_run").execute({ provider: "alpha", projectDir: join(base, "beta"), level: 1 }, { signal }), /provider=alpha 当前不可用；可用：beta/);
    } else {
      assert.equal(tools.has("beta_run"), false);
      assert.equal(tools.has("alpha_run"), true);
      assert.equal(tools.has("firmware_run"), true, "alpha 仍活跃，公共入口不能消失");
      const value = await tools.get("firmware_run").execute({ projectDir: join(base, "alpha"), level: 1 }, { signal });
      assert.equal(value.provider, "alpha");
      await assert.rejects(tools.get("firmware_run").execute({ provider: "beta", projectDir: join(base, "beta"), port: "COM6" }, { signal }), /provider=beta 当前不可用；可用：alpha/);
    }
    second.dispose();
    assert.equal(tools.size, 0, "最后一位候选退出，公共路由与原生工具全释放");
    first.dispose();
    second.dispose();
    assert.equal(tools.size, 0, "重复 dispose 幂等");
    assert.equal(calls.alpha.length + calls.beta.length, 1, "已卸载候选不会再被调用");
  }
});

test("共享路由注册失败回滚自己的原生工具；host 拒绝路由器时不留下半个公共入口", () => {
  const providers = makeProviders();
  const refusedRaw = captureHost({ refuse: ["beta_run"] });
  assert.throws(() => new FirmwareProviderRegistry([providers.alpha, providers.beta]).activate(refusedRaw.ctx), /provider beta 注册失败：host refused beta_run/);
  assert.deepEqual([...refusedRaw.tools.keys()], ["alpha_run"], "先成功的 alpha 原生定义保留；失败者与公共路由都不装");

  const fresh = makeProviders();
  const refusedRoute = captureHost({ refuse: ["firmware_run"] });
  assert.throws(() => new FirmwareProviderRegistry([fresh.alpha, fresh.beta]).activate(refusedRoute.ctx), /provider beta 注册失败：host refused firmware_run/);
  assert.deepEqual([...refusedRoute.tools.keys()], ["alpha_run"], "beta 原生工具要回滚，alpha 原有定义不动");
  assert.equal(refusedRoute.removed.includes("beta_run"), true);

  const missing = { ...fresh.alpha, id: "missing", publicToolNames: { ghost: "firmware_ghost" }, register() {} };
  const emptyHost = captureHost();
  assert.throws(() => new FirmwareProviderRegistry([missing]).activate(emptyHost.ctx), /publicToolNames 声明了未注册的原生工具：ghost/);
  assert.equal(emptyHost.tools.size, 0);
  assert.throws(() => new FirmwareProviderRegistry([{ ...fresh.alpha, id: "dup", publicToolNames: { alpha_run: "firmware_one", beta_run: "firmware_one" } }]), /把多个原生工具映射到同一个公共名：firmware_one/);
});

test("真实内置定义经公共入口：ESP32 显式 build/flash 保留原报告并附带 provider；过滤器在副作用前拒绝错配参数", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "dsh-firmware-router-real-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const unknownProject = join(base, "missing");
  const { ctx, tools } = captureHost();
  const activations = createBuiltinProviderRegistry().activate(instrumentContext(ctx));
  const signal2 = new AbortController().signal;
  const built = await tools.get("firmware_build").execute({ provider: "esp32", projectDir: unknownProject }, { signal: signal2 });
  assert.equal(built.provider, "esp32");
  assert.equal(built.report.ok, false);
  assert.match(built.report.error, /不是 ESP-IDF 工程/u);
  assert.match(built.message, /未识别为 ESP-IDF 工程/u);
  assert.equal(validateCandidateArguments(built, { parameters: tools.get("firmware_build").output.schema }).length, 0);
  assert.equal(tools.get("firmware_build").output.render({}, built)[0].text.includes("未识别为 ESP-IDF 工程"), true);

  await assert.rejects(tools.get("firmware_build").execute({ provider: "esp32", projectDir: unknownProject, buildDir: "x" }, { signal: signal2 }), /provider=esp32 不接受这些参数：不支持的参数 buildDir/);
  await assert.rejects(tools.get("firmware_build").execute({ provider: "stm32", projectDir: unknownProject, idfPath: "x" }, { signal: signal2 }), /provider=stm32 不接受这些参数：不支持的参数 idfPath/);

  const fakeIdf = join(base, "esp-idf-app");
  mkdirSync(fakeIdf);
  writeFileSync(join(fakeIdf, "CMakeLists.txt"), "include($ENV{IDF_PATH}/tools/cmake/project.cmake)\nproject(probe_only)\n");
  writeFileSync(join(fakeIdf, "sdkconfig"), 'CONFIG_IDF_TARGET="esp32"\n');
  // 自动识别 ESP32；flash 的 port 仅 ESP 必填。这里必须在启动任何烧录进程前拒绝。
  await assert.rejects(tools.get("firmware_flash").execute({ projectDir: fakeIdf }, { signal: signal2 }), /工程识别为 esp32，但参数不兼容：缺少必填参数 port/);
  await assert.rejects(tools.get("firmware_doctor").execute({ projectDir: fakeIdf, port: 3333 }, { signal: signal2 }), /工程识别为 esp32，但参数不兼容：port 应为 string/);
  for (const activation of activations) activation.dispose();
  assert.equal(tools.size, 0);
});
