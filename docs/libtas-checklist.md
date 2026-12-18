# HKTASv1 启动检查清单与稳定性研究（v1.4.3.2）

## 1. 必需环境变量与 libTAS 配置清单

### 环境变量（`scripts/launch-libtas.sh` 自动注入）

| 变量 | 推荐值 | 作用 |
| --- | --- | --- |
| `LP_NUM_THREADS` | `1` | 强制 Mesa LLVMpipe 单线程软件光栅化，消除多线程渲染完成时序抖动 |
| `LIBGL_ALWAYS_SOFTWARE` | `1` | 固定软件 GL 管线 |
| `QT_QPA_PLATFORM` | `xcb` | 保障 libTAS XWayland 窗口兼容 |
| `SDL_VIDEODRIVER` | `x11` | 保障游戏与 libTAS 钩子一致 |
| `HKTAS_BARRIER_K` | `15`（可按场景上调） | 异步切图定帧栅栏上限帧数 `K` |
| `HKTAS_CAPTURE_FPS` | `0` | 保留 libTAS 可变帧率与 `{f_n}`（TFT + `n/2 ms`）操控 |
| `HKTAS_SENTINEL_MODE` | `Record` / `Verify` / `Off` | 哨兵流式输出与核验模式 |
| `HKTAS_RNG_SEED` | `0x484B544153763101` | 确定性 Xoshiro256\*\* 根种子 |
| `HKTAS_RNG_TRACE` | `0`（排障时设 `1`） | 输出每次 RNG 调用的 `[HKTAS:RNG]` 核验流 |

### libTAS 配置项（`~/.config/libTAS/hollow_knight.x86_64.ini`）

- `gameargs=-force-gfx-direct`（强制 Unity 单线程直接渲染提交，避免渲染线程异步队列）
- `opengl_soft=true`（启用 Mesa LLVMpipe）
- `prevent_savefiles=true`（开启 `Prevent writing to disk`，确保每次重启起点存档一致）
- `virtual_steam=true`（隔离真实 Steam 客户端状态）
- `framerate_num=100`、`framerate_den=1`（或 `.ltm` 内启用 `variable_framerate=true` 使用 100fps / `10000/10001` / `{f_n}`）
- `main_gettimes_threshold=-1`（避免主线程 `clock_gettime` 查询主动推进虚拟时钟）
- `[env_overrides]` 中建议持久化 `LP_NUM_THREADS=1`
- 推荐排查项：`cpu_cores`（`0` 时 Enlighten 默认起 8 个工作线程，如遇切图或光照线程漂移，可改设 `1`）

## 2. Arch Linux 等滚动发行版 `liblua5.4` 兼容提示

若所用预编译 `libTAS` 动态链接 `liblua5.4.so.5.4`，而宿主机已升级至 `lua 5.5`，可任选以下方式恢复运行：
- 安装系统兼容包：`sudo pacman -S lua54`（与 `lua 5.5` 共存）；
- 通过 `HKTAS_LUA54_COMPAT=/path/to/liblua5.4.so.5.4` 指定兼容库（`scripts/launch-libtas.sh` 自动挂载）；或
- 在 `libTAS` 源码目录重新编译链接当前系统 `lua`。

## 3. 手动 3 次冷重启回放验收步骤

1. 构建并部署补丁：
   ```bash
   make deploy
   ```
2. 录制基准哨兵流（第 1 次运行）：
   ```bash
   scripts/launch-libtas.sh --record tmp/run1.hktas
   ```
   在 libTAS 中加载含多次切图的 `.ltm` 并回放至结束，关闭游戏。
3. 连续 2 次冷重启 Verify 回放：
   ```bash
   scripts/launch-libtas.sh --verify tmp/run1.hktas --out tmp/run2.hktas
   scripts/launch-libtas.sh --verify tmp/run1.hktas --out tmp/run3.hktas
   ```
4. 离线核验切图帧数与 RNG 调用零偏差：
   ```bash
   node tools/sentinel/sentinel.ts diff tmp/run1.hktas tmp/run2.hktas --manifest docs/patch-manifest-1.4.3.2.json
   node tools/sentinel/sentinel.ts diff tmp/run1.hktas tmp/run3.hktas --manifest docs/patch-manifest-1.4.3.2.json
   ```
5. 验收判定：每次切图 `fetchFrames == K`、无 `[HKTAS:ERROR] BARRIER_OVERRUN`、三轮 `[HKTAS:FRAME]` Hash 0 偏差。
6. 还原原版游戏文件（随时可逆）：
   ```bash
   make restore
   ```

## 4. `:clean` 传送修饰符、视觉影响与房间蝴蝶效应体检工具

### 4.1 视觉影响与 TAS 录制须知

1. **普通游玩与不带 `:clean` 的传送**：完全不修改镜头/主角过渡坐标，画面与原版逐像素一致。
2. **显式带 `:clean` 的跨房传送**（如 `Tutorial_01_0:clean`）：
   - 在触发传送时重置 `HeroController` 状态/速度/朝向，清理 `HeroController` 与 `GameManager` 在途的读档苏醒/进房残留协程（`StopAllCoroutines()`），并通过 `HeroLeaveDirection = GatePosition.bottom` 清零 `transition_vel`。
   - 在 `BARRIER_RELEASE` 帧（`f0 - 1`）的 `LateUpdate()` 末尾、新场景激活前，将 `Hero`、`CameraTarget`、`CameraController`（含 `xLimit`/`yLimit`/`lockZoneList`）与 `mainCamera` 临时归位至 **`(+8192f, +8192f)`**（保留原 Z 轴）。该点经全游戏 499 个 `level*` 场景、586,086 个 `Transform` 扫描验证（全图实测 `X ∈ [-3603, +1009.29]`、`Y ∈ [-25004.10, +756.83]`），位于正向空白象限，距任意游戏对象欧氏距离 `>= 10,337`（远超 `Walker` 60 单位唤醒半径）且为 `float32` 精确 2 次幂（`2^13`）。
   - **视觉边界**：
     - **默认带黑屏淡出（`Fade = true`）**：归位执行时画面已处于全黑淡出遮罩（`alpha = 1.0`）持续 15 帧，下一帧 `EnterHero()` 与 `PositionToHero()` 立即将主角与镜头恢复至目标门，随后才淡入显示，**肉眼与视频导出全程不可见**。
     - **特例（显式指定 `nofade` 且同时附加 `:clean`）**：缺少黑屏遮罩时，`f0 - 1` 至 `f0` 间会出现 **1 帧（10 ms）** 镜头位于远点纯背景色，随后立即归位；制作对外展示录像如需关闭黑屏淡出，应避免同时使用 `:clean`。
3. **`T - FT` 栅栏内预对齐**（[TftAligner.cs](../src/HKTASv1/TftAligner.cs)）：时间缩放仅发生在切图黑屏第 `K - 1` 帧，新房激活帧恒定保持 `scale=1.000000`、`dt=10.0 ms`、`fs=0`、`T - FT = 163/8192 s = 19.8974609375 ms`，视觉无跳帧。
4. **`RngVisual`（176 处）与 `RngLayerIsolated`（1 处）隔离**：后处理噪点、音效随机、装饰草丛/粒子与物理层 `PARTICLE(18)/GRASS(21)/CORPSE(26)` 碎石弹跳使用按房间名确定性初始化的独立流，同段 `.ltm` 重放画面逐帧一致。

### 4.2 房间蝴蝶效应一键体检工具（[room-audit.ts](../tools/sentinel/room-audit.ts)）

- **通用路径自动发现**：构建脚本（[common-paths.sh](../scripts/common-paths.sh)）与 TypeScript 工具（[paths.ts](../tools/sentinel/paths.ts)）均从脚本自身位置推导仓库根目录，自动解析 Steam `libraryfolders.vdf` 多库目录、`PATH` 中的 `libTAS` 与 `XDG_CONFIG_HOME` / `XDG_DATA_HOME`；`HKTAS.Patcher` 默认通过 NuGet 拉取 `Mono.Cecil 0.11.6`，纯离线环境可通过 `MONO_CECIL_DIR` 指定本地库目录。常用覆写变量：`HK_ROOT`、`HK_EXE`、`HK_MANAGED_DIR`、`LIBTAS_BIN`、`HKTAS_BASE_MOVIE`、`HKTAS_LUA54_COMPAT`、`MONO_CECIL_DIR`（`--isolate-tmp` 模式亦自动兼容位于 `/tmp` 或相对路径的 `.ltm` 录像）。
- **安全模式（默认启用）**：每个并发 worker 经 `bwrap --dev-bind / / --proc /proc --tmpfs /tmp --unshare-pid --die-with-parent` 独占私有 `/tmp` 与 PID 命名空间（隔离 `/tmp/libTAS.socket` 并原子回收子进程树）；使用 `/dev/shm` 独立临时沙箱存档与 `prevent_savefiles=1`；自动附加 `:clean`；禁止 `--json-out` 写入游戏/存档/`libTAS` 目录。显式传入 `--no-safe-mode`（或 `--unsafe`）可关闭 `:clean` 自动注入与帧数/路径限制以实测跨房状态带入。
- **并发策略**：统一按宿主硬件资源计算默认并发 `min(CPU 核数, floor(可用内存 / 3.5 GiB))`，唯一硬上限为 `os.cpus().length`。
- **常用命令**（需自备 `.ltm` 基准录像与 `.dat` 存档，且 `libTAS` 需支持 `--ipc`）：
  ```bash
  # 单房直达 vs 绕路体检
  make room-audit TARGET=Tutorial_01_0 BASE_MOVIE=/path/to/base.ltm SAVE=/path/to/user1.dat
  # 内置多房间套件（default: 6 房；extended: 12 房）
  make room-audit-suite SUITE=extended BASE_MOVIE=/path/to/base.ltm SAVE=/path/to/user1.dat
  # 4 组循环轮换 + 首尾重返横向对比（ABCDA / BCDAB / CDABC / DABCD）
  make room-audit-cycle CYCLE=default BASE_MOVIE=/path/to/base.ltm SAVE=/path/to/user1.dat
  ```
