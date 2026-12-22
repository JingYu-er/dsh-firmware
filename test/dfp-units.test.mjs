import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
  dfpPackNameForFamily,
  dfpPackNameForPart,
  ensureDfpForPart,
  listZipEntries,
  parsePdscDevices,
  readZipEntry,
  selectDfpDevice,
} from "../lib/engine/dfp.js";
import { loadCachedDfpSvd, loadSvdForChip } from "../lib/data/svd.js";
import { prepareSvdForChip } from "../lib/engine/svd-tree.js";
import { handleWebApi, WEB_API_PREFIX } from "../lib/engine/web-api.js";

function makeZip(files, deflated = true) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const names = Object.keys(files);
  for (const name of names) {
    const original = Buffer.from(files[name]);
    const data = deflated ? deflateRawSync(original) : original;
    const method = deflated ? 8 : 0;
    const nameBuf = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(original.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const localRec = Buffer.concat([local, nameBuf, data]);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(original.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBuf]));
    locals.push(localRec);
    offset += localRec.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

const PDSC = `<?xml version="1.0" encoding="UTF-8"?>
<package>
  <vendor>Keil</vendor>
  <name>STM32F1xx_DFP</name>
  <releases><release version="2.4.1" date="2023-05-12">test</release></releases>
  <devices>
    <family Dfamily="STM32F1 Series" Dvendor="STMicroelectronics:13">
      <processor Dcore="Cortex-M3" DcoreVersion="r1p1"/>
      <device Dname="STM32F103C8">
        <processor Dfpu="0" Dmpu="0" Dendian="Little-endian" Dclock="72000000"/>
        <compile header="Device/Include/stm32f10x.h" define="STM32F10X_MD"/>
        <debug svd="SVD/STM32F103xx.svd"/>
        <memory id="IROM1" start="0x08000000" size="0x00010000"/>
        <memory id="IRAM1" start="0x20000000" size="0x00005000"/>
        <algorithm name="Flash/STM32F10x_128.FLM" start="0x08000000" size="0x00020000" default="1"/>
        <book name="Documents/CD00161566.pdf" title="STM32F103x8 STM32F103xB Data Sheet"/>
        <feature type="QFP" n="48"/>
      </device>
    </family>
  </devices>
</package>
<!-- synthetic fixture padding: keep this above the 1 KB minBytes guard used for real pdsc files.
     The real Keil pdsc is ~200 KB; the parser only needs the device block above. -->
`;

test("DFP：型号映射到正确的 pack 名", () => {
  assert.equal(dfpPackNameForPart("STM32F103C8T6"), "Keil.STM32F1xx_DFP");
  assert.equal(dfpPackNameForPart("STM32G431CBT6"), "Keil.STM32G4xx_DFP");
  assert.equal(dfpPackNameForPart("STM32L4P5AG"), "Keil.STM32L4xx_DFP");
  assert.equal(dfpPackNameForPart("STM32WBA55CG"), "Keil.STM32WBAxx_DFP");
  assert.equal(dfpPackNameForPart("STM32H563ZI"), "Keil.STM32H5xx_DFP");
  assert.equal(dfpPackNameForPart("nonsense"), null);
  assert.equal(dfpPackNameForFamily("L4+"), "Keil.STM32L4xx_DFP");
});

test("DFP：ZIP central directory 与 deflate 读取", () => {
  const zip = makeZip({ "a.txt": "hello", "dir/b.txt": "world" }, true);
  const entries = listZipEntries(zip);
  assert.deepEqual(entries.map((entry) => entry.name), ["a.txt", "dir/b.txt"]);
  assert.equal(readZipEntry(zip, entries[0]).toString("utf8"), "hello");
  assert.equal(readZipEntry(zip, entries[1]).toString("utf8"), "world");
});

test("DFP：pdsc 解析与长前缀选器件", () => {
  const devices = parsePdscDevices(PDSC);
  assert.equal(devices.length, 1);
  const device = devices[0];
  assert.equal(device.name, "STM32F103C8");
  assert.equal(device.core, "Cortex-M3");
  assert.equal(device.clockHz, 72_000_000);
  assert.equal(device.memories[0].size, 0x10000);
  assert.equal(device.algorithms[0].name, "Flash/STM32F10x_128.FLM");
  assert.equal(device.svd, "SVD/STM32F103xx.svd");
  assert.equal(selectDfpDevice(PDSC, "STM32F103C8T6").name, "STM32F103C8");
  assert.equal(selectDfpDevice(PDSC, "STM32F103CB"), null);
});

test("DFP：首次下载、解包、二次读缓存不联网", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dfp-"));
  const pack = makeZip({
    "Keil.STM32F1xx_DFP.pdsc": PDSC,
    "SVD/STM32F103xx.svd": "<device/>",
    "Flash/STM32F10x_128.FLM": "flm",
  }, true);
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    if (String(url).endsWith(".pdsc")) return new Response(PDSC, { status: 200 });
    if (String(url).endsWith(".pack")) return new Response(pack, { status: 200 });
    return new Response("not found", { status: 404 });
  };
  try {
    const first = await ensureDfpForPart("STM32F103C8T6", { root, fetchImpl, minPackBytes: 1 });
    assert.equal(first.pack, "Keil.STM32F1xx_DFP");
    assert.equal(first.version, "2.4.1");
    assert.equal(first.device.name, "STM32F103C8");
    assert.ok(fs.existsSync(path.join(first.dir, "SVD/STM32F103xx.svd")));
    assert.ok(fs.existsSync(path.join(first.dir, "Flash/STM32F10x_128.FLM")));
    assert.deepEqual(first.manifest.svds, ["SVD/STM32F103xx.svd"]);
    assert.ok(calls >= 2);

    const callsBefore = calls;
    const fetchThatMustNotRun = async () => {
      throw new Error("缓存命中时不应联网");
    };
    const second = await ensureDfpForPart("STM32F103C8T6", { root, fetchImpl: fetchThatMustNotRun, minPackBytes: 1 });
    assert.equal(second.version, "2.4.1");
    assert.equal(calls, callsBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const PDSC_HIERARCHICAL = `<?xml version="1.0" encoding="UTF-8"?>
<package>
  <vendor>Keil</vendor><name>STM32C0xx_DFP</name>
  <releases><release version="2.4.0" date="2025-12-23">fixture</release></releases>
  <devices>
    <family Dfamily="STM32C0 Series">
      <processor Dcore="Cortex-M0+" DcoreVersion="r0p1" Dfpu="0" Dmpu="0" Dendian="Little-endian"/>
      <subFamily DsubFamily="STM32C031">
        <processor Dclock="48000000"/>
        <debug svd="CMSIS/SVD/STM32C031.svd"/>
        <compile define="STM32C031xx"/>
        <book name="docs/rm0490.pdf" title="STM32C0x1 Reference Manual"/>
        <device Dname="STM32C031F6Px">
          <memory name="Flash" access="rx" start="0x08000000" size="0x00008000" default="1"/>
          <memory name="SRAM" access="rwx" start="0x20000000" size="0x00003000" default="1"/>
          <feature type="SOP" n="20"/>
        </device>
        <device Dname="STM32C031C6Tx">
          <memory name="Flash" access="rx" start="0x08000000" size="0x00008000" default="1"/>
          <memory name="SRAM" access="rwx" start="0x20000000" size="0x00003000" default="1"/>
        </device>
      </subFamily>
      <subFamily DsubFamily="STM32C071">
        <processor Dclock="24000000"/>
        <debug svd="CMSIS/SVD/STM32C071.svd"/>
        <compile define="STM32C071xx"/>
        <device Dname="STM32C071F8Ux">
          <memory name="Flash" access="rx" start="0x08000000" size="0x00010000" default="1"/>
        </device>
      </subFamily>
    </family>
  </devices>
</package>
<!-- synthetic fixture padding keeps this PDSC above the 1 KB pdsc minBytes guard.
     The parser only needs the blocks above; real PDSC files contain identical inheritance around their devices. -->
`;

const C0_SVD_XML = `<device><name>STM32C031</name><peripherals>
  <peripheral><name>GPIOA</name><baseAddress>0x50000000</baseAddress><registers>
    <register><name>ODR</name><addressOffset>0x04</addressOffset><size>32</size><fields>
      <field><name>ODR0</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field>
    </fields></register>
  </registers></peripheral>
</peripherals></device>`;

test("DFP：subFamily 的 debug/compile/processor/book 由 device 继承，且各子族互不串用", () => {
  const devices = parsePdscDevices(PDSC_HIERARCHICAL);
  assert.deepEqual(devices.map((item) => item.name), ["STM32C031F6Px", "STM32C031C6Tx", "STM32C071F8Ux"]);
  const c031 = devices.find((item) => item.name === "STM32C031F6Px");
  assert.ok(c031 !== undefined);
  assert.equal(c031.family, "STM32C0 Series");
  assert.equal(c031.core, "Cortex-M0+");
  assert.equal(c031.coreVersion, "r0p1");
  assert.equal(c031.clockHz, 48_000_000);
  assert.equal(c031.define, "STM32C031xx");
  assert.equal(c031.svd, "CMSIS/SVD/STM32C031.svd");
  assert.equal(c031.memories.find((item) => item.id === "Flash")?.size, 0x8000);
  assert.deepEqual(c031.books.map((item) => item.title), ["STM32C0x1 Reference Manual"]);
  const c071 = devices.find((item) => item.name === "STM32C071F8Ux");
  assert.equal(c071?.svd, "CMSIS/SVD/STM32C071.svd");
  assert.equal(c071?.clockHz, 24_000_000);
});

test("DFP：C0 的 Dname 小写 x 通配可匹配可订购型号", () => {
  assert.equal(selectDfpDevice(PDSC_HIERARCHICAL, "STM32C031F6P6")?.name, "STM32C031F6Px");
  assert.equal(selectDfpDevice(PDSC_HIERARCHICAL, "STM32C031C6T6")?.name, "STM32C031C6Tx");
  assert.equal(selectDfpDevice(PDSC_HIERARCHICAL, "STM32C031F8U6"), null);
  assert.equal(selectDfpDevice(PDSC_HIERARCHICAL, "STM32C071F8U6")?.svd, "CMSIS/SVD/STM32C071.svd");
});

test("DFP：按订购型号取 C0 的 DFP、继承 SVD，并由缓存载入正确外设表", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dfp-c0-"));
  const pack = makeZip({
    "Keil.STM32C0xx_DFP.pdsc": PDSC_HIERARCHICAL,
    "CMSIS/SVD/STM32C031.svd": C0_SVD_XML,
    "CMSIS/SVD/STM32C071.svd": "<device><name>STM32C071</name><peripherals/></device>",
  }, true);
  const fetchImpl = async (url) => {
    if (String(url).endsWith(".pdsc")) return new Response(PDSC_HIERARCHICAL, { status: 200 });
    if (String(url).endsWith(".pack")) return new Response(pack, { status: 200 });
    return new Response("not found", { status: 404 });
  };
  try {
    const ensured = await ensureDfpForPart("STM32C031F6P6", { root, fetchImpl, minPackBytes: 1 });
    assert.equal(ensured.pack, "Keil.STM32C0xx_DFP");
    assert.equal(ensured.device.name, "STM32C031F6Px");
    assert.equal(ensured.device.svd, "CMSIS/SVD/STM32C031.svd");
    assert.equal(ensured.device.clockHz, 48_000_000);
    assert.equal(ensured.device.memories.find((item) => item.id === "Flash")?.size, 0x8000);

    const env = { ...process.env, DSH_STM32_DFP: root, DSH_STM32_ASSETS: path.join(root, "no-assets") };
    const loaded = loadCachedDfpSvd("STM32C031F6P6", env);
    assert.equal(loaded?.pack, "Keil.STM32C0xx_DFP");
    assert.equal(loaded?.device.device, "STM32C031");
    assert.equal(loaded?.device.peripherals[0]?.name, "GPIOA");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SVD 按需：首次自动取对应 DFP，之后命中缓存不再联网", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-svd-ondemand-"));
  const pack = makeZip({
    "Keil.STM32C0xx_DFP.pdsc": PDSC_HIERARCHICAL,
    "CMSIS/SVD/STM32C031.svd": C0_SVD_XML,
    "CMSIS/SVD/STM32C071.svd": "<device><name>STM32C071</name><peripherals/></device>",
    "unused.bin": randomBytes(1_050_000),
  }, true);
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    if (String(url).endsWith(".pdsc")) return new Response(PDSC_HIERARCHICAL, { status: 200 });
    if (String(url).endsWith(".pack")) return new Response(pack, { status: 200 });
    return new Response("not found", { status: 404 });
  };
  const env = {
    ...process.env,
    DSH_STM32_DFP: root,
    DSH_STM32_CACHE: path.join(root, "upstream"),
    DSH_STM32_ASSETS: "",
    DSH_STM32_OFFLINE: "",
  };
  try {
    const first = await prepareSvdForChip("STM32C031F6P6", { env, fetchImpl });
    assert.equal(first.ok, true, first.message);
    assert.equal(first.downloaded, true);
    assert.equal(first.loaded.source, "dfp");
    assert.equal(first.loaded.pack, "Keil.STM32C0xx_DFP");
    assert.equal(first.loaded.device.device, "STM32C031");
    assert.ok(calls >= 2);

    const callsBefore = calls;
    const second = await prepareSvdForChip("STM32C031F6P6", {
      env,
      fetchImpl: async () => {
        throw new Error("缓存命中时不应联网");
      },
    });
    assert.equal(second.ok, true);
    assert.equal(second.downloaded, false);
    assert.equal(second.loaded.device.device, "STM32C031");
    assert.equal(calls, callsBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SVD 按需：离线且无缓存时给出可操作提示，不发起网络请求", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-svd-offline-"));
  const env = {
    ...process.env,
    DSH_STM32_DFP: root,
    DSH_STM32_CACHE: path.join(root, "upstream"),
    DSH_STM32_ASSETS: "",
    DSH_STM32_OFFLINE: "1",
  };
  let calls = 0;
  try {
    const result = await prepareSvdForChip("STM32C031F6P6", {
      env,
      fetchImpl: async () => {
        calls += 1;
        throw new Error("不应联网");
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.downloaded, false);
    assert.match(result.message, /DSH_STM32_OFFLINE=1/u);
    assert.match(result.message, /Keil\.STM32C0xx_DFP/u);
    assert.equal(calls, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("DFP：器件没有 SVD 时绝不回退到 DFP 列表里的第一份 SVD", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-dfp-wrong-svd-"));
  const noSvdPdsc = PDSC_HIERARCHICAL.replace('        <debug svd="CMSIS/SVD/STM32C031.svd"/>\n', "");
  const pack = makeZip({
    "Keil.STM32C0xx_DFP.pdsc": noSvdPdsc,
    "CMSIS/SVD/WRONG.svd": C0_SVD_XML,
  }, true);
  const fetchImpl = async (url) => {
    if (String(url).endsWith(".pdsc")) return new Response(noSvdPdsc, { status: 200 });
    if (String(url).endsWith(".pack")) return new Response(pack, { status: 200 });
    return new Response("not found", { status: 404 });
  };
  const env = {
    ...process.env,
    DSH_STM32_DFP: root,
    DSH_STM32_CACHE: path.join(root, "upstream"),
    DSH_STM32_ASSETS: "",
    DSH_STM32_OFFLINE: "",
  };
  try {
    const ensured = await ensureDfpForPart("STM32C031F6P6", { root, fetchImpl, minPackBytes: 1 });
    assert.equal(ensured.device.svd, "");
    assert.deepEqual(ensured.manifest.svds, ["CMSIS/SVD/WRONG.svd"]);
    assert.equal(loadCachedDfpSvd("STM32C031F6P6", env), null);
    const result = await prepareSvdForChip("STM32C031F6P6", { env });
    assert.equal(result.ok, false);
    assert.equal(result.loaded.device, null);
    assert.match(result.message, /没有读到/u);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Web API：/svd/tree 按型号首次自动下载并缓存 DFP，第二次不再联网", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-svd-http-"));
  const project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "demo.ioc"), "Mcu.CPN=STM32Z999C8T6\nMcu.Name=STM32Z999C8Tx\nMcu.Family=STM32Z9\n", "utf8");
  const pdsc = PDSC_HIERARCHICAL
    .replace("STM32C0 Series", "STM32Z9 Series")
    .replaceAll("STM32C031F6Px", "STM32Z999C8Tx");
  const packName = "Keil.STM32Z9xx_DFP";
  const pack = makeZip({
    [packName + ".pdsc"]: pdsc,
    "CMSIS/SVD/STM32C031.svd": C0_SVD_XML,
    "unused.bin": randomBytes(1_050_000),
  }, true);
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    if (String(url).endsWith(".pdsc")) return new Response(pdsc, { status: 200 });
    if (String(url).endsWith(".pack")) return new Response(pack, { status: 200 });
    return new Response("not found", { status: 404 });
  };
  const env = {
    ...process.env,
    DSH_STM32_DFP: path.join(root, "dfp"),
    DSH_STM32_CACHE: path.join(root, "upstream"),
    DSH_STM32_ASSETS: "",
    DSH_STM32_OFFLINE: "",
  };
  try {
    const deps = { subprocess: {}, chat: {}, env, fetchImpl };
    const first = await handleWebApi({
      method: "POST", path: WEB_API_PREFIX + "/svd/tree", body: JSON.stringify({ projectDir: project }), deps,
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const svd = first.body.svd;
    assert.equal(svd.ok, true);
    assert.equal(svd.source, "dfp");
    assert.equal(svd.chip, "STM32Z999C8T6");
    assert.ok(svd.peripherals.some((item) => item.name === "GPIOA"));
    assert.equal(urls.length, 2);
    assert.ok(urls.every((url) => url.includes("keil.com/pack/" + packName)));

    const callsBefore = urls.length;
    const second = await handleWebApi({
      method: "POST",
      path: WEB_API_PREFIX + "/svd/tree",
      body: JSON.stringify({ projectDir: project }),
      deps: {
        ...deps,
        fetchImpl: async () => {
          throw new Error("缓存命中时不应联网");
        },
      },
    });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(second.body.svd.source, "dfp");
    assert.equal(urls.length, callsBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("运行期统一 DFP：F1 即使旧精简表夹具还在，也不回退、不悄悄读取", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-f1-dfp-only-"));
  const legacyAssets = fileURLToPath(new URL("./fixtures/svd/flat", import.meta.url));
  const env = {
    ...process.env,
    DSH_STM32_DFP: path.join(root, "dfp"),
    DSH_STM32_CACHE: path.join(root, "upstream"),
    DSH_STM32_ASSETS: legacyAssets,
    DSH_STM32_OFFLINE: "1",
  };
  let calls = 0;
  try {
    const loaded = loadSvdForChip("STM32F103C8T6", env);
    assert.equal(loaded.device, null);
    assert.equal(loaded.source, "none");
    assert.match(loaded.failure?.message ?? "", /不回退旧 F1 精简表/u);
    const prepared = await prepareSvdForChip("STM32F103C8T6", {
      env,
      fetchImpl: async () => {
        calls += 1;
        throw new Error("离线时不应联网");
      },
    });
    assert.equal(prepared.ok, false);
    assert.match(prepared.message, /DSH_STM32_OFFLINE=1/u);
    assert.equal(calls, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
