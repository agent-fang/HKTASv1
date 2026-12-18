# HKTASv1 工具链参考与外部协议规范

本文档面向高级用户、自动化测试者与外部前端接入方，完整记录仓库全部命令行工具、`Makefile` 目标、隔离并发与 Savestate 复用架构，以及 `[HKTAS:*]` 流式遥测线协议。

- 基础安装与配置项见 [user-guide.md](user-guide.md)。
- 内部模块架构与单帧生命周期见 [architecture.md](architecture.md)。

---

## 目录

1. [Makefile 目标速查](#1-makefile-目标速查)
2. [离线构建、织入与手动封装工具](#2-离线构建织入与手动封装工具)
3. [哨兵与自动化压测工具](#3-哨兵与自动化压测工具)
4. [房间体检安全模式与 Savestate 复用架构](#4-房间体检安全模式与-savestate-复用架构)
5. [HKTAS 遥测线协议与外部前端接入](#5-hktas-遥测线协议与外部前端接入)

---

## 1. Makefile 目标速查

| 目标 | 等价命令 / 用途 | 常用变量 |
| --- | --- | --- |
| `make build` | 仅编译 `HKTASv1.dll`（`net35`）与 `HKTAS.Patcher.dll`（`net8.0`） | `HK_ROOT`、`HK_MANAGED_DIR`、`MONO_CECIL_DIR` |
| `make deploy` | 执行 `scripts/build-and-deploy.sh`：编译、备份 `.orig`、织入 3 个程序集并初始化游戏目录默认配置 | 同上 + `MANIFEST_OUT` |
| `make status` | 调用 `HKTAS.Patcher status` 查看 3 个程序集与 `HKTASv1.dll` 的织入状态与 SHA256 | `HK_MANAGED_DIR` |
| `make audit` | 调用 `HKTAS.Patcher audit` 扫描原版程序集并按类别统计可织入点数量 | `HK_MANAGED_DIR` |
| `make restore` | 执行 `scripts/restore-vanilla.sh` 从 `.orig` 无损还原并清理 `HKTASv1.dll` | `HK_MANAGED_DIR` |
| `make teleports` | 扫描本地 `hollow_knight_Data/level*` 重新生成 `HKTASv1.teleports.ini` | `HK_ROOT` |
| `make autotest` | 运行无头隔离多轮冷重启回放并比对首轮基准 | `BASE_MOVIE`（必填）、`RUNS=3`、`JOBS=1` |
| `make room-audit` | 单房直达 vs 绕路蝴蝶效应体检 | `TARGET`（必填）、`BASE_MOVIE`、`SAVE` |
| `make room-audit-suite` | 内置多房间体检套件（默认 `default` 6 房；可选 `extended` 12 房） | `SUITE=default\|extended`、`BASE_MOVIE`、`SAVE` |
| `make room-audit-cycle` | 4 组循环轮换 + 首尾重返横向交叉验证（`ABCDA/BCDAB/CDABC/DABCD`） | `CYCLE=default\|K1,K2,...`、`BASE_MOVIE`、`SAVE` |

---

## 2. 离线构建、织入与手动封装工具

### 2.1 `HKTAS.Patcher`（[tools/HKTAS.Patcher/Program.cs](../tools/HKTAS.Patcher/Program.cs)）

```bash
dotnet tools/HKTAS.Patcher/bin/Release/HKTAS.Patcher.dll audit   <ManagedDir>
dotnet tools/HKTAS.Patcher/bin/Release/HKTAS.Patcher.dll status  <ManagedDir>
dotnet tools/HKTAS.Patcher/bin/Release/HKTAS.Patcher.dll patch   <ManagedDir> <HKTASv1.dll> [ManifestJsonOut]
dotnet tools/HKTAS.Patcher/bin/Release/HKTAS.Patcher.dll restore <ManagedDir>
```

- `patch` 阶段强制校验 `HKTASv1.dll` 元数据为 `CLR v2.0.50727` 且仅引用 `mscorlib 2.0.0.0`，写入 `.tmp` 后验证再原子重命名。
- 传入 `[ManifestJsonOut]` 时导出全部 472 处 `SiteId` 映射 JSON（仓库内对应标准文件为 [patch-manifest-1.4.3.2.json](patch-manifest-1.4.3.2.json)）。

### 2.2 `scripts/launch-libtas.sh`

```bash
# 直接透传启动 libTAS（自动注入 LP_NUM_THREADS=1 与 X11/Mesa/liblua5.4 兼容环境）
scripts/launch-libtas.sh [-- <extra libTAS args>]

# 录制模式：启用 Record 并经 sentinel.ts 落盘
scripts/launch-libtas.sh --record tmp/run1.hktas

# 核验模式：同步启用进程内 Verify + 外部 sentinel.ts Verify，可选另存本次日志
scripts/launch-libtas.sh --verify tmp/run1.hktas [--out tmp/run2.hktas]
```

### 2.3 `gen-teleport-kv.ts`（[tools/sentinel/gen-teleport-kv.ts](../tools/sentinel/gen-teleport-kv.ts)）

直接解析游戏目录 `hollow_knight_Data/level*` Unity 序列化资源，按 32 KiB 区间合并分段 `pread` 读取元数据与目标组件（跳过 >850 MiB 纹理与网格载荷），提取全部合法 `TransitionPoint` 与 `RespawnMarker` 生成 `HKTASv1.teleports.ini`（456 场景、1,149 条目）。

```bash
node tools/sentinel/gen-teleport-kv.ts [--data-dir <hollow_knight_Data>] [--out <HKTASv1.teleports.ini>]
```

### 2.4 `savestate-to-dat.ts`（[tools/sentinel/savestate-to-dat.ts](../tools/sentinel/savestate-to-dat.ts)）

将 DebugMod 导出的 JSON 快照裁剪 `1.5` 独占字段并重打包为 `1.4.3.2` 原生 AES-256-ECB + Base64 + `.NET BinaryFormatter` `.dat` 存档，详细用法见 [tests/fixtures/README.md](../tests/fixtures/README.md)。

---

## 3. 哨兵与自动化压测工具

### 3.1 `sentinel.ts`（[tools/sentinel/sentinel.ts](../tools/sentinel/sentinel.ts)）

处理 `[HKTAS:*]` 遥测流并执行实时核验或离线比对（采用零正则快路径整行比对，仅在首处失配时惰性解析全部字段）：

```bash
# 录制：从 stdin 读取 [HKTAS:*] 流写入文件
node tools/sentinel/sentinel.ts record --out <baseline.hktas> [--ipc <sock>] [--echo]

# 实时核验：失配或收到 [HKTAS:ERROR]/[HKTAS:PAUSE] 时输出首个差异字段，可选发送 libTAS IPC pause
node tools/sentinel/sentinel.ts verify --baseline <baseline.hktas> [--out <run.hktas>] [--ipc <sock>] [--echo]

# 离线比对：逐帧校验哈希、切图帧数统计与首个 RNG 差异调用点溯源
node tools/sentinel/sentinel.ts diff <baseline.hktas> <run.hktas> [--manifest docs/patch-manifest-1.4.3.2.json]
```

### 3.2 `autotest.ts`（[tools/sentinel/autotest.ts](../tools/sentinel/autotest.ts)）

驱动 IPC 版 `libTAS` 自动执行多轮冷重启回放，并在到达 `--frames` 时事件驱动退出，自动调用 `sentinel.ts diff` 核验每轮与第 1 轮的一致性：

```bash
node tools/sentinel/autotest.ts \
  --movie <file.ltm> \
  [--game <exe>] [--libtas <bin>] \
  [--runs 3] [--jobs 1] [--frames 2400] [--timeout 90] \
  [--headless] [--isolate-tmp] [--cpu-cores 1] \
  [--manifest docs/patch-manifest-1.4.3.2.json] \
  [--out-dir tmp/autotest]
```

- 同时传入 `--isolate-tmp` 与 `--jobs N`（`N > 1`）时，每路 worker 独占 `bwrap` 私有 `/tmp` 与 PID 命名空间并行回放；传入位于 `/tmp` 的 `.ltm` 时会自动暂存至 `/dev/shm` 以防被私有 `/tmp` 遮蔽。

### 3.3 `savestate-test.ts`（[tools/sentinel/savestate-test.ts](../tools/sentinel/savestate-test.ts)）

使用独立临时 `XDG_DATA_HOME` / `XDG_CONFIG_HOME` 沙箱执行 `libTAS` 即时存档与分支压测（S1 直通基线、S2 多次同槽/跨槽重载、S3 切图栅栏中段读档、S4 `control.loadBranch` 分支切换），逐段与 S1 基线核验零偏差：

```bash
node tools/sentinel/savestate-test.ts --movie <file.ltm> [--game <exe>] [--libtas <bin>]
```

### 3.4 `room-audit.ts`（[tools/sentinel/room-audit.ts](../tools/sentinel/room-audit.ts)）

自动化对比「直达目标房（Path A）」与「绕路 `White_Palace_01_0` + 2 次 `RNG_MUTATE` + `+331f` 奇偶帧错位再入房（Path B）」，或在 `--cycle` 模式下执行多房循环轮换与首尾重返全两两交叉比对：

```bash
# 单房体检
node tools/sentinel/room-audit.ts --target Tutorial_01_0 --base-movie <base.ltm> --save <user1.dat>

# 批量目标或内置套件（default: 6 房；extended: 12 房）
node tools/sentinel/room-audit.ts --targets Tutorial_01_0,Fungus1_01_1,Ruins1_03_0 --base-movie <base.ltm> --save <user1.dat>
node tools/sentinel/room-audit.ts --suite extended --trace-rng --base-movie <base.ltm> --save <user1.dat>

# 4 组循环轮换 + 首尾重返交叉比对（ABCDA / BCDAB / CDABC / DABCD）
node tools/sentinel/room-audit.ts --cycle default --trace-rng --base-movie <base.ltm> --save <user1.dat>
```

主要参数：

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--detour <Key>` | `White_Palace_01_0` | Path B 绕路房间（目标即为白宫 01 时自动改用 `Abyss_22_0`） |
| `--probe-frames <N>` | `100`（`1.00 s`） | 入房后 `EntityProbe` 对比帧数（安全模式下上限 `300`） |
| `--jobs <N>` | `min(CPU, floor(空闲内存 / 3.5 GiB))` | 并发 worker 数，唯一硬上限为 `os.cpus().length` |
| `--cold-boot` | 关闭（默认启用 Savestate 复用） | 强制每条路径重新冷启动游戏 |
| `--safe-mode` / `--no-safe-mode` | 默认启用 | 安全模式开关（详见第 4 节） |
| `--trace-rng` | 关闭 | 开启目标房内逐次 RNG 追踪并在分叉时定位首个 `SiteId` |
| `--timeout <sec>` | `180` | 单 worker 等待超时（安全模式下上限 `300`） |
| `--json-out <file.json>` | 无 | 导出结构化 JSON 审计报告 |

单位差异分级判定：
- `BIT_EXACT`：全程浮点位完全一致（最大误差 `0`）；
- `SUBPIXEL_BOX2D`：最大位置差 `<= 0.002`（源于持久 Box2D 世界接触求解 1~2 ULP）；
- `AMPLIFIED_COSMETIC`：差值 `> 0.002` 且属于纯装饰/碎石/草丛/粒子/UI 对象；
- `AMPLIFIED_GAMEPLAY`：差值 `> 0.002` 的玩法实体（敌怪、主角或机关）；
- 最终结论：`PASS_BIT_EXACT`（全零差）、`PASS_SUBPIXEL_ONLY`（`GAMEPLAY = 0` 且 `fs/rs/nrs` 全一致）、`WARN_BUTTERFLY_DETECTED`（任一玩法实体放大或 `fs/rs/nrs` 失配）。

---

## 4. 房间体检安全模式与 Savestate 复用架构

### 4.1 安全模式（默认启用）

1. **命名空间隔离**：每路 worker 通过 `bwrap --dev-bind / / --proc /proc --tmpfs /tmp --unshare-pid --die-with-parent` 独占私有 `/tmp` tmpfs 与 PID 命名空间，消除多路 `libTAS` 抢夺 `/tmp/libTAS.socket` 的冲突，退出时内核原子回收整个子进程树。
2. **只读宿主保护**：全部 IPC 套接字、临时 `.ltm` 与沙箱存档均创建于 `/dev/shm/hka-*` 并开启 `prevent_savefiles=1`，禁止 `--json-out` 写入游戏目录、宿主存档目录或 `~/.local/share/libTAS`。
3. **干净基线**：自动为目标键附加 `:clean`，隔离前房速度/朝向残留与在途协程干扰。显式传入 `--no-safe-mode`（或 `--unsafe`）可关闭 `:clean` 自动注入并放宽帧数/路径限制，用于专门测试跨房状态带入。

### 4.2 Savestate 复用工作池（`PersistentAuditSession`）

`room-audit.ts` 在单房与套件模式下默认启用持久化 worker（`--cold-boot` 可切回冷启动）：

```mermaid
flowchart LR
    B["冷启动一次 (f=1..1950)"] --> S1["保存 Slot 1 @ f=1950"]
    S1 -->|"循环每房间: loadSlot(1) + inputs.set 写入索引传送 @ f=1980"| A["采集 Path A (f=1950..2225)"]
    S1 -->|"按唯一 detourKey 分组: inputs.set 写入 RNG5 + detour + RNG22"| S2["保存 Slot 2 @ f=2300"]
    S2 -->|"循环同组房间: loadSlot(2) + inputs.set 写入索引传送 @ f=2311"| PB["采集 Path B (f=2300..2565)"]
```

- 启动前在内存中直接用 `zlib` 打包一份 `.ltm`（含所有绕路键与目标键的不可变 `[HKTAS:TELEPORT]` 队列，零外部 `tar` 子进程）。
- 启动后通过 `inputs.meta` 自动解析 `Up/Down/Left/Right` 原生键盘列索引（缺失时调用 `inputs.addColumn` 补齐），每次复用槽位前通过 `inputs.set` 区间清零脏帧并批量写入索引传送按键序列（`|K...|` 键盘位，与原生 `.ltm` 格式完全一致）。
- 全程复用同一套 `f=1..1950` 冷启动快照与 `f=2300` 绕路快照，多房间批量审计速度提升 **3.5x–5x**（单 worker）；配合多 worker 并行可将 12 房全套压缩至数分钟内完成。

---

## 5. HKTAS 遥测线协议与外部前端接入

`HKTASv1.dll` 默认向 `stderr` 流式输出行协议（绕开 `libTAS` 禁写盘与 Unity `Player.log` 对 `stdout` 的重定向），每条有效记录均以 `[HKTAS:` 开头，字段以空格分隔 `key=value`。

### 5.1 完整消息类型表

| 前缀 | 触发时机 | 核心字段 |
| --- | --- | --- |
| `[HKTAS:INIT]` | 首个 `Awake` 初始化完成 | `version` `game` `enabled` `k` `captureFps` `skipUnload` `detGc` `sentinel` `seed` `reseedOnScene` `rngTrace` `cfg` |
| `[HKTAS:TFT_INIT]` | `TftAligner` 初始化 | `enabled` `target` `sec` `ms` `f32` |
| `[HKTAS:VERIFY_LOAD]` | 进程内 `Verify` 加载基线完成 | `path` `frames` |
| `[HKTAS:TELEPORT_INIT]` | `TeleportController` 初始化 | `enabled` `kvCount` `queueCount` `kv` `queueSrc` |
| `[HKTAS:FRAME]` | 每逻辑帧 `LateUpdate()` | `f` `h`(64位总哈希) `sc` `fs` `dt` `hx` `hy` `hvx` `hvy` `hs` `rs` `rc` `rfc` `rd` `nrs` `ec` `eh` |
| `[HKTAS:SCENE]` | 切图生命周期事件 | `event`（`LOAD_START` / `FETCH_READY` / `BARRIER_RELEASE` / `ACTIVATED` / `SKIP_UNLOAD_ASSETS` / `SYNC_LOAD`）`f` `scene` `fetchFrames` `activateFrames` `totalFrames` `k` `site` |
| `[HKTAS:RNG_SEED]` | 场景激活重播种 | `f` `seq` `scene` `seed` `state` |
| `[HKTAS:RNG_MUTATE]` | 二进制 `RNG_MUTATE` 生效 | `f` `steps` `bits` `raw` `state` |
| `[HKTAS:RNG]` | 开启 `RngTrace` 时的逐次 RNG 调用 | `f` `seq` `site` `op` `out` `s` |
| `[HKTAS:TFT]` | 房间激活帧 `T - FT` 对齐结果 | `f` `scene` `target` `targetMs` `trackedMs` `unityMs` `errUs` `scale` `dtMs` `preAlign` |
| `[HKTAS:TELEPORT]` | 顺序或索引传送触发 | `f` `idx` `key` `scene` `mode` `sameScene` `clean` `spec` |
| `[HKTAS:PROBE]` | 启用 `EntityProbe` 时的逐单位快照 | `run` `rel` `f` `sc` `tftMs` `uTftMs` `cnt` + `\| <UnitKey>=<xHex>,<yHex>[:<hp>]` |
| `[HKTAS:WARN]` | 非致命告警（如控制权未交还、目标键未知） | `<WARN_CODE>` + 详情键值对 |
| `[HKTAS:ERROR]` | 致命确定性告警（`BARRIER_OVERRUN` / `BARRIER_OVERRUN_RECOVERED` / `VERIFY_BASELINE_NOT_FOUND`） | `<ERROR_CODE>` + 场景/帧/进度字段 |
| `[HKTAS:DESYNC]` | 进程内 `Verify` 首次哈希失配 | `f` `firstDiff` `expected` `actual` `expHash` `actHash` |
| `[HKTAS:PAUSE]` | 触发暂停信号 | `f` `reason`（`BARRIER_OVERRUN` / `SENTINEL_DESYNC`）`detail` |
| `[HKTAS:QUIT]` | 游戏正常退出 | `f` |

### 5.2 外部前端 / GUI 集成建议

任何托管 `libTAS` 子进程的外部前端（包括自定义 UI 或自动化调度器）均可按三步接入：

1. **探测与注入**：检测到 `<HK_ROOT>/hollow_knight_Data/Managed/HKTASv1.dll` 存在时，自动为子进程注入 `LP_NUM_THREADS=1`、`HKTAS_OUTPUT=stderr`（如需在暂停瞬间立即读全日志，附加 `HKTAS_FLUSH_STDOUT=1`）。
2. **解析流式状态**：逐行过滤 `[HKTAS:` 前缀即可无耦合获取当前逻辑帧、场景名、64-bit 状态哈希与切图帧数。
3. **联动暂停**：收到 `[HKTAS:ERROR]` 或 `[HKTAS:DESYNC]` 时高亮首个分叉字段；收到 `[HKTAS:PAUSE]` 时若支持 `libTAS --ipc` 可发送 `{"id":1,"cmd":"control.pause","paused":true}`（无 IPC 前端仍可依赖 Mod 内部的 `Time.timeScale = 0` 冻结逻辑）。
