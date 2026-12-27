# 更新日志

## 0.2.6 — 2026-12-27

本版是基于 0.2.5 的维护版：修复同一毫秒内到达多帧时区间取数塌成一个点的问题（`wave-buckets-units` S357 的 CI 偶发失败），并把 DSH 版本声明上限从 `<0.4.0` 放宽到 `<0.5.0`。无破坏性变更，已有工程、配置与缓存无需迁移。

### 修复

- **同一毫秒到达多帧时，区间取数把整窗塌成 1 个点（S519；CI `wave-buckets-units` S357 偶发失败）**：同源的十行数据可能在一次无延时测试循环中全部使用同一个 `Date.now()`，环形缓冲保存的十个帧时间戳相同，`snapshot.dt` 因首尾差为 0 而为 0。`readWaveRange` 仍用 `dt` 反推索引，却用 `1e-9` 兜底，整窗索引被算成 `0..0`，报 `rawPoints=1` 并触发「显式 source=serial 仍要拿到串口帧」断言失败。现在 `dt===0` 时按全时间戳返回缓冲全部帧，再由既有 `maxPoints` / `maxTotalPoints` 抽稀；`dt>0` 窗口计算不变。回归把 S357 测试的时钟冻结为同一毫秒，断言 `snapshot.dt===0`、`rawPoints===10` 且曲线点仍为 10 个。`npm run build`、`npm run typecheck` 通过；`npm test` **131 套件 / 1728 项通过 / 0 失败**；`test:size` **2732.6 KB / 10194.7 KB / 394 个文件**（护栏通过）；`test:pack` 通过。修复阶段未升版本号、未移动 `v0.2.5` tag；现随 0.2.6 发布。

### 兼容性

- **DSH 兼容上限声明从 `<0.4.0` 放宽到 `<0.5.0`**：`package.json` 的 `engines.dsh` 从 `>=0.2.3 <0.4.0-0 || >=0.3.0-rc.1 <0.4.0` 调整为 `>=0.2.3 <0.5.0-0 || >=0.3.0-rc.1 <0.5.0`，允许 0.4.x 与 0.5.0 的预发布版；仍拒绝 0.2.3 以下和 0.5.0 正式版及更高。本次随 0.2.6 发布收录该声明；这只是版本声明放宽，不代表已在 0.4.0/0.5.0 运行时完成实机验收。

### 验证

- `npm run build`、`npm run typecheck` 通过；`npm test` **131 套件 / 1728 项通过 / 0 失败**；`npm run test:size` **2732.8 KB / 10195.1 KB / 394 个文件**（上限 3906.3 KB，护栏通过）；`npm run test:pack` 通过；`npm pack --dry-run` 生成 `dsh-firmware-0.2.6.tgz`（394 个文件）。

## 0.2.5 — 2026-12-22

本版是基于 0.2.4 的维护版：修复中文工作区下的 GDB 符号加载与调试路径、clangd 重建后的类型诊断和画布首次使用通道数据源无法启动的问题；外设树与寄存器符号改为统一按型号读取缓存的 Keil DFP SVD，并在创建 STM32 工程时预取。无破坏性变更，已有工程、配置与缓存无需迁移。

### 修复

- **画布首次使用串口等通道源时“运行流程”被未接线校验拦住（S518）**：通道源节点要等收到数据才知道列数，`channels=0` 时不会生成输出口，因此多曲线（以及雷达图等带必填输入的节点）无法先接线；但 `flowValidate` 在启动前一律要求这些输入已连接，形成死循环：点「运行流程」提示「多曲线至少需要连接 1 个输入」，而串口节点又没有输出口可拖。现在 `flowValidate` 支持 `allowPendingChannelInputs`：仅当仍有未探测到通道数的已配置通道源时，暂缓“输入未连接”类校验；其它校验（缺端口、非法协议、算法参数、循环依赖等）照常阻止。`run()` 先走严格校验，失败后再试探测校验；若通过则先启动通道采集，提示“正在检测通道：数据到达后会自动生成输出口，请连接下游输入”。检测到通道数后端口自动生成并写回，边接线边求值，无需重开。通道数已知时该放宽不生效，未接线仍会按原规则提示。回归：`test/client-debug-units.test.mjs` 新增 S518，覆盖未知通道数严格拒绝/探测通过、已知通道数不放宽、缺端口和其它配置错误仍拒绝，以及旧流程已保存连线可直接运行。真实浏览器连接工程 `采集板\firmware`（COM6、2,000,000 波特率、文本 CSV）：修复前严格校验报同一条错误；修复后点「运行流程」进入“运行中（通道）”，自动检测出 9 通道并生成 CH1–CH9；点击 CH1 输出再点多曲线输入成功连线，实时曲线显示采样数据。`npm run build` / `npm run typecheck`、`npm test` **131 套件 / 1728 项通过 / 0 失败**、`test:size` **2731.9 KB / 10192.9 KB / 394 个文件**、`test:pack` 通过。需重载插件/重启 DSH 后使用新客户端；本次不改变版本号或 tag。
- **中文工作区里无法下断点、步过显示 `??`（S516）**：用户工程的父目录含中文（`采集板`），`gdb-multiarch` 从 MI 标准输入打开含中文的 ELF 绝对路径会报 `(undocumented errno -1)`；`MiSession.start` 又未检查 `-file-exec-and-symbols` 等启动命令的 `^error`，继续连接目标，得到没有符号的会话：`info variables` 为空、调用栈全是 `??`、`next` 报 `Cannot find bounds of current function`，按行号下断点也失败。另有一处相关编码缺陷：GDB 返回文件名时把中文 UTF-8 字节写成八进制转义（如 `\346\217\222`），旧 `decodeMiString` 只认 `\n` / `\xNN` 等，把路径解码成纯数字串，导致停止位置无法映射回编辑器。修复：`MiSession.start` 对握手、符号加载、连接目标与暂停命令检查 `^error`，失败即关闭子进程并抛出真实错误；`gdbSymbolLocation` 在目标位于工作区时传相对 ASCII ELF 路径（`build/Debug/…elf`），否则把 GDB 工作目录切到 ELF 所在目录并传文件名，路径参数加引号；`decodeMiString` 按字节解析八进制/十六进制转义后以 UTF-8 还原中文路径。回归：`test/gdb-mi-units.test.mjs` 新增 `gdbSymbolLocation` 中文路径、MI 启动加载失败不得连接目标、中文 ELF 参数及八进制路径解码用例。真实 STM32C031F6（DAPLink、probe-rs + gdb-multiarch）验证：`info address main`、`info variables` 恢复，`break main` 成功；`continue` 命中断点，停止位置为 `Core/Src/main.c:79`（`main`）；`next` 后停在 `Core/Src/main.c:93`，不再出现 `??` 或 `Cannot find bounds of current function`；`App/app.c:168` 的断点也可写入，验证结束已释放探针。全量 `npm test` **131 套件 / 1727 项通过 / 0 失败**；`npm run build`、`test:size` **2730.2 KB / 10188.9 KB / 394 个文件**、`test:pack` 通过。运行中的 DSH 需重载插件/重启后生效。
- **构建已通过但编辑器仍有满屏红点：工作区根与 firmware 子目录混用（S515）**：DSH 工作区选在 `采集板` 时，程序目录实际是 `采集板\firmware`；`/files` 已返回解析后的 `projectDir`（UI 存为 `files.rootDir`），DebugPage 也用了它，但 `CodeView` 仍把工作区根传给编辑器，`lsp/status` / `request` / `apply-workspace-edit` / `diagnostics` / `stop` 也直接使用请求里的根目录。结果构建走 `firmwareProject()` 正常通过，clangd 却在 `采集板` 根下找不到 `build/Debug/compile_commands.json`，以空参数启动并把不存在的 `采集板\Core\Src\main.c` 的 `#include "main.h"` 报成 21 条错误，HAL 类型全被猜成 `int`。修复：`CodeView` 用 `files.rootDir || projectDir`；五个 LSP 路由统一先走 `firmwareProject()` 解析程序目录。单目录工程及 ESP32 仍解析为自身根目录。回归：`test/lsp-coverage-units.test.mjs` S515 断言编辑器传根与五路由归一化；`test/web-api-units.test.mjs` 新增 workspace/firmware 两层布局下 `/lsp/status` 能找到 `firmware/build/Debug/compile_commands.json` 的实测用例。`npm test` **131 套件 / 1725 项通过 / 0 失败**；`npm run build` / `typecheck`、`test:size` **2729.4 KB / 10186.0 KB / 394 个文件**、`test:pack` 通过。
- **重建工程后 C0 等非 F1 型号出现大量假类型报错（S514）**：不是 DFP/F1 适配问题，而是 clangd 会话生命周期缺陷。第一次打开编辑器时 `build/Debug/compile_commands.json` 尚未生成（或后来重建），旧会话仅用 `--background-index --log=error` 启动，不会补上后到的 `--compile-commands-dir` 与 `--query-driver`；`ensureSession` 又直接复用旧进程，于是 C0 HAL 的 `ADC_HandleTypeDef hadc1` 被当作未知类型猜成 `int`，出现满屏红波浪线。现在按当前 `findCompileCommands(projectDir)` + `readCompilerDriver` 比对会话签名，数据库路径或 driver 改变先 dispose 旧会话再重启；已打开文档正文与版本号改为随会话保存，新进程自动重新 `didOpen`（不再沿用旧 version 发孤立 `didChange`）。`lspDiagnostics` 只检查/刷新既有会话，不会在无会话时被轮询冷启动；编辑器每 1.5 秒重拉诊断，旧波浪线随新会话自动消失。回归：`test/lsp-coverage-units.test.mjs` 新增 S514 断言，实际最小工程复现修复前 hover=`Type: int` / 2 条诊断 → `compile_commands.json` 出现后无需手动重启即 hover=`Type: ADC_HandleTypeDef`、0 诊断；`clangd --check` 对真实 C0 `main.c` 报 0 errors。`npm test` **131 套件 / 1723 项通过 / 0 失败**；`npm run build` / `typecheck`、`test:size` **2729.0 KB / 10184.7 KB / 394 个文件**、`test:pack` 通过。
- **创建 STM32 工程时预取 DFP；外设树与寄存器符号统一改用按型号 DFP SVD**：不再依赖 F1 六条线白名单，也不维护新型号支持表。工程创建成功后（`route=hal` 与 `route=register` 都覆盖）立即按最终 mcu 调用 `prepareSvdForChip`：已有缓存直接命中（报告的 `dfp` 字段与 `formatProjectReport` 显示「已缓存 pack@version」）；缺缓存时按型号推导包名，从 `https://www.keil.com/pack/` 下载 `.pdsc` / `.pack` 并缓存到 `%LOCALAPPDATA%\dsh-stm32\dfp`；预取失败只追加警告并把 `dfp` 标为「未就绪」，不回滚已创建工程。之后打开外设树或使用寄存器符号先查缓存，仅在缺失时二次下载。新实现会合并 PDSC 的 family → subFamily → device 继承（`<debug svd>`、`<processor Dclock>`、`<compile define>`、`<book>` 写在 subFamily 也能继承），支持 `Dname` 的小写 `x` 通配（`STM32C031F6P6` 选中 `STM32C031F6Px`），并按真实 `name` 属性记录 memory。移除了 `selected.svd` 为空时回退到 `manifest.svds[0]` 的错误逻辑，避免 F407 被读成 F401 或 C0 被读成 C011。所有 STM32（含 F1）的 `loadSvdForChip` 只读缓存的 Keil DFP SVD，运行期不再回退旧 F1 精简 JSON；`/svd/tree`、`stm32_regs_read` 共用 `prepareSvdForChip`，`stm32_ioc_plan` 也用缓存 DFP 的中断表（不再限定 F1 能力画像）；旧的 F1 精简表解析器仅保留为历史测试接口，工具预取不再拉取它。DFP 下载失败或离线时保留错因，不借用别的型号 SVD。真实验收：空临时缓存自动下载 `Keil.STM32C0xx_DFP@2.4.0` 后读到 `STM32C031` 27 个外设，缓存命中不再联网；当前 C0 工程经 CubeMX DB 裁剪后外设树 18 项（隐藏 9 项）；F4 缓存读到正确 `STM32F407` 76 个外设，F1 DFP 读到 `STM32F103xx` 53 个外设。新增/迁移离线回归覆盖继承、通配、首次下载/二次缓存、离线、禁止错表、`/svd/tree`，以及建工程两种路线预取、缓存命中、离线警告和失败不预取；`npm test` **131 套件 / 1722 项通过 / 0 失败**，`npm run build` / `npm run typecheck`、`test:size` **2728.2 KB / 10181.9 KB / 394 个文件**、`test:pack` 通过。同时修了 `ensureDeviceFactsFor` 在 `DSH_STM32_ASSETS` 旧夹具模式下对尚不存在的 `%LOCALAPPDATA%\dsh-stm32` 目录调用 `realpathSync` 导致干净 runner 抛 ENOENT 的问题（现已不对夹具路径做 realpath）。

### 验证

- `npm run build`、`npm run typecheck` 通过；`npm test` **131 套件 / 1728 项通过 / 0 失败**；`npm run test:size` **2732.3 KB / 10194.3 KB / 394 个文件**（上限 3906.3 KB，护栏通过）；`npm run test:pack` 通过；`npm pack --dry-run` 生成 `dsh-firmware-0.2.5.tgz`（394 个文件）。

## 0.2.4 — 2026-12-22

本版是基于 0.2.3 的维护版：补齐浅色主题下的调试台与设置页显示，修复侧栏、通道图与设置节仍沿用暗色的问题；不改变后台数据、工具或协议，无破坏性变更。

### 修复

- **设置页在浅色模式下整块仍是深色底**：`settings.section` 里的 `Stm32Section` 虽然根节点带 `.d32-page`，但它是独立挂载点，没有调用 `useHostScheme()`，也没有挂 `data-scheme`，因此始终回落到 `.d32-page` 的深色令牌；`styles.root.color: "inherit"` 又覆盖了主题文字色。现在设置节读取宿主主题并给根节点挂 `data-scheme`，根文字改用 `var(--d32-text)`，卡片边框、输入框、提示文字、按钮与调试设置块都随 D32 浅/深令牌切换。真实浏览器对照装置（`real=1`，连当前 DSH 11654）以白底宿主实测：`data-scheme="light"`，设置节背景 `rgb(255,255,255)`、文字 `rgb(59,59,59)`、输入框文字 `rgb(59,59,59)` / 边框 `rgb(229,229,229)`、保存按钮 `rgb(59,59,59)` 底白字、卡片边框 `rgb(229,229,229)`；切回深色后背景 `rgb(31,31,31)`、文字 `rgb(204,204,204)` 保持原样。`test/client-debug-units.test.mjs` 的 S256 主题测试追加 S512 断言（设置节调用 `useHostScheme`、根节点挂 `data-scheme`、文字走主题令牌）；`npm run build` / `npm run typecheck` 通过；`npm test` **130 套件 / 1709 项通过 / 0 失败**；`test:size` **2725.2 KB / 10172.6 KB / 394 文件**，`test:pack` 通过。
- **调试台侧栏在浅色模式下仍是深色**：`useHostScheme` 能正确读出宿主浅色并给页面挂 `data-scheme="light"`，但旧的“VS Code 侧栏/调试面板”样式沿用了 `--vscode-*` 变量和暗色字面兜底（如 `--vscode-sideBar-background: #252526`、`--vscode-sideBar-foreground: #cccccc`）；DSH 宿主不提供这些 VS Code 变量，于是浅色页面里的侧栏、输入框、树行和外设树仍固定在暗色。现在给浅色 `.d32-sidebar` 子树补齐到 D32 浅色令牌的变量桥接（背景 `--d32-panel`、文字 `--d32-text`、悬停/选中、输入框、按钮、链接、调试树等），深色模式与深色画布上的浮层保持原样；调试页悬浮工具条也改为浅色令牌。顺带修复活动条与文件树选中行原先把文字写死为 `#ffffff` 的问题，选中态改用 `var(--d32-text)`，避免浅底白字。真实浏览器验证（白底宿主、`data-scheme=light`）：侧栏背景 `rgb(248,248,248)`、文字 `rgb(59,59,59)`、选中行底色 `rgb(232,232,232)`、选中文字 `rgb(59,59,59)`、工具条背景 `rgb(248,248,248)`；切回深色后侧栏 `rgb(37,37,38)`、选中行 `rgb(4,57,94)` 保持原样。`npm run build` / `npm run typecheck` 通过；`npm test` **130 套件 / 1709 项通过**（含 S510 回归断言；首轮全量中 `wave-buckets-units` 一次与本次改动无关的时序偶发失败，单独重跑 2/2 通过、全量重跑通过）；`test:size` **2722.9 KB / 10159.2 KB / 394 文件**，`test:pack` 通过。
- **通道图在浅色模式下仍是深色背景**：`WaveCanvas` 把背景、内置 canvas 的文字/网格及 uPlot 坐标轴、刻度、系列色写死为深色值，没有消费 `useHostScheme` 的浅色判断。现在按主题选浅/深两套调色板：浅色图背景 `#f8f8f8`、深色轴文字与高对比系列色，深色图保持原 `#0b0f14` 与亮色系列；波形图（uPlot）及兜底 canvas 的条形图、直方图、频域均覆盖，主题切换会重绘。通道色点以及图上的状态徽标、设置按钮、滑块轨、Y 位置条和设置菜单同步采用浅色样式。真实浏览器对照装置实测：浅色下波形图与频域图背景 `rgb(248,248,248)`、uPlot 轴 `#616161`、网格 `rgba(0,0,0,0.10)`，切回深色后背景 `rgb(11,15,20)`、轴 `rgba(255,255,255,0.55)`、网格 `rgba(255,255,255,0.075)`，系列色也恢复原值。`test/client-debug-units.test.mjs` 的 S322 测试补 S511 主题调色板回归断言；`npm run build` / `npm run typecheck` 通过；`npm test` **130 套件 / 1709 项通过 / 0 失败**；`test:size` **2725.1 KB / 10172.4 KB / 394 文件**，`test:pack` 通过。

### 验证

- `npm run build`、`npm run typecheck` 通过；`npm test` **130 套件 / 1709 项通过 / 0 失败**；`npm run test:size` **2725.4 KB / 10173.1 KB / 394 文件**（护栏通过）；`npm run test:pack` 通过；`npm pack --dry-run` 生成 `dsh-firmware-0.2.4.tgz`（394 个文件）。

## 0.2.3 — 2026-12-22

本版是基于 0.2.2 的维护版：集中修复工具链配置面板、apptrace 路径和观测测试夹具，暂隐顶部预留页签，并收录 ESP32 无线数据链路补测与文档同步；无破坏性变更。

### 界面

- **暂时隐藏顶部 demo1 / demo2 预留页签（S509）**：按用户 2026-12-22 要求先隐藏这两个占位按钮，但保留代码并于开发笔记 S509 备案。`client/src/01-core.js` 新增 `const SHOW_RESERVED_WORKBENCH_TABS = false;`，`TitleBar` 用该开关决定是否渲染原有 `["demo1", "demo2"]` 占位节点；隐藏时留同宽 spacer 保持右侧工程选择位置不变。之后用户说「把隐藏的 demo1 demo2 按钮还原」时，把常量改为 `true`、`npm run build` 并刷新/重载插件即可，原始名称、样式和提示均在源码中。真实浏览器验证顶栏只剩 `[ 调试台 ]` 与工程选择，`document.body.innerText` 不含 demo1/demo2；README / README_EN 同步说明。`npm run build` / `npm run typecheck` 通过，`npm test` 130 套件 / 1709 项通过，`test:size` 2721.4 KB / 10152.0 KB / 394 文件，`test:pack` 通过。

### 修复

- **工具链配置面板把推导的 Bin 目录写死，且探测忽略未保存的 MSYS2 根**：配置里 `binDirs` 留空时，面板原先用后端解析后的 `snapshot.binDirs` 回填输入框，于是保存会把推导路径写成显式覆盖；之后再改 MSYS2 根，Bin 目录仍指向旧根。真机复现中旧配置为 `msys64=D:/app/msys64` + 显式 `binDirs=C:/msys64/ucrt64/bin`（前者已不存在，工具实际在 C 盘），面板没有提示覆盖关系；「探测工具链」又只发送输入框与本机 CubeMX 根，未保存的 MSYS2 根修改不参与探测。现在面板只回填原始 `config.binDirs`（留空继续自动推导），改 MSYS2 根时仅在 Bin 文本等于旧根或新根的 `<根>/ucrt64/bin` 推导结果时清空它，自定义目录原样保留；标签改为「Bin 目录（每行一条；留空由 MSYS2 根推导）」，下面随输入显示自动推导值或显式覆盖说明；探测请求按当前表单值生成 Bin 目录，未保存的根也能立即探测。真实浏览器中把 MSYS2 根改为 `C:/msys64` 后输入框自动清空、提示 `留空：将使用 C:/msys64/ucrt64/bin`，探测 11/12 项可用，保存回读 `config.binDirs=[]` 且有效目录为 `C:/msys64/ucrt64/bin`，刷新仍保持；原配置备份在 `_scratch/config-before-ui-fix-2026-12-22.json`。新增 S508 客户端回归，`npm run build` / `npm run typecheck` 通过，`npm test` **130 套件 / 1709 项通过 / 0 失败**，`test:size` **2720.3 KB / 10149.7 KB / 394 文件**、`test:pack` 通过。后端配置读写语义不变：仅修正客户端回填、联动、提示及探测入参，`binDirsFromConfig` 仍为显式优先。
- **`esp32_trace apptrace` 拒绝含空格的 traceFile**：`runOpenOcdAppTrace` 和工具入口此前用 ASCII 白名单校验路径，带空格或中文的临时目录会被直接拒绝，导致使用带空格 `TEMP` 的机器上 `esp32-observability-units` 的 3 个 apptrace 用例失败。现在 OpenOCD telnet 命令继续走 Jim Tcl 解析：普通路径保持原样，含空格等字符的 `file://` 参数自动用花括号引用为单个词，仅拒绝花括号与控制字符。观测单测改用带空格的目录验证真实 TCP 交互，非法路径改用换行字符验证；`npm run build`、`npm run typecheck` 通过，`npm test` 130 套件 / 1708 项通过 / 0 失败，`test:size` 包体 2715.0 KB / 解包 10135.2 KB / 394 文件且护栏通过，`test:pack` 通过。
- **串口假桥测试夹具偶发 `bridge-crashed`**：验证该修复时，`serial-fake-bridge.mjs` 在大约每十次运行中出现一次退出 1。其 `status.json` 用固定 `.tmp` 名写入，Windows 上引擎读句柄未关闭时 `renameSync` 可能短暂 EPERM/EBUSY。假桥现在用 pid+序号的临时名，并对 EPERM/EBUSY/EACCES 重试；观测套件在正常 TEMP 与带空格 TEMP 下各连跑 5 次 / 3 次均 24 pass / 0 fail。

### 验证

- **板载 BLE 通知与 Wi-Fi TCP 真机补测**：供电加强后，同一经典 ESP32-D0WDQ6 rev v1.1 / 4 MB Flash（CH340 本次为 COM5）用 `_scratch` 临时测试固件完成通道页数据链路验收：BLE 明文 GATT 通知在扫描、连接（约 3.4 s、3 个服务、1 个订阅特征）后持续收到两路 10 Hz 序号/三角波数据，断开前累计 4125 帧 / 35603 字节；Wi-Fi 连接 2.4 GHz 手机热点（WPA2-PSK）并拿到 `10.118.35.165`，DNS + HTTP 返回 `HTTP/1.0 200 OK`，主机经 `/wifi/open` TCP 接入 ESP32:33333，通道页实时显示两路曲线，累计 1146 帧 / 9168 字节 / dropped=0。官方加密示例会弹 Windows 配对，测试固件关闭加密后无需配对；Wi-Fi UDP 与蓝牙 SPP 未单独验收，其它 target 未新增硬件验收。测试后主机 Wi-Fi 已切回 `JLU.PC`、板卡恢复原 `esp32-demo` UART 固件、桥和探针进程已释放。同步更新 README / README_EN / reading-guide / `docs/esp32.md` 的无线验收范围与 COM6→COM5 端口示例（端口会变，以 `esp32_probe` 为准）；随包 `esp32-workflow` 技能文本也去掉旧的固定 COM6 举例并重新构建 `lib/skill/esp32-workflow.js`。本次没有工具/前端行为改动，也不提交测试固件或热点口令。

### 文档

- **画布说明从 0.1.16 快照更新到 0.2.3**：`docs/canvas.md` 补上 ESP-IDF ELF 定位与架构对应的 `readelf`、ESP32 的 `esp32-gdb` GDB/MI 快照后端（暂停/恢复、每批最多 32 条读取命令、写入后读回、与调试台互斥）、ESP32 不支持 RTT 数据源、独立 Monitor 会话的 24 小时租约，以及轮询与页面行为；修正过时的「无采样导出」说法，改为画布右键菜单可导出当前 Monitor 采样缓冲 CSV 与流程 JSON（仍无历史记录/时间轴回放 UI）；同步分层表、Web API 参数与 0.2.3 验收统计（130 套件 / 1709 项通过，包体 2721.4 KB）。

## 0.2.2 — 2026-12-21

本版在 0.2.1 的 Provider API 与 ESP32 实验性支持上，补齐 ESP32 调试、配置/部署、画布变量 Monitor、浏览器体验与开发工具链修复。

### 新增与扩展

- **ESP32 画布变量 Monitor 接入（S507）**：新增 `src/engine/monitor/esp32-gdb.ts`，通过独立 `Esp32DebugEngine` 会话执行 OpenOCD + GDB/MI 内存采样（`-data-read-memory-bytes`；每批最多 32 条），每次读取短暂暂停目标并在成功后或失败路径恢复运行；支持受控变量写入（`-data-write-memory-bytes 0x… "<hex>"`，写完由服务层读回校验）。`MonitorService` 对 `esp32-gdb` 强制 `snapshot` 模式并声明 `nonIntrusive:false`/`write:true`/`snapshot:true`；`/monitor/start` 对 ESP-IDF 工程覆盖请求后端为 `esp32-gdb`。`elf-dwarf` 增加 ESP32/ESP-IDF ELF 定位（优先工程 `<project>.elf`，避免误用 bootloader），并过滤 `< 0x1000` 的无效低地址声明符号。`esp32-gdb` 与调试台/`esp32_debug_session` 共用探针冲突保护：任一方占用时另一方启动被拒绝并提示。前端移除 “ESP32 变量不可用” 限制，画布 Monitor 使用 `esp32-gdb` + 快照模式，OpenOCD 配置留空时沿用该工程调试台保存的配置；ESP32 不显示 STM32 独有的后端/AP/目标核选项，不提供 RTT 数据源（调色板、通道页与运行前校验均拦截）。新增 `test/esp32-monitor-units.test.mjs` 8 项与前端静态回归；`npm run build` 通过，全量 `npm test` **1708 pass / 0 fail**，`test:size` **2714.8 KB**（上限 3906.3 KB）、`test:pack` 通过。真实 J-Link V9 + ESP32-D0WDQ6 `esp32-demo` 烟测：符号 5918 个（5759 个可采样、低地址 0）；`xTickCount` 连续 5 个样本按 300 ms 请求采到（实际平均 480 ms，读取平均 185 ms、最大 245 ms）且值变化；`g_panic_entry_count[0]` 写入 0→1234 读回校验、下一样本读到 1234、恢复写回 0 校验，采样停止后探针释放且无 OpenOCD/GDB 残留；Monitor 占用时点击调试台的启动请求被拒绝。S507 收尾用插件浏览器桥接真实 DSH 调试台，在真实 J-Link + `esp32-demo` 画布端到端点检：5918 个变量/5759 个可用、无 RTT；开始后 `esp32-gdb` 快照读取 xTickCount 从 11265 增至 46231；暂停 1.3 s 值停在 11977、继续到 14939；清空采样后继续增长；实时曲线连线、数值显示（46231）、监视表（两变量实时统计）、CSV 导出（12879 字节/280 条样本，首行含 1234、末行含 0）均正常；属性面板写入 `g_panic_entry_count[0]` 1234→读回确认→下一样本 1234，再恢复 0→读回确认；长跑 138 样本 actualIntervalMs 354、avgReadMs 196.8、maxReadMs 650、dropped 0、lastError 为空；停止后 idle、探针已释放、无 OpenOCD/GDB 进程，原流程与 localStorage 已恢复并关桥。实测还修正了 ESP32 运行前 probe 节点摘要仍写「OpenOCD Tcl · 自动配置」及 idle 页脚仍写「非侵入读取 · 不暂停目标」的文案（现在分别为「OpenOCD + GDB · 沿用调试台配置」与「快照读取 · 每次读取短暂暂停目标」），补 5 条静态回归断言。通用画布既有边界：运行中新加变量节点在停止并重新运行前显示「变量未采样」。
- **ESP32 原生工具 9 → 21；入口逐项真实实现**。基础与官方事实：`esp32_target_facts`、`esp32_target_matrix`、`esp32_env_install`（已有安装可显式补装 target 工具链）、`esp32_doctor`、`esp32_probe`、`esp32_assets`、`esp32_project_create`、`esp32_project_info`、`esp32_build`、`esp32_flash`、`esp32_logs`；配置/部署：`esp32_config`、`esp32_project_ops`、`esp32_partition`、`esp32_ota_package`；调试：`esp32_debug_session`、`esp32_debug_eval`、`esp32_debug_stop`；观测：`esp32_crash_decode`、`esp32_trace`、`esp32_debug_watch`。旧入口保持兼容。
- **全型号来自官方源**：`esp32_target_matrix` 从已安装 IDF `constants.py`、`version.cmake`、各 target 官方 toolchain/SoC 文件和 export 后 PATH 动态发现 10 个正式 target、2 个硬件预览 target，以及已安装 GCC、esptool 探测别名与事实缓存状态；`linux` 只是主机预览，单列不当 MCU。预览 target 的事实标 `preview:true`，创建/构建/烧录按官方要求加 `--preview`；未知 target 不创建工程。Doctor 按 target 架构与前缀发现 GCC，不硬编码经典型号。
- **官方 target 事实与一致性**：`esp32_target_facts` 从 `soc_caps.h`/`soc.h` 安全派生数值宏、未求值表达式宏与地址区间，带 5 个源 SHA-256/完整性摘要并按 IDF 版本/target 缓存；`esp32_probe` 用 esptool 官方名称集合归一化真实芯片，未知/歧义不按前缀猜。doctor/project_info/build/flash 只读核对工程 target、架构、板卡与 Flash，三态 pass/warning/unverified，不改配置、不改变操作成败。
- **无图形工程事务**：`esp32_config` 支持 `sdkconfig`/`sdkconfig.defaults` 的 get/set/unset/diff/backup/list/restore/validate，保留注释/未知行/CRLF，`set/unset/restore` 默认预览、`apply:true` 且已有文件须 `expectedHash` 防并发覆盖，写前项目专属备份；`validate` 可离线做语法/配置检查或调用官方 `idf.py reconfigure`。`esp32_project_ops` 封装官方 clean/fullclean/size/reconfigure，默认预览，`fullclean` 必须 `apply:true, confirm:"FULLCLEAN"`。
- **分区与 OTA 镜像验证**：`esp32_partition` 生成/解析/验证真实 IDF CSV，覆盖对齐、重叠/越界、NVS/otadata、OTA 槽规则；Flash 容量未知拒绝写入，默认预览，写前 hash/备份，二进制分区表仅由官方生成器产出。`esp32_ota_package pack` 从真实 app `.bin` 校验 ESP 镜像头/芯片/哈希并生成 manifest，`verify` 检查包/manifest 一致性及当前构建差异；只读验证已有签名，不生成密钥、不签名、不写 eFuse。
- **ESP32 真调试与观测**：`esp32_debug_session/eval/stop` 真实驱动 OpenOCD + GDB/MI，按 target 架构选 Xtensa/RISC-V GDB，支持远程附加、白名单命令/表达式/断点/寄存器栈内存、受控有限写、端口探测、会话租约与 turn/end/卸载清理；配置缺失不猜板型，拒绝 shell/load 与 flash/efuse 监控。`esp32_crash_decode` 解析 Xtensa/RISC-V panic/abort/assert/看门狗/栈溢出等并用 addr2line/gdb 符号化真实 ELF；`esp32_trace` 支持串口增量过滤和 OpenOCD `esp apptrace` 原始流；`esp32_debug_watch` 用显式远端短生命周期采样变量/寄存器，不抢占别的会话。
- **共享路由与能力声明**：新增三个公共映射 `firmware_debug_session`、`firmware_debug_eval`、`firmware_debug_stop`（STM32/ESP32 自动选路），ESP32 `capabilities` 声明 debug/register-read/watch/firmware-package 等已实现能力。工具计数：ESP32 原生 21 + 6 个共享公共路由 = 27；STM32 直接登记 51；registry 共 **78** 个不重名工具。`esp32_debug_watch`/`esp32_trace` 不与 STM32 不同语义工具强行合并，`esp32_debug_run` 未实现。
- **ESP32 接入调试台面板**：前端按工程的 `console/provider` 结果切到 ESP32，加载完成前不触达 STM32 监视/外设树接口。调试页复用 OpenOCD + GDB 会话，支持启停、续租、继续/暂停/单步、构建、显式串口烧录、可选 OpenOCD 板级配置、变量/局部量、调用栈、断点与条件、Xtensa/RISC-V 通用寄存器以及值监视/硬件观察点。`refreshScopes` 的 GDB Python 探测被拒后回落到白名单只读 `print`；无断点启动时 ESP32 临时断点设在入口符号 `app_main`。（S502 时的边界；S507 起画布已接入变量监视，见下方 S507 条目。）ESP32 烧录串口由用户在串口列表选择；只按真实探测过的板级事实预选唯一端口，没有证据不猜。该面板以离线单测与静态浏览器桩为底座；S502 起底层 ESP32 调试引擎（EspMiClient）已用外部 J-Link（WinUSB）+ OpenOCD 在经典 ESP32 上实机验证，并通过浏览器桥在 `esp32-demo` 调试台点检了启动/继续/暂停/复位/停止/重开、断点命中、步过、工程外步入跳过、调用栈、局部变量、寄存器和 $pc 值监视（详见修复条目）；其余按钮与异常路径未逐项实机验收。
- **ESP32 调试台补上「外设树」（S503）**：之前前端把 ESP32 的 `TreeSection` 隐藏且 `/svd/tree` 返回 404，现在改为按工程 target 读取 Espressif 官方 `espressif/svd`（Apache-2.0，固定提交 `be20aa12560889d6125d144cdb48cf615ac17628`）。新模块 `src/engine/esp32/svd.ts` 复用无依赖 SVD XML 解析器，映射为与 STM32 相同的外设→寄存器→位域结构；首次下载优先 jsDelivr、再 fastly、最后 GitHub raw，缓存到 `~/.dsh-firmware/esp32-svd/be20aa125608/<target>.svd`（兼容旧 `.dsh-stm32`），已有缓存离线复用、未覆盖的 target 明确提示暂无。经典 ESP32 官方 SVD 实际解析为 46 外设 / 2641 寄存器 / 9433 位域（JSON 约 730 KB）；展开外设沿用现有 GDB `x/Nxw` 值读取。新增 3 项离线测试覆盖映射、缓存 HTTP 路由与首次下载；全量 `npm test` **1699 pass / 0 fail**，`test:size`、`test:pack` 通过；已用真实 esp32-demo 工程验证下载解析，并在 J-Link 会话中确认 `x/1xw`/`x/8xw` 命令执行完成（随后重启 DSH 在真实浏览器展开外设树，UART0 实时读出 `FIFO=0x00000026`、`CLKDIV=0x007002B6` 等寄存器值）。
- **ESP32 调试台串口烧录更像“烧录”而不是手填 COM**：`/serial/ports` 附带板级事实里的 `esp32Ports`；调试台「构建与烧录」把烧录串口做成下拉（端口 + USB 描述），可「刷新串口」，有唯一探测证据时（本机为 COM6）自动预选，没有证据仍由用户选择；下载波特率默认 460800。ESP32 烧录前若同一个 COM 正被串口监控占着会先释放（别的端口不动），避免 esptool 打开串口失败。补充 `esp32-console-ui-units` / `esp32-debug-console-units` 回归（S495）。
- **ESP32 烧录成功只显示「烧录完成」**：成功结果不再把整段工程一致性与 esptool 写入日志铺在调试台；仅 ESP32 串口烧录 `report.ok === true` 时显示单行「烧录完成」（成功色）并收起预选/串口说明。失败仍保留完整 message 与 errors，构建与 STM32 烧录提示不变（S496）。
- **烧录串口下拉改用深色自绘菜单**：原生 `select` 在 Windows 展开的列表是白底，闭着虽是深色也不跟 DSH；新增通用 `D32Select` 复用探针选择那套 .d32-probe-select* 深色菜单（`listbox`、方向键/`Enter`/`Esc`、点外收起、选中 `check`），BuildCard 的串口选择不再用原生 `select`，选项仍为「COM6 · 描述 · `vid:pid`」并可刷新（S497）。
- **ESP32 工程代码写作 SKILL「esp32-workflow」（S498）**：插件运行时现在同时注册 `stm32-workflow` 与 `esp32-workflow`（`src/skill/esp32-workflow.ts`，在 `src/index.ts` 的 skills 注入与无 inject 回退两条路径都登记）。ESP32 skill 固化 `main` 仅入口 + `components/app_*`/`svc_*`/`drv_*` 三层、Driver 唯一碰 IDF 驱动 API、`app_main`/FreeRTOS/ISR/内存/`esp_err_t` 写作规范，组件 `REQUIRES`/`PRIV_REQUIRES` 登记，`esp32_config`/`esp32_partition` 事务，`esp32_build→esp32_flash→esp32_logs` 验收与 `Hash of data verified` 证据，并写明没有 ESP32 版 `esp32_debug_run`、不做 Flash encryption/secure boot/eFuse、其它 target 编译通过不等于实机验收。README / README_EN / docs/esp32.md 同步说明；新增注册与规范断言，全量 1695 pass / 0 fail。

### 修复

- **`esp32-workflow` 技能仍称画布变量监视未接入（S507）**：随包技能的工具对照同步说明 ESP32 画布变量 Monitor 已接入，使用 OpenOCD + GDB 快照采样并与调试台会话互斥；RTT 仍不支持，不能用 STM32 的寄存器/RTT 工具读取 ESP32。
- **停止 Monitor 后残留读取错误（S507）**：`MonitorService.stop()` 会先改状态再关闭连接，在途 tick 随后可能收到 `gdb 会话已关闭或已取消`；此前 catch 分支会把这条晚到错误写回 `lastError`/`errorLabel` 并进入自动重连。现 catch 开头检查 `runtime.state !== "running"` 即丢弃该晚到结果，不再覆盖停止后的状态；新增 `esp32-monitor-units` 的停止竞态回归测试，真实烟测停止后 `lastError` 为空且 `note` 为探针已释放。
- **ESP32 画布快照标签残留（S507）**：真实浏览器验收发现运行前 probe 节点仍显示「OpenOCD Tcl · 自动配置」、画布空闲页脚仍显示「非侵入读取 · 不暂停目标」。现在 `FlowNodeCard` 接收 ESP32 平台标记：probe 摘要显示「OpenOCD + GDB · 沿用调试台配置」，group 摘要标快照；`CanvasPage` 空闲页脚对 ESP32 显示「快照读取 · 每次读取短暂暂停目标」。`esp32-console-ui-units` 增加对应 5 条断言，全量 1708 pass / 0 fail。
- **调试寄存器/外设树旧值残留与运行中误暂停（S506）**：CPU 寄存器以前只在刷新时写入、停止后不清空；现在继续/步进开始时清空寄存器与外设树旧值，停止、会话意外结束及重开会话时清掉停点相关视图。运行中点击外设寄存器或手动刷新 CPU 寄存器不再发送读取命令（此前 ESP32 GDB 会自动 interrupt，把正在跑的目标意外停住）；外设树需要等下一次停点再读。位域解码统一返回无符号值，32 位字段 bit31 为 1 时不再显示成负数。真实 J-Link 会话确认断点、步过与暂停后寄存器/外设树值会刷新；全量 `npm test` **1700 pass / 0 fail**，`test:size`、`test:pack` 通过。
- **ESP32 调试台填相对 OpenOCD 配置路径时启动失败（S505）**：用户实际配置框填的是 `_scratch/esp32-jlink-openocd.cfg`，文件在工作区根 `demo`，旧逻辑只相对工程目录 `demo/esp32-demo` 查找，未找到就把相对路径原样传给 OpenOCD，OpenOCD 因找不到配置在监听 GDB 端口前以 `exitCode=1` 退出。现在显式相对路径先相对工程目录解析，找不到再逐级向父目录查找；工程内同名配置优先，`board/esp32s3-builtin.cfg` 这类 OpenOCD scripts 内名称仍原样交给 OpenOCD。全量 `npm test` **1699 pass / 0 fail**，`test:size` 2707.2 KB、`test:pack` 通过。
- **ESP32 构建成功只显示一句「ESP32 构建成功」（S504）**：调试台 `BuildCard` 对成功的 ESP32 构建不再铺完整诊断、工程一致性和产物列表，与烧录完成共用单行成功色提示；烧录仍显示「烧录完成」，构建/烧录失败仍显示完整报告与错误，STM32 提示不变。服务端报告内容保留。全量 `npm test` **1699 pass / 0 fail**，`test:size`、`test:pack` 通过。
- **ESP32 首次 GDB 连接报 `vMustReplyEmpty` 串包（S501→S502）**：根因是 GDB 默认只有 2 s 远程超时，OpenOCD 首次连接读 flash mapping 还没完成，GDB 重发 `vMustReplyEmpty` 时把迟到的 `vCont;c;C;s;S` 当成了它的回复。S501 先在共享 `MiSession.start`（`src/engine/gdb-mi.ts`）的 `-target-select extended-remote` 前加了 `-gdb-set remotetimeout 10`（共享层保护与 `gdb-mi-units` 顺序断言保留）；重启后确认 `esp32_debug_session` 实际用的是 ESP32 自己的 `EspMiClient`（`src/engine/esp32/debug.ts`），S502 在 `EspMiClient.connect` 的 `target-select` 前也发 `-gdb-set remotetimeout 10`，并在 `esp32-debug-units` 加顺序断言。实机验证：经典 ESP32-D0WDQ6 rev v1.1 + 外部 J-Link V9（S/N 602717758）四线 JTAG、VTref≈3.28 V、WinUSB；OpenOCD v0.12.0-esp32-20260831 识别 esp32.tap0/tap1 均为 `0x120034e5`，两核 `Examination succeed`；用构建产物 `Esp32DebugEngine` 真实启动成功（GDB 端口 3333），`$pc=0x40083ee1 <esp_ptr_executable+5>`，`info threads` 列出 IDLE1/IDLE0/main/ipc1/ipc0，`bt` 读到 `prvIdleTask`/`vPortTaskWrapper`，`monitor resume` 后状态 running，stop 正常释放 GDB/OpenOCD。全量 `npm test` **1696 pass / 0 fail**；真实引擎测试在 `_scratch/esp32-engine-real-test.mjs`。重启 DSH 到端口 4659 后，在宿主内直接调用 `esp32_debug_session start` 就绪、eval、stop 成功；并通过 `scripts/dev-bridge.cjs`（8801→4659）+ `bridge-login.cjs` 在真实浏览器打开 `esp32-demo` 调试台：点击调试约 8.5 s 停 `app_main · main/esp32-demo.c:32`，显示 `config`/`__func__` 局部变量与 `app_main→main_task→vPortTaskWrapper` 栈；继续 → 运行中，暂停 → `cpu.c:64 esp_cpu_wait_for_intr`，复位 → `monitor reset halt` 停空闲帧，停止/重开正常；第 42 行断点命中显示 `1×`，步过到 43 行，43 行步入工程外函数后自动跳回并标“工程外调用”；寄存器 `pc=0x400d8a9c`、监视 `$pc` 显示 `(void *) 0x400d8a7c <app_main+32>`、点调用栈首帧可打开源码。未实机逐项验收变量/内存写入、条件断点、硬件观察点、步出、断线恢复及全部按钮；清理后无 openocd/gdb 残留，截图 `_scratch/bridge-esp32-debug-verified.png`。
- **去掉 ESP32 烧录串口下方的长说明**：删除「只预选有探测证据的 ESP32 串口；…OpenOCD 配置只给「调试」用，留空会按工程 openocd.cfg 查找。」整段（S500），只保留实际串口扫描状态、烧录结果与错误提示；预选/烧录行为不变，UI 回归断言同步改为“该段不存在”。
- **D32Select 裸用 useRef 导致点击「调试」整页崩溃**：`client/src/01-core.js` 顶部只解构了 `useCallback`/`useEffect`/`useState`，S497 的 `D32Select` 却写了 `useRef(null)`，打开调试页首次渲染 `BuildCard` 就报 `ReferenceError: useRef is not defined`。现改为 `React.useRef(null)`（与 ProbeCard 等现有组件一致）。`esp32-console-ui-units` 新增真实 React `renderToStaticMarkup` 渲染 D32Select 的回归用例（修复前必现该 ReferenceError），受影响的 UI 套件 5/5 通过（S499）。
- **蓝牙 SPP 设备清单串口污染**：通道页和画布蓝牙节点原先直接把系统全部串口当作已配对 SPP 设备，甚至真实扫描返回 0 个蓝牙串口后仍可列出并尝试打开 Intel AMT、普通 CH340 等端口。现在 SPP 使用独立 `btPorts` 清单，未扫描、扫描失败或无配对设备时不会回退到普通串口；只有扫描到的真实蓝牙虚拟端口才可打开。
- **通道提示跨来源残留**：串口端口计数、BLE 扫描数量等提示原先是同一字符串状态，切到 WiFi 后仍会显示“BLE 设备 N 个”。提示现在带来源归属，只显示当前数据源所属的测量结果。
- **带缓冲切换通道页的崩溃**：通道流程运行后刷新再切到通道页，波形缓冲可能先于绘图 ref 挂载返回；`plotRect` 此时不再读取 `null`，按当前尺寸安全计算首帧，保留原有测距与框选行为。
- **调试台首帧不挂 ref 导致整页跟着滚、右栏一直定位会话**：工程 override 非空时 `Channels` 的 pending 首帧根节点没有 `shellRef`，而 `useHostRect` / `useFitHeight` / `useChatSessionId` / `useComposerBridge` 的挂载 effect 只跑一次，识别完成后不再重测；`hostRect` 停在 null、不写 `position: fixed`，内容把整页撑高；右栏同时卡在「正在定位当前会话…」。现在 pending 与正式分支共用同一 `div.d32-app`、都挂 `shellRef`，并补了 `client-debug-units` 回归（S489）。
- **ESP-IDF 工程建完不出现在调试台下拉**：`esp32_project_create` 只跑官方 `create-project` / `set-target`，没有写工程选择器认的 `.dsh-stm32/project.json` 与工作区索引，新建的 `esp32-demo` 扫描不到；当前工作区根 `demo` 自己带工程清单，按 S84 扫描只列根工程，兄弟工程更依赖索引。现在创建成功后会写工程清单并登记到父目录的工作区索引，并补 `esp32-units` 回归（S490）。
- **插件状态目录改名为 `.dsh-firmware`，旧 `.dsh-stm32` 继续兼容**：新增 `state-dirs` 统一路径口径——新路径存在用新、只存在旧路径则继续原地读写（不复制/搬移旧目录，也不丢旧配置）；新工程与全新状态写 `.dsh-firmware`。工程清单、工作区索引、flow/dashboard、备份与快照、toolchain/serial 配置、证据缓存、回收站与前端提示同步更新；`dsh-stm32.conf` / `DSH_STM32_*` 环境变量与清单 `kind` 保持兼容。新增 `state-dirs-units` 4 项覆盖旧目录读取与写入落点，`npm test` 129 套件 / 1690 pass / 0 fail（S491）。
- **行首 lint 图标悬停浮层仍是浅色**：鼠标停在编辑器黄色三角形（lint gutter marker）上时，CM6 把 `.cm-tooltip` 直接放在 `ul.cm-tooltip-lint` 上，没有外层 `div`，原深色规则只匹配了波浪线的 `div.cm-tooltip` 形态，导致白底 `#f5f5f5`、灰字。现在两条工具提示规则都覆盖 `ul.cm-tooltip-lint.cm-tooltip`（特异性压过 CM6 base theme），实测 computed 背景 `rgb(24,24,24)`，与波浪线悬停和调试台一致；加 `client-debug-units` 回归（S492）。
- **ESP32 源码 clangd 报找不到 `sys/reent.h`**：ESP-IDF 的 compile_commands 未把 GCC 内置系统头目录列成 `-isystem`，而 clangd 启动没带 `--query-driver`；现在从编译数据库取真实 gcc/clang 路径并传 `--query-driver`，实测 `driver/uart.h` 等 IDF 头的 `pp_file_not_found` 与误报消失、真实工程 0 诊断。加 `lsp-coverage-units` / `client-debug` 回归（S493）。

### 明确未做与范围

- 按用户决定，本轮**不做** `.ioc` 等图形化外设/时钟/引脚配置，也**不做 Flash encryption、secure boot、eFuse 写入或签名密钥生成**。串口 ROM bootloader 的真实硬件验收仍仅经典 ESP32-D0WDQ6 rev v1.1 / 4 MB / CH340 COM6；官方型号列表、target facts、编译成功和离线假探针测试不冒充其它板卡实机验收。
- 内存区间仅来自 `soc.h` 的 `*_LOW/*_HIGH` 地址声明，不等同可用 RAM/Flash 容量；宏表达式不执行。OTA manifest 是完整性元数据不是签名。S502 已用外部 J-Link V9（WinUSB）+ OpenOCD 在经典 ESP32 上实机验证启动、halt、读 PC/调用栈、resume、断点命中、步过、工程外步入跳过、值监视 `$pc`、寄存器与局部变量；启用 apptrace 的固件、变量/内存写入、条件断点、硬件观察点、步出、断线恢复及其它 target 板级外设未实机验收。

### 验收

- 既有真机验收保留：经典 ESP32-D0WDQ6/rev1.1/4MB/COM6 上官方工具链与共享 `firmware_doctor → esp32_probe → esp32_assets → firmware_build → firmware_flash → esp32_logs` 全部通过，真实烧录校验证据与启动日志齐全；target 事实 246 宏/7 未求值/16 区间、缓存与一致性四项均通过。其它型号未用于实物操作。
- 本机官方 IDF v5.5.7 安装全 target 官方工具链后，走打包后的真实工具定义：`esp32_target_matrix` 列出 10 正式 + 2 硬件预览，Linux 主机预览单列，12 个 MCU 的 GCC 均找到；`esp32_target_facts(refresh)` 与 `esp32_doctor` 12/12 成功。真实 `esp32_project_create → esp32_build` 对 **10 个正式 + 2 个预览 target 全部成功（12/12 create、12/12 build，0 失败）**，预览的 h21/h4 返回 `listing:"preview"`；每项检查到 1 个 ELF 与 1 个 app `.bin`，构建约 118–178 s/项。只做编译，没有把这些型号当作硬件验收或写入实物芯片。
- 真实刚构建的经典 ESP32 工程冒烟：`esp32_config get` 读取 1491 项、离线语法校验通过；`esp32_project_ops size (apply:true)` 调用官方 `idf.py size` 成功；`esp32_ota_package pack` 写出 161616 B 真实 app 包/manifest（magic `0xe9`、chip `0x0000`/esp32、6 segments，原构建与包 SHA-256 同为 `6b402668…`），以返回的 `manifestPath` 调 `verify` 八项一致性检查全 true 且 `matchesCurrentBuild:true`。这只是临时工程产物验证，不是 OTA 对目标板的实际升级。
- 离线验证（0.2.2 发布前）：`npm run build` 与 `npm run typecheck` 通过；`npm test` **130 套件 / 1708 项通过 / 0 失败**；`npm run test:size`：包体 **2714.7 KB**（上限 3906.3 KB）/ 解包 **10134.6 KB** / **394 文件**，护栏通过；`npm run test:pack` 全部通过。
- 真实桥接复验（浏览器桥 → 重启后的 DSH 4782，非静态桩）：ESP32 工程识别、状态页和目标/Flash/sdkconfig/产物展示正常；面板真实调用 IDF 构建 `esp32-smoke` 成功（target esp32、约 4.2 s、0 error/0 warning、ELF/BIN/MAP/分区表齐全）；面板真实烧录临时射频 QA 固件到 COM6 成功（460800 baud，多次 Hash of data verified，约 21.8 s）。无 OpenOCD 配置时点调试给出明确“需要提供 OpenOCD 配置”失败，不冒充实机 GDB。该轮桥接时（S507 前）ESP32 画布变量仍为“变量不可用”，S507 起已改为 OpenOCD + GDB 快照 Monitor（见上）。通道页真实 BLE 扫描发现 13–15 个附近设备；本机 TCP/UDP 回环源在真实通道页与画布 WiFi 节点都产生三通道数据（只证明软件链路，不冒充无线空口）。射频 QA 固件（BLE-only、WiFi-only、关闭全校准）均在同一位置——PHY 初始化失败加载校准数据后进入 full calibration——掉出 COM6 并循环重启，未能验证板载 WiFi/BLE 数据通道；随后已恢复原 `esp32-smoke` 固件，COM6 重新稳定枚举。真实桥接发现并修复：SPP 列表混入所有系统串口（含 AMT/普通 CH340）且无配对设备时仍可点打开、通道提示跨来源残留、带缓冲从运行画布切通道页时 `plotRect` 空 ref 崩溃；修复后刷新真实桥客户端验证 SPP 未扫描仅显示“还没扫描”、扫描 0 个后保持空列表并提示配对、无配对端口点击打开不再误开普通串口，切 WiFi 不再显示端口计数/BLE 扫描提示；带缓冲重载不再崩溃且帧继续刷新。

### 升级

- 已安装 `dsh-firmware@0.2.1` 或 `dsh-firmware@0.2.0`：运行 `dsh plugin --profile desktop add dsh-firmware@0.2.2`，然后完全退出并重新启动 DSH。仍在使用旧包名 `dsh-stm32` 的用户先按 0.2.1 说明卸载旧包，再安装 `dsh-firmware@0.2.2`。
- 现有 STM32/ESP32 工程、`.ioc`、构建目录、画布、调试台布局与缓存无需迁移；新状态写入 `.dsh-firmware`，旧 `.dsh-stm32` 继续兼容。ESP32 实机验收仍仅经典 ESP32；板载 Wi-Fi/BLE 数据通道在 0.2.2 发布时尚未实机验收（2026-12-22 已补测 BLE GATT 通知与 Wi-Fi TCP，见 0.2.3；Wi-Fi UDP / 蓝牙 SPP 未单独验收）。

## 0.2.1 — 2026-12-20

### 新增

- 导出公共 `FirmwareProvider` API v1 与 `FirmwareProviderRegistry`，包提供 `dsh-firmware/providers` 子路径。契约覆盖 provider 元数据、能力列表、只读工程识别、工具注册、公共名声明与可回滚卸载。
- 内置 `stm32` provider 接管原有 41 项工具注册，STM32 引擎实现未拆改。新增第二个内置 `esp32` provider（ESP-IDF，实验性）。
- 9 项 ESP32 原生工具：`esp32_env_install`、`esp32_doctor`、`esp32_probe`、`esp32_assets`、`esp32_project_create`、`esp32_project_info`、`esp32_build`、`esp32_flash`、`esp32_logs`。检测/安装、构建、烧录与启动日志由真实 ESP-IDF/esptool 和现有串口桥完成；派生事实缓存写入 `~/.dsh-firmware/esp32`，不混用 STM32 数据。
- **共享 `firmware_doctor` / `firmware_build` / `firmware_flash` 路由**：ESP32 provider 声明这三项公共能力；注册表把两家的真实 parameter schema 合并（`doctor.port` 为 number 或 string，保留各自说明；只有所有候选都要求的字段才保留为必填），生成一个公共入口。按工程事实选择或 `provider:"stm32"|"esp32"` 显式选择；已识别工程但参数不匹配时拒绝，不在另一家重试，不把 STM32 烧录参数传给 ESP32。返回保留原生报告字段并附加 `provider`。共享路由按 owners 引用计数卸载；历史 `stm32_*` 别名直连原实现。
- ESP32 当前只声明经典 ESP32 + Windows + 串口烧录的首个实证范围；JTAG/GDB、`.sdkconfig` 事务、OTA/安全启动和自动串口选择尚未实现。
- 16 个跨芯片语义成立的工作流新增 `firmware_*` 公共工具名，原 `stm32_*` 继续注册为等价兼容别名：`firmware_doctor`、`firmware_project_export`、`firmware_build`、`firmware_flash`、`firmware_debug_run`、`firmware_debug_session`、`firmware_debug_eval`、`firmware_debug_stop`、`firmware_serial`、`firmware_wave`、`firmware_wave_action`、`firmware_pdf_read`、`firmware_datasheet_fetch`、`firmware_datasheet_list`、`firmware_datasheet_lookup`、`firmware_part_search`。
- `docs/providers.md` 记录契约、命名分类、冲突处理和接入步骤。

### 兼容与边界

- 25 个 STM32 专用工具保留 `stm32_*`，不提供 `firmware_*`：其中 CubeMX、`.ioc`、USER CODE、SVD/寄存器、CMSIS DFP、RTT、画布、资产缓存与原理图对账均未改名为通用能力。
- STM32 的 16 个旧别名与 13 个独有公共名直连原实现；3 个共享公共名按候选路由；总计仍注册 66 个不重名工具（STM32 直接登记 54 个 + ESP32 12 个），没有因多家声明而翻倍或丢名。旧 `stm32_*` 名、斜杠命令 `stm32-*` 与既有 API/存储路径继续有效。
- 注册表校验 provider API 版本、唯一 id、工具名全局唯一、公共名合法且同一 provider 不把两个原生工具映射到同一公共名；`publicToolNames` 引用未注册原生工具会失败。注册失败或宿主拒绝时回滚该 provider 已登记的原生工具与它完成的共享路由；未经声明的同名原生工具仍拒绝。

### 验收

- 真机：经典 ESP32-D0WDQ6 rev v1.1 / 4 MB Flash / CH340 COM6，ESP-IDF v5.5.7（官方镜像安装：esptool 4.14.0、GCC 14.4.0、CMake 3.30.2、Ninja 1.12.1）。通过打包后的工具定义走通 doctor → probe → project_create → assets refresh → build → flash → logs：构建 88.5 s / 0 error / 0 warning，产物 ELF 2,695,816 B、BIN 161,616 B、MAP 2,278,549 B、分区表 3,072 B；写入后两次 `Hash of data verified`；复位后采集 52 行，有 ROM/2nd stage bootloader/应用启动日志，无 panic、无 IDF 运行警告，实际 `SPI Flash Size : 4MB`。
- 真机验收发现并修复：IDF 生成的默认配置是 2 MB，而探测到 4 MB；`esp32_project_create.flashSize` 可在创建时写入 `sdkconfig.defaults`，重建后 2 MB header warning 消失。
- 共享路由真机验收（COM6）：`firmware_doctor({projectDir, port:"COM6"})`、`firmware_build({projectDir})`、`firmware_flash({projectDir, port:"COM6"})` 均由工程识别自动选中 `provider:"esp32"`，增量构建 2.5 s，烧录 7.3 s 并两次 `Hash of data verified`，随后 `esp32_logs` 52 行、4 MB 配置、无警告。同一公共 `firmware_doctor` 对真实 STM32 `program` 工程自动选 `provider:"stm32"`，环境体检 ok、工具链 10/12；原 `stm32_doctor` 不带 `provider` 字段且消息一致。
- `npm run build` 通过；`npm test`：122 个离线套件、1604 项通过、0 失败（新增共享路由 7 项；Provider 原 8 项更新为多 provider/路由断言；ESP32 9 项）。
- `npm run test:pack` 全部通过；`npm run test:size`：包体 2547.7 KB / 解包 9496.2 KB / 378 个文件，护栏通过。

### 升级

- 已安装 `dsh-firmware@0.2.0`：`dsh plugin --profile desktop add dsh-firmware@0.2.1`，然后完全退出并重新启动 DSH。旧 `dsh-stm32` 用户仍按下节先卸载旧包，再安装 `dsh-firmware@0.2.1`。
- 原有 STM32 工程、`.ioc`、构建目录、画布、调试台布局与缓存不需要迁移；新增 ESP32 实验性支持，当前实测范围为经典 ESP32 + Windows + 串口 ROM bootloader 烧录。

## 0.2.0 — 2026-12-19

### 变更

- **仓库、npm 包与 DSH 插件更名为 `dsh-firmware`**：从“STM32 专用工具”调整为面向多芯片固件的全流程插件；当前唯一完整支持的平台仍是 STM32，ESP32 及 `firmware_*` 统一工具面属于后续版本。Host 导出名、`cordis.patch.yml` 的包引用、客户端模块 ID 与设置页标题（`DSH Firmware 设置`）同步更新，包描述和 README 中英文同步为新的跨芯片定位。
- **旧版兼容层保持不变**：41 个工具继续使用 `stm32_*`，7 条斜杠命令继续使用 `stm32-*`；`cordis` entry id 仍为 `stm32`，HTTP API 仍为 `/dsh-stm32/api/*`，项目元数据与缓存仍使用 `.dsh-stm32`、`%LOCALAPPDATA%\dsh-stm32`、`~/.dsh-stm32`，环境变量仍识别 `DSH_STM32_*`。0.2.0 只改对外身份，不要求用户迁移工程、画布、调试台布局或缓存；不存在的 `firmware_*` 兼容别名不会虚报。
- **MCU 事实输出与内置 Skill 使用新品牌**：`dsh/mcu.json` 的 `generator.plugin` 改为 `dsh-firmware`（schema 仍为 `dsh-mcu/1`）；随包 STM32 Skill 的标题、说明与包安装示例更新为新名称，工具与工作流约束本身不变。
- **新增身份迁移单测**：核对包元数据、Host/loader/客户端名称一致，以及旧 API 前缀、项目清单 kind 与画布存储路径仍稳定。发布版共 118 个离线套件、1580 项通过、0 失败；npm tarball 2510.0 KB / 解包 365 个文件，解包烟测与包体护栏通过。

### 升级

由于 npm 包名变化，已安装的 `dsh-stm32` 不会原地升级。先卸载旧包再安装新包并重启 DSH：

```powershell
dsh plugin --profile desktop remove dsh-stm32
dsh plugin --profile desktop add dsh-firmware@0.2.0
```

仓库地址改为 <https://github.com/JingYu-er/dsh-firmware>；`v0.1.17` 及更早的 `dsh-stm32` 发布记录保留。

## 0.1.17 — 2026-12-19

### 变更

- **芯片事实与 F1 SVD 改为从官方/上游现场派生，.ioc 族模板保留在仓库并随包分发**：删除对已弃置自建资产仓与静态清单下载器的依赖。首次用到某族时，设备事实从 ST 官方 `STM32_open_pin_data` 的 MCU XML 与官方 `cmsis-device-<族>` 的文件清单/链接脚本现场派生；F1 SVD 从上游原始 ST SVD 现场解析精简。结果写入 `%LOCALAPPDATA%\dsh-stm32\cache\upstream`，记录真实来源 URL、tree sha、sha256 与时间，24 小时复用、坏缓存自动重建、刷新失败可回退有效旧缓存；`DSH_STM32_OFFLINE=1` / `download=false` 禁用联网读取。**非 F1 HAL `.ioc` 族模板仍保存在 `assets/ioc` 并随包发布，建工程直接读取，不再运行时生成模板**。`stm32_assets` 改为运行期派生缓存诊断与清理（不管理仓库模板）；`assets/device`、`assets/templates`、`assets/manifest.json` 等非最终运行时快照只保留在 `test/fixtures/upstream-derived` 供离线兼容测试/旧值比对。新增/重写上游派生单测与解包烟测；包内必须包含 `assets/ioc/family/*.ioc` 与运行时 SVD 转换器 `scripts/assets/svd-f1.mjs`。详见 `docs/data-assets.md`。

## 0.1.16 — 2026-12-19

### 新增

- **Agent 画布工具 `stm32_canvas`**：新增 `get` / `apply` / `undo`。Agent 只需声明要显示的节点、要连接的端口和布局策略，工具会校验真实 ELF 变量、自动管理变量组、按依赖层级排版并持久化到工程；`get` 可检索变量，`undo` 可回滚最近一次 Agent 写入，最多保留 20 个事务。
- **画布乐观锁与自动刷新**：流程写入携带内容哈希 `revision`；浏览器保存与 Agent 写入冲突时返回 409 并保留现场，页面空闲时自动载入后台修改并保留撤销历史。新接口为 `/canvas/flow`、`/canvas/dashboard`，旧 `/monitor/*` 页面接口作为兼容别名保留。
- **插件自有工程清单**：工程身份统一由 `<工程根>/.dsh-stm32/project.json` 识别，不再用 `.ioc`、`CMakeLists.txt`、`.kicad_pro` 或目录名猜测；工作区索引中的旧工程首次列出或使用时自动补写清单。画布、寄存器版、HAL 版及未来芯片工程共享同一发现规则。

### 优化

- **画布页面命名统一**：左侧活动栏和对应页面标题中的 `Monitor` 改为「画布」；页面活动标识改为 `canvas`，组件、DOM 类名、CSS、本地存储键、同步频道与文档同步改名，旧本地键与旧活动值仅用于兼容迁移。后端 `MonitorService` 与探针监视接口仍保留采样引擎名称。
- **文档校准**：中英文 README 更新为 41 个工具、116 个离线单测套件 / 1568 项通过、当前调试台五入口与源码目录结构，并链接画布说明与路线图；`docs/canvas.md` 按 0.1.16 重写采样与暂停/清空、节点与子流程、流程 v3 / revision、仪表盘及新旧 Web API，明确记录与回放 UI 已移除、旧后端保留兼容；路线图标注历史已完成项与版本迁移，源码精读指南顶部标明其为早期快照并给出新增入口。
- **文件编辑器查找替换改为 VS Code 式右上角悬浮面板**：`Ctrl+F` 打开查找，自动带入已选文本；`Ctrl+H` 打开查找与替换并展开替换行。面板支持区分大小写（`Aa` / Alt+C）、全字匹配（`ab` / Alt+W）、正则（`.*` / Alt+R）、在选定内容中查找、保留替换大小写（Alt+P）、当前/总数计数、上一个/下一个（F3 / Shift+F3 / Enter / Shift+Enter）、替换当前与全部替换（Ctrl+Alt+Enter）、单击外部或 Esc 关闭；只读文件自动禁用替换。`Ctrl+/` 显式绑定切换当前行/选中多行的行注释，并与 VS Code 一样保留缩进、支持再次执行取消注释。
- **Monitor 流程节点展示统一**：节点按尺寸分为紧凑、常规与宽节点，头部只保留标题、状态点和必要操作；状态统一为实时/错误/待机，通道节点显示连接状态；变量/类型/地址等次要信息收进摘要行，窄节点隐藏类型/地址，宽节点显示；曲线、雷达图、3D 姿态、多曲线图例与等待占位按可用宽度裁剪，错误信息支持悬停查看完整内容；监视表按容器宽度自动隐藏次要列，仪表盘嵌入节点不再重复显示“节点显示”和地址。
- **Monitor 曲线节点交互与通道图一致**：实时曲线、多曲线及仪表盘嵌入曲线统一显示 X/Y 轴刻度与当前可视范围；支持 Shift+滚轮缩放 X、Ctrl+滚轮缩放 Y、普通滚轮平移、拖动画布平移；底部 X 范围条可拖端点缩放/拖中间平移、右侧 Y 范围条可拖端点缩放/拖中间平移，双击复位；支持 Shift 或点击“引用”后拖拽框选区间，点击“引用到对话”把区间与各曲线统计（点数/最小/最大/平均/RMS）带入对话。
- **Monitor 曲线节点图形类型与通道图一致**：实时曲线与多曲线节点（含仪表盘嵌入）新增与通道图相同的「波形 / 条形图 / 直方图 / 频域」四种图形类型；条形图支持分桶数与平均/最大/最小聚合，直方图支持分箱数，频域支持 FFT 点数、Hann/Hamming/Blackman/矩形窗与线性/dB 幅度单位；图形类型与参数保存在流程节点配置中，属性面板按类型显示对应设置。频域与直方图的 X/Y 轴、可视范围、引用到对话摘要同步按对应量纲显示。
- **多曲线节点输入口合并**：多曲线节点由 8 个独立输入口改为单个多路输入口，最多可接入 8 路数值连线，多路曲线在同一坐标系叠加显示；旧流程中的 v1–v8 连线自动迁移到统一输入口，保留原有曲线顺序与历史数据。
- **Monitor 曲线缓存与历史样本扩容**：Monitor 服务端样本缓冲与初始返回上限由 1200/600 提升到 20000，客户端 Monitor 样本缓存、流程求值历史、多曲线节点和历史时间戳同步提升到 20000；实时曲线节点窗口样本数范围扩到 10–20000、默认 5000，旧流程中默认 120 点的实时曲线自动迁移到 5000；曲线节点渲染按像素宽度做 min/max 降采样，保留统计与引用区间精度，避免大量样本导致 SVG 卡顿。
- **图标按钮居中统一**：流程节点关闭、变量添加、断点编辑/删除、Watch 删除、LSP 引用面板关闭、失败提示关闭以及通道图/画布引用等小按钮统一使用 flex 居中，叉号、加号等改用与界面一致的 Codicon 图标。
- **多曲线节点空输入不再显示提示占位**：未接入输入时只保留节点标题与输入口，不再显示大号「至少连接 1 个输入」提示。
- **Monitor 曲线节点裁剪与频域自适应修复**：曲线节点 SVG 数据统一裁剪在绘图区内，越界曲线不再压到 X 轴刻度；频域 dB 自动范围覆盖全部曲线的最低值（保留 80 dB 最小动态范围、最多下探 120 dB）；容器尺寸变化时补测并重算图表，避免拉伸模糊与坐标错位。
- **Monitor 曲线节点范围条与拖拽全图形支持**：波形、条形图、直方图和频域曲线节点（含仪表盘嵌入）都显示底部 X 范围条与右侧 Y 范围条；可直接拖拽曲线平移 X/Y 范围，范围条支持拖动两端缩放、拖动中间平移、双击复位；直方图与频域的范围条用于选择参与统计/FFT 的样本时间窗。

### 修复

- **画布采样控制**：修复清空采样在暂停后无效、通道流在清空后旧样本复活的问题；通道流程暂停时冻结曲线与时间轴，继续后不出现暂停区间的断线；只保留暂停/继续与清空采样，暂停保留当前曲线，继续时从原图接着画。
- **自动布局与节点显示**：自动整理改为按节点真实高度分层，解决 RTT、串口等节点在不同缩放下的重叠；修复通用按钮样式覆盖节点端口、关闭钮与变量添加钮的问题；节点内容改为仅纵向滚动，不再出现横向滚动条遮挡标签。
- **滚轮与图表交互**：修复实时曲线和多曲线节点吞掉普通滚轮、导致画布无法平移的问题；控件上保留原交互，画布与节点上均可正常缩放/平移，图表范围条与选择区间引用保持可用。
- **监视表可见列**：监视表支持逐列显示/隐藏并跨刷新保存，隐藏仅影响表格展示，不停止采样、不影响变量组与其他节点。
- **接口与启动**：修正新画布 GET/POST 路由被通用方法门禁误拦截的问题；修复旧工作区索引条目绕过插件工程清单、路径缺失或清单无效仍被列为工程的问题。

### 验证

- `npm run build`、`node test/run-units.mjs`：**1568 通过，0 失败**；`node scripts/pack-size.mjs`：3552.2 KB（上限 3906.3 KB），通过。首轮有 RTT/会话套件因本机 3333 端口瞬时占用失败，复查端口释放后单独重跑与全量重跑均通过。
- `stm32_canvas` 使用真实 demo ELF 在独立临时工程中验证：真实符号解析、错误变量名拒绝、节点/连线/变量组自动创建与持久化、过期 revision 409、撤销恢复全部通过。
- 画布在真实调试台与重建后的浏览器 harness 中完成 RTT 实时数据、暂停/继续、清空采样、布局、节点尺寸、滚轮、隐藏列等交互回归；宿主重启说明：运行中的 DSH 需要重启/重载才能加载本次构建的宿主工具和新路由。

## 0.1.15 — 2026-12-18

### 新增

- **probe-rs CLI Monitor 后端**：探针配置新增「内存后端」选择（OpenOCD Tcl / probe-rs CLI）；probe-rs CLI 通过 `probe-rs read b8` 直接读内存，不依赖 OpenOCD，适合只有 probe-rs 或没装 OpenOCD 的环境；界面明确标注无侵入/快照/写变量/多核能力不可用，建议采样间隔 ≥500ms，探针连接测试与启动透传后端选择。
- **变量/通道混合采样时间对齐**：Monitor 样本与通道数据源样本统一按真实时间戳合并，通道值在相邻样本间做线性插值，通道独立流程也按各源时间轴插值对齐。
- **客户端源码按职责拆分**：`client/src/*.js` 拆分为接口与基础 UI、流程与通道数据源、监视仪表盘、调试台主界面与包装片段，构建脚本按顺序拼成单文件 `client/client.js` 再输出到 `lib/client.js`，保持宿主单入口加载方式。
- **Monitor 多标签编辑冲突检测**：流程和仪表盘保存成功后通过 BroadcastChannel 广播工程与保存时间；其他标签页收到后显示冲突横幅并暂停自动保存，可选择「重新加载」读取工程最新版本，或「继续编辑并覆盖」保留当前修改。
- **仪表盘嵌入节点内容自适应与提示样式修正**：仪表盘卡片里的实时曲线、多曲线、雷达图、3D 姿态、信号活动、数值显示与日志节点随卡片尺寸重新布局与重绘，图表不再使用固定画布；通道数据源启动成功等提示改用信息样式，不再套用错误框样式。
- **Monitor 通道数据源共享连接与冲突校验**：多个通道数据源节点按物理数据源接口（串口/蓝牙 SPP 共用 serial、蓝牙 BLE、WiFi、RTT）分组，同一接口且配置一致的节点共享一条 SSE 流，样本、通道数与连接状态同步分发到组内全部节点，避免重复的 RTT dump 定时器与协议互相覆盖；同一接口配置不一致时流程校验报错并在节点预览中提示冲突，不再允许多个节点各自建连。
- **Monitor 节点内容随尺寸自适应**：拖拽调整节点宽高后，实时曲线、雷达图、3D 姿态、信号活动、多曲线、监视表、数值显示与日志节点内部内容随可用区域重新布局；图表使用 ResizeObserver 测量容器尺寸并重绘，数值字号按节点尺寸缩放，监视表与日志随高度扩展并滚动。
- **Monitor 通道数据源流程节点**：节点库新增串口、蓝牙（SPP/BLE）、WiFi（TCP/UDP）、RTT 四个流程节点，属性面板复用通道页配置和四种协议（文本 CSV / 二进制浮点 / 自定义帧 / 原始字节），可在检查器内直接打开/关闭数据源；检测到 N 个通道后自动生成 CH1–CHN 输出口并支持接入运算、显示、监视表和曲线节点。纯通道流程无需 ELF 变量采样即可独立运行、暂停/继续/停止/清空，通道样本按时间合并进流程求值，与变量节点混用时按 Monitor 采样时刻对齐。
- **仪表盘插入改用缩略网格并停留在画布**：流程节点右键「插入到仪表盘」后不切换视图，仍停留在流程画布并弹出缩略网格对话框，已占用卡片以灰色块和节点名称显示，占用格不可作为框选起点也不可包含在选区中；在空闲格子拖动框选并释放后仅保留选区，可重新框选，点击左侧「确定」才按所选列/行/跨度插入卡片（右侧为「取消」），插入后可继续在画布右键插入下一张卡片，Esc 或取消关闭。
- **节点库/配置节点拖拽进流程画布**：左侧节点库和配置区按钮均可直接拖拽到流程画布，按鼠标落点创建节点并自动选中；拖拽经过画布时显示虚线高亮，点击按钮快速创建仍保留。
- **Monitor 仪表盘全节点绑定**：仪表盘改为按「节点 + 输出端口」保存卡片（v2 文档，自动迁移旧版按变量保存的布局），同一节点可插入多张卡片；所有非配置数据/显示节点都可通过右键「插入到仪表盘」或从节点库拖入仪表盘。`display`/`log`/`graph`/`curves`/`table`/`radar`/`attitude`/`activity` 直接嵌入对应组件；计算/布尔节点可切换控件并显示只读标识，变量节点仍可写。`evaluateFlow` 新增每个节点的数值/布尔历史 `nodeHistories` 供仪表盘量程与曲线使用。
- **Monitor 仪表盘卡片操作增强**：`Ctrl+Z / Ctrl+Y` 撤销/重做仪表盘操作；单个卡片右键菜单支持编辑属性（列/行/宽/高、锁定/解锁）、复制卡片（自动寻找空位）、从仪表盘移除；网格拖动/缩放与放置检测卡片碰撞并拒绝重叠；节点删除后清理失效卡片；工具栏支持导入/导出仪表盘 JSON，并自动保存到工程 `.dsh-stm32/dashboard.json`（后端 `/monitor/dashboard` GET/POST）。
- **Monitor 仪表盘网格布局**：仪表盘改为 12×8 可调单元格网格（工具栏可设置列/行）。在流程中右键变量节点选择「插入到仪表盘」，然后在网格上拖动框选放置区域，即可决定对应卡片的格子位置与占用格数；Esc 可取消放置。已放置的卡片可拖动标题移动、拖动右下角调整占格数。格子布局按工程保存在 `dsh-stm32:monitor-dashboard-layout:<projectDir>`，网格行列数保存在 `dsh-stm32:monitor-dashboard-grid:<projectDir>`，工具栏提供「重置布局」重新自动排列。控件类型、参数与实时值仍按原配置保存。
- **Monitor 监视表与多曲线节点**：将「监视表」和「多曲线」从独立视图改为流程节点，移除对应页面入口。监视表节点以表格显示流程中所有变量的当前值、变化、最小/最大/平均/RMS、地址、类型和原始字节；多曲线节点提供 8 个可选数值输入（至少连接 1 个），在同一坐标系按共用量程叠加显示各输入最近 180 个样本并显示最新值。
- **Monitor 可视化节点**：将 Radar 雷达图、3D 姿态和信号活动面板做成流程节点，移除独立「可视化」页面。雷达图节点支持 3–8 个数值输入，按各轴最近 120 样本量程归一化绘制；3D 姿态节点用 Roll/Pitch/Yaw 三路输入（度）驱动透视立方体与 XYZ 轴；信号活动节点显示输入最近 40 个样本的跳变热力条和变化次数。节点均可从左侧节点库添加并接入变量节点，预览随采样实时更新。
- **Monitor 顶栏精简与自动保存**：移除顶栏的撤销/重做/保存/删除/清空/导出/导入/CSV 按钮；视图切换移到左侧监视栏下拉；流程每次修改后 300 ms 自动保存到工程 `flow.json`，顶栏仅显示自动保存状态，Ctrl+S 仍可立即保存；撤销、重做、删除选中、清空画布、导入/导出流程与导出采样 CSV 移入画布右键菜单，快捷键继续可用。
- **监视表统计列**：Monitor 监视表新增最小、最大、平均、RMS 四列，按当前缓冲区（或回放记录）样本计算；数值统一保留最多三位小数，空样本显示 —。
- **Monitor 多曲线与变量分组**：新增「多曲线」视图，支持把当前流程变量同图叠加、固定常用变量、保存/应用/删除变量分组；多曲线选择、固定变量与分组按工程保存在本机。配置 `dsh-stm32:monitor-curves:<projectDir>`，与仪表盘布局一样可跨刷新保留。
- **Monitor 仪表盘通用控件**：仪表盘卡片可在数值、仪表盘（Gauge）、开关、进度条、滑块、输入框、按钮、下拉与模板控件间切换，控件类型与量程/选项/模板等参数按工程保存；可写控件调用 Monitor 写变量接口（读取 RAM、仍受 RAM 范围与符号可写校验约束），并显示写入结果。
- **Monitor 公式与统计节点**：流程节点库新增「公式」与「统计」节点。公式节点接收 a/b/c 三路数值输入，支持 + - * / % ^、sin/cos/tan/abs/sqrt/exp/log/log10/min/max/pow、floor/ceil/round、PI/E 及 `a + sin(b)` 形式表达式并拒绝未知标识符/非有限结果；统计节点支持窗口平均、最小、最大、RMS、峰峰值与最新值，窗口样本数 1–600。
- **Monitor 实时曲线完整配置**：实时曲线节点支持窗口样本数（10–600）、Y 轴手动下限/上限、曲线/柱状图类型切换与曲线填充；节点预览按配置窗口和量程绘制，校验下限必须小于上限。
- **ELF 位域成员展开**：DWARF 结构体/联合体中的位域成员不再跳过，解析 `DW_AT_bit_size` / `DW_AT_bit_offset` / `DW_AT_data_bit_offset` 并生成独立可采样符号；解码按字节序截取位域并对有符号位域做符号扩展。
- **附加符号提供器与变量清单导入**：新增 `json-symbols` 符号提供器，支持 `.dsh-stm32/monitor-symbols.json` 与 `monitor-symbols.map`（GNU map 地址+符号名行）；Monitor 左侧「导入清单」支持 exe-config/JSON/CSV 变量名清单，匹配当前 ELF 可采样变量后写入变量组；ELF 配置节点可选择符号提供器。
- **CubeMonitor 专用可视化**：Monitor 新增「可视化」视图，包含 Radar 雷达图（3–8 个变量，按各自历史量程归一化）、3D 姿态控件（Roll/Pitch/Yaw 三变量旋转立方体与坐标轴）、Activity 信号活动面板（最近 40 个样本的跳变热力条、跳变次数与当前值）；选择按工程保存在本机。
- **通道页图形种类补齐**：波形画布新增条形图（按时间分桶，支持平均/最大/最小聚合与分桶数选择）、直方图（按幅值分箱，可调分箱数）与真实频域图（基-2 FFT、Hann/Hamming/Blackman/矩形窗、256–4096 点、线性/dB 幅度）；与波形共用通道隐藏、X/Y 轴小数位、网格、字号、线宽、截图和清空数据等设置。四种图形均可引用到对话：条形图与波形拖拽选区，直方图/频域一键引用当前可见窗口；芯片标签按图形种类显示，摘要带图形种类与当前参数，非波形引用附带同一时间窗的时域波形图。
- **探针接口自动识别**：烧录、调试会话、`stm32_debug_run`、寄存器读取和 Monitor 在启动 OpenOCD 前探测当前 USB 探针，自动把工程 `openocd.cfg` 的 `interface/...` 行覆盖为对应接口（ST-Link → `stlink-dap.cfg`，DAPLink/CMSIS-DAP → `cmsis-dap.cfg`，J-Link → `jlink.cfg` 并补 `transport select swd`），运行时配置写到工程 `.dsh-stm32/tmp/`，工程原 `openocd.cfg` 保持不变；换探针后无需手改配置。
- **多探针选择与工程级优先级**：状态页探针卡片新增「探针选择」，默认自动，也可按序列号选择指定探针；选择按工程保存到 `.dsh-stm32/probe-selection.json`，只对当前工程生效，该工程的烧录、调试会话、`stm32_debug_run`、寄存器读取、Monitor、RTT 等所有探针入口统一读取；OpenOCD 运行时配置写入 `adapter serial`，probe-rs 命令写入 `--probe VID:PID:Serial`。手动选择的探针不在线或缺少序列号时给出明确错误，不会静默切换到别的探针。
- **探针选择器界面统一**：状态页探针选择改为与 DSH 深色/浅色令牌一致的自绘下拉，不再使用 Windows 原生 `select` 的白色弹层和蓝色高亮；支持点击外部关闭、Escape 关闭、方向键/Enter 操作与选中勾选。
- **Monitor 非侵入变量监视（流程画布版）**：调试台左侧 `Monitor` 活动视图改为类似 LabVIEW / Simulink 的流程画布；从 ELF/DWARF 读取全局变量表，未暂停目标的情况下通过 OpenOCD Tcl 批量读 RAM。节点库提供变量读取、常量、数学运算、比较、逻辑运算、数值显示与实时曲线；支持拖动节点、端口连线、选中删除、节点属性面板、三种示例流程、暂停/继续/停止/清空、CSV 导出与流程 JSON 导入导出。流程按工程保存到浏览器本地存储，运行前执行变量、连线与循环依赖校验。
- **可扩展的监视层**：把符号提供器、内存后端、连接、解码与采样服务拆成独立契约；当前内置 `elf-dwarf` + `openocd-tcl`，后续芯片/调试器实现 `MonitorSymbolProvider` / `MonitorBackend` 并注册即可，页面无需改动。文档见 `docs/canvas.md`。
- **Monitor 配置节点**：流程画布新增探针配置（OpenOCD 配置、适配器速率、访问端口/AP、目标核名称）、ELF 配置（显式 ELF 路径与重新解析）、变量组（变量搜索/勾选、采样间隔、采集模式、触发方式、触发变量与阈值）；旧流程无变量组时保持按变量读取节点汇总的兼容行为。
- **Monitor 采集扩展**：支持上升沿/下降沿触发（等待触发期间不记录，命中后从触发样本开始）、snapshot 快照模式（OpenOCD 下短暂 halt/读取/resume）、多核访问端口/目标核选择，以及探针连接测试按钮；测试通过临时 OpenOCD 会话验证连接后立即释放。
- **ELF/DWARF 成员展开**：全局数组与结构体展开为可采样的标量成员（如 `g_rtt.acID[0]`、`g_arr[i].field`），容器本体保留但不可直接采样；位域成员同样展开为独立标量并带位偏移/位宽，按目标字节序解码。
- **流程画布视图操作**：空白处左键拖拽平移画布；空白处滚轮以鼠标指针为中心缩放（40%–250%），网格背景同步移动与缩放，状态栏显示当前缩放比例；节点、连线与属性面板上的鼠标操作不受影响。
- **批量读取优化**：OpenOCD 后端合并连续/重叠内存区域后发送 `mdb`，按原始变量切分返回字节；状态新增平均/最大读取耗时、采样间隔范围与抖动统计，界面状态栏展示。
- **触发增强**：支持高/低电平触发、单次/连续触发、触发保持时间、触发超时与预触发样本；等待触发时显示当前变量值，状态支持「触发超时」，实时曲线绘制触发点虚线标记。
- **探针稳定性**：读取失败自动关闭旧会话并重连 OpenOCD 探针；连续失败停止并给出探针/目标/Tcl/ELF/目标停止错误分类与建议；运行期间 ELF 大小或修改时间变化自动停止并提示刷新变量。
- **写变量**：变量检查器支持写入标量变量（bool/整数/浮点，含 u64/i64），按目标字节序编码；写入前确认，写入时短暂暂停目标并恢复，与采样串行化；拒绝 Flash/系统存储/非 RAM 地址，保留最近 100 次写入记录。
- **自动记录与历史回放**：Monitor 采样自动落盘为 JSONL（含文件头/样本/收尾），单文件 2 MB 切段、最多保留 10 个分段滚动清理；侧栏可浏览记录、游标拖动/播放回放，并导出 CSV（含 raw 字节列）或完整 JSON。
- **监视表与仪表盘**：Monitor 新增「监视表」（当前值/变化/地址/类型/原始字节）与「仪表盘」（数值卡片/开关/进度条，拖拽排序并按工程保存布局）视图，支持回放数据驱动。
- **撤销/重做与未保存保护**：流程编辑支持 Ctrl+Z/Ctrl+Y/Ctrl+Shift+Z/Ctrl+S、撤销/重做/保存按钮、最多 60 步历史与连续修改合并；未保存修改显示标记并在刷新/替换/导入/清空前提示保护。
- **画布操作增强**：Monitor 画布新增缩放/适应/100% 按钮、右上角小地图、Shift 框选多节点、复制粘贴（Ctrl+C/Ctrl+V）、拖动过程平滑跟随并松手后 16px 网格吸附、节点右/下/右下边缘缩放并保存宽高、变量列表限高滚动、自动整理布局与中键拖拽平移。
- **流程节点扩展**：新增线性映射、平滑滤波、上下限判断、取反、选择器、数学函数（sin/cos/abs/clamp）、流程内触发与文本日志显示节点，含配置校验与求值器状态处理。
- **流程持久化到工程**：Monitor 流程保存到工程 `.dsh-stm32/flow.json`（v2 文档 `{version,savedAt,flow}`），原子写入并保留 `.bak`，读取旧版 v1 顶层 nodes/edges 自动迁移并写回 v2；localStorage 保留为离线兜底，读取/保存失败在底部提示。
- **多核/多探针扩展**：探针配置可「列出目标核」并直接选择 OpenOCD target（显示 AP 编号与当前目标）；Monitor 增加控制会话互斥，首个开始采集的会话控制探针，其它会话只读查看并显示提示、禁用控制按钮。
- **Web API**：新增 `/monitor/symbols`、`/monitor/state`、`/monitor/start`、`/monitor/pause`、`/monitor/resume`、`/monitor/stop`、`/monitor/clear`、`/monitor/probe-test`；`/monitor/start` 增加 `mode`、`trigger`、`accessPort`、`targetName` 字段，`/monitor/symbols` 增加 `elfPath`。

### 修复

- **probe-rs 后端能力与测试**：新增 M12（probe-rs read 参数/输出解析）与 M13（后端注册与能力区分）单测；探针连接测试、目标核列表按所选后端分发。
- **移除 Monitor 画布「网格」开关与复制/粘贴按钮**：网格按钮只控制松开鼠标后是否把节点坐标吸附到 16px 网格，视觉差异很小；现移除工具栏的网格、复制、粘贴按钮（复制/粘贴仍保留 Ctrl+C/Ctrl+V 快捷键），节点拖动后固定自动吸附 16px 网格。
- **Monitor 画布滚轮缩放**：鼠标停在流程节点或连线上时滚轮缩放曾被事件过滤忽略；现仅跳过按钮、输入框等控件，节点、连线与画布空白处均可滚轮缩放。
- **通道页引用与 RTT 状态**：修复 probe-rs RTT 打开后左侧仍显示「RTT 未打开」且关闭按钮不可用的问题（启动响应 `started` 视为已打开）；条形图引用芯片不再误写「波形」，直方图/频域图也可直接引用到对话。

### 验证

- `npm run build`、`node test/run-units.mjs` 通过（TOTAL pass=1521 fail=0；新增 `dashboard-store-units.test.mjs` D1–D2、`client-debug-units.test.mjs` S448 仪表盘 v2、S449 缩略网格放置、S450 停留在画布连续插入、S451 确定后插入/可重新框选/确定在左取消在右与 S452 节点库拖拽进画布；全量首次运行时 `wave-buckets-units.test.mjs` S357 时序断言失败，单独重跑与随后全量重跑均通过）。`node scripts/pack-size.mjs` 通过（包体 3086.9 KB，上限 3906.3 KB）。
- `node scripts/pack-size.mjs` 通过：包体 3054.2 KB（上限 3906.3 KB），447 个文件。
- harness 重建后在浏览器验证 Monitor P4 新界面：监视表统计列、仪表盘控件类型切换（含仪表盘 Gauge 弧线）、多曲线视图、可视化视图（Radar / 3D 姿态 / Activity 卡片）、流程节点库公式/统计节点与公式属性面板均能渲染；mock 数据下可运行流程并显示仪表盘实时数值。后端位域/json-symbols 与 provider 参数通过单元测试验证；接入真实 DSH 需重启宿主加载新 `lib/`。
- 仪表盘 v2 经 mock harness 与插件浏览器桥接真实调试台验证：右键节点/节点库拖拽插入、框选放置、显示节点（实时曲线/监视表/多曲线/雷达图/3D 姿态/信号活动/日志显示/数值显示）嵌入、计算节点只读、卡片复制/锁定/移除、撤销/重做、网格布局与 v2 localStorage 持久化均正常；节点拖拽插入修复了事件挂到旧版 Legacy 组件的问题。后端 `dashboard.json` 持久化以单元测试与真实宿主重启后的接口为准。
- harness 内置 Monitor 桩验证：变量读取 → 实时曲线、阈值判断、变量/常量/数学运算/数值显示手工连线、运行/暂停、示例替换与刷新后流程持久化均通过。
- 通道页图形种类已通过插件浏览器桥接真实调试台 + RTT（ST-Link / STM32F103C8）实测：波形、条形图、直方图、频域切换正常，RTT 实时数据约 4 Hz 更新；四种图形引用到对话的芯片标签分别为波形/条形图/直方图/频域，提要带图形参数和统计表；probe-rs RTT 打开/关闭按钮状态正常。
- 真机（ST-Link + STM32F103C8T6）：探针连接测试成功（target `stm32f1x.cpu`）；ELF 变量表展开 858 个符号（852 个可采样），含 `g_rtt.acID[0]`；快照模式采样时 `g_work_loops`/`g_led_blink_count` 递增，触发模式在阈值穿越后命中并开始记录；`g_work_loops` 在读取时继续运行，快照读取后目标恢复运行。
- 文件操作与界面验证所用的临时脚本不入库；正式界面/后端改动已通过 harness 重建与包体护栏检查。
- 探针选择器已在插件浏览器桥接调试台实测：深色自绘下拉外观、选择指定探针、切回自动与 Escape 关闭均正常；探针选择按工程 `.dsh-stm32/probe-selection.json` 保存并通过单元测试验证工程隔离。

## 0.1.14 — 2026-12-16

### 新增

- **调试台文件栏管理（S418）**：新建文件/文件夹、重命名、删除到回收站（`~/.dsh-stm32/trash`，带未保存草稿提示）、在文件资源管理器中显示；支持右键菜单、顶部工具栏、行内输入与 Esc 取消；文件/文件夹/工程根行都有悬停高亮与键盘聚焦反馈。
- **工程文件夹选择器**：工程下拉增加「选择文件夹…」，使用 Windows 原生 `IFileDialog2` 文件夹对话框，按钮与标题为中文；取消不改工程，失败回退到内置目录选择弹窗。
- **浏览器桥接文档**：新增 `docs/browser-bridge.md` 与 `scripts/bridge-login.cjs`，说明普通浏览器通过 dev bridge 连接真实 DSH 后端、注入认证 Cookie、带真实会话 id 打开调试台及排查方式；`scripts/dev-bridge.cjs` 同时改写 Origin / Referer，避免 POST 被宿主判 403。

### 优化

- **调试体验**：调试台改为单一继续/暂停按钮；GDB/MI 开启异步模式并串行化命令队列，轮询 `stopState` 捕获等待窗口之后才命中的断点；停止后切换到对应文件行，并按「局部变量/调用栈/寄存器 → 全局量与已展开外设」的优先级刷新；暂停命令走真正的 `-exec-interrupt`；补充 `backendNote` 字段输出契约。
- **编译诊断**：CodeMirror lint 浮层适配调试台深色主题；clangd 诊断按 `compile_commands.json` 的源文件与头文件包含目录过滤，嵌套的旧 Keil 工程文件不再产生假报错，根工程诊断保持正常。
- **工程文件浏览**：文件树支持浏览子文件夹、在资源管理器中定位、选择工程目录；文件操作路径校验拒绝越界与隐藏目录。

### 修复

- 修复 `stm32_wave` / `stm32_wave_action` 仅导入未注册的问题；`apply` 现在真正注册两个波形工具，工具总数 38 → 40，并新增 `wave-tools-register-units`。
- 修复 GDB 批处理读取内存受 `inaccessible-by-default` 影响的问题；`normalizeHexAddress` 统一地址解析，移除了重复的 word-address 实现。

### 维护

- 清理无调用导出与重复实现：删除 `src/engine/datasheet/price.ts`、`src/engine/schematic/edit.ts` 及对应的旧路由/入口；抽出 `pin-name`、`user-paths`、`fd-io`、`hex-address`、`xml-entities`、`wave/bytes`、`wave/decoder` 等共享模块。
- 新增 `lsp-coverage-units`、`wave-tools-register-units`，补充文件树、文件夹选择器、右键菜单与调试停止状态的 client/web-api 用例。

### 验证

- `npm run typecheck`、`npm run build` 通过；harness 重建成功。
- `node test/run-units.mjs`：1449 pass / 0 fail（连续复跑通过）。
- `node scripts/pack-size.mjs` 包体护栏通过。
- 实机（ST-Link + STM32F103C8T6，`program/openocd.cfg` 使用 `interface/stlink-dap.cfg`）：编译 0 error，烧录并校验 3.3 s，调试快照停在 `main`，调试会话/断点/单步/变量/监视/寄存器读取（`GPIOC.IDR`、`RCC.CFGR`）通过。

### 已知限制

- 调试台 RTT 工具要求 `[4B 长度][1B 级别][8B 时间戳][UTF-8]` 帧格式；demo 固件 `rtt_write()` 目前输出纯文本，RTT dump 会报帧长度错误。该问题与 ST-Link 无关，需同步修改固件 RTT 输出。
- 工程自带 `openocd.cfg` 时按文件里的 interface 为准；切换 DAPLink / ST-Link 后需同步修改该文件，或删除它让插件按实插探针自动选择。
- 桌面版宿主需完全退出再启动才会加载新插件与客户端 bundle；只刷新页面不够。

## 0.1.13 — 2026-12-14

### 兼容

- **官方固件包按需取（L2，新）**：从 ST 官方 zip 里按 HTTP Range 只取需要的目录（HAL 驱动 Inc/Src、CMSIS 器件 Include/Source、CMSIS 内核头、package.xml），不下载整包、不经过 CubeMX 安装器（不需要点许可）。实测 F1 1.8.7（54 MB 包）只下约 16 MB 解压内容、`installFirmware` 9.6 s 装好；H7 1.11.0（1063 MB / 68,267 条）打开索引 4.2 s，单条目按需取正常。失败自动回退官网整包 → GitHub 拼装。
- 适配 DSH 0.3.0（实测 0.3.0-rc.1）：38 个工具、`stm32-workflow` 技能、Web 路由、4 个事件、6 个服务、客户端槽位全部可用；0.3.0 的破坏性变更（React 19 客户端运行时、ToolCallParent、exec-host 改名、sessionPanelActivities、tool-registry-roots）都没有命中本插件，无需改代码。
- 新增 `engines.dsh`：`>=0.2.3 <0.4.0-0 || >=0.3.0-rc.1 <0.4.0`。前半段覆盖 0.2.3+ 的稳定版，后半段单独放行 0.3.0 的预发布版（semver 里预发布版必须由同号比较器放行，`^0.3.0-rc.1` 单写会拒掉 0.2.x）。

### 修复

- `stm32_serial action=list` 只要识别到串口就整条工具失败：端口对象带 `pnpId` 与 `settings`，但工具声明的 `PORT_SCHEMA` 没写这两项，宿主按 `additionalProperties: false` 判成无效输出。两项已补进 schema 与 `required`；`settings` 的子字段不设 required（无记忆时只有 9 个线参数键，默认值另由引擎补）。
- 设置节（设置 → DSH-STM32 设置）的输入框、按钮、卡片没有边框和底色：`styles.input` 等用 `var(--d32-line)`，而 `--d32-*` 只在 `.d32-page` 作用域里定义，设置节的根节点偏偏没有这个 class。根节点现在带 `className: "d32-page"`。

### 验证

- 实机（DAPLink CMSIS-DAP + STM32F103C8T6，串口走 COM5/CH340）：烧录（probe-rs 8.7 s，写入=是 校验=是）、调试快照（停在 `main` main.c:529）、寄存器回读（`GPIOC.ODR=0x2000`、`RCC.CFGR=0x001d040a` → 72 MHz，Tcl 直读 77 ms）、串口收发（发 `M` 收 164 行）、RTT（控制块 `0x20000de0`，26 条记录，固件侧丢帧 0）。
- HAL 全链路：`stm32_project_create`（STM32F303CBT6 + STM32Cube_FW_F3_V1.11.6）→ `stm32_generate`（CubeMX 70.5 s，6 个文件落位，cmake 源清单自动更新）→ `stm32_build`（1.7 s，0 错误 0 警告）。
- `.ioc` 事务：`stm32_ioc_plan` → `stm32_ioc_apply`（12 键变更、写入前后 SHA-256、自动备份、给出回滚命令）。
- `stm32_part_search`（C8734，58 条匹配）、`stm32_ds_fetch`（C8734 手册 2029 KB）、`stm32_project_export`（927 文件 / 68.8 MB，`build/` 未进包）。
- 面板四个页签 + 设置节在真实渲染对照装置（`client-src/harness`，已加设置节挂载点）里全部通过。
- `npm run typecheck` 干净。

### 已知限制

- `stm32_firmware_install` 装 F1 包现在只差许可协议：pins 已重钉（见下），FW.F1.1.8.7 的许可还要在 CubeMX 里点一次 I Agree（Help → Manage embedded software packages → STM32Cube_FW_F1 → Install）。
- 单元测试需在 DSH 外跑：沙箱禁子进程管道，`node test/run-units.mjs` 全部套件拿不到退出码。
- 桌面宿主加载新插件与客户端 bundle 仍要完全退出再启动，只刷新页面不够。

### 维护

- 固件包的 `ref` 从 `master`/`main` **冻成提交 SHA**（54 个仓库，`FIRMWARE_FAMILIES` 的 `ref`/`coreRef` 全部改为 40 位 SHA）：`archiveUrls` 与 `pin-firmware.mjs` 同步去掉 `refs/heads/` 前缀（codeload 的 `tar.gz/<ref>` 同时接受分支、tag 与 SHA）。分支会移动、SHA 不会，固件包的哈希从此不会因上游提交而失效。
- 重跑 `scripts/firmware/pin-firmware.mjs` 重钉：36 个归档 + 91 个内核头全部实测；漂移的 10 个 `master`/`main` 归档（`stm32f1xx/4xx/7xx-hal-driver`、`cmsis-device-c0/f4/f7`、`cmsis_device_h7/wb/wba/u3`）已更新。
- 注意：同一个 commit 的分支包与 SHA 包**字节不同**（实测 `cmsis-device-f1`：`refs/heads/master` 1,086,613 B / `491ff97b…`，`tar.gz/<sha>` 1,086,657 B / `a48369b6…`，顶层目录名从 `<repo>-master` 变成 `<repo>-<sha>`），所以钉 SHA 必须**重新钉一遍**，不能沿用分支包的哈希；解包靠 `stripComponents: 1`，顶层目录名变了也不影响。
- 单元测试与 `tsc` 在放开权限后本地跑通：`node test/run-units.mjs` **1427 pass / 0 fail**（41 个套件，含新增 `zip-http-units` 5 项），`npm run typecheck` 干净，`lib/` 已重建。

## 0.1.12 — 2026-12-11

### 新增

- `stm32_dfp`：按型号下载并缓存 CMSIS Device Family Pack（SVD、启动文件、Flash 算法、调试配置），供调试台、SVD 与烧录复用；DFP 不打进 npm 包。
- 烧录后端 `probe-rs`：`stm32_flash` 的 `backend=auto` 在检测到 CMSIS-DAP / DAPLink 时优先用 probe-rs，预检失败按既有规则回退 OpenOCD；也可显式指定 `backend=probe-rs`。
- 调试台通道扩展：BLE 扫描 / 连接与 Wi-Fi 打开 / 关闭 / 状态路由，波形来源与串口 / RTT 共用同一套采样、统计与导出。
- 寄存器版工程也能识别 MCU：没有 `.ioc` 时从 `dsh-stm32.conf` 的 `mcu=` 取型号，probe-rs 预检、SVD 符号名与断点预算不再退化成“只能读地址”。

### 修复

- 波形首次打开全空、切出再切入才恢复：重连不再清空本地帧；meta 报 0 通道不再覆盖已确认通道；x 轴遇到 0 / 1970 脏首帧时忽略，避免所有点挤到最右。
- 波形引用区间按当前可见窗口换算，不再拿整段历史量程乘选区占比（框几秒却引用几十秒）。
- 引用波形的统计与 PNG 显式按 `source` 取对应来源桶，多个来源同时开流时不会取错桶。
- 换来源 / 协议时清掉旧框选；点一下不拖动不再复活上一次选区。
- 波形引用按钮不再被 uPlot 盖层吞掉指针；帧队列原地追加，extent 随帧更新。
- 波形区间统计与出图在单次请求内锁定同一来源，避免快照与统计分别取到不同桶；重建 `lib` 后 wave-buckets 1/1、全量 1422 pass（S423）。

### 验证

- `npm run build` 通过。
- `node test/run-units.mjs`：1422 pass / 0 fail（连续两次）。
- `npm run test:pack` / `npm run test:size` 通过；包体 2,861.7 KB（护栏 3,906.3 KB）。
- 新建 `release-smoke-0112`（STM32F103C8T6，寄存器版）跑通 create → build → flash → debug → 寄存器回读；LED 计数从 152 → 154。

### 已知限制

- 寄存器版工程没有 `.ioc`、且 `dsh-stm32.conf` 也没有 `mcu=` 时，probe-rs / SVD 仍会退回 OpenOCD / 裸地址。
- SVD 只覆盖 F1 六条线；其他族仍可用地址读取。
- 桌面宿主需完全退出再启动才能加载新插件与客户端 bundle；只刷新页面不够。
