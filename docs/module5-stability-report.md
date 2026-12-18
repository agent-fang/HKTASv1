# 模块 5：稳定性实测与非确定性因素研究档案（v1.4.3.2）

测试环境：Linux x86_64，Hollow Knight `1.4.3.2`（Unity `2017.4.10f1`，Mono 2.0），`libTAS` commit `8eef3f1`，无头 `cage + Xwayland + Mesa LLVMpipe`。

## 1. 冷重启与对照实验矩阵

| 实验编号 | 测试场景与条件 | 重启轮数 | 覆盖帧数 | 结果 | 关键观测 |
| --- | --- | ---: | ---: | --- | --- |
| **E1** | 基准 100fps 切图录像回放（`K=15`, `LP_NUM_THREADS=1`, `CaptureFPS=0`） | 3 轮冷重启 | `f=1..2090` | **0 偏差** | 3 次切图（`Menu_Title`、`Knight_Pickup`、`Tutorial_01`），后两次严格 `fetchFrames=15, activateFrames=1`；`Tutorial_01` 内 6 个活跃敌人 + 23,946 次 RNG 全程位级一致 |
| **E2** | 可变帧率测试（`100fps` + `1000000:10001` + `{f_n}` `n=1..19`） | 2 轮冷重启 | `f=1..2060` | **0 偏差** | `dt` 原始位精确对应 `10.0ms` (`3C23D70A`)、`10.001ms` (`3C23DB3C`)、`10.5ms..19.5ms` (`3C2C0831..3C9FA5E3`)，可变帧率完整保留 |
| **E3** | 超帧保护注入测试（`K=1`） | 1 轮 | `f=1..1900` | **触发报警+暂停** | `Knight_Pickup` (`elapsed=1, progress=0.0658`, 实际耗时 `5` 帧) 与 `Tutorial_01` (`elapsed=1, progress=0.1095`, 实际耗时 `6` 帧) 均触发 `[HKTAS:ERROR] BARRIER_OVERRUN` 与 `[HKTAS:PAUSE]` |
| **E4** | 进程内 Verify + RNG 错位核验（换种子 + `HKTAS_RNG_TRACE_RANGE=1:5`） | 2 轮对照 | `f=1..15` | **精确定位** | 进程内第 1 帧即时报 `[HKTAS:DESYNC] f=1 firstDiff=rngState` 并触发暂停；离线 `sentinel.ts diff --manifest` 定位到 `Assembly-CSharp.dll::InControl.InputDevice::.ctor @ IL_0020 (Guid, site=7)` |
| **E5** | 关闭防护对照组（`K=0`, `SkipUnload=0`, `DetGc=0`, `LP_NUM_THREADS=8`） | 2 轮冷重启 | `f=1..1941` | **复现 16 帧 Desync** | `Knight_Pickup` 异步加载第 1 轮耗时 33 帧（`f=1894` 进 `Tutorial_01`），第 2 轮耗时 34 帧（`f=1895` 进 `Tutorial_01`），`f=1892` 首次在 `heroPos` 产生 1 帧相位偏移 |

## 2. `libTAS` 即时存档（Savestate / LoadBranch）压测矩阵

脚本：[savestate-test.ts](../tools/sentinel/savestate-test.ts)（采用独立 `XDG_DATA_HOME` / `XDG_CONFIG_HOME`，不触碰用户现有槽位）。基准为不读档直通基线 **S1**（`f=1..2084`）。

| 测试项 | 操作序列 | 校验区间 | 偏差数 | 结论 |
| --- | --- | --- | ---: | --- |
| **S2 Reload #1** | `Tutorial_01`（6 敌人 + 活跃 RNG）第 1935 帧存槽 1，推进至 2055 帧后读槽 1 | `f=1935..1994`（60 帧） | **0** | 位级一致，Mono 堆与 RNG 状态无漂移 |
| **S2 Reload #2** | 重复二次读取槽 1 并推进 | `f=1935..2039`（105 帧） | **0** | 连续重复读档无累积漂移 |
| **S2 Reload #3** | 从槽 1 跳转至第 2015 帧所存槽 2 并推进 | `f=2015..2069`（55 帧） | **0** | 跨槽前跳读档位级一致 |
| **S4 LoadBranch** | 调用 `control.loadBranch` 切回槽 1 分支并推进 | `f=1935..2079`（145 帧） | **0** | 分支切换后与直通基线 0 偏差 |
| **S3 Mid-Barrier #1** | 在 `Tutorial_01` 异步切图栅栏中段（`LOAD_START=1879`，`f=1890` 存槽 3），激活完成推进至 1960 帧后读回槽 3 | `f=1890..2019`（130 帧） | **0** | 重载后仍于精确 `f=1894` 放行（`fetchFrames=15`）、`f=1895` 激活（`activateFrames=1`），`PreloadManager` 未卡死 |
| **S3 Mid-Barrier #2** | 再次读回切图中段槽 3 并二次完成激活 | `f=1890..1999`（110 帧） | **0** | 二次跨异步加载回溯仍严格 `15+1` 帧、0 偏差 |

## 3. 系统 `liblua5.4` 兼容与可选外部前端接入参考

### 3.1 `liblua5.4.so.5.4` 依赖兼容

- 背景：若预编译 `libTAS` 动态链接 `liblua5.4.so.5.4`，而在 Arch Linux 等滚动发行版上系统 `lua` 已升级至 `5.5.x`，直接运行会报缺失共享库。
- 两种恢复方案（按推荐顺序）：
  1. **系统包恢复（推荐，零重编）**：Arch 官方 `extra` 仓库提供 `lua54`（与 `lua 5.5` 共存），执行 `sudo pacman -S lua54` 即可让 `libTAS` 恢复原生运行；也可通过 `HKTAS_LUA54_COMPAT` 向 `scripts/launch-libtas.sh` 指定兼容库路径。
  2. **按 `lua 5.5` 重编 `libTAS`**：已逐文件验证 `libTAS` 源码中 `src/program/lua/*.cpp` 在 `lua 5.5.1` 头文件下语法全数通过，可直接重编链接 `liblua.so.5.5`。

### 3.2 可选外部前端 / IPC 联动协议

除命令行 [launch-libtas.sh](../scripts/launch-libtas.sh) 与 [sentinel.ts](../tools/sentinel/sentinel.ts) 外，任何支持启动子进程与监听 `stderr` 的外部前端均可接入 `HKTASv1`：
- **环境自动注入**：检测到目标游戏目录存在 `hollow_knight_Data/Managed/HKTASv1.dll` 时，注入 `LP_NUM_THREADS=1` 与 `HKTAS_OUTPUT=stderr`。
- **实时状态回显**：解析子进程 `stderr` 中 `[HKTAS:INIT/SCENE/FRAME/ERROR/DESYNC/PAUSE]` 前缀行，获取当前场景、逻辑帧与 64-bit 状态哈希。
- **异常告警与自动暂停**：收到 `[HKTAS:ERROR]` / `[HKTAS:DESYNC]` 时高亮展示字段差异详情；收到 `[HKTAS:PAUSE]` 时可通过 `libTAS --ipc` 发送 `control.pause` 暂停会话（标准无 IPC 前端也可仅依赖 Mod 内部的 `Time.timeScale = 0` 逻辑冻结）。

## 4. 实测确认的非确定性因素汇总

1. **快进倍率与异步加载帧数膨胀耦合（E3 vs E5）**：`Knight_Pickup` 在 `LP_NUM_THREADS=1`（~23 fps）仅需 5 帧完成 Fetch，在 `LP_NUM_THREADS=8`（~110 fps）横跨 33–34 帧。`K` 须大于最快快进速率下最重场景的 Fetch 帧数。
2. **`GameManager.IsUnloadAssetsRequired` 内存阈值分支**：已由 `HKTASv1` 静态织入拦截并固定跳过。
3. **`SceneLoad.IsGarbageCollectRequired` 墙钟耗时分支**：已由 `HKTASv1` 固定为确定性值。
4. **`System.Guid.NewGuid()` 熵源**：已由 `HKTASv1` 替换为确定性 SplitMix64 生成器。
5. **后续扩展待测项**（待补充更多多存档夹具与复杂场景录像后继续覆盖）：重型大房间、神居 Boss 叠加场景、`cpu_cores=0` vs `1`、`game_specific_sync`、其余游戏版本分支。

## 5. 跨路径进房 1 秒全单位状态复现实测与隐蔽非确定性发现

### 5.1 房间独立种子、二进制 RNG 修改与精确二进制 `T - FT` 对齐
- **房间独立 RNG 种子**：`OnSceneActivating(sceneName)` 仅由 `SplitMix64(BaseSeed ^ Fnv1a64(sceneName))` 派生，与前置切图次数 `seq` 和进入时间无关；实测 `Abyss_05` 在 `seq=3` 与 `seq=5`、`Tutorial_01` 在 `seq=4` 与 `seq=5` 均得到逐比特相同种子。
- **二进制左右位 RNG 修改**：`3f UDLR + 3f D + [L=0/R=1, LSB first] + 3f UDLR`，4 组负例零误触，`R,L,R`（5 步）与 `L,R,R,L,R`（22 步）实测精确触发并同步更新托管与原生 RNG，2 轮冷启动 `f=1..2420` 0 偏差。
- **精确二进制 `T - FT` 对齐（Option A，`ACTIVATED` 首帧）**：目标 `163/8192 s = 163 * 2^-13 s = 0.0198974609375 s = 19.8974609375 ms`（IEEE-754 `0x3CA30000`）。修复 `LoadSceneMode.Single` 加载 `Menu_Title` 后 `Time.time` 未推进却重复回调 `Update()` 的去重保护后，全部 6 次切图激活帧均命中 `trackedMs=19.897460`、`unityMs=19.897461`（`errUs=0.00 µs`），两路 `FixedUpdate` 节奏 `101/101` 完全一致。

### 5.2 新发现并消除的渲染层 RNG 污染源（`RngVisual` 隔离）
- 实测发现 `UnityStandardAssets.ImageEffects.FastNoise::DrawNoiseQuadGrid`（以及 `NoiseAndGrain`、`NoiseAndScratches`，共 13 处 `OnRenderImage` 胶片噪点调用）在每个渲染帧消耗 480 次全局 `UnityEngine.Random.Range`。
- 在 `libTAS` 开启快进跳渲染（`fastforward_render=0`）或不同入房 `frameCount mod 4` 相位下，该后处理会直接污染玩法 RNG 流。将这 13 处隔离为独立视觉流 `RngVisual` 后，`Tutorial_01` 跨路径进房前 1 秒的托管 RNG `rs` 一致帧数从 `50/101` 提升至 `77/101`（前 `0.77 s` 全程逐比特一致）。

### 5.3 跨路径 1 秒全单位坐标复现边界（Path A 直达 vs Path B 绕路白宫 + 晚 331 帧）
- **`White_Palace_03_hub`（142 单位）**：141 个场景单位全程逐比特一致（`eh=101/101`、`nrs=101/101`），仅 `Hero` 在入房首帧存在 `0.000087` 细微初态差异。
- **`Tutorial_01`（172 单位 / 31 运动单位）**：
  - `FixedUpdate` 101/101、`nrs` 101/101、前 0.77s `rs` 逐比特一致，`Buzzer_1` 与 `Glow_Bug_2` 全程 `BIT-EXACT`。
  - 3 只爬行者（运动 3.1~4.0 单位）与钟乳石从 `rel=1..13` 起出现 `0.000004~0.000015`（1~2 ULP）微小差异，源于 Unity 跨场景持久存在的 `Box2D`（`Physics2D`）世界内存布局与接触求解顺序。
  - `Collapser_Rubble` 碎石堆多刚体互撞（`Simple_Rock_*`）将 `1e-5` 物理舍入误差在 `rel=33..39` 放大至 `0.05~0.79`，其碰撞触发的事件于 `rel=77` 令后续 `rs` 分叉并波及 `Buzzer`/`Glow_Bug`（`maxErr=0.0005~0.007`）。
  - `Hero` 入房携带前房持久 `HeroController` 速度/朝向状态（`0.165` ≈ 1 物理步步行位移）。
- **结论**：同路径冷启动重放达到 **100% 逐帧逐比特复现**；跨路径进房实现了 **RNG 种子、固定物理步相位（`T-FT`）与绝大部分单位宏观行为的精确复现**，唯受限于跨场景持久 `Box2D` 物理世界接触顺序（1~2 ULP，多刚体混沌碰撞可放大）与 `HeroController` 入房前持久状态。

## 6. 蝴蝶效应阻断、多进程隔离体检与 80 对循环轮换横向验证

### 6.1 实测定位并修复的 6 项跨房传播根因

| 序号 | 实测现象与根因 | 修复实现 | 视觉影响说明 |
| --- | --- | --- | --- |
| 1 | 装饰碎石 `Simple_Rock_*`（`PhysLayers.PARTICLE=18`）碰撞触发 `ObjectBounce::OnCollisionEnter2D @ IL_00A2` 消耗共享玩法 RNG，导致 `Tutorial_01` 在 `rel=79` 连锁污染 `Buzzer` 与 `Glow_Bug` | [Program.cs](../tools/HKTAS.Patcher/Program.cs) 扩展至 `176` 处纯音效/滤镜/装饰/Geo 动画帧走 `RngVisual`，[Hooks.cs](../src/HKTASv1/Hooks.cs) 对 `ObjectBounce` 弹跳系数按物理层隔离（`PARTICLE=18/GRASS=21/CORPSE=26` 走 `RngVisual`，`SpellFluke` 等保留 `RngUnity`） | `RngVisual` 按房间种子确定性派生，同段 `.ltm` 画面逐帧一致 |
| 2 | `TftAligner` 在 `ACTIVATED` 首帧以 `scale=2.0` 对齐时，奇数相位比偶数相位在 `rel=0` 多跑 1 次 `FixedUpdate`（`fs=1` vs `fs=0`） | [SceneBarrier.cs](../src/HKTASv1/SceneBarrier.cs) 与 [TftAligner.cs](../src/HKTASv1/TftAligner.cs) 提前至栅栏第 `K - 1` 帧预对齐至 `target - udt = 9.8974609375 ms`，新房 `rel=0` 恒为 `scale=1.0, dt=10ms, fs=0, preAlign=1` | 缩放发生在黑屏加载栅栏内，进房首帧恒为正常 10 ms，无跳帧 |
| 3 | `OnSceneActivating` 原在 `BARRIER_RELEASE` 的 `Update()` 中执行，旧房敌怪（如 `Walker::BeginStopped`）在同帧后续 `Update()` 偷耗新房 RNG | 移至 [SceneBarrier.cs](../src/HKTASv1/SceneBarrier.cs) `OnLateUpdate()` 末尾连同 `allowSceneActivation = true` 一并执行 | 无视觉影响 |
| 4 | `GameManager::EnterHero` 启动并持有约 2 秒的 `HeroController.Respawn()`（`"Wake Up Ground"`）协程，跨房未终止而在新房中途触发 `FinishedEnteringScene()` 截断进门步行（0.166~1.328 单位） | [TeleportController.cs](../src/HKTASv1/TeleportController.cs) 增加 `TELEPORT_WARN_CONTROL_RELINQUISHED` 告警，并在 `:clean` 清理中停止 `GameManager` 与 `HeroController` 在途过渡协程 | 仅 `:clean` 生效，普通游玩与非 `:clean` 传送不受影响 |
| 5 | 跨房激活首帧 `mainCamera` 停留在上房坐标与上房 `CameraController.yLimit` 钳制下，提前唤醒新房 `Walker`（距离 `< 60`）与 `Bursting_Bouncer` 并错位环境粒子（`Ruins_Rain_Set`、`infected_crossroads_particles`） | `:clean` 跨房切图在 `BARRIER_RELEASE` `LateUpdate()` 末尾将 `Hero`、`CameraTarget`、`CameraController`（含 `xLimit/yLimit/lockZoneList`）与 `mainCamera` 临时归位至 **`(+8192f, +8192f)`**（全游戏 499 个 `level*` 场景、586,086 个 `Transform` 实测区间 `X ∈ [-3603, +1009.29]`、`Y ∈ [-25004.10, +756.83]`，正向象限 `2^13` 距全图所有对象 `>= 10,337` 单位） | 仅 `:clean` + 跨房触发；默认 `Fade=true` 下全程处于全黑遮罩（`alpha=1.0`）内不可见；显式 `nofade + :clean` 会在 `f0-1..f0` 出现 1 帧（10 ms）远点背景闪现 |
| 6 | 多进程并发 `libTAS` 抢夺硬编码 `/tmp/libTAS.socket` 导致假死与孤儿进程 | [autotest.ts](../tools/sentinel/autotest.ts) 增加 `--isolate-tmp`（`bwrap --dev-bind / / --proc /proc --tmpfs /tmp --unshare-pid --die-with-parent`），[room-audit.ts](../tools/sentinel/room-audit.ts) 统一按实测开销（~1.04 核、~2.7 GiB RSS/实例）自动设定并发 `min(CPU, floor(freemem / 3.5 GiB))`、硬上限 `os.cpus().length` | 仅测试基础设施 |

### 6.2 全套 12 房间多进程隔离体检实测表（Safe Mode ENABLED，`probeFrames=100`）

对比条件：Path A（直达目标房 `:clean`）vs Path B（绕路 `White_Palace_01_0` + 2 次 `RNG_MUTATE` + `+331f` 奇偶错位后进目标房 `:clean`）。

| 房间（目标键） | 覆盖生态/机制 | `fs` | `rs` | `nrs` | `BIT_EXACT` | `SUBPIXEL` | `COSMETIC` | `GAMEPLAY` | 结论 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `Tutorial_01` (`Tutorial_01_0`) | 碎石弹跳 / 爬虫 / 飞虫 / 萤火虫 / 钟乳石 | `101/101` | `101/101` | `101/101` | 156 | 9 | 7 | **0** | `PASS_SUBPIXEL_ONLY` |
| `Crossroads_07` (`Crossroads_07_1`) | 感染十字路竖井 / 爆裂弹跳怪 / 感染粒子 | `101/101` | `101/101` | `101/101` | 164 | 2 | 0 | **0** | `PASS_SUBPIXEL_ONLY` |
| `Fungus1_01` (`Fungus1_01_1`) | 苍绿之径 / 动态草丛 / 滴水 / 苔藓敌怪 | `101/101` | `101/101` | `101/101` | 150 | 1 | 0 | **0** | `PASS_SUBPIXEL_ONLY` |
| `Ruins1_03` (`Ruins1_03_0`) | 泪水之城 / 雨滴粒子 / 飞行与步行哨兵 | `101/101` | `101/101` | `101/101` | 370 | 1 | 0 | **0** | `PASS_SUBPIXEL_ONLY` |
| `White_Palace_03_hub` (`_3`) | 白色宫殿中枢 / 机关 / 氛围粒子 | `101/101` | `101/101` | `101/101` | 141 | 1 | 0 | **0** | `PASS_SUBPIXEL_ONLY` |
| `Deepnest_01` (`Deepnest_01_2`) | 深邃巢穴 / 暗影与潜伏敌怪 | `101/101` | `101/101` | `101/101` | 18 | 1 | 0 | **0** | `PASS_SUBPIXEL_ONLY` |
| `Fungus2_01` (`Fungus2_01_0`) | 真菌荒地 / 弹跳蘑菇 / 孢子敌怪 | `101/101` | `101/101` | `101/101` | 41 | 1 | 0 | **0** | `PASS_SUBPIXEL_ONLY` |
| `Fungus3_01` (`Fungus3_01_0`) | 雾之峡谷 / 爆炸水母 / 漂浮物理 | `101/101` | `101/101` | `101/101` | 75 | 1 | 0 | **0** | `PASS_SUBPIXEL_ONLY` |
| `Mines_01` (`Mines_01_1`) | 水晶山峰 / 矿山粒子 / 矿工敌怪 | `101/101` | `101/101` | `101/101` | 15 | 1 | 0 | **0** | `PASS_SUBPIXEL_ONLY` |
| `Waterways_01` (`Waterways_01_1`) | 皇家水道 / 水滴水花 / 管道敌怪 | `101/101` | `101/101` | `101/101` | 140 | 1 | 0 | **0** | `PASS_SUBPIXEL_ONLY` |
| `Deepnest_East_02` (`_2`) | 王国边缘 / 飘灰粒子 / 蜜蜂环境单位 | `101/101` | `101/101` | `101/101` | 79 | 1 | 0 | **0** | `PASS_SUBPIXEL_ONLY` |
| `Town` (`Town_7`) | 德特茅斯 / NPC 状态机 / 梦门特效 | `101/101` | `101/101` | `101/101` | 150 | 1 | 0 | **0** | `PASS_SUBPIXEL_ONLY` |

**结果**：**12/12 房间全部 `PASS_SUBPIXEL_ONLY`**（`fs/rs/nrs` 全 `101/101`、`T-FT errUs = 0.00 µs`、`AMPLIFIED_GAMEPLAY = 0`、`ERROR = 0`）。

### 6.3 两套 4 组循环轮换横向矩阵（8 房间 × 5 次出现 = 40 样本 / 80 对两两比对）

每套由 4 组循环轮换 + 首尾重返路线（`ABCDA / BCDAB / CDABC / DABCD`）组成，每跳穿插不同奇偶帧步长与二进制 `RNG_MUTATE`，对全部同名房间的 5 次出现（第 1 跳直达、第 2/3/4 跳不同前缀顺序、第 5 跳同房二次重返）执行全量 `C(5,2)=10` 对横向两两比对：

| 套件 | 场景 | 样本数 | 总对数 | `fs/rs/nrs=101/101` | 通过对数 | 备注 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| **Cycle 1** | `Tutorial_01` | 5 | 10 | `10/10` | **10/10** | 全部敌怪与 `Hero` `<= 1.6e-5`，含第 5 跳重返 |
| **Cycle 1** | `Fungus1_01` | 5 | 10 | `10/10` | **10/10** | 150 单位 `BIT_EXACT`，仅 `Hero` 1~2 ULP |
| **Cycle 1** | `White_Palace_03_hub` | 5 | 10 | `10/10` | **10/10** | 141 单位 `BIT_EXACT`，仅 `Hero` 1~2 ULP |
| **Cycle 1** | `Ruins1_03` | 5 | 10 | `10/10` | **10/10（玩法）** | 370 实体与雨滴全程 `BIT_EXACT`；`#1` 跳存在跨大区首次显示的纯 UI 静态对象 `Area_Title_Controller_(1)#65`（已归入装饰/UI 分类） |
| **Cycle 2** | `Mines_01` | 5 | 10 | `10/10` | **10/10** | 15 单位 `BIT_EXACT`，仅 `Hero` 1~2 ULP |
| **Cycle 2** | `Deepnest_01` | 5 | 10 | `10/10` | **10/10** | 18 单位 `BIT_EXACT`，仅 `Hero` 1~2 ULP |
| **Cycle 2** | `Waterways_01` | 5 | 10 | `10/10` | **10/10** | 140 单位 `BIT_EXACT`，仅 `Hero` 1~2 ULP |
| **Cycle 2** | `Crossroads_07` | 5 | 10 | `10/10` | **4/10（0.007 稳态）** | `{R1#1, R1#5(re)}` 内部与 `{R4#2, R3#3, R2#4}` 内部各自 0 偏差（`164 BIT_EXACT`）；跨组两只 `Bursting_Bouncer` 自 `rel=7` 起存在恒定 `0.006992`（约 0.2 像素、占 1 秒位移 `0.11%`）稳态微差，`fs/rs/nrs` 全 `101/101` 无扩散 |

### 6.4 最终冷重启回归验证

- 测试内容：2 轮冷重启回放 `f=1..2451`（串联 `RNG_MUTATE(5步)`、`Tutorial_01_0:clean` 跨房传送、`Ruins1_03_0` 非 `:clean` 跨房传送，以及 4 次 `preAlign=1` 游戏内切图）。
- 实测结果：全部游戏内切图严格 `fetchFrames=15, activateFrames=1, scale=1.000000, dtMs=10.000000, errUs=0.00 µs`；两轮冷重启 **`2,451` 帧逐帧 Hash `0` 偏差（`0 mismatches`）**。
