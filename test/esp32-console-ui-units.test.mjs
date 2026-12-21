import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const client = readFileSync(new URL("../client/client.js", import.meta.url), "utf8");

function grab(name) {
  const start = client.indexOf("function " + name + "(");
  assert.ok(start >= 0, name + " 必须在 client.js 里");
  const end = client.indexOf("\n}\n", start);
  assert.ok(end > start, name + " 必须有完整的函数体");
  return client.slice(start, end + 2);
}

test("ESP32 调试台前端：按工程 provider 切换，ESP32 使用独立 SVD 外设树且不请求 STM32 变量表", () => {
  assert.match(client, /function useConsoleProvider\(projectDir\)/u);
  assert.ok(client.includes('callApi("GET", "console/provider?projectDir="'));
  assert.ok(client.includes("const consoleProvider = useConsoleProvider(projectDir);"));
  assert.ok(client.includes("function Esp32ProjectCard("));
  assert.equal(client.includes("isEsp32 ? null : e(\n          TreeSection,"), false, "ESP32 调试台不再隐藏外设树");
  assert.ok(client.includes("        e(\n          TreeSection,"), "外设树分区对 ESP32 同样渲染");
  assert.equal(client.includes("ESP32 当前不使用 SVD 外设树"), false, "旧的无 SVD 提示已移除");
  assert.ok(client.includes('const openocdConfigKey = "dsh-stm32:esp32-openocd-config:" + projectDir;'));
  assert.ok(client.includes('const portKey = "dsh-stm32:esp32-flash-port:" + projectDir;'));
});

test("ESP32 调试台前端：BuildCard 把可选 OpenOCD 板级配置与烧录串口传给后端", () => {
  assert.ok(client.includes("const payload = path === \"flash\" && isEsp32"));
  assert.ok(client.includes("Object.assign({}, body, { port: port.trim(), baud: Number(baud) > 0 ? Number(baud) : 460800 })"));
  assert.ok(client.includes('if (isEsp32 && openocdConfig.trim() !== "") sessionBody.openocdConfig = openocdConfig.trim();'));
  assert.ok(client.includes("先填写 ESP32 烧录串口"));
  assert.ok(client.includes('callApi("GET", "serial/ports")'), "烧录串口从本机串口列表选择");
  assert.ok(client.includes('result.value?.serialPorts?.esp32Ports'), "只按已探测的 ESP32 板级事实预选端口");
  assert.ok(client.includes("已按上次探测到的 ESP32 板卡预选"), "有唯一探测证据时预选并提示");
  assert.equal(client.includes("只预选有探测证据的 ESP32 串口"), false, "串口下方的长说明文字已整段去掉");
  assert.equal(client.includes("OpenOCD 配置只给「调试」用"), false, "烧录串口/OpenOCD 的提示段不再占版面");
  assert.ok(client.includes('scanningPorts ? "扫描中…" : "刷新串口"'), "可重新扫描串口");
  assert.ok(client.includes('"烧录串口（ESP32 串口烧录，走 ROM bootloader）"'), "烧录串口选择与 OpenOCD 调试配置明确分开");
  assert.ok(client.includes('const esp32FlashDone = path === "flash" && isEsp32 && report.ok === true;'), "只对成功的 ESP32 串口烧录收口提示");
  assert.ok(client.includes('const esp32BuildDone = path === "build" && isEsp32 && report.ok === true;'), "只对成功的 ESP32 构建收口提示");
  assert.ok(client.includes('setNote(esp32Success ? (esp32BuildDone ? "ESP32 构建成功" : "烧录完成") : report.message);'), "构建成功只显示「ESP32 构建成功」，烧录仍显示「烧录完成」，失败仍显示完整报告");
  assert.ok(client.includes("esp32ConciseDone || portsNote === \"\" ? null : e("), "成功后收起预选说明");
  assert.ok(client.includes('color: esp32ConciseDone ? "var(--d32-ok)" : undefined'), "构建与烧录成功用成功色显示");
  const card = client.slice(client.indexOf("function BuildCard("), client.indexOf("/** .ioc 与生成代码是否同步"));
  assert.ok(card.includes("e(D32Select, {"), "烧录串口用自绘深色下拉，不再用原生 select");
  assert.equal(card.includes('e("select", {'), false, "BuildCard 里不能留 Windows 原生白底下拉");
  assert.ok(client.includes("function D32Select(props)"), "D32Select 复用探针选择的 d32-probe-select 样式");
  assert.ok(client.includes('icon("chevron-down", { className: "codicon d32-probe-select-caret" })'), "触发按钮用和探针下拉一致的箭头");
  const selectSource = client.slice(client.indexOf("function D32Select(props)"), client.indexOf("function BuildCard(props)"));
  assert.equal(selectSource.includes(" useRef("), false, "01-core.js 只解构了 useCallback/useEffect/useState，D32Select 必须用 React.useRef，不能用裸 useRef（S499 实机报 ReferenceError）");
  assert.ok(selectSource.includes("React.useRef(null)"), "D32Select 的 rootRef/triggerRef 用 React.useRef");
});

test("ESP32 调试台前端：D32Select 用真实 React 渲染不报 ReferenceError，闭合态显示选中端口与箭头", () => {
  const start = client.indexOf("function D32Select(props)");
  const end = client.indexOf("function BuildCard(props)", start);
  assert.ok(start >= 0 && end > start, "client.js 里要找得到完整的 D32Select");
  const source = client.slice(start, end);
  // 复刻 01-core.js 顶部的绑定：useState/useEffect 有解构，useRef 只能走 React.useRef。
  const D32Select = new Function("React", "useState", "useEffect", "e", "icon", source + "\nreturn D32Select;")(React, React.useState, React.useEffect, React.createElement, (name, props) => React.createElement("span", props, name));
  const html = renderToStaticMarkup(
    React.createElement(D32Select, {
      value: "COM6",
      options: [
        { value: "", label: "选择烧录串口…" },
        { value: "COM6", label: "COM6 · USB-SERIAL CH340 · 1A86:7523" },
      ],
      ariaLabel: "烧录串口选择",
      muted: false,
      disabled: false,
      onChange: () => {},
    }),
  );
  assert.ok(html.includes('aria-label="烧录串口选择"'), "触发按钮带无障碍标签");
  assert.ok(html.includes("COM6 · USB-SERIAL CH340 · 1A86:7523"), "闭合态显示当前选中项");
  assert.ok(html.includes("d32-probe-select-caret"), "闭合态显示箭头");
  assert.equal(html.includes("d32-probe-select-menu"), false, "未展开时不渲染菜单");
});

test("ESP32 调试台前端：寄存器解析兼容 Xtensa 的 a0/a1/sp/pc，不保留 ARM 专用过滤", () => {
  const parse = new Function(grab("parseRegisterList") + "; return parseRegisterList;")();
  const rows = parse([
    "a0             0x3fc90000          0x3fc90000",
    "a1             0x3fc90010          0x3fc90010",
    "sp             0x3fc90020          0x3fc90020",
    "pc             0x42000042          0x42000042 <app_main+12>",
    "xPSR           0x21000000          553648128",
  ].join("\n"));
  assert.deepEqual(rows, [
    { name: "a0", value: "0x3fc90000" },
    { name: "a1", value: "0x3fc90010" },
    { name: "sp", value: "0x3fc90020" },
    { name: "pc", value: "0x42000042" },
    { name: "xPSR", value: "0x21000000" },
  ]);
  assert.ok(client.includes("覆盖 ARM 的 r0/sp/xPSR 与 Xtensa/RISC-V 的 a0/ra/pc 等"));
  assert.equal(client.includes("ARM 目标才有 xPSR"), false);
});

test("ESP32 画布：变量监视接 esp32-gdb 快照，保留降级路径与混合流程通道采集", () => {
  assert.ok(client.includes("function flowValidate(flow, image, options)"));
  assert.ok(client.includes("allowUnresolvedVariables: monitor.unsupportedReason !== \"\""));
  assert.ok(client.includes("const monitorUnavailable = monitor.unsupportedReason !== \"\";"));
  assert.ok(client.includes("if (monitorUnavailable && !hasSources)"));
  assert.ok(client.includes("if (variables.length > 0 && !monitorUnavailable)"));
  assert.ok(client.includes("已跳过变量读取，仅采集通道数据"));
  assert.ok(client.includes("monitor.unsupportedReason !== \"\" ? \"变量不可用\""));
  assert.equal(client.split("setError(unsupportedReason);").length - 1, 2, "只有显式 startWith/action 才提示变量不可用，符号加载 effect 不再常驻红色错误");
  assert.ok(client.includes("if (unsupportedReason !== \"\") {\n          setError(unsupportedReason);"), "直接调用 startWith 仍应拒绝且提示 ESP32 变量不可用");
  assert.ok(!client.includes("ESP32 变量监视尚未接入"), "ESP32 不再被固定标为变量不可用");
  assert.ok(client.includes("platform: consoleProvider.id") && client.includes("platform: platform"), "画布 Monitor 接收工程 provider 并回传给界面");
  assert.ok(client.includes("readEsp32ConsoleOpenocdConfig(projectDir)") && client.includes("dsh-stm32:esp32-openocd-config:"), "OpenOCD 配置留空时复用调试台按工程保存的配置");
  assert.ok(client.includes("const useMode = isEsp32 || options.mode === \"snapshot\" ? \"snapshot\" : \"direct\";"), "ESP32 固定走快照模式");
  assert.ok(client.includes("disallowRtt: isEsp32") && client.includes(".filter((type) => !(isEsp32 && type === \"rtt\"))"), "ESP32 不提供 RTT 数据源，调色板和运行前校验都拦住");
  assert.ok(client.includes("hideRtt: consoleProvider.id === \"esp32\"") && client.includes("hideRtt ? null : e(\"option\", { value: \"rtt\" }, \"RTT\")"), "通道配置对 ESP32 隐藏 RTT 选项");
  assert.ok(client.includes("ESP32 使用 OpenOCD + GDB 快照采样") && client.includes("每次读取会短暂暂停目标"), "画布探针节点对 ESP32 显示快照采集说明，不展示 STM32 后端选项");
  assert.ok(client.includes('isEsp32 ? "OpenOCD + GDB" : node.config?.backend === "probe-rs-cli" ? "probe-rs CLI" : "OpenOCD Tcl"'), "ESP32 探针节点摘要显示 OpenOCD + GDB，不沿用 STM32 的 Tcl 标签");
  assert.ok(client.includes('isEsp32 ? "沿用调试台配置" : "自动配置"'), "ESP32 探针节点摘要说明沿用调试台配置");
  assert.ok(client.includes('const modeTag = isEsp32 || node.config?.mode === "snapshot" ? " · 快照" : ""'), "ESP32 变量组节点摘要标记快照模式");
  assert.ok(client.includes("const isEsp32Monitor = monitor.esp32 === true;") && client.includes("esp32: isEsp32Monitor"), "画布节点接收 ESP32 平台标记");
  assert.ok(client.includes('isEsp32Monitor ? "快照读取 · 每次读取短暂暂停目标"'), "ESP32 画布空闲页脚也显示快照读取，不写非侵入读取");
});
