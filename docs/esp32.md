# ESP32 provider

ESP32 是 `dsh-firmware` 的第二个内置 provider，使用 Espressif 官方 ESP-IDF。
当前覆盖已安装 ESP-IDF v5.5.7 声明的 **10 个正式 target 与 2 个预览 target** 的官方事实、工程创建与编译；**硬件实机验收仍只有经典 ESP32-D0WDQ6 + 4 MB + CH340（曾枚举为 COM6，2026-12-22 补测为 COM5）**，不把“官方编译支持/已编译”写成“全系板卡已实机验收”。

## 代码写作 SKILL（esp32-workflow）

插件运行时会注册第二个随包 SKILL：`esp32-workflow`（与 `stm32-workflow` 并列，不替换它），给 ESP-IDF 工程写代码前加载。它把 `main/` 只做入口与 `components/` 下的 `app_` / `svc_` / `drv_` 三层、组件 CMake 的 `REQUIRES`/`PRIV_REQUIRES`、`esp_err_t` 错误处理、FreeRTOS/ISR/内存纪律、`esp32_config` 与 `esp32_partition` 事务、build→flash→logs 的验收证据写成硬规范，并明确：没有 ESP32 版 `esp32_debug_run`、不做 Flash encryption/secure boot/eFuse、其它 target 的编译通过不等于实机验收。主机端新增 skill 注册后需要重启 DSH 才能加载新脚本；注册代码在 `src/skill/esp32-workflow.ts`，由 `src/index.ts` 与 STM32 skill 一同注册。

## 当前能力

| 工具 | 作用 |
| --- | --- |
| `esp32_target_facts` | 从已安装 IDF 官方源现场派生目标架构、工具链前缀、`soc_caps.h` 数值宏、CPU/外设/无线能力与 `soc.h` 地址区间，按版本/target 缓存并校验源哈希 |
| `esp32_target_matrix` | 动态发现正式/预览硬件 target、架构、SoC 文件、目标编译器、esptool 探测别名、已缓存事实与实机验收范围；`linux` 主机预览单列，不算 MCU |
| `esp32_env_install` | 规划/安装官方 ESP-IDF；已有安装时可显式补装 targets。默认只出计划，`dryRun:false, confirm:true` 才下载或安装；固定 tag |
| `esp32_doctor` | 定位 IDF、运行 `export.ps1`，检查版本、受管 Python、esptool、与 target/架构对应的 GCC/CMake/Ninja；支持正式/预览 target、可探测板卡并核对一致性 |
| `esp32_probe` | 用 IDF 的 esptool 读取芯片、revision、MAC、晶振、Flash 容量；用已安装 esptool 的官方名称集合归一化 IDF target，写入 ESP32 派生缓存 |
| `esp32_assets` | 刷新、校验、查看或清理 ESP32 缓存；`refresh` 从官方 `idf.py --version/--list-targets` 取元数据，`verify` 校验来源、板卡与 target 事实 |
| `esp32_project_create` | 用 `idf.py create-project`、`set-target` 创建真实工程；正式/preview 自动加/不加 `--preview`，未知 target 拒绝；空目录限定 |
| `esp32_project_info` | 只读识别工程、target、sdkconfig 与构建产物 |
| `esp32_build` | 调用 `idf.py build`（预览 target 加 `--preview`），返回退出码、耗时、编译器诊断、ELF/BIN/MAP/分区表与 Flash/RAM 占用 |
| `esp32_flash` | 调用 `idf.py -p PORT -b BAUD flash`；成功需要 `Hash of data verified` 等校验证据，只有退出码 0 不算 |
| `esp32_logs` | 通过共享串口桥抓取启动日志，可选 RTS 复位；识别 ROM/应用/panic 标志 |
| `esp32_config` | `sdkconfig` / `sdkconfig.defaults` 事务：`get/set/unset/diff/backup/list/restore/validate`；保留注释与 CRLF，可选语法检查或官方 `idf.py reconfigure` |
| `esp32_project_ops` | 官方 `idf.py clean/fullclean/size/reconfigure` 封装；默认仅预览，真实执行需 `apply:true`，`fullclean` 另需 `confirm:"FULLCLEAN"` |
| `esp32_partition` | 无图形分区规划/CSV 解析校验/事务写盘/官方 `idf.py partition-table` 校验；检查对齐、重叠、越界、NVS/otadata、OTA 槽等规则 |
| `esp32_ota_package` | 从真实已构建 app `.bin` 打包 OTA 发布物与 manifest；校验 ESP 镜像头/芯片/哈希/包一致性；仅只读验证已有签名，不生成密钥或签名 |
| `esp32_debug_session` | 真实 OpenOCD + GDB/MI 会话（Xtensa 与 RISC-V）；按 target 选 GDB，配置缺失不猜板型，端口探测、租约和 turn/end 清理 |
| `esp32_debug_eval` | 在有租约的会话内执行白名单 GDB/MI/CLI 命令、只读表达式、寄存器/栈/内存/断点与受控有限写寄存器/内存；拒绝 shell/load/efuse 等危险操作 |
| `esp32_debug_stop` | 幂等关闭 ESP32 调试会话并释放 GDB/OpenOCD |
| `esp32_crash_decode` | 解析 Xtensa/RISC-V panic、abort/assert、看门狗、栈溢出/金丝雀、backtrace 与 ANSI 日志；按需用官方 addr2line/gdb 对真实 ELF 符号化 |
| `esp32_trace` | 串口日志/过滤增量跟踪会话，或经 OpenOCD telnet 发送官方 `esp apptrace` 采原始跟踪流；不抢占其他串口会话、不伪造采集成功 |
| `esp32_debug_watch` | 显式 GDB remote `port` 或 `host:port`，短生命周期 GDB/MI 逐项求值变量/寄存器，可选多次采样/间隔；不自动启动 OpenOCD，默认采样后恢复目标 |

ESP-IDF 的工具链（GCC、GDB、OpenOCD、esptool、CMake、Ninja、Python 环境）及
`IDF_TOOLS_PATH` 下的包缓存都由官方 `install.ps1` / `idf_tools.py` 管理。插件不重打包
这些资产，也不手写一套烧录地址表。

## 安装与探测

默认安装位置为 `D:\Espressif\esp-idf`，工具链目录 `D:\Espressif\espressif-tools`。
插件也识别 `idfPath` 参数、`IDF_PATH` 以及常见的 Espressif 安装目录。

先看计划（不下载）：

```json
{ "esp32_env_install": { "targets": ["esp32"] } }
```

确认后：

```json
{ "esp32_env_install": { "targets": ["esp32"], "dryRun": false, "confirm": true } }
```

下载走官方 ESP-IDF installer；在中国网络可通过 `IDF_GITHUB_ASSETS=dl.espressif.cn/github_assets`
使用 Espressif 镜像（工具默认如此，可由环境变量覆盖）。安装完先调用 `esp32_doctor`，
它返回的路径/版本/缺失项才是当前机器的真实状态。

查看缓存：

```json
{ "esp32_assets": { "action": "list" } }
```

ESP32 派生缓存默认在 `%USERPROFILE%\.dsh-firmware\esp32`，可用 `DSH_ESP32_HOME` 覆盖。
它不写入或清理 STM32 的 `.dsh-firmware` / `~/.dsh-firmware` 数据。

## Target 官方事实与一致性

ESP-IDF 负责编译、链接与烧录；插件在需要查询或核对 target 时，只从本机已安装的官方源读取事实：

- `tools/cmake/version.cmake` 的版本、`tools/idf_py_actions/constants.py` 的 `SUPPORTED_TARGETS` 与 `PREVIEW_TARGETS`、`tools/cmake/toolchain-<target>.cmake` 的工具链前缀。
- `components/soc/<target>/include/soc/soc_caps.h` 能安全求值的数值字面量宏；宏表达式不执行，列入 `unparsedSocCapMacros`，不算成默认值。
- `components/soc/<target>/include/soc/soc.h` 成对的 `*_LOW` / `*_HIGH` 地址定义。它们是官方地址区间，**不是实际可用 RAM/Flash 容量**。
- `esp32_probe` 的 target 归属只来自 IDF 已安装 esptool 的 `targets/<target>.py`（`CHIP_NAME` 与 `chip_name` 字典）。例如 `ESP32-D0WDQ6 → esp32`、`ESP32-S3 (QFN56) → esp32s3`；未知名字或歧义名称不按前缀猜。

`esp32_target_facts { "target": "esp32" }`（`refresh` 可强制重建）保存到
`%USERPROFILE%\.dsh-firmware\esp32\targets\<IDF版本>\<target>.json`。每个事实带 5 个源文件的
SHA-256、总字节数和完整性摘要，文件还记录 IDF 版本/根目录、架构、工具链前缀及解析时间。
缓存命中要求文件摘要、IDF 版本和当前源哈希均一致；损坏、旧源或缺失时重读官方文件并对账。
`esp32_assets { "action": "verify" }` 同时校验板级事实、IDF 元数据与全部 target 事实。

`esp32_project_info`、`esp32_build`、`esp32_flash` 和带 `projectDir` 的 `esp32_doctor`
现在会附带四类只读核对：工程 `CONFIG_IDF_TARGET` 与已安装 IDF 的 target 事实（预览会明确标注）、工程
`CONFIG_IDF_TARGET_ARCH` 与 target 声明架构、实际探测板卡归一化 target、工程
`CONFIG_ESPTOOLPY_FLASHSIZE` 与实测 Flash 容量。每项是 `pass` / `warning` / `unverified`（`[一致]` / `[不一致]` / `[未验证]`）；缺少事实不会变绿，板卡或容量不一致会明确提示先停止烧录核对。核对只给证据，不自动改工程配置，也不改变编译/烧录原有的 `ok` 判定。旧板卡缓存没有归一化 target 时显示未验证，重新运行 `esp32_probe` 即可。

**范围声明：**官方源列出某个 target（正式或预览）说明该版本 IDF 提供其事实与构建定义；本轮已用它创建并编译各 target，详见矩阵验收。但这不代表 `dsh-firmware` 已在该芯片板卡实机验收。插件真机验收范围仍是经典 ESP32；其它 target 的报告会标明未实机验收。

## 全型号矩阵与预览 target

- 已安装的 ESP-IDF v5.5.7 在 `constants.py` 声明正式 `SUPPORTED_TARGETS` 10 项：`esp32`、`esp32s2`、`esp32s3`、`esp32c2`、`esp32c3`、`esp32c5`、`esp32c6`、`esp32c61`、`esp32h2`、`esp32p4`；预览 `PREVIEW_TARGETS` 中 `esp32h21`、`esp32h4` 有完整 target 文件，`linux` 是主机构建不是芯片，单列不进硬件矩阵。
- `esp32_target_matrix` 不维护第二份手写型号表：每次从安装源读列表、toolchain 前缀、SoC 文件和 export 后 PATH 中的 GCC/探测别名，分别报告 `preview`、`compilerAvailable`、`factsCached` 与 `hardwareValidated`。官方支持、本机文件齐备、编译器已装、实机验收是四种不同事实。
- 预览型号的 `esp32_target_facts` 返回 `preview:true` 并附提示；`project_create -> set-target -> build -> flash` 在调用官方 `idf.py` 时加 `--preview`，正式型号不加；没有出现在两个官方列表中的 target 在写工程前拒绝。`esp32_doctor` 从 target 架构和工具链前缀推导候选 GCC，不再写死经典 ESP32/少数型号。
- 本机实际安装官方工具链后实测：12 个 MCU target 的 target facts 全部派生成功（XTENSA `esp32`、`s2`、`s3`；RISC-V 其余），doctor 全部成功，Linux 不算 MCU。走插件真实工具定义 `esp32_project_create → esp32_build`：正式10项 + 预览 h21/h4 共 **12/12 创建、12/12 编译成功、0失败**，每项都有实际 ELF 与 app `.bin`；预览项返回 `listing:"preview"`，构建约118–178 s/项（本机 IDF v5.5.7）。**这是编译验证，不等于这些芯片已上板实机验收。**

## 无图形配置、分区与 OTA

- 不做 `.ioc` 式外设/时钟/引脚图形配置。`esp32_config` 只对真实 `sdkconfig(.defaults)` 文本做事务：`set` 可把 `# CONFIG_X is not set` 改成赋值，`unset` 按 Kconfig 处理，整批非法键/值拒绝；保留注释、未知行和 CRLF。`set/unset/restore` 默认预览，`apply:true` 才写；已有文件必须带当前 SHA-256（不存在可用 `absent`）防并发覆盖。写前备份在 `DSH_ESP32_HOME`（默认 `~/.dsh-firmware/esp32`）的 `config-backups/<projectHash>`，恢复校验归属/内容哈希。`validate` 默认离线语法检查，可调用官方 `idf.py reconfigure`；`offline:true` 不依赖 IDF。
- `esp32_partition` 生成/验证 IDF 风格 CSV，支持字节/`0x`/`K`/`M` 与常见 `nvs/phy_init/nvs_keys/factory/ota_N/otadata/storage/coredump` 名称推断；按 IDF `gen_esp32part.py` 规则检查表区、4K 数据/64K app 对齐、大小对齐、重叠/越界、唯一 otadata、NVS 最小空间、OTA 连续等大槽位。**Flash 容量未知就拒绝写入**；`write` 默认预览、已有文件需 hash、先备份，绝不手写二进制分区表；`idf-check`/`verifyWithIdf:true` 才调用官方生成器。
- `esp32_project_ops` 只封装官方 `clean/fullclean/size/reconfigure`；默认预览不 spawn，`apply:true` 执行，`fullclean` 需 `confirm:"FULLCLEAN"`。`size` 无构建产物会提前失败并给解释。
- `esp32_ota_package pack` 只复制真实已构建 app（优先 `flasher_args.json`），解析 24 字节 ESP image header（magic `0xE9`、segment count、entry、chip id、hash appended）并核对工程 target，写 `.bin` 与 `*.manifest.json`；同名不默认覆盖。manifest 记录包/构建源 SHA-256、镜像头解析结果与只读签名状态。`verify` 校验 manifest、文件归属与安全文件名、大小/哈希、magic/chip，并报告与当前构建差异；省略 `manifest` 时默认找 `outDir`（默认 `dist/ota`）唯一发布物，也可传 pack 返回的 `manifestPath`，若只传文件名则同时给同一 `outDir`。manifest 是完整性元数据不是数字签名；`verifySignature:true` 且提供只读 PEM `keyFile` 才调用官方 espsecure 验证已有签名，缺失如实标 `unavailable`。
- **硬性边界：**不做 Flash encryption、secure boot 密钥生成/烧录或任何 eFuse 写入；没有新增这些工具。调试白名单也拒绝 `monitor flash/efuse`。

## OpenOCD/GDB 调试

- `esp32_debug_session` 真实启动 OpenOCD 与 `gdb --interpreter=mi2`，按安装的 target facts 选 Xtensa 或 RISC-V GDB（`idf.py` 导出的 PATH 优先，再找 `IDF_TOOLS_PATH` 工具链包）。OpenOCD 只使用显式配置/参数或工程根 `openocd.cfg`；无法确定板型时列候选板配置并要求用户给出，不猜危险板型。
- 会话绑定进程租约（空闲默认 90 s、硬上限 10 min）；`esp32_debug_eval` 在会话里执行受控 GDB 命令/表达式，超时、取消、过期、`turn/end`、卸载都会终止子进程并清状态。`attach:true` 可连接已有远程 GDB server。
- `esp32_debug_eval` 白名单含运行控制、断点/观察点、`bt`、寄存器/局部变量/栈/内存读取、`print`/表达式，以及受控的寄存器与类型化内存写入；拒绝 shell/python/load/source、直接 `monitor flash/efuse`、换行注入和超长命令。`esp32_debug_stop` 幂等收尾。
- 共享入口 `firmware_debug_session`、`firmware_debug_eval`、`firmware_debug_stop` 已按工程自动分派 STM32/ESP32；`esp32_debug_run` 尚未实现，不声明 `firmware_debug_run` 支持 ESP32。`esp32_debug_watch` 是独立只读观察工具，**不是** STM32 硬件 watch 的共享等价物。
- 离线测试用真正可执行路径解析和受控假进程覆盖全链路；真实 OpenOCD 无对应探针时的失败诊断可复现。**没有用本机 COM6（CH340 串口）冒充 JTAG 探针**。S502 实机验收（经典 ESP32-D0WDQ6 rev v1.1 + 外部 J-Link V9 四线 JTAG，VTref≈3.28 V，WinUSB，OpenOCD v0.12.0-esp32-20260831，Xtensa GDB 17.1）：`interface/jlink.cfg` + `transport select jtag` + `adapter speed 1000` + `target/esp32.cfg`；两个 TAP 都是 `0x120034e5`，esp32.cpu0/cpu1 `Examination succeed`；构建产物 `Esp32DebugEngine` 的真实会话启动成功：`EspMiClient` 在连 target 前发 `-gdb-set remotetimeout 10`，`$pc=0x40083ee1 <esp_ptr_executable+5>`，`info threads` 列出 IDLE1/IDLE0/main/ipc1/ipc0，`bt` 读到 `prvIdleTask`/`vPortTaskWrapper`，`monitor resume` 后状态 running，`stop()` 正常释放 OpenOCD/GDB 且无残留进程。Windows 上 OpenOCD 的 J-Link 驱动需要 WinUSB 绑定（SEGGER 旧驱动下报 `No J-Link device found`）；本机曾临时切换驱动，SEGGER 原驱动为 `oem144.inf`。S502 经 `dev-bridge.cjs` 浏览器桥（8801→4659）在 `esp32-demo` 调试台实机点检：点击调试约 8.5 s 停 `app_main · main/esp32-demo.c:32`，显示 `config`/`__func__` 局部变量、`app_main→main_task→vPortTaskWrapper` 栈；继续→运行中，暂停→`cpu.c:64 esp_cpu_wait_for_intr`，复位→`monitor reset halt` 停空闲帧，停止/重开正常；第 42 行断点命中 `1×`，步过 42→43，43 行步入工程外函数后自动退回并标“工程外调用”；寄存器 `pc=0x400d8a9c`，`$pc` 值监视，点栈帧可打开源码。清理后无 OpenOCD/GDB 残留。未实机逐项验收变量/内存写入、条件断点、硬件观察点、步出、断线恢复及全部按钮。

### 调试台面板

- 调试台以 `GET /dsh-stm32/api/console/provider?projectDir=…` 识别工程，只有根 CMake 明确是 ESP-IDF 工程才切到 ESP32；识别完成前显示等待状态，不请求 STM32 的变量表或 STM32 SVD 接口。ESP32 的外设树使用独立数据源，STM32 仍走原路由。
- ESP32 调试页沿用同一面板：构建、调试、烧录；调试使用 `debug/session` / `debug/eval` / `debug/touch` / `debug/stop` 的 ESP32 适配层，提供 OpenOCD + GDB、变量/局部量、调用栈、断点条件/命中次数、通用寄存器（含 Xtensa `a0`/`sp`/`pc`）、值监视和硬件观察点。无断点启动并对准入口时使用 `monitor reset halt` → `tbreak app_main` → `continue`。
- ESP32 烧录必须在侧栏显式填写串口，留空时烧录按钮禁用、后端也拒绝；波特率默认 460800。OpenOCD 板级配置（例如 `board/esp32s3-builtin.cfg`）按工程保存在本机，只传给 ESP32 调试会话；留空时仍由引擎读取工程 `openocd.cfg` 或报告缺失，不自动猜板型。显式配置可填绝对路径；相对路径先相对工程目录，找不到再逐级向父目录查找（例如工作区根下的 `_scratch/xxx.cfg`），仍不存在的 scripts 相对名原样交给 OpenOCD。
- 调试台 CPU 寄存器与当前展开外设的值只在目标停住后读取：命中 breakpoint、单步、暂停等新停点后刷新；继续/步进开始后清除旧值，停止或会话意外结束时也不保留。运行中点击外设寄存器、手动刷新寄存器不会向 GDB 发读取命令来中断目标，等下一次停住再显示。外设位域按无符号值显示；自动读取的外设只限当前展开的一个，前 40 个寄存器（既有上限），其余外设展开或手动刷新时再读。
- ESP32 调试页提供「外设树」：数据来自 Espressif 官方 [espressif/svd](https://github.com/espressif/svd)（Apache-2.0，固定提交 `be20aa12560889d6125d144cdb48cf615ac17628`），复用无依赖 SVD XML 解析器并映射为与 STM32 相同的外设 / 寄存器 / 位域结构。首次按工程 target 下载（jsDelivr → fastly → GitHub raw）并缓存到用户状态目录 `~/.dsh-firmware/esp32-svd/be20aa125608/<target>.svd`（旧 `.dsh-stm32` 兼容）；已有缓存时离线复用，网络失败保留有效旧缓存，官方未覆盖的 target 明确提示暂无而不伪造数据。经典 ESP32 官方 SVD 实测解析出 46 个外设 / 2641 个寄存器 / 9433 个位域（整树 JSON 约 730 KB）；展开外设仍走现有 GDB `x/Nxw` 值读取。`src/engine/esp32/svd.ts`、`POST /svd/tree` 与前端均已接通；在 J-Link 会话内实测 `x/1xw`/`x/8xw` 执行完成；重启 DSH 后在真实浏览器展开外设树，UART0 实时读出 `FIFO=0x00000026`、`CLKDIV=0x007002B6` 等寄存器值。
- ESP32 画布已接入变量 Monitor（S507）：前端按工程 provider 把 Monitor 固定到 `esp32-gdb` 后端，使用 OpenOCD + GDB/MI **快照采样**——每次读取短暂暂停目标，批量读内存后恢复运行；它不是 STM32 OpenOCD Tcl 的非侵入直读，状态为 `nonIntrusive:false`、`snapshot:true`、`write:true`。变量表来自 ELF/DWARF：自动优先定位 `build/<project>.elf` 而非 bootloader，过滤 `< 0x1000` 的声明用无效低地址符号。读取、变量组、监视表、触发、暂停/继续/清空、CSV/录制等复用通用 Monitor 服务层；变量写入通过 `-data-write-memory-bytes` 的带引号十六进制发送，写完读回校验。画布 probe 节点的 OpenOCD 配置留空时，复用该工程调试台保存的配置（相对路径解析沿用 S505）。ESP32 Monitor 使用独立的引擎会话；Monitor 运行时调试台/`esp32_debug_session` 启动会拒绝并提示先到画布停止采样，反之调试会话占用探针时 Monitor 也拒绝启动；停止采样会关闭会话并释放探针。
- ESP32 不使用 RTT 数据源：通道页和画布调色板隐藏 RTT，已有含 RTT 的流程在运行前明确报错；ESP32 的实时数据源仍为串口/蓝牙/WiFi 通道，变量采样走 GDB 快照 Monitor。
- 验证边界：调试台适配后端测试与前端静态回归，并用静态浏览器桩注入 ESP32 provider/假 OpenOCD-GDB 响应，检查无 STM32 监视/外设树请求、构建调试面板、通用寄存器、值监视等。S502 起调试底层 ESP32 调试引擎（EspMiClient）已用外部 J-Link（WinUSB）+ OpenOCD 在经典 ESP32 上实机验证启动、halt、读 PC/线程/调用栈、resume、释放进程等（详见上节）；S507 用真实 J-Link + `esp32-demo` 直接验证 `MonitorService → esp32-gdb`：符号定位正确，`xTickCount` 连续采样变化，`g_panic_entry_count[0]` 写入 0→1234 后读回并由下一样本确认、再恢复为 0，停止后探针已释放，调试台在 Monitor 占用时被拒绝。S507 收尾又用插件浏览器桥接真实 DSH 调试台（工程 `esp32-demo`）做了端到端实机点检：真实变量列表 5918 个 / 5759 个可用；开始、暂停/继续、清空、实时曲线连线、数值显示、监视表、写入读回与恢复、CSV 导出均正常（`xTickCount` 持续变化，`g_panic_entry_count[0]` 1234→0 读回确认）；测试后已停采样、恢复原流程并关桥。实测同时修正了运行前 probe 卡片仍显示 STM32 Tcl 标签、idle 页脚仍写非侵入读取的文案（现为 OpenOCD + GDB · 沿用调试台配置与快照读取）。现有通用边界：运行中新加变量节点需停止并重新运行才被采样；调试台点选/写入等设备相关主链路、面板构建、串口烧录与外设树另有离线/真机复验，详见 `CHANGELOG.md`。

### 板载无线通道真机补测（2026-12-22）

- 供电加强后，同一块经典 ESP32-D0WDQ6 rev v1.1 / 4 MB Flash（本次 CH340 枚举 COM5，IDF v5.5.7）通过临时 scratch 固件补测了板载无线到插件通道页的数据链路。测试固件不随包发布，不是新工具或新的认证范围。
- **BLE（GATT 通知）**：临时固件基于官方 `ble_uart_service` 示例，用 `.encrypted=false` 的明文连接，每 100 ms 通知一行 `序号,100 ms 三角波`。经浏览器桥接的真实通道页用插件 BLE 后端扫描到 `BleUart-94D6`（`B8:BB:11:B9:94:D6`），`/bluetooth/ble/connect` 约 3.4 s 成功，发现 3 个服务、订阅 1 个通知特征 `6e400003-b5a3-f393-e0a9-e50e24dcca9e`。`/wave/status?source=bt` 为文本协议、2 通道、10 Hz；抽样读得 CH1 序号递增、CH2 为 0–1000 三角波，断开前累计 4125 帧 / 35603 字节且连接状态 running。官方示例的 `encrypted=true` 会触发 Windows 配对；改用测试固件关闭加密后无需配对。此轮未验收 Bluetooth SPP 的真实设备链路。
- **Wi-Fi（TCP 数据源）**：临时 station 固件连接 2.4 GHz 手机热点（WPA2-PSK）后取得 IP `10.118.35.165` / 网关 `10.118.35.170`，DNS 与 HTTP 探测返回 `HTTP/1.0 200 OK`；固件随后作为 TCP 服务端监听 33333，每 100 ms 推送序号和三角波两列。主机与 ESP32 在同一热点下，经真实通道页调用 `/wifi/open` 连接 `10.118.35.165:33333`，显示「WiFi 已连接」、实时约 8.7–10 Hz 的 CH1/CH2 曲线与文本日志；`/wave/status?source=wifi` 为 2 通道、10 Hz、累计 1146 帧 / 9168 字节且 dropped=0。首次连接出现一次 `WIFI_EVENT_STA_DISCONNECTED reason=202`，自动重试后成功；ESP32 只能使用 2.4 GHz。校园网 `JLU.PC` 上 ESP32 本身能拿 IP 并访问 HTTP，但热点/接入网客户端隔离使主机连不到 ESP32:33333，因此端到端验证改用手机热点。Wi-Fi UDP 与 BLE SPP 未单独真机验收，其它 target 的无线也未验收。
- 测试后已断开 BLE、关闭主机 TCP 通道、停桥并释放探针，板子恢复原 `esp32-demo` UART 固件，主机 Wi-Fi 也从热点切回 `JLU.PC`。截图与示例固件只留在 `demo/_scratch`，没有提交测试固件或热点口令。

## 观测与崩溃分析

- `esp32_crash_decode` 接受日志文本或文件，解析 Xtensa/RISC-V panic（PC/MEPC/MTVAL/MCAUSE/寄存器/Backtrace）、abort/assert、任务看门狗、栈溢出/金丝雀、`ELF file SHA256:` 等；ANSI/空行/普通日志不误判成崩溃。给定真实 ELF（或工程唯一 ELF）时，用官方 addr2line（首选）或 gdb 只读解析地址到函数/源码行并保留内联层；无 ELF/多 ELF/缺工具均明确 `unresolved` 原因，不对 32 位地址做 Thumb 清位。已用 IDF 自带真实 `test.elf` 验证符号化。
- `esp32_trace`：串口模式复用共享串口桥，显式端口，支持 `start/poll/stop/status`、透明游标、重复日志计数、级别/正则过滤、窗口轮转 resync，不抢占其他会话。`persist:false` 随 turn 结束自动关闭。`apptrace` 模式经 OpenOCD telnet 发送官方 `esp apptrace start/status/stop` 采原始二进制流，并核对 sdkconfig 的 APPTRACE 条件；只保存原始流、不声称解码协议；连不上/命令被拒/目标文件 0 字节均失败。`traceFile` 支持含空格等普通路径字符：`file://` 参数会自动用 Tcl 花括号引用为单个词；含花括号或控制字符的路径会提前拒绝。
- `esp32_debug_watch` 必须显式 `port` 或 `gdbRemote:"host:port"`，每次独立短生命周期 GDB/MI 连接，可附 ELF 自动或显式，求值 `expressions[]` 与 `registers[]`，支持 `samples/intervals`，默认采样后 `monitor resume` 并 detach；连接/halt/resume 失败如实报告。它使用 Node 子进程而非调试会话租约，不启动 OpenOCD。
- 已验证的只有离线协议/解析测试、假桥/假 GDB/假 TCP OpenOCD，以及真实工具链二进制查找；真实 ESP32 串口 trace、启用 apptrace 的固件与真实探针上的 watch 采样未实机验收。

## 真机流程

必须显式给出 ESP32 烧录口：本机验收板在 2026-12-21 枚举为 COM6，供电加强后于 2026-12-22 重新枚举为 **COM5**。串口号可能随复位、供电或驱动变化，先以 `esp32_probe` 读到的 CH340 端口为准；不要按编号猜，也不要把其它设备的 COM 口当 ESP32：

1. `esp32_probe {port:"COM5"}`：确认芯片和 Flash；写派生事实缓存。
2. `esp32_project_create {projectDir:"...\\esp32-smoke", name:"esp32_smoke", target:"esp32"}`。
3. `esp32_build {projectDir:"...\\esp32-smoke"}`。
4. `esp32_flash {projectDir:"...\\esp32-smoke", port:"COM5"}`：默认 460800；输出中必须看到校验证据。
5. `esp32_logs {port:"COM5", seconds:5, reset:true}`：抓取 ROM/应用启动日志。

注意：IDF 新工程的默认 Flash 配置可能是 2 MB，而 `esp32_probe` 的板卡事实可能读到 4 MB。创建时显式传 `flashSize:"4MB"` 会把 `CONFIG_ESPTOOLPY_FLASHSIZE_4MB=y` 写入 `sdkconfig.defaults`，避免烧录后启动时出现 “Detected size(4096k) larger than … (2048k)” 警告。插件不自动猜 Flash 大小。

串口日志工具和现有串口桥共享会话，但它不会自动替用户找 ESP32 端口。烧录工具在启动
`idf.py flash` 前要求已有 ELF/BIN；不会先全片擦除，也不使用 STM32 调试探针。

## 2026-12-20：真机复核（随 0.2.2 发布）

同一台经典 ESP32-D0WDQ6 rev v1.1 / 4 MB Flash / CH340 COM6，在已安装 ESP-IDF v5.5.7 上重新
运行公开 `firmware_doctor → firmware_build → firmware_flash → esp32_logs`。`esp32_probe`
从真实输出归一化 `target:"esp32"`，证据是 `esp32.py` 的 `ESP32-D0WDQ6` 名称及源哈希。
`esp32_target_facts` 从真实的 5 个官方源文件派生 246 个数值宏、记录 7 个未求值表达式宏与
16 个地址区间；再命中持久缓存。`esp32_assets verify` 校验通过（1 个板级事实、1 个 target
事实、IDF 元数据）。

doctor、build、flash 三份报告里的工程 target、架构、板卡 target、Flash 四项均为 `[一致]`
（`consistency.status:"consistent"`）。增量构建 2.7 s；COM6 460800 烧录 7.4 s，观察到校验
成功证据；复位后 5 s 收到 52 行日志，识别 ROM 与应用启动。以上只验证经典 ESP32，
没有用 S3/C3 等板子做硬件测试。

## 2026-12-19 真机验收

验收板通过 CH340 连接；**COM6 是这次验收的 ESP32 口，COM4/COM5 是 STM32/DAPLink 的既有连接，没有用于 ESP32 操作。**

| 项目 | 插件实际报告 |
| --- | --- |
| 芯片 | ESP32-D0WDQ6 rev v1.1，MAC b8:bb:11:b9:94:d4 |
| 晶振 / Flash | 40 MHz；4 MB（Manufacturer 46, Device 4016） |
| 工具链 | ESP-IDF v5.5.7；esptool 4.14.0；xtensa-esp32-elf-gcc 14.4.0；CMake 3.30.2；Ninja 1.12.1 |
| 构建 | 退出码 0，88.5 s，错误 0，警告 0，4 个产物 |
| 产物 | ELF 2,695,816 B；BIN 161,616 B；MAP 2,278,549 B；分区表 3,072 B |
| 烧录 | COM6，460800，退出码 0，7.8 s；观察到 `Hash of data verified`，返回 verified |
| 日志 | RTS 复位，5 s 采集 52 行；识别 ROM / 2nd stage bootloader / app_main；panic=false，无运行警告 |

关键启动证据（从插件采集结果截取）：

```text
rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)
I (...) boot: ESP-IDF v5.5.7 2nd stage bootloader
I (...) boot.esp32: SPI Flash Size : 4MB
I (...) app_init: Project name:     esp32_smoke
I (...) main_task: Calling app_main()
I (...) main_task: Returned from app_main()
```

第一次创建未传 `flashSize` 时，真实日志出现 `W (238) spi_flash: Detected size(4096k) larger than ... (2048k)`；这不是工具链安装问题，而是工程默认 Kconfig。加上 `flashSize:"4MB"` 重新生成、编译、烧录后该警告消失，验收由此闭合。

## 命名边界

- ESP32 原生工具始终使用 `esp32_*`；其中 doctor/build/flash 与 debug_session/debug_eval/debug_stop 六项同时参与共享公共入口，其余未共享能力不伪装成 `firmware_*`。
- ESP32 不实现 STM32 的 `.ioc`/CubeMX 图形配置；本轮也明确不做 Flash encryption、secure boot 或 eFuse 写入。`esp32_trace` 是串口日志/OpenOCD apptrace，不是 STM32 RTT；ESP32 不提供 RTT 数据源或节点，画布变量采样是 GDB 快照 Monitor，不是 STM32 Tcl 非侵入读取或 RTT 的等价物。
- `firmware_doctor`、`firmware_build`、`firmware_flash`、`firmware_debug_session`、`firmware_debug_eval`、`firmware_debug_stop` 是 **stm32 / esp32 共享路由**：识别 ESP-IDF 工程后自动走 ESP32 实现，返回值保留该实现的原生报告并附带 `provider:"esp32"`；也可 `provider:"esp32"` 显式选择。`firmware_flash` 仍必须给 ESP32 的实际串口 `port`（本机当前为 `"COM5"`，以 `esp32_probe` 为准；STM32 的适配器参数不会被转发）。完整优先级和拒绝规则见 [Provider 路由](providers.md#共享路由如何选-provider)。
- `firmware_serial`、`firmware_pdf_read`、数据手册与器件搜索等仍是 STM32 provider 名义下的直接公共入口，不参与本路由；它们的通用串口/文档逻辑没有因本轮改名或复制。ESP32 专属安装、板卡探测、创建工程、固件包刷新、工程信息和启动日志继续用 `esp32_*` 原生入口。
- STM32 的 41 个原生工具名（其中16个现在是兼容别名）、10个 STM32 独有公共名和专用 `stm32_ioc_*` 等全部保留；旧名直连 STM32，不经过路由。

## 已知限制

- 仅 Windows 10/11。
- 实证板卡为经典 ESP32（ESP32-D0WDQ6 rev1.1，4 MB Flash）；其它 11 个可发现 target 的官方事实、工具链与编译验证不等同于板级外设、Wi-Fi/蓝牙、Flash/PSRAM 或真实硬件调试验收。
- 当前在经典 ESP32 上真机验证了串口 ROM bootloader 烧录（CH340 COM6，460800）与外部 J-Link V9 四线 JTAG + WinUSB 的 OpenOCD/GDB 调试（S502）；不验证其它板卡的 USB-JTAG/外部调试器，也未做所有 target 的实物烧录。
- `esp32_env_install` 安装一个 target 会下载官方该 target 所需工具集合，体积约 GB 级；网络慢时优先官方镜像。
- 不提供图形化引脚/外设/时钟配置；`esp32_config` 是显式 Kconfig 文本事务。不做 Flash encryption/secure boot/eFuse，不生成或签署 OTA 密钥。
- S502 已用经典 ESP32-D0WDQ6 rev v1.1 + 外部 J-Link V9（WinUSB，四线 JTAG）在 OpenOCD/GDB 下实机验证连接、halt、读 PC/调用栈和 resume；其它 target/探针组合、真实 apptrace 和目标机 crash/watch 仍需对应板卡/探针验收，报告不会把离线通过写成硬件通过。
