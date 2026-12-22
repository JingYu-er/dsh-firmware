// 把已有的 F1 精简 SVD 夹具反向转成最小 Keil DFP 缓存形状。
// 只给需要走 loadSvdForChip / stm32_regs_read 新路径的离线单测用：
// 运行期已统一从 DFP SVD 读取，不再回退 cmsis-svd-data 现场生成的精简 JSON。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FIXTURES } from "./fixtures.mjs";

function xml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/** 生成临时 F1 DFP 缓存：Keil.STM32F1xx_DFP/2.4.1-test；用完调用 cleanup。 */
export function makeF1DfpFixture() {
  const source = JSON.parse(readFileSync(join(FIXTURES, "svd", "flat", "device", "f1", "svd", "103.json"), "utf8"));
  const root = mkdtempSync(join(tmpdir(), "dsh-f1-dfp-fixture-"));
  const dir = join(root, "Keil.STM32F1xx_DFP", "2.4.1-test");
  mkdirSync(join(dir, "SVD"), { recursive: true });
  writeFileSync(join(dir, "pack.zip"), Buffer.from([0]));
  const peripherals = source.peripherals.map((peripheral) => {
    const registers = peripheral.registers.map((register) => {
      const fields = register.fields.map((field) =>
        `<field><name>${xml(field.name)}</name><bitOffset>${field.bitOffset}</bitOffset><bitWidth>${field.bitWidth}</bitWidth></field>`).join("");
      return `<register><name>${xml(register.name)}</name><addressOffset>${register.addressOffset}</addressOffset><size>${register.size}</size>` +
        `<access>${xml(register.access)}</access>` + (fields === "" ? "" : `<fields>${fields}</fields>`) + `</register>`;
    }).join("");
    return `<peripheral><name>${xml(peripheral.name)}</name><baseAddress>${peripheral.baseAddress}</baseAddress><registers>${registers}</registers></peripheral>`;
  }).join("");
  writeFileSync(join(dir, "SVD", "STM32F103xx.svd"),
    `<device><name>${xml(source.device)}</name><peripherals>${peripherals}</peripherals></device>`, "utf8");
  writeFileSync(join(dir, "pack.pdsc"),
    '<package><devices><family Dfamily="STM32F1"><device Dname="STM32F103C8"><debug svd="SVD/STM32F103xx.svd"/></device></family></devices></package>', "utf8");
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    schema: 1,
    pack: "Keil.STM32F1xx_DFP",
    version: "2.4.1-test",
    sourceUrl: "fixture",
    packBytes: 1,
    packSha256: "fixture",
    pdsc: "pack.pdsc",
    fetchedAt: "2026-12-22T00:00:00.000Z",
    svds: ["SVD/STM32F103xx.svd"],
    algorithms: [],
    dbgconfs: [],
  }), "utf8");
  return { root, dir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
