# HKTASv1 用户配置、指令与操作手册

本文档面向 TAS 作者与终端用户，提供环境准备、`libTAS` 推荐配置、运行时参数全表、游戏内方向键指令、冷重启核验流程与常见排障方案。

- 内部原理与单帧执行时序见 [architecture.md](architecture.md)。
- 自动化压测 CLI 参数与外部前端通信协议见 [tooling-and-protocol.md](tooling-and-protocol.md)。

---

## 目录

1. [环境依赖分层与兼容准备](#1-环境依赖分层与兼容准备)
2. [构建、部署与无损还原](#2-构建部署与无损还原)
3. [libTAS 必选配置检查清单](#3-libtas-必选配置检查清单)
4. [运行时配置与环境变量全表](#4-运行时配置与环境变量全表)
5. [游戏内方向键指令参考](#5-游戏内方向键指令参考)
6. [手动 3 轮冷重启验收步骤](#6-手动-3-轮冷重启验收步骤)
7. [常见故障与恢复](#7-常见故障与恢复)

---

## 1. 环境依赖分层与兼容准备

### 1.1 核心使用链路（Mod 构建、部署与手动录制/核验）

涵盖 `HKTASv1.dll`、`scripts/build-and-deploy.sh`、`scripts/restore-vanilla.sh`、`scripts/launch-libtas.sh` 与 `tools/sentinel/sentinel.ts`：

| 组件 | 要求 | 说明 |
| --- | --- | --- |
| Hollow Knight | Linux x86_64 原生 Steam Beta **`1.4.3.2`** | Unity `2017.4.10f1`，Mono 2.0；无需安装 Modding API 或 Harmony |
| `libTAS` | 上游原版即可 | 无需自定义补丁 |
| `.NET SDK` | `>= 8.0`（支持 `.NET 8 / 9 / 10`） | `HKTAS.Patcher` 默认经 NuGet 拉取 `Mono.Cecil 0.11.6`；离线构建可设 `MONO_CECIL_DIR` |
| `Node.js` | `>= 22.6.0` | 原生运行 `.ts` 脚本，无需 `npm install` |

### 1.2 可选自动化体检链路

涵盖 `tools/sentinel/autotest.ts`、`tools/sentinel/room-audit.ts` 与 `tools/sentinel/savestate-test.ts`：

- 支持 `--ipc <socket>` 接口的 `libTAS` 构建；
- `bubblewrap`（`bwrap`，提供私有 `/tmp` tmpfs 与 PID 命名空间隔离）；
- `cage`（无头 Wayland 合成器，后台无窗口运行）；
- 用户自备基准 `.ltm` 录像与 `.dat` 存档夹具（仓库不含版权资产或存档）。

### 1.3 Arch Linux 等滚动发行版 `liblua5.4` 兼容提示

若宿主机已升级至 `lua 5.5`，而预编译 `libTAS` 仍链接 `liblua5.4.so.5.4`，任选其一即可恢复：

1. 安装系统兼容包：`sudo pacman -S lua54`（与 `lua 5.5` 并存）；
2. 设置环境变量 `HKTAS_LUA54_COMPAT=/path/to/liblua5.4.so.5.4`，`launch-libtas.sh` 与自动化脚本会自动挂载兼容符号链接；
3. 在 `libTAS` 源码目录重新编译链接当前系统 `liblua.so.5.5`。

---

## 2. 构建、部署与无损还原

```bash
# 编译 HKTASv1.dll 与 HKTAS.Patcher，备份原版 .orig 并静态织入
make deploy

# 检查 Managed 目录下的补丁状态、备份完整性与 SHA256
make status

# 重新扫描本地 hollow_knight_Data/level* 生成全游戏传送键表 HKTASv1.teleports.ini
make teleports

# 从 .orig 无损还原全部被修改的游戏程序集并移除 HKTASv1.dll
make restore
```

部署完成后会同步在游戏根目录初始化（仅在文件不存在时创建，不覆盖已有配置）：
- `<HK_ROOT>/HKTASv1.ini`（源自 [HKTASv1.ini.example](../HKTASv1.ini.example)）
- `<HK_ROOT>/HKTASv1.teleports.ini`（源自仓库内置或 `make teleports` 生成的 456 场景 / 1,149 条目键表）

> 若误删 `.orig` 备份，可随时使用 Steam「验证游戏文件完整性」恢复原版文件。

---

## 3. libTAS 必选配置检查清单

建议在 `~/.config/libTAS/hollow_knight.x86_64.ini` 中确认以下设置（`scripts/launch-libtas.sh` 启动前会自动检查并告警缺失项）：

| 配置项 | 推荐值 | 作用 |
| --- | --- | --- |
| `gameargs` | `-force-gfx-direct` | 强制 Unity 主线程直接提交渲染，消除独立渲染线程队列时序漂移 |
| `opengl_soft` | `true` | 启用 Mesa LLVMpipe 软件光栅化 |
| `prevent_savefiles` | `true` | 开启 `Prevent writing to disk`，保证每次冷重启起点存档完全一致 |
| `virtual_steam` | `true` | 隔离宿主 Steam 客户端状态 |
| `framerate_num` / `framerate_den` | `100` / `1` | 基准 100fps；需要 `{f_n}` 调帧时在 `.ltm` 中启用 `variable_framerate=true` |
| `main_gettimes_threshold` | `-1` | 避免主线程 `clock_gettime` 轮询主动推进虚拟时钟 |
| `[env_overrides]` | `LP_NUM_THREADS=1` | 固定 LLVMpipe 单线程光栅化（`launch-libtas.sh` 亦会自动注入） |
| `cpu_cores`（可选排查） | `1`（默认 `0`） | `0` 时 Unity Enlighten 启动多线程；若排查多线程光照漂移可设为 `1` |

`scripts/launch-libtas.sh` 默认注入的图形与窗口兼容环境变量：`LP_NUM_THREADS=1`、`LIBGL_ALWAYS_SOFTWARE=1`、`QT_QPA_PLATFORM=xcb`、`SDL_VIDEODRIVER=x11`。

---

## 4. 运行时配置与环境变量全表

### 4.1 优先级与配置文件查找顺序

运行时按以下优先级读取配置（高优先级覆盖低优先级）：

1. 环境变量 `HKTAS_*`；
2. 配置文件 `HKTASv1.ini`（查找顺序：`HKTAS_CONFIG` → `<HK_ROOT>/hollow_knight_Data/Managed/HKTASv1.ini` → `<HK_ROOT>/HKTASv1.ini`）；
3. [Config.cs](../src/HKTASv1/Config.cs) 内置默认值。

### 4.2 游戏内运行时配置项

| INI 键名 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `Enabled` | `HKTAS_ENABLED` | `1` | 总开关；设为 `0` 时全部钩子直通原版逻辑 |
| `BarrierK` | `HKTAS_BARRIER_K` | `15` | 异步切图定帧栅栏帧数 `K`；设为 `0` 关闭栅栏 |
| `CaptureFramerate` | `HKTAS_CAPTURE_FPS` | `0` | `0` 跟随 `libTAS` 虚拟时钟（保留可变帧率与 `{f_n}`）；`> 0` 锁定固定整数 `Time.captureFramerate` |
| `SkipUnloadUnusedAssets` | `HKTAS_SKIP_UNLOAD_ASSETS` | `1` | 跳过切图期间 `Resources.UnloadUnusedAssets()` 与内存阈值检查 |
| `DeterministicSceneGc` | `HKTAS_DETERMINISTIC_GC` | `1` | 屏蔽 `SceneLoad.IsGarbageCollectRequired` 墙钟耗时分支 |
| `ForceSceneGcValue` | `HKTAS_FORCE_SCENE_GC` | `1` | 开启 `DeterministicSceneGc` 时强制使用的 GC 布尔值 |
| `BaseSeed` | `HKTAS_RNG_SEED` | `0x484B544153763101` | 64-bit 根种子（支持十进制或 `0x` 十六进制） |
| `ReseedOnSceneActivation` | `HKTAS_RNG_RESEED_ON_SCENE` | `1` | 场景激活时按 `BaseSeed ^ Fnv1a64(sceneName)` 独立重播种 |
| `RngTrace` | `HKTAS_RNG_TRACE` | `0` | 输出逐次 RNG 调用的 `[HKTAS:RNG]` 核验流 |
| `RngTraceRange` | `HKTAS_RNG_TRACE_RANGE` | 空 | 指定追踪帧区间（如 `1000:1200` 或 `1500`），设置后自动启用 `RngTrace` |
| `SentinelMode` | `HKTAS_SENTINEL_MODE` | `Record` | `Off`（关闭并零敌人注册开销）/ `Record` / `Verify` |
| `VerifyBaselinePath` | `HKTAS_VERIFY_FILE` | 空 | 进程内 `Verify` 模式读取的 `.hktas` 基准文件路径（只读，不受 `libTAS` 禁写盘影响） |
| `PauseOnError` | `HKTAS_PAUSE_ON_ERROR` | `1` | 遇到 `BARRIER_OVERRUN` 或 `SENTINEL_DESYNC` 时将 `Time.timeScale` 置 `0` 并发出 `[HKTAS:PAUSE]` |
| `FlushStdoutEveryFrame` | `HKTAS_FLUSH_STDOUT` | `0` | 每帧刷新输出流（手动使用保持 `0` 即可，自动化 IPC 暂停脚本默认置 `1`） |
| `OutputStream` | `HKTAS_OUTPUT` | `stderr` | `stderr`（绕开 Unity 2017 `Player.log` 对 `stdout` 的重定向）/ `stdout` / `both` |
| `TeleportEnabled` | `HKTAS_TELEPORT_ENABLED` | `0` | 启用方向键传送指令（启动时一次性加载，无热重载） |
| `TeleportKvPath` | `HKTAS_TELEPORT_KV` | 空 | 显式指定传送 KV 文件，默认 `<HK_ROOT>/HKTASv1.teleports.ini` |
| `TeleportQueuePath` | `HKTAS_TELEPORT_QUEUE` | 空 | 显式指定含 `[HKTAS:TELEPORT]` 块的 `.ltm` 或文本文件；留空则依次查找 `HKTAS_MOVIE` 与 `libTAS` 临时解包目录 `annotations.txt` |
| `RngMutateEnabled` | `HKTAS_RNG_MUTATE_ENABLED` | `1` | 启用游戏内二进制 `RNG_MUTATE` 指令 |
| `RoomTftAlign` | `HKTAS_TFT_ALIGN` | `1` | 启用切图房间激活帧 `T - FT` 锁定 |
| `RoomTftNumerator` | `HKTAS_TFT_NUM` | `163` | 二进有理数目标分子（`RoomTftNumerator / 2^RoomTftShift` 秒） |
| `RoomTftShift` | `HKTAS_TFT_SHIFT` | `13` | 二进有理数目标右移位数（默认 `163 / 8192 s = 19.8974609375 ms`） |
| —（仅环境变量） | `HKTAS_ENTITY_DUMP_SCENE` | 空 | 启用 `EntityProbe` 的场景名（逗号分隔或 `*`），日常游玩留空 |
| —（仅环境变量） | `HKTAS_ENTITY_DUMP_FRAMES` | `105` | 进入目标场景后 `EntityProbe` 连续记录的帧数 |

### 4.3 宿主机路径发现与构建覆写变量

脚本与工具默认自动发现 Steam（含 `libraryfolders.vdf` 多库与 Flatpak）、GOG、`PATH` 中的 `libTAS` 与仓库路径，非标准目录可通过以下变量覆写：

| 环境变量 | 作用 |
| --- | --- |
| `HK_ROOT` / `HK_EXE` / `HK_MANAGED_DIR` | 显式指定游戏根目录、可执行文件或 `Managed/` 目录 |
| `LIBTAS_BIN` | 显式指定 `libTAS` 可执行文件路径 |
| `MONO_CECIL_DIR` | 纯离线编译 `HKTAS.Patcher` 时指向含 `Mono.Cecil.dll` 与 `Mono.Cecil.Rocks.dll` 的目录 |
| `MANIFEST_OUT` | 覆写 `scripts/build-and-deploy.sh` 输出的织入清单路径（默认 `tmp/patch-manifest-1.4.3.2.json`） |
| `HKTAS_BASE_MOVIE` / `HKTAS_MOVIE` | 指定基准 `.ltm` 路径（分别供自动化脚本与传送队列解析使用） |
| `HKTAS_LUA54_COMPAT` | 指定 `liblua5.4.so.5.4` 兼容库路径 |

---

## 5. 游戏内方向键指令参考

所有指令均仅使用方向键（`↑↓←→`）编码，触发完毕后须释放方向键才能识别下一条指令。

### 5.1 传送指令（需 `TeleportEnabled=1`）

#### 触发按键序列

| 模式 | 按键序列 | 行为 |
| --- | --- | --- |
| **顺序传送** | `3 帧 ↑↓←→` + `3 帧 ↑` + `3 帧 ↑↓←→` | 按顺序消费传送队列中的下一条目标键 |
| **索引传送** | `3 帧 ↑↓←→` + `3 帧 ↑` + `1..16 帧纯 ←/→` + `3 帧 ↑↓←→` | 将纯左/右序列按低位在前（`←=0`、`→=1`，LSB first）解码为 0-based 队列索引直达对应目标，不移动顺序游标 |

#### 传送队列格式（写在 `.ltm` 的 `annotations.txt` 或 `TeleportQueuePath` 文件中）

```text
[HKTAS:TELEPORT]
# 支持合法入口键（定义于 HKTASv1.teleports.ini）
Tutorial_01_0
# 在任意键后附加 :clean 可清零跨房状态、停用在途过渡协程并在激活前统一归位镜头
Ruins1_03_0:clean
# 支持内联精确坐标键（跨房或同房直接定位，同样可附加 :clean）
Tutorial_01_{120.5,11.4}
Abyss_05_{131.96,17.41}:clean
[/HKTAS:TELEPORT]
```

#### `HKTASv1.teleports.ini` 键值语法

键名格式为 `<SceneName>_<n>`，值由冒号分隔的类型、必填参数与可选参数组成：

- **合法入口门**：`gate:<gateName>[:left|right|top|bottom|door|:dir=<dir>|:fade=0|1|:clean|:clean=0|1|:scene=<name>]`
- **存档/椅子重生点**：`respawn:<markerName>[:<respawnType>][:left|right|:persist|:persist=0|1|:fade=0|1|:clean|:scene=<name>]`
- **任意坐标定位**：`pos:<x>,<y>[:left|right|:ground|:ground=0|1|:refGate=<name>|:fade=0|1|:clean|:scene=<name>]`

#### `:clean` 视觉影响与 TAS 录制边界

1. **普通游玩与不带 `:clean` 的传送**：完全保留原版镜头、主角速度与跨房超冲/下砸状态带入，画面逐像素一致。
2. **默认淡出（`fade=1`）下的 `:clean` 跨房传送**：归位至 `(+8192, +8192)` 发生在黑屏遮罩（`alpha = 1.0`）内部，下一帧立即切至目标门坐标，肉眼与视频导出全程不可见。
3. **显式配置 `fade=0` 且同时启用 `:clean` 的跨房传送**：缺少黑屏遮罩会在切图激活前出现 **1 帧（10 ms）** 远点纯背景色画面，制作无淡出展示录像时应避免同时配置 `fade=0` 与 `clean`。

### 5.2 二进制 RNG 步进指令（默认 `RngMutateEnabled=1`）

- **触发序列**：`3 帧 ↑↓←→` + `3 帧 ↓` + `1..24 帧纯 ←/→`（期间无上下键，`←=0`、`→=1`，低位在前 LSB first）+ `3 帧 ↑↓←→`。
- **效果**：将解码得到的无符号整数 `steps`（`0 .. 16,777,215`）通过 GF(2) 跳转表精确推进 `DeterministicRng` 并同步刷新原生 `UnityEngine.Random.state`，同时输出 `[HKTAS:RNG_MUTATE]` 日志。
- **编码示例**：
  - 推进 `5` 步（二进制 `101₂`）→ 位序列 `→, ←, →`（LSB `1, 0, 1`）；
  - 推进 `22` 步（二进制 `10110₂`）→ 位序列 `←, →, →, ←, →`（LSB `0, 1, 1, 0, 1`）。

---

## 6. 手动 3 轮冷重启验收步骤

1. 构建并部署补丁：
   ```bash
   make deploy
   ```
2. 第 1 轮录制基准哨兵流（在 `libTAS` 中回放一段含多次切图的 `.ltm` 至结束并关闭游戏）：
   ```bash
   scripts/launch-libtas.sh --record tmp/run1.hktas
   ```
3. 连续 2 轮冷重启 Verify 回放（同时激活 Mod 进程内校验与外部 `sentinel.ts` 校验）：
   ```bash
   scripts/launch-libtas.sh --verify tmp/run1.hktas --out tmp/run2.hktas
   scripts/launch-libtas.sh --verify tmp/run1.hktas --out tmp/run3.hktas
   ```
4. 离线核验三轮日志：
   ```bash
   node tools/sentinel/sentinel.ts diff tmp/run1.hktas tmp/run2.hktas --manifest docs/patch-manifest-1.4.3.2.json
   node tools/sentinel/sentinel.ts diff tmp/run1.hktas tmp/run3.hktas --manifest docs/patch-manifest-1.4.3.2.json
   ```
5. 通过标准：每次游戏内切图 `fetchFrames == K`、`[HKTAS:ERROR]` 数量为 `0`、三轮 `[HKTAS:FRAME]` 逐帧 Hash `0 mismatches`。

---

## 7. 常见故障与恢复

| 现象 | 原因 | 处理方式 |
| --- | --- | --- |
| `[HKTAS:ERROR] BARRIER_OVERRUN` 且游戏暂停 | 冷启动磁盘缓存或高快进倍率下，某场景 Fetch 帧数超过当前 `BarrierK` | 调大 `HKTASv1.ini` 中的 `BarrierK`（例如 `20` 或 `25`）并确保 `LP_NUM_THREADS=1` |
| `[HKTAS:DESYNC] f=<N> firstDiff=<field>` | 重放与基准在帧 `N` 的 `<field>` 首次分叉 | 若 `firstDiff=rngState`，对两轮设置 `HKTAS_RNG_TRACE_RANGE=(N-5):(N+2)` 重跑后用 `sentinel.ts diff --manifest` 定位首个差异 `SiteId` |
| `libTAS` 启动报 `liblua5.4.so.5.4 => not found` | 系统升级至 `lua 5.5` | 执行 `sudo pacman -S lua54` 或设置 `HKTAS_LUA54_COMPAT` |
| `make deploy` 报找不到 Hollow Knight 目录 | 游戏安装在自定义库目录且未记录在 Steam `libraryfolders.vdf` | 显式传入 `HK_ROOT=/path/to/Hollow_Knight make deploy` |
| 传送指令未触发或报 `TELEPORT_INIT_NO_KV` | `TeleportEnabled=0`、缺少 `HKTASv1.teleports.ini` 或未提供队列来源 | 确认 `TeleportEnabled=1`，运行 `make deploy` 或指定 `HKTAS_TELEPORT_KV` / `HKTAS_TELEPORT_QUEUE` / `HKTAS_MOVIE` |
| 需要彻底回到原版游戏 | — | 运行 `make restore`（无损从 `.orig` 恢复） |
