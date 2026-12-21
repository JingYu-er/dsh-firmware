# Provider 接口（API v1）

`dsh-firmware` 的核心层只负责装配。芯片平台实现 `FirmwareProvider`，通过注册表接入工具；当前内置 STM32（完整支持）与 ESP32（ESP-IDF，初始实验性支持，细节见 [esp32.md](esp32.md)）。

运行时入口由 `package.json` 导出：

```js
const firmware = await import("dsh-firmware/providers");
const registry = firmware.createBuiltinProviderRegistry();
console.log(registry.list());
console.log(await registry.detectProject("D:/path/to/project"));
```

源码入口是 `src/providers/index.ts`，对应编译产物 `lib/providers/index.js`。

## 契约

`FIRMWARE_PROVIDER_API_VERSION` 当前为 `1`。`FirmwareProvider` 包含：

| 字段或方法 | 说明 |
| --- | --- |
| `apiVersion` | 必须等于 `1`；不兼容版本在注册时拒绝。 |
| `id` | 小写稳定标识，只允许小写字母、数字、连字符，例如 `stm32`。重复 id 拒绝注册。 |
| `displayName` / `vendor` / `description` | 展示用元数据，不允许为空。 |
| `capabilities` | 实现的能力列表，无重复。只声明已实现能力，不预填尚未支持的平台能力。 |
| `publicToolNames` | 可选映射：provider 原生工具名到 `firmware_*` 公共名。只给真正与芯片无关的工作流声明。 |
| `legacyPublicAliases` | 可选布尔。原生名已是旧命名时设为 `true`（STM32），保留原名并把描述标明为旧别名；新 provider 省略，原生名仍是正式工具名。 |
| `detectProject(projectDir, { signal })` | 只读识别工程。找不到返回 `null`；命中返回 `{ providerId, confidence, evidence }`。不得写文件或启动进程。 |
| `register(ctx)` | 把 provider 的工具注册到 `ctx.tools`。注册表收集定义后统一安装，并按需暴露旧名兼容别名。 |

完整 TypeScript 声明见 `src/providers/contract.ts`。能力值的闭合集合见 `FirmwareCapability`。它只用于展示和后续能力选择；当前模型可见工具以实际注册定义为准。

## STM32 provider

- `id: "stm32"`
- `vendor: "STMicroelectronics"`
- 工程识别证据：
  - `.dsh-firmware/project.json` 为合法插件工程清单，`confidence: 1`
  - `dsh-stm32.conf` 存在，`confidence: 1`
  - 根目录存在 `.ioc` 文件，`confidence: 0.9`
- 只有 CMake 工程不识别成 STM32；目录不存在、不可读或已取消返回 `null`。
- 注册 41 项原生能力，由 `src/providers/stm32.ts` 的 `registerStm32Tools` 集中转交既有 `src/tools/*` 实现；不复制引擎逻辑。

## ESP32 provider

- `id: "esp32"`，`displayName: "Espressif ESP32"`，声明实际存在的 doctor/toolchain-install/project-create/build/flash/debug/register-read/watch/asset-cache/serial/firmware-package 能力；不声明图形化配置 `ioc`。
- `detectProject` 只认引用 ESP-IDF `project.cmake` 的根 CMake 工程（有 sdkconfig 时置信度更高）；普通 CMake 不猜测。
- 注册 21 个原生入口：基础 11 项 `esp32_target_facts`、`esp32_target_matrix`、`esp32_env_install`、`esp32_doctor`、`esp32_probe`、`esp32_assets`、`esp32_project_create`、`esp32_project_info`、`esp32_build`、`esp32_flash`、`esp32_logs`；配置/分区/OTA 4 项 `esp32_config`、`esp32_project_ops`、`esp32_partition`、`esp32_ota_package`；调试 3 项 `esp32_debug_session`、`esp32_debug_eval`、`esp32_debug_stop`；观测 3 项 `esp32_crash_decode`、`esp32_trace`、`esp32_debug_watch`。逐项职责、默认安全语义和真实验收范围见 [ESP32 provider](esp32.md)。
- `publicToolNames`：`esp32_doctor → firmware_doctor`、`esp32_build → firmware_build`、`esp32_flash → firmware_flash`、`esp32_debug_session → firmware_debug_session`、`esp32_debug_eval → firmware_debug_eval`、`esp32_debug_stop → firmware_debug_stop`；21 个 `esp32_*` 原生名全部保留为正式入口。
- 只有确实实现且语义对齐的这 6 项参与共享路由；`esp32_trace`/`esp32_debug_watch` 不等同 STM32 RTT/wave 或硬件 watch，`esp32_debug_run` 尚不存在，项目导出也仍只有 STM32 实现，因此不声明这些公共入口。

## 公共工具名

注册表按 provider 的 `publicToolNames` 生成定义：

1. `firmware_*`：推荐名称，可见于模型工具列表、帮助和技能提示。
2. 原 `stm32_*`：兼容别名，描述明确标为旧名；直接调用 STM32 原生实现，不经过自动分派。
3. 新 provider（ESP32）的 `esp32_*`：正式原生名，直接调用自己的实现；与 `firmware_*` 自动路由使用同一份底层定义。

当前有 16 个公共名。其中 `firmware_doctor`、`firmware_build`、`firmware_flash`、`firmware_debug_session`、`firmware_debug_eval`、`firmware_debug_stop` 被两家同时声明，变成共享路由；其余 10 个仍由 STM32 provider 单一声明（`firmware_serial` 的串口桥本身不依赖 STM32，但当前归属/文档入口仍是 STM32）：

| 公共名 | 兼容旧名 / 原生入口 | 可自动分派 |
| --- | --- | --- |
| `firmware_doctor` | `stm32_doctor`、`esp32_doctor` | **stm32 / esp32** |
| `firmware_project_export` | `stm32_project_export` | 否，直接调用 STM32 |
| `firmware_build` | `stm32_build`、`esp32_build` | **stm32 / esp32** |
| `firmware_flash` | `stm32_flash`、`esp32_flash` | **stm32 / esp32** |
| `firmware_debug_run` | `stm32_debug_run` | 否，仅 STM32 |
| `firmware_debug_session` | `stm32_debug_session`、`esp32_debug_session` | **stm32 / esp32** |
| `firmware_debug_eval` | `stm32_debug_eval`、`esp32_debug_eval` | **stm32 / esp32** |
| `firmware_debug_stop` | `stm32_debug_stop`、`esp32_debug_stop` | **stm32 / esp32** |
| `firmware_serial` | `stm32_serial` | 否，通用串口桥直接调用 |
| `firmware_wave` | `stm32_wave` | 否，仅 STM32 当前实现 |
| `firmware_wave_action` | `stm32_wave_action` | 否，仅 STM32 当前实现 |
| `firmware_pdf_read` | `stm32_pdf_read` | 否，文档读取直接调用 |
| `firmware_datasheet_fetch` | `stm32_ds_fetch` | 否，资料缓存直接调用 |
| `firmware_datasheet_list` | `stm32_ds_list` | 否，资料缓存直接调用 |
| `firmware_datasheet_lookup` | `stm32_ds_lookup` | 否，资料缓存直接调用 |
| `firmware_part_search` | `stm32_part_search` | 否，器件搜索直接调用 |

以下 25 个 STM32 专用工具不改名，也不提供 `firmware_*`：

`stm32_env_install`、`stm32_project_create`、`stm32_generate`、`stm32_code_patch`、`stm32_ioc_inspect`、`stm32_ioc_plan`、`stm32_ioc_apply`、`stm32_ioc_verify`、`stm32_regs_read`、`stm32_watch`、`stm32_rtt`、`stm32_canvas`、`stm32_assets`、`stm32_cache`、`stm32_dfp`、`stm32_download`、`stm32_firmware_install`、`stm32_layout_fix`、`stm32_board_info`、`stm32_route_plan`、`stm32_sch_read`、`stm32_sch_pins`、`stm32_sch_check`、`stm32_sch_to_ioc`、`stm32_sch_review`。

内置 registry 共注册 **78 个不重名工具**：STM32 的 16 个原生命名（现为兼容别名）+ 10 个 STM32 独有的公共名 + 25 个 STM32 专用名 = 51 个直接登记；ESP32 的 21 个原生入口 + 6 个共享公共路由 = 27 个。斜杠命令 `stm32-*` 仍保持原名称。命名表在 `src/providers/public-tools.ts`。

### 共享路由如何选 provider

1. 显式 `provider: "stm32" | "esp32"` 优先级最高；随后只按该 provider 的真实 parameter schema 校验，专属参数不会转给另一家或被悄悄忽略。
2. 未指定时取 `projectDir`（缺省为宿主会话 workingDirectory，再退回进程 cwd），对各候选调用只读 `detectProject`。唯一最高置信度者胜出；同分、多个命中或某个 detector 报错时拒绝，不猜。
3. 已识别到工程但参数不属于该 provider 时直接报路由失败，不转而调用另一家。例如 ESP-IDF 工程上 `firmware_flash` 不传 `port` 会在启动任何烧录进程前被拒绝；给 ESP32 `firmware_doctor` 传数字 `port`（STM32 的 gdb 端口）也会被拒绝。
4. 没有任何候选识别出工程时，才用参数形状判唯一兼容者（例如显式 `port:"COM6"` 只能是 ESP32）。若多家都兼容则稳定回退到首个声明者（内置为 STM32），保留旧版 `firmware_doctor {}` 等无工程用法。

路由的工具描述与参数是各家 schema 的并集：同一约束共用；冲突用 `oneOf`（`firmware_doctor.port` 为 STM32 的 number 或 ESP32 的 string，并在 description 保留各自含义）；必填只在所有候选都要求时保留。返回值保留选中 provider 的原生报告字段，只额外加 `provider`；数据仍写入各家原目录/缓存。路由调用记一次公共工具事件，不重复计原生事件。

## 注册、冲突与卸载

`FirmwareProviderRegistry.use(provider)` 校验契约与唯一 id，返回卸载函数。`activate(ctx)` 的行为：

1. 用隔离的收集器执行 provider 注册，不立即把原始定义交给宿主；`publicToolNames` 声明了未注册的原生工具即失败。
2. 单一声明的公共名直接生成 `firmware_*`（旧命名 provider 同时保留 `stm32_*` 兼容别名）；多个 provider 声明同名公共名时，原生定义正常登记，等全部候选都就绪后只注册一个共享 `firmware_*` 路由器。
3. 不同 provider 仍不得注册同名原生工具；未经 `publicToolNames` 声明的重名仍拒绝，已成功且独立的先前 provider 保持不动。
4. 若 provider 抛错或宿主拒绝注册，撤销本 provider 本轮已登记的全部原生工具和它完成的共享路由；未就绪的共享公共入口不留下半套。
5. 共享路由按候选 **owners 引用计数**卸载：先退任意一家，公共入口继续服务剩余可用候选且拒绝已退出的 `provider`；最后一家退出才真正注销路由器。重复 dispose 幂等。

## 新增 provider

1. 新建独立模块实现 `FirmwareProvider`，给出真实能力、只读 `detectProject` 与 `register`。
2. 若平台工具调用共享引擎，复用现有纯函数；厂商专有概念保留自己的工具前缀。
3. 只为跨厂商语义成立且已真实实现的工具声明 `publicToolNames`。重名公共能力由注册表自动生成路由，新的同名工具必须能用统一语义覆盖各 provider 的 schema/输出；暂时不能共享就只声明自己的原生名。
4. 在 `src/providers/registry.ts` 的内置列表注册。当前没有外部动态加载或跨插件服务发现。
5. 至少验证：工程识别正反例、注册数量、唯一性、失败回滚、别名与公共名调用结果一致、原有 STM32 工具全部保留。
