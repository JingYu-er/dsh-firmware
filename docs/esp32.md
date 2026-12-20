# ESP32 provider

ESP32 是 `dsh-firmware` 的第二个内置 provider，使用 Espressif 官方 ESP-IDF。
第一版聚焦**经典 ESP32 + Windows + 串口烧录**；其它 ESP32 系列会随真实验收逐个声明，
不把“芯片品牌支持”写成“全系列已支持”。

## 当前能力

| 工具 | 作用 |
| --- | --- |
| `esp32_target_facts` | 从已安装 IDF 官方源现场派生目标架构、工具链前缀、`soc_caps.h` 数值宏、CPU/外设/无线能力与 `soc.h` 地址区间，按版本/target 缓存并校验源哈希 |
| `esp32_env_install` | 规划或安装官方 ESP-IDF。默认只出计划，`dryRun:false, confirm:true` 才下载；固定 tag，装到独立目录 |
| `esp32_doctor` | 定位 IDF，运行官方 `export.ps1`，检查 IDF 版本、受管 Python、esptool、目标编译器和 CMake/Ninja；可同时探测板卡并核对工程/板卡/Flash 一致性 |
| `esp32_probe` | 用 IDF 的 esptool 读取芯片、revision、MAC、晶振、Flash 容量；用已安装 esptool 的官方名称集合归一化 IDF target，写入 ESP32 派生缓存 |
| `esp32_assets` | 刷新、校验、查看或清理 ESP32 缓存；`refresh` 从官方 `idf.py --version/--list-targets` 取元数据，`verify` 校验来源、板卡与 target 事实 |
| `esp32_project_create` | 用 `idf.py create-project` 和 `set-target` 创建真实 IDF 工程；空目录限定 |
| `esp32_project_info` | 只读识别工程、target、sdkconfig 与构建产物 |
| `esp32_build` | 调用 `idf.py build`，返回退出码、耗时、编译器诊断、ELF/BIN/MAP/分区表大小 |
| `esp32_flash` | 调用 `idf.py -p PORT -b BAUD flash`；成功需要校验证据，只有退出码 0 不算 |
| `esp32_logs` | 通过共享串口桥抓取启动日志，可选 RTS 复位；识别 ROM/应用/panic 标志 |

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
它不写入或清理 STM32 的 `.dsh-stm32` / `~/.dsh-stm32` 数据。

## Target 官方事实与一致性（0.3.0）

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
现在会附带四类只读核对：工程 `CONFIG_IDF_TARGET` 与已安装 IDF 的正式 target 事实、工程
`CONFIG_IDF_TARGET_ARCH` 与 target 声明架构、实际探测板卡归一化 target、工程
`CONFIG_ESPTOOLPY_FLASHSIZE` 与实测 Flash 容量。每项是 `pass` / `warning` / `unverified`（`[一致]` / `[不一致]` / `[未验证]`）；缺少事实不会变绿，板卡或容量不一致会明确提示先停止烧录核对。核对只给证据，不自动改工程配置，也不改变编译/烧录原有的 `ok` 判定。旧板卡缓存没有归一化 target 时显示未验证，重新运行 `esp32_probe` 即可。

**范围声明：**官方源列出某个正式 target（例如 S3、C3、P4）只说明该版本的 IDF 提供其事实与构建定义，不代表 `dsh-firmware` 已在该芯片实机验收。当前插件真机验收范围仍是经典 ESP32；其它 target 的报告会标明未实机验收，不声称可用。

## 真机流程

必须显式给出 ESP32 烧录口，例如本机验收板为 **COM6**（不要传 STM32/DAPLink 的 COM4/COM5）：

1. `esp32_probe {port:"COM6"}`：确认芯片和 Flash；写派生事实缓存。
2. `esp32_project_create {projectDir:"...\\esp32-smoke", name:"esp32_smoke", target:"esp32"}`。
3. `esp32_build {projectDir:"...\\esp32-smoke"}`。
4. `esp32_flash {projectDir:"...\\esp32-smoke", port:"COM6"}`：默认 460800；输出中必须看到校验证据。
5. `esp32_logs {port:"COM6", seconds:5, reset:true}`：抓取 ROM/应用启动日志。

注意：IDF 新工程的默认 Flash 配置可能是 2 MB，而 `esp32_probe` 的板卡事实可能读到 4 MB。创建时显式传 `flashSize:"4MB"` 会把 `CONFIG_ESPTOOLPY_FLASHSIZE_4MB=y` 写入 `sdkconfig.defaults`，避免烧录后启动时出现 “Detected size(4096k) larger than … (2048k)” 警告。插件不自动猜 Flash 大小。

串口日志工具和现有串口桥共享会话，但它不会自动替用户找 ESP32 端口。烧录工具在启动
`idf.py flash` 前要求已有 ELF/BIN；不会先全片擦除，也不使用 STM32 调试探针。

## 2026-12-20：0.3.0 第一阶段真机复核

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

- ESP32 原生工具始终使用 `esp32_*`；其中 doctor/build/flash 的三项同时参与共享公共入口，其余未共享能力不伪装成 `firmware_*`。
- ESP32 的 JTAG/GDB、watch/canvas/RTT、`.ioc` 等价配置编辑、OTA/安全启动/加密烧录尚未实现，不声明这些能力。
- `firmware_doctor`、`firmware_build`、`firmware_flash` 是 **stm32 / esp32 共享路由**：识别 ESP-IDF 工程后自动走 ESP32 实现，返回值保留该实现的原生报告并附带 `provider:"esp32"`；也可 `provider:"esp32"` 显式选择。`firmware_flash` 仍必须给 ESP32 的 `port:"COM6"`（STM32 的适配器参数不会被转发）。完整优先级和拒绝规则见 [Provider 路由](providers.md#共享路由如何选-provider)。
- `firmware_serial`、`firmware_pdf_read`、数据手册与器件搜索等仍是 STM32 provider 名义下的直接公共入口，不参与本路由；它们的通用串口/文档逻辑没有因本轮改名或复制。ESP32 专属安装、板卡探测、创建工程、固件包刷新、工程信息和启动日志继续用 `esp32_*` 原生入口。
- STM32 的 41 个原生工具名（其中16个现在是兼容别名）、13个 STM32 独有公共名和专用 `stm32_ioc_*` 等全部保留；旧名直连 STM32，不经过路由。

## 已知限制

- 仅 Windows 10/11。
- 第一版实证目标为经典 ESP32（ESP32-D0WDQ6 rev1.1，4 MB Flash）；其它芯片支持需要分别做实机验收。
- `esp32_target_facts` 可读取已安装 IDF 所支持 target 的官方事实，但其它 target 未在插件内实机验收；本阶段不做任意芯片的自动构建/烧录。
- 当前只验证串口 ROM bootloader 烧录；不验证板载 USB-JTAG 或外部调试器。
- `esp32_env_install` 安装一个 target 会下载官方该 target 所需工具集合，体积约 GB 级；网络慢时优先官方镜像。
- 本 provider 不修改 Kconfig；`sdkconfig` 编辑、备份、回滚是后续事务专项。
