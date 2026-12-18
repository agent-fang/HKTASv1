# HKTASv1

面向 Linux x86_64 原生《空洞骑士》（Hollow Knight **`1.4.3.2`**）与 `libTAS` 的轻量级确定性 Mod 与帧级校验工具集。

HKTASv1 通过离线 `Mono.Cecil` 静态 IL 织入与零外部依赖的 `net35` 运行时（`HKTASv1.dll`）锁定游戏逻辑状态机，消除重开游戏回放 `.ltm` 时由异步切图、随机数、墙钟阈值与帧相位引发的 Desync，并提供逐帧状态 Hash 哨兵与跨路径房间稳定性审计能力。

> **架构特点**：无 BepInEx、无 Doorstop、无运行时 Harmony 依赖，避免与 `libTAS` 的 `LD_PRELOAD` 机制产生冲突；所有对原版 DLL 的修改均自动生成 `.orig` 备份，可随时无损还原。

---

## 核心特性

1. **异步切图定帧栅栏（Fixed-Frame Barrier）**
   - 拦截 `SceneManager.LoadSceneAsync`，固定强制 `allowSceneActivation = false`，严格在第 `K` 帧（默认 `K = 15`）的 `LateUpdate()` 末尾连同房间重播种一起放行。
   - 到达第 `K` 帧仍未就绪时触发 `[HKTAS:ERROR] BARRIER_OVERRUN` 与暂停信号，拒绝静默继续。
   - 跳过切图期间非确定性的 `Resources.UnloadUnusedAssets()` 与内存阈值检查，并将 `SceneLoad.IsGarbageCollectRequired` 从墙钟耗时改为确定性判定。
2. **确定性 RNG 与视觉层隔离**
   - 使用 Xoshiro256\*\* 替代托管 `System.Random`、`UnityEngine.Random` 与 `System.Guid.NewGuid()`（共 472 处静态织入点）。
   - 房间激活时按 `BaseSeed ^ Fnv1a64(sceneName)` 独立派生房间种子，与先前进入顺序和时间解耦。
   - 将 176 处后处理胶片噪点（`FastNoise` / `NoiseAndGrain`）、音效与纯装饰粒子，以及 `ObjectBounce` 物理层 `PARTICLE(18)/GRASS(21)/CORPSE(26)` 隔离至独立 `RngVisual` 流，阻断物理/渲染层误差向玩法 RNG 扩散。
   - 支持游戏内二进制按键序列（`RNG_MUTATE`）确定性推进 RNG 状态。
3. **可变帧率保留与精确 `T - FT` 房间对齐**
   - 默认 `CaptureFramerate=0`，完整保留 `libTAS` 可变帧率（含 100fps、`10000/10001` 及 `{f_n}` `n/2 ms` TFT 调帧）。
   - 在切图栅栏 `K - 1` 帧预对齐 `T - FT`，使新房激活首帧恒定为 `scale=1.0`、`dt=10.0 ms`、`fs=0`、`T - FT = 163/8192 s = 19.8974609375 ms`（IEEE-754 `0x3CA30000`）。
4. **帧状态 Hash 哨兵与差异定位**
   - 每逻辑帧采集场景、主角位姿与速度原始浮点位、RNG 状态与按确定性顺序排序的活跃敌人状态，计算 64-bit FNV-1a Hash 并以 `[HKTAS:*]` 前缀流式输出至 `stderr`（绕开 `libTAS` 写盘拦截）。
   - Verify 模式首次失配时打印精确帧号、首个差异字段并触发暂停；搭配 `sentinel.ts diff --manifest` 可定位到具体 IL 织入点。
5. **顺序传送指令与 `:clean` 跨房基线**
   - 支持在 `.ltm` 中声明顺序传送队列，支持合法入口键（`房间名_n`）、坐标定位（`房间名_{x,y}`）及 `:clean` / `:nofade` 修饰符。
   - `:clean` 在保留默认 `Fade=true` 黑屏遮罩下清零跨房状态、终止在途过渡协程并在激活前临时归位镜头至全图空白点 `(+8192, +8192)`，避免上房残余坐标唤醒新房敌怪。

---

## 环境要求与依赖边界

### 1. 核心使用链路（Mod 构建、部署与手动录制/核验）

涵盖 `HKTASv1.dll`、`scripts/build-and-deploy.sh`、`scripts/restore-vanilla.sh`、`scripts/launch-libtas.sh` 与 `tools/sentinel/sentinel.ts`：

- **游戏版本**：Linux x86_64 原生 Hollow Knight Steam Beta **`1.4.3.2`**（Unity `2017.4.10f1`，Mono 2.0 / `net35`）
- **TAS 工具**：上游原版 **`libTAS`**（无需自定义补丁）
- **构建工具**：**`.NET SDK >= 8.0`**（支持 `.NET 8 / 9 / 10`，`HKTAS.Patcher` 默认通过 NuGet 拉取 `Mono.Cecil 0.11.6`；纯离线构建可设置 `MONO_CECIL_DIR`）
- **哨兵脚本**：**`Node.js >= 22.6.0`**（原生 TypeScript 类型剥离，无需 `npm install`）

### 2. 可选自动化压测与房间体检链路

涵盖 `tools/sentinel/autotest.ts`、`tools/sentinel/room-audit.ts` 与 `tools/sentinel/savestate-test.ts`：

- 带 `--ipc` 套接字接口的 `libTAS` 构建版本
- `bubblewrap`（`bwrap`，提供私有 `/tmp` 与 PID 命名空间隔离，支持多进程并发无 `/tmp/libTAS.socket` 冲突）
- `cage`（无头 Wayland 合成器，用于后台自动化回放）
- 用户自备的基准 `.ltm` 录像与 `.dat` 存档夹具（仓库不包含游戏版权资产或存档）

---

## 快速开始

### 1. 构建并部署补丁

```bash
make deploy
```

脚本会自动发现 Steam（含 `libraryfolders.vdf` 多库与 Flatpak）或 GOG 目录下的 Hollow Knight，备份原版 DLL（`.orig`），将 `HKTASv1.dll` 织入 `hollow_knight_Data/Managed/`，并在游戏根目录初始化默认配置 `HKTASv1.ini` 与传送键表 `HKTASv1.teleports.ini`。

查看当前补丁与还原状态：

```bash
make status
```

随时无损还原原版游戏程序集：

```bash
make restore
```

> 也可随时使用 Steam「验证游戏文件完整性」作为兜底还原方式。

### 2. 录制基准并执行冷重启 Verify

```bash
# 第 1 次运行：录制帧哨兵基准流
scripts/launch-libtas.sh --record tmp/run1.hktas

# 再次冷重启：实时核验并导出本次日志
scripts/launch-libtas.sh --verify tmp/run1.hktas --out tmp/run2.hktas

# 离线比对两次运行（含切图帧数与 RNG 调用点定位）
node tools/sentinel/sentinel.ts diff tmp/run1.hktas tmp/run2.hktas --manifest docs/patch-manifest-1.4.3.2.json
```

完整的 `libTAS` 推荐配置项（`-force-gfx-direct`、`LP_NUM_THREADS=1`、`prevent_savefiles=true` 等）详见 [docs/libtas-checklist.md](docs/libtas-checklist.md)。

### 3. 自定义路径与常用环境变量

默认自动探测游戏、库目录与 `libTAS` 路径，可在非标准安装位置通过环境变量覆写：

| 变量 | 说明 |
| --- | --- |
| `HK_ROOT` / `HK_EXE` / `HK_MANAGED_DIR` | 显式指定游戏根目录、可执行文件或 `Managed/` 目录 |
| `LIBTAS_BIN` | 显式指定 `libTAS` 可执行文件路径 |
| `MONO_CECIL_DIR` | 离线构建 `HKTAS.Patcher` 时指定含 `Mono.Cecil.dll` 与 `Mono.Cecil.Rocks.dll` 的目录 |
| `MANIFEST_OUT` | 覆写织入清单输出路径（默认写入 `tmp/patch-manifest-1.4.3.2.json`，保持工作树干净） |
| `HKTAS_CONFIG` | 指定运行时读取的 `HKTASv1.ini` 路径 |
| `HKTAS_BASE_MOVIE` | 自动化压测脚本使用的基准 `.ltm` 路径 |
| `HKTAS_LUA54_COMPAT` | 当旧构建 `libTAS` 依赖 `liblua5.4.so.5.4` 时指定兼容库路径 |

完整配置项说明见 [HKTASv1.ini.example](HKTASv1.ini.example)。

---

## 游戏内指令速查

所有指令均复用方向键组合触发，不引入额外按键，误触发概率极低：

- **顺序传送指令**（需设置 `TeleportEnabled=1`）：
  - 触发序列：`3 帧 ↑↓←→` + `3 帧 ↑` + `3 帧 ↑↓←→`
  - 传送队列写在 `.ltm`（或 `TeleportQueuePath` 指定文件）的 `[HKTAS:TELEPORT] ... [/HKTAS:TELEPORT]` 块中，每行一条目标键，按触发顺序消费：
    - 合法入口键：`Tutorial_01_0`（键值定义见 `HKTASv1.teleports.ini`，可用 `make teleports` 从本地资源重建）
    - 精确坐标键：`Tutorial_01_{120.5,11.4}`（支持跨房与同房直接定位）
    - 修饰符：附加 `:clean` 清零跨房残留状态与过渡协程，附加 `:nofade` 跳过黑屏淡出
  - **视觉影响提示**：普通游玩与不带 `:clean` 的传送不改变镜头坐标；默认带黑屏淡出（`Fade=true`）的 `:clean` 传送归位发生在全黑遮罩内，视频导出全程不可见；同时显式指定 `:nofade` 与 `:clean` 会在切图激活前出现 **1 帧（10 ms）** 远点背景色，制作无淡出展示录像时应避免叠加 `:clean`。
- **二进制 RNG 变异指令**（默认 `RngMutateEnabled=1`）：
  - 触发序列：`3 帧 ↑↓←→` + `3 帧 ↓` + 若干帧纯左/右输入（`←=0`、`→=1`，低位在前 LSB first，期间无上下输入）+ `3 帧 ↑↓←→`
  - 按解码得到的无符号整数步进 RNG，并同步刷新托管与原生随机状态。

---

## 自动化稳定性体检（需 IPC 版 `libTAS`、`bwrap`、`cage`）

```bash
# 单房直达 vs 绕路对比体检
make room-audit TARGET=Tutorial_01_0 BASE_MOVIE=/path/to/base.ltm SAVE=/path/to/user1.dat

# 内置多房间套件（default: 6 房；extended: 12 房）
make room-audit-suite SUITE=extended BASE_MOVIE=/path/to/base.ltm SAVE=/path/to/user1.dat

# 4 组循环轮换 + 首尾重返交叉验证（ABCDA / BCDAB / CDABC / DABCD）
make room-audit-cycle CYCLE=default BASE_MOVIE=/path/to/base.ltm SAVE=/path/to/user1.dat
```

`room-audit.ts` 默认开启**安全模式**（独立临时沙箱存档、只读保护、私有 `/tmp` 命名空间、自动附加 `:clean`、按 CPU 与可用内存自动设定并发数）；如需实测携带前房速度/超冲的跨房效果，可显式传 `--no-safe-mode`。

---

## 仓库结构与文档索引

```text
src/HKTASv1/              net35 零依赖游戏内运行时（定帧栅栏、RNG、T-FT 对齐、哨兵、传送）
tools/HKTAS.Patcher/      net8.0+ 离线 Mono.Cecil 静态 IL 织入与还原工具
tools/sentinel/           Node.js 22.6+ 哨兵比对、传送表生成、存档转换与多进程房间体检脚本
scripts/                  构建部署、原版还原、libTAS 启动封装与通用路径探测脚本
docs/                     阶段 0 探测、IL 签名、启动检查清单、织入清单与稳定性实测报告
tests/fixtures/           测试夹具说明与 DebugMod 存档转换用法（不含实际存档文件）
```

详细文档：
- [docs/libtas-checklist.md](docs/libtas-checklist.md) — `libTAS` 配置检查清单、冷重启验收步骤、`:clean` 视觉边界与体检工具说明
- [docs/module5-stability-report.md](docs/module5-stability-report.md) — 稳定性对照实验、Savestate 压测、12 房扩展套件与 80 对循环轮换实测报告
- [docs/stage0-environment.md](docs/stage0-environment.md) — `1.4.3.2` 游戏二进制元数据与 `net35` 离线编译档案
- [docs/stage0-il-signatures.md](docs/stage0-il-signatures.md) — 实测反汇编方法签名与状态机 IL 偏移记录
- [docs/patch-manifest-1.4.3.2.json](docs/patch-manifest-1.4.3.2.json) — 472 处静态织入点完整清单（用于离线 RNG 差异溯源）
- [tests/fixtures/README.md](tests/fixtures/README.md) — 测试夹具及 DebugMod 快照转原版 `.dat` 存档说明

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
