# 官方上游派生的数据资产与仓库保存的 .ioc 模板

插件不依赖自建资产仓，也不维护芯片事实、芯片支持表或 SVD 快照。首次真正用到某族时，设备事实从官方/上游现场生成并写入本机缓存。所有 STM32 型号（包括 F1）的外设树、寄存器符号与中断名校验统一使用该型号对应的 Keil CMSIS DFP 中的 SVD：创建 STM32 工程时预取该型号 DFP，打开外设树/使用寄存器符号只是二次确认，首次缺缓存时再按型号自动下载并缓存，之后离线复用；不再回退 F1 精简表。**非 F1 HAL 的 `.ioc` 族模板仍保存在
仓库 `assets/ioc/family/` 并随 npm 包发布**，直接于创建工程时使用，不再现场调用 CubeMX 生成模板。

运行期派生入口是 `src/engine/data-assets.ts`，纯派生逻辑在
`src/engine/derive-device-facts.ts`。`assets/ioc` 的读取入口是 `src/engine/scaffold.ts`
的 `assetsFamilyIocText`。旧 CMSIS 设备头 / 启动文件 / 内核头仍由 `stm32_cache` 与
`register-template` 管理。两类缓存共用根目录，索引条目不同：运行期派生数据是
`upstream:<逻辑路径>`，CMSIS 模板是 `cmsis:<族>:<line><档>`。

## 发布与运行时读取的内容

| 位置 | 内容 | 来源 | 何时读取 |
| --- | --- | --- | --- |
| `assets/ioc/family/<族>.ioc` | 20 个非 F1 HAL 族的已验证基础 `.ioc` 模板 | 本仓库保存的历史真实 CubeMX 生成模板，小体积源码资产 | 创建非 F1 HAL 工程时直接读取；fs 读取，无网络、无缓存写入 |
| `assets/ioc/minimal/<器件>.ioc` | F1 的 14 个参考模板 | 本仓库保存 | 参考/测试用途，核心运行路径不必读取 |
| `assets/templates/family/*.ioc` | 模板的仓库原始输入（21 个，含 WB 等） | 本仓库保存 | 仅开发查看；不在 npm 包内 |
| `assets/device/**`、`assets/manifest.json`、`assets/device/f1/svd/**` | 不发布、不读取 | 旧快照已移到 `test/fixtures/upstream-derived` | 仅离线测试兼容/旧值比对，运行时忽略 |
| `upstream/device/<族>/chips.json` | CPN、启动文件、设备宏、设备头、Flash / RAM、引脚数、封装与跳过项 | 运行时从 ST 官方上游派生 | 首次实际使用该族 |
| `<LOCALAPPDATA>/dsh-stm32/dfp/<pack>/<version>/` | Keil CMSIS DFP 包缓存（PDSC、SVD、FLM、dbgconf 等） | 按型号从 `https://www.keil.com/pack/` 下载 `.pdsc` 与 `.pack`，首次之后只读缓存 | **创建 STM32 工程时预取**；外设树、`stm32_regs_read` 符号/位域、`stm32_ioc_plan` 中断名校验只读已缓存 DFP（缺缓存时前两者会按型号自动补下载）；`stm32_dfp` 显式管理 |
| `upstream/device/f1/svd/<line>.json` | 已退役的 F1 精简表兼容产物（不是运行期来源） | 旧 cmsis-svd-data 解析脚本/显式 `ensureSvdForLine` 历史接口 | 不参与外设树、寄存器读取或规划；仅旧资产工具/历史兼容测试可显式访问 |

运行时不预取全量芯片，只在创建工程时按该型号按需预取一个 DFP；没有静态 `chips.json` 或会参与运行期 SVD 的精简表。CMSIS 原始 XML、头文件、
启动文件与链接脚本仍由另一条缓存通道按型号取，不属于派生表。F1 HAL 的专用基础模板仍在
`templates/scaffold/demo.ioc`；非 F1 直接使用仓库 `assets/ioc/family`。

## 上游事实与 SVD 的派生规则

- **芯片型号与容量档**从 ST 官方 MCU XML 的 `RefName`、`Package`、`Flash`、`Ram` 展开；
  启动文件、设备头与设备宏必须同时存在于官方 CMSIS 仓的清单，否则记入 `skipped`，不猜。
  F1 的 RAM 以官方链接脚本的 `MEMORY` 为准（低容量 x6 档沿用 XML 的 `<Ram>`），Flash 以 XML 档位为准。
  H7/U5 等按官方链接脚本的已知映射同样只做解析，不把最大值套给所有容量档。
- **运行时严格解析**：芯片事实写 `chips.json`（schema 2，带 `generatedBy`、来源仓库/ref/commit、
  原始文件与跳过原因）。STM32 SVD 由严格 XML 解析器直接读取所选缓存 DFP 中该器件继承到的 `<debug svd>`（family → subFamily → device 合并，`Dname` 的 `x` 通配）；DFP 自身缺 SVD 时直接失败，不借别的型号表。旧 F1 精简表解析器只保留给历史测试/脚本。
- **`.ioc`** 是仓库内可审查、可更新的模板，不再由运行时临时生成；缺模板时直接报插件缺件，
  不拿 F1 模板改型号，也不回退网络下载。

## 上游来源与获取顺序

- 事实：<https://github.com/STMicroelectronics/STM32_open_pin_data>（ST 官方，BSD-3-Clause）
  与 `https://github.com/STMicroelectronics/cmsis-device-<族>`（ST 官方，Apache-2.0；保留各目录 NOTICE）。
  从 `master` 的 GitHub tree API 读取当前 commit/文件清单，再经 jsDelivr / Fastly / GitHub raw
  取原始 XML 与清单；F1 的官方 linker 文件同样从 CMSIS 仓取。
- SVD：所有 STM32 系列统一按实际型号使用 Keil CMSIS DFP（`https://www.keil.com/pack/`）里的 `<debug svd="...">`。创建工程时预取一个 DFP，例如 `STM32C031F6P6` 自动解析到 `Keil.STM32C0xx_DFP`；缓存根默认 `%LOCALAPPDATA%\dsh-stm32\dfp`（可 `DSH_STM32_DFP` 覆盖）。不维护型号/SVD 清单，也不要求先安装 Keil MDK；PDSC 里的 family → subFamily → device 继承与 `Dname` 的小写 `x` 通配由解析器处理。若 DFP 里该器件没有匹配 SVD，明确失败，绝不拿同包第一份 SVD 顶替。
- 历史兼容：<https://github.com/cmsis-svd/cmsis-svd-data> 的 F1 精简表解析只保留旧脚本/旧 API，运行期不再读取或回退。
- 下载失败时记录每条候选原因并对 403/429/临时网络错误退避重试；并发限制为两路。
  上游没有固定到我们维护的不可变标签：使用官方当前 `master`，缓存与索引记录实际取得的
  tree sha / 各文件 URL 和 sha256 供复核。上游变化后最多 24 小时刷新到新数据。

## 校验、缓存与离线

- 运行期缓存位置 `<DSH_STM32_CACHE>/upstream`，默认根 `%LOCALAPPDATA%\dsh-stm32\cache`。
  `.ioc` 模板不在这个缓存里，它是仓库/包内源码，不需要也不接受 `stm32_assets prune` 管理。
- 生成完成后先写缓存临时文件，再登记 `CacheEntry(kind:"data")`：包含逻辑路径、字节数、
  真实 sha256、源 URL、生成时间、来源与许可说明。`fresh` 有效期为 24 小时。
- 每次使用读取缓存文件、最后修改时间、字节数与 sha256；损坏则重建，命中且新鲜时不联网。
  `DSH_STM32_REFRESH=1` 或请求 `refresh:true` 强制刷新；刷新失败但旧缓存有效时继续用旧缓存，
  返回信息说明是回退，不把它伪装成新生成。文件成功落盘后由 loader / parser 实装验证。
- `DSH_STM32_OFFLINE=1` 或 `download:false` 时不联网：仅可复用已经存在且校验通过的事实/SVD/DFP；
  无缓存明确失败（`offline` / `missing` 等）。仓库保存的 `.ioc` 模板离线照常可用。
- `DSH_STM32_ASSETS` 只保留给离线测试显式指定历史夹具；生产默认值为空，运行时忽略仓库里的任何快照。

## 触发、查看与清理

- `withToolEvents` 在执行工具前调用 `prefetchDataAssetsForTool`：从型号/族与工程 `.ioc` 找所需族，只补当前族事实；不再预取旧的 F1 SVD，也不预取 `.ioc` 模板。
- 外设树与寄存器符号的 SVD 由 `prepareSvdForChip` 按实际型号准备：创建 STM32 工程成功后先预取该 mcu 的 DFP（HAL 与寄存器路线都走）；之后 Web API `/svd/tree`、`stm32_regs_read` 先读缓存，缺缓存才再调用按型号下载。`stm32_ioc_plan` 只用已缓存 DFP 读中断表，离线缺缓存时跳过校验并说明。下载失败或离线时保留原因，不回退旧 F1 表或别的型号。
- `stm32_assets action=list`：列出已生成的事实/SVD、状态（valid / broken）、来源、
  生成时间、是否新鲜；空缓存是尚未使用，不是缺安装，也不列仓库 `.ioc` 模板。
- `stm32_assets action=verify`（`refresh` 为兼容别名）：校验已生成文件；`prune` 清空
  `cache/upstream` 与对应索引。`stm32_cache list/verify/purge` 同样能显示与清理这些条目。
- `stm32_cache action=fetch mcu=...` 可显式提前生成该族事实（仍会为该芯片准备 CMSIS 模板）。

## 测试、发布与历史夹具

- `test/data-assets-units.test.mjs`：离线假 fetch 覆盖官方模型派生、F1 XML+官方 linker、
  缓存命中零请求、坏缓存重建、刷新失败回退、离线零请求、SVD 上游 XML 严格解析、
  按工具预取，以及 `.ioc` 模板直接从仓库读取且不进入运行期缓存。
- `test/dfp-units.test.mjs`：离线假 fetch 覆盖 PDSC 的 family/subFamily/device 属性继承、C0 的 `Dname` 通配匹配、按需首次下载并缓存、缓存命中不再联网、离线缺缓存不联网、DFP 器件无 SVD 时禁止误用同包第一份 SVD、F1 即使有旧精简表夹具也不回退，以及 `/svd/tree` 首次下载与第二次纯缓存的 HTTP 路径。`test/svd-dfp-fixture.mjs` 是把旧 F1 紧凑夹具转成临时 DFP 缓存的离线测试辅助；`test/run-units.mjs` 把默认 DFP 根指到空临时目录，杜绝读到开发机真实缓存。
- `test/project-create-dfp-units.test.mjs`：建工程预取的四项离线回归——已有缓存时报告已缓存且不联网、离线缺缓存不回滚已建工程而是写「DFP：未就绪」警告、失败工程不触发预取、HAL 与寄存器两个成功分支都调用预取。
- `test/assets-units.test.mjs`：历史资产引擎兼容测试与 `stm32_assets` 工具契约；
  历史完整快照仅在 `test/fixtures/upstream-derived`，由 `run-units.mjs` 显式指给旧测试，
  不是运行时资产。默认生产路径不读取它。
- 真实验收（开发时手动）：真实网络生成 F4/F1 设备事实（旧的 F1 精简 SVD 只作历史兼容对照）；用新事实真实建 F1 寄存器工程与 F4 HAL 骨架（读取仓库 `assets/ioc/family/F4.ioc`）。另外在空临时 DFP 缓存下实际向 Keil 下载 `Keil.STM32C0xx_DFP@2.4.0` 并读到 `STM32C031`（27 个外设）；有真实缓存时用 `STM32C031F6P6` 读回 18 个裁剪后外设（CubeMX DB 隐藏 9 个），`STM32F407VGT6` 读到正确的 `STM32F407`（76 个外设），`STM32F103C8T6` 从 DFP 读到 `STM32F103xx`（53 个外设）。不把这些缓慢网络测试放进离线套件。
- `scripts/pack-smoke.mjs` 从 npm tarball 解包：包内必须有 `assets/ioc/family/*.ioc` 与运行时
  `scripts/assets/svd-f1.mjs`，但不得有 `assets/device`、`assets/templates`、`assets/manifest.json`
  或现场生成器；用解包代码对官方假上游派生 F1 事实并建一次寄存器工程。
  `scripts/pack-size.mjs` 只允许 `assets/ioc/**`，拒绝其他 `assets/**` 进入 tarball。
- `scripts/assets/build-assets.mjs`、`family-assets.mjs` 是历史上的离线生成器/研究脚本，
  不参与运行时与发布构建；`.ioc` 模板原样随仓库保存，不要求反复生成或更新。

## ESP32 target 事实

与 STM32 的上游派生分开，ESP32 的 target 事实源是本机已安装的 ESP-IDF，产物在
`%USERPROFILE%\.dsh-firmware\esp32\targets\<IDF版本>\<target>.json`（可用
`DSH_ESP32_HOME` 覆盖）。`esp32_target_facts` 只读 `tools/cmake/version.cmake`、
`tools/idf_py_actions/constants.py`、`tools/cmake/toolchain-<target>.cmake`、
`components/soc/<target>/include/soc/soc_caps.h` 与 `soc.h`；缓存保存版本、架构、工具链前缀、
可安全解析的数值宏、未求值宏名单、成对地址区间、5 个源文件的字节数/SHA-256 和完整性摘要。
缺少源、preview target、无法解析的宏表达式不补默认值。`esp32_probe` 另从已安装 esptool 的
`targets/*.py` 官方名称字典归一化实际芯片，名称不明或歧义时不猜。`esp32_assets clear` 会连同
旧 IDF 元数据和板级事实一起清掉 ESP32 专属派生缓存，不触碰 STM32 缓存。

## 许可与第三方归属

仓库 `assets/ioc` 中保存的 CubeMX 生成 `.ioc` 模板随 npm 包发布；代码模板
`templates/register/`、`templates/scaffold/` 亦随包。CubeMX 生成的 `Core/Src/syscalls.c`、
`sysmem.c` 保留各自头部的许可声明。运行期向官方上游取到的 XML、CMSIS 头/启动文件/链接脚本
和 SVD 原始文件不进入 npm 包，落在用户本机缓存；来源 URL、sha256、许可与生成器版本写入
缓存索引和 NOTICE 对应说明。完整归属见仓库根 `NOTICE`。
