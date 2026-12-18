# HKTASv1 全局架构与确定性设计

本文档面向维护者、贡献者与自动化代理，系统说明 HKTASv1 的分层结构、离线静态 IL 织入链路、单帧执行时序、六大确定性子系统不变量，以及 Hollow Knight `1.4.3.2` 目标运行时元数据。

- 用户配置项与方向键操作手册见 [user-guide.md](user-guide.md)。
- 命令行工具参数与 `[HKTAS:*]` 线协议规范见 [tooling-and-protocol.md](tooling-and-protocol.md)。
- 实测矩阵、性能基准与已知物理边界见 [verification-and-limits.md](verification-and-limits.md)。

---

## 目录

1. [四层模块架构与依赖方向](#1-四层模块架构与依赖方向)
2. [目标版本元数据与离线静态 IL 织入](#2-目标版本元数据与离线静态-il-织入)
3. [单帧生命周期与执行时序](#3-单帧生命周期与执行时序)
4. [六大核心运行时子系统](#4-六大核心运行时子系统)
5. [关键原版引擎状态机与 API 事实](#5-关键原版引擎状态机与-api-事实)

---

## 1. 四层模块架构与依赖方向

仓库按构建期、运行期与外部校验期划分为四层，依赖严格单向无环：

```mermaid
flowchart TD
    subgraph L1["1. 构建与路径基础设施 (scripts/ & Makefile)"]
        CP["scripts/common-paths.sh"]
        BD["scripts/build-and-deploy.sh"]
        RV["scripts/restore-vanilla.sh"]
        LL["scripts/launch-libtas.sh"]
        BD --> CP
        RV --> CP
        LL --> CP
    end

    subgraph L2["2. 离线 IL 织入器 (tools/HKTAS.Patcher, net8.0)"]
        PT["Program.cs (Mono.Cecil 0.11.6)"]
        MF["docs/patch-manifest-1.4.3.2.json"]
        PT -->|"输出 SiteId 映射"| MF
    end

    subgraph L3["3. 游戏内运行时 (src/HKTASv1, net35)"]
        HK["Hooks.cs (静态织入入口)"]
        BS["Bootstrap.cs (RunnerBehaviour & I/O)"]
        CF["Config.cs (INI + 环境变量)"]
        SB["SceneBarrier.cs"]
        RN["DeterministicRng.cs"]
        TF["TftAligner.cs"]
        TP["TeleportController.cs"]
        FS["FrameSentinel.cs"]
        EP["EntityProbe.cs"]
        HU["HashUtil.cs (零分配 FNV-1a / 浮点位 / 字符编码)"]
        HK --> BS & SB & RN & FS
        BS --> CF & SB & RN & TF & TP & FS & EP
        SB --> RN & TF & TP
        TP --> RN
        RN & FS & EP & TF --> HU
    end

    subgraph L4["4. 外部校验与压测工具链 (tools/sentinel, Node 22.6+)"]
        PA["paths.ts (叶节点路径发现)"]
        SN["sentinel.ts (流式录制/核验/离线 diff)"]
        AT["autotest.ts (多轮冷重启回归)"]
        ST["savestate-test.ts (即时存档与分支压测)"]
        RA["room-audit.ts (跨路径蝴蝶效应审计)"]
        GK["gen-teleport-kv.ts (资产扫描生成 KV 表)"]
        SD["savestate-to-dat.ts (DebugMod JSON 转 .dat)"]
        AT & ST & RA & GK --> PA
        RA --> AT & SN & MF
        AT & ST --> SN & MF
    end

    BD --> PT
    PT -->|"读取 HKTASv1.Hooks 签名"| HK
    LL --> SN
```

- **路径解析统一收口**：Shell 层由 [common-paths.sh](../scripts/common-paths.sh)、TypeScript 层由叶模块 [paths.ts](../tools/sentinel/paths.ts) 统一发现仓库根目录、Steam `libraryfolders.vdf` 多库目录、GOG 目录与 `libTAS` 可执行文件。
- **游戏内运行期零外部依赖**：`HKTASv1.dll` 仅引用游戏 `Managed/` 目录自带的 `mscorlib.dll`、`System.dll`、`System.Core.dll`、`UnityEngine*.dll` 与 `Assembly-CSharp.dll`，可纯离线零警告编译为 CLR `v2.0.50727` 程序集。

---

## 2. 目标版本元数据与离线静态 IL 织入

### 2.1 Hollow Knight `1.4.3.2` 目标二进制档案

| 属性 | 实测值 |
| --- | --- |
| Steam AppID / BetaKey / BuildID / Depot | `367520` / `1.4.3.2` / `4296065` / `367523`（Linux x86_64 原生） |
| 游戏内常量 `Constants.GAME_VERSION` | `"1.4.3.2"` |
| 引擎与运行时 | Unity `2017.4.10f1 (f2cce2a5991f)`，Mono 2.0（`libmono.so`，CLR `v2.0.50727`） |
| `Assembly-CSharp.dll` 原版 SHA256 前 16 位 | `7FF1B01546B52DC1`（3,405,312 bytes，未签名） |
| `Assembly-CSharp-firstpass.dll` 原版 SHA256 前 16 位 | `3FF5386721A9B623`（353,792 bytes，未签名） |
| `PlayMaker.dll` 原版 SHA256 前 16 位 | `4AAF33E680057A38`（211,456 bytes，未签名） |

### 2.2 `net35` 离线编译约束

[HKTASv1.csproj](../src/HKTASv1/HKTASv1.csproj) 直接面向游戏目录 `mscorlib.dll v2.0.0.0` 编译（设置 `DisableImplicitFrameworkReferences=true`、`NoStdLib=true`、`FrameworkPathOverride=$(HKManagedDir)`），无需在宿主机安装 `.NET Framework 3.5` 参考包。关键兼容性事实：

- 游戏 `mscorlib.dll` 缺少 `BitConverter.SingleToInt32Bits`，[HashUtil.cs](../src/HKTASv1/HashUtil.cs) 使用 `[StructLayout(LayoutKind.Explicit)]` 的 `FloatIntUnion` 实现零分配浮点位转换。
- Unity `2017.4.10f1` 缺少 `Time.captureDeltaTime`，且 `Scene.handle` 为 `internal`；代码统一使用 `Time.captureFramerate` 与公开的 `Scene.GetHashCode()`（底层直接返回 `m_Handle`）。
- Mono 2.0 支持 `System.Reflection.Emit.DynamicMethod`、`GameObject.GetComponentsInChildren<T>(bool, List<T>)` 与 `Scene.GetRootGameObjects(List<GameObject>)`。

### 2.3 `HKTAS.Patcher` 静态织入机制与站点分布

选择离线 `Mono.Cecil` 静态织入的原因：

1. 规避 BepInEx / Doorstop 的 `LD_PRELOAD` 注入，避免与 `libTAS` 的 `libtas.so` 劫持链互相干扰。
2. 零运行时 JIT detour 开销，织入点在构建阶段固化并分配确定性 `SiteId`（`1..472`），可直接用于离线 RNG 差异溯源。
3. 首次打补丁前自动将原版 DLL 复制为 `*.dll.orig`，每次打补丁均从 `.orig` 幂等重建，并校验输出元数据严格保持 CLR `v2.0.50727` 与 `mscorlib 2.0.0.0`。

[Program.cs](../tools/HKTAS.Patcher/Program.cs) 对 3 个程序集共生成 **472 条清单记录**（对应 **475 处 IL 指令改写**，因 `GameManager.IsUnloadAssetsRequired` 含 4 条 `ret` 指令共用 1 条清单项）：

| 类别 | 站点数量 | 织入目标与作用 |
| --- | ---: | --- |
| `Lifecycle` | 3 | `StartManager::Awake`、`GameManager::Awake` 入口注入 `OnGameBootstrap`；`HealthManager::OnEnable` 入口注入 `OnHealthManagerEnable` |
| `SceneControl` | 3 | `GameManager::IsUnloadAssetsRequired` 返回值过滤；`SceneLoad::set_IsUnloadAssetsRequired` 与 `set_IsGarbageCollectRequired` 参数过滤 |
| `SceneBarrier` | 46 | 改写 `SceneManager.LoadSceneAsync`/`LoadScene`、`AsyncOperation`（`progress`/`isDone`/`allowSceneActivation`）与 `Resources.UnloadUnusedAssets` 调用 |
| `RngUnity` | 241 | 改写玩法域 `UnityEngine.Random.*` 调用至 `DeterministicRng` 主流（`Assembly-CSharp.dll` 240 处 + `PlayMaker.dll` 1 处） |
| `RngVisual` | 176 | 改写纯后处理噪点、音效随机、装饰草丛/碎石/粒子调用至独立视觉流（`Assembly-CSharp.dll` 165 处 + `Assembly-CSharp-firstpass.dll` 11 处） |
| `RngLayerIsolated` | 1 | `ObjectBounce::OnCollisionEnter2D` 传入 `this`，按物理层动态分流至 `RngVisual` 或 `RngUnity` |
| `RngGuid` | 2 | 改写 `System.Guid.NewGuid()` 为确定性 SplitMix64 生成器 |

> 注：织入器同时支持改写无参 `new System.Random()`，在 `1.4.3.2` 原版三个目标程序集中该类调用点为 0 处。改写调用指令时采用原地替换为 `ldc.i4 <siteId>` 并紧跟 `call <hook>`，保证所有分支偏移与异常处理块（EH）完整有效。

---

## 3. 单帧生命周期与执行时序

[Bootstrap.cs](../src/HKTASv1/Bootstrap.cs) 在首个 `Awake` 创建常驻隐藏对象 `HKTASv1_Runner`（`DontDestroyOnLoad` + `HideFlags.HideAndDontSave`），其挂载的 `RunnerBehaviour` 严格固定每逻辑帧内部回调顺序：

```mermaid
sequenceDiagram
    participant U as Unity 帧循环
    participant R as RunnerBehaviour
    participant TF as TftAligner
    participant SB as SceneBarrier
    participant TP as TeleportController
    participant FS as FrameSentinel
    participant EP as EntityProbe
    participant RN as DeterministicRng

    loop 0..N 次 FixedUpdate (dt = 0.02s)
        U->>R: FixedUpdate()
        R->>TF: OnFixedUpdate() 累加 _trackedFixedTime
        R->>FS: OnFixedUpdate() 累加 _fixedStepsThisFrame
    end

    U->>R: Update()
    Note over R: LogicalFrame++ (首帧保持 f=1)
    R->>TF: OnUpdate() 累加 _trackedTime (带 LoadSceneMode.Single 防重保护)
    R->>SB: Tick(f) 检测 K-1 预对齐 / K 帧放行标记 / 超帧报警 / ACTIVATED 确认
    R->>TP: Tick(f) 状态机采样方向键，触发传送或 RNG_MUTATE

    Note over U: 游戏各脚本 Update() 与协程 MoveNext() 执行

    U->>R: LateUpdate()
    R->>FS: CaptureFrame(f) 采样位姿/RNG/敌人并输出 [HKTAS:FRAME] 或 Verify
    R->>EP: OnLateUpdate(f) 若启用则导出 [HKTAS:PROBE] 全单位快照
    R->>TF: OnLateUpdate(f) 恢复上一帧临时 timeScale，并按需为下一帧设预对齐缩放
    R->>SB: OnLateUpdate(f) 若本帧标记 BARRIER_RELEASE：
    SB->>TP: 1. ApplyPendingCleanTransitionCoords() (:clean 归位 +8192,+8192)
    SB->>RN: 2. OnSceneActivating(sceneName) 派生房间独立种子并同步原生 RNG
    SB->>U: 3. op.allowSceneActivation = true (下一帧正式激活新场景)
```

### 关键时序不变量

1. **`BARRIER_RELEASE` 必须落在 `LateUpdate()` 末尾**：若在 `Update()` 期间重播种或解锁激活，旧场景仍存活的敌怪脚本（如 `Walker::BeginStopped`）会在同帧后续 `Update()` 中偷耗新房 RNG。置于 `LateUpdate()` 末尾保证新房激活前零旧房脚本消耗。
2. **`T - FT` 预对齐提前至第 `K - 1` 帧**：在切图黑屏栅栏内消耗奇偶相位对齐所需的额外 `FixedUpdate`，保证新房激活首帧（`ACTIVATED`，`rel=0`）恒定运行在 `Time.timeScale = 1.0`、`dt = 10.0 ms`、`fs = 0`。
3. **哨兵采样先于 `SceneBarrier.OnLateUpdate`**：`FrameSentinel.CaptureFrame` 在 `TftAligner`/`SceneBarrier` 修改下一帧状态前捕获本帧完整逻辑快照，确保每帧哈希语义稳定。

---

## 4. 六大核心运行时子系统

### 4.1 异步切图定帧栅栏（[SceneBarrier.cs](../src/HKTASv1/SceneBarrier.cs)）

- 每次 `SceneManager.LoadSceneAsync` 调用均记录 `StartFrame = Bootstrap.LogicalFrame` 并强制设置 `op.allowSceneActivation = false`。
- 当 `elapsed = currentFrame - StartFrame < K`（默认 `K = 15`）：
  - `GetProgress` 将对外返回值钳位在 `<= 0.89f`，阻止游戏协程提前跳出等待循环；
  - `SetAllowSceneActivation(true)` 仅记录 `CallerWantsActivation = true` 而不放行；
  - `GetIsDone` 恒返回 `false`。
- 当 `elapsed == K - 1` 且 `K >= 2` 且 `op.progress >= 0.9f` 时，调用 `TftAligner.SchedulePreAlignForBarrier` 安排栅栏内 `T - FT` 预对齐。
- 当 `elapsed >= K` 且调用方请求激活：
  - 若 `op.progress < 0.9f`：触发 `[HKTAS:ERROR] BARRIER_OVERRUN` 与 `Bootstrap.TriggerPause`（绝不静默继续）；
  - 若 `op.progress >= 0.9f`：标记 `ActivationPendingLateUpdate = true` 并输出 `BARRIER_RELEASE`，在同帧 `LateUpdate()` 末尾正式放行。
- 同时通过 `Hooks` 拦截并跳过 `Resources.UnloadUnusedAssets()`（返回 `null`），强制 `GameManager.IsUnloadAssetsRequired` 返回 `false`，并将 `SceneLoad.IsGarbageCollectRequired` 从墙钟耗时判定改为确定性布尔值（默认 `true`）。

### 4.2 确定性 RNG 与视觉层隔离（[DeterministicRng.cs](../src/HKTASv1/DeterministicRng.cs)）

- **主发生器**：256-bit `Xoshiro256**`，通过 `SplitMix64` 从 64-bit 种子展开 4 个 `ulong` 状态词。
- **房间独立种子**：`OnSceneActivating(sceneName)` 仅由 `SplitMix64(BaseSeed ^ Fnv1a64(sceneName))` 派生主状态与原生 `UnityEngine.Random.InitState` 种子，不依赖累计切图序号 `seq` 或前置路径时长。
- **视觉/音效隔离流（`RngVisual`）**：176 处纯滤镜噪点（`FastNoise` 等）、音效随机、装饰草丛/粒子，以及 `ObjectBounce` 中位于物理层 `PARTICLE(18)`、`GRASS(21)`、`CORPSE(26)` 的碰撞弹跳均路由至独立 64-bit `SplitMix64` 状态（受独立锁 `VisualSync` 保护，并随房间名同步重播种），彻底阻断快进跳渲染（`fastforward_render=0`）或装饰碎石 Box2D 微差向玩法 RNG 传播。
- **$O(\log N)$ GF(2) 状态跳转**：`MutateSteps(steps)` 对低 9 位（`0..511`）直接线性步进，对高 15 位（`m = 9..23`）查预计算的特征多项式跳转表 $x^{2^m} \bmod P(x)$，可在亚微秒级位级精确推进任意 24-bit 步数（最大 `16,777,215` 步）并同步更新原生 Unity RNG。
- **热路径裁剪**：当 `RngTrace = false` 时跳过每次调用 48 字节的 FNV-1a 状态哈希计算；当 `SentinelMode = Off && !RngTrace` 时跳过调用计数与每帧摘要累加。

### 4.3 `T - FT` 精确二进制对齐（[TftAligner.cs](../src/HKTASv1/TftAligner.cs)）

- 默认 `CaptureFramerate = 0`，不干预 `libTAS` 虚拟时钟，完整保留可变帧率与 `{f_n}`（每帧增加 `n/2 ms`）操控。
- 房间激活目标 `T - FT` 默认为精确二进有理数：
  $$\frac{163}{2^{13}}\text{ s} = \frac{163}{8192}\text{ s} = 0.0198974609375\text{ s} = 19.8974609375\text{ ms} \quad (\text{IEEE-754 float32: }\texttt{0x3CA30000})$$
- 使用双精度 `_trackedTime` 与 `_trackedFixedTime` 独立追踪时间差（在 `OnUpdate()` 中以 `uTime > _lastUnityTime` 防御 `LoadSceneMode.Single` 触发的同时间戳重复 `Update()`）。
- 栅栏第 `K - 1` 帧将下一帧对齐至 `target - udt`（100fps 下为 `9.8974609375 ms`），随后自动恢复原始 `Time.timeScale`；若冷启动或 `K < 2` 无法预对齐，则自动回退到激活帧直接对齐。

### 4.4 帧状态 Hash 哨兵（[FrameSentinel.cs](../src/HKTASv1/FrameSentinel.cs)）

每帧捕获并混入 64-bit FNV-1a 综合哈希的字段集合（按比较优先级排列）：

1. 逻辑帧号 `f` 与当前场景名 `sc`（按 `Scene.GetHashCode()` 缓存场景名与哈希）；
2. 本帧固定物理步数 `fs` 与 `Time.deltaTime` 原始 32-bit 浮点位 `dt`；
3. 主角 `HeroController` 坐标 `(hx, hy)`、速度 `(hvx, hvy)` 原始浮点位与状态位掩码 `hs`（`facingRight`、`onGround`、`dashing`、`shadowDashing`、`superDashing`、`wallSliding`、`casting`、`inAcid`、`dead`、`transitionState`）；
4. 托管 RNG 状态哈希 `rs`、累计调用数 `rc`、本帧调用数 `rfc`、本帧输出摘要 `rd`；
5. 原生 `UnityEngine.Random.state` 四词哈希 `nrs`（初始化时通过 `DynamicMethod` 动态生成直接字段读取委托，零反射零装箱）；
6. 场上活跃敌人数量 `ec` 与排序哈希 `eh`（基于 `HealthManager.OnEnable` 注册表，按 `(NameHash, XBits, YBits, Hp, IsDead)` 确定性排序，避免集合遍历顺序漂移；`SentinelMode.Off` 下 `Hooks.OnHealthManagerEnable` 直接跳过注册，消除无界列表增长）。

性能与 GC 设计：

- 帧输出通过复用的 `char[512]` 缓冲区与 `HashUtil` 无分配整数/十六进制格式化器写入 `Console.Error`，每帧零 `string` 拼接分配。
- 进程内 `Verify` 模式将基线加载至**无托管引用的值类型数组 `BaselineEntry[]`**（场景名池化为 `int SceneId`），使 Mono 2.0 Boehm GC 以原子无指针块分配，消除回放期 GC 扫描停顿。

### 4.5 方向键传送与 `:clean` 基线（[TeleportController.cs](../src/HKTASv1/TeleportController.cs)）

- **启动一次性加载（无热重载）**：初始化时读取 `HKTASv1.teleports.ini` 与传送队列；读取 `.ltm`（`.tar.gz`）时采用流式 `GZipStream` 顺序扫描 tar 头部，仅提取 `annotations.txt` 载荷，避免将完整压缩包解压至堆内存。
- **双协议方向键状态机**：不新增额外按键，全部指令复用 `↑↓←→` 组合并要求触发结束后松开方向键才可进入下一次指令（防连发）：
  - 顺序传送：`3f UDLR + 3f U + 3f UDLR`（按序消费队列下一项）
  - 索引传送：`3f UDLR + 3f U + [L=0 / R=1, LSB first, 1..16 bits] + 3f UDLR`（按 0-based 索引直达队列任意项，不改变顺序游标）
  - RNG 步进：`3f UDLR + 3f D + [L=0 / R=1, LSB first, 1..24 bits] + 3f UDLR`
- **`:clean` 跨房隔离机制**：
  - 触发时清零 `HeroController` 速度、过渡状态与朝向，停止 `GameManager` 与 `HeroController` 在途过渡/苏醒协程（`StopAllCoroutines()`），并将 `HeroLeaveDirection` 设为 `GatePosition.bottom` 清零 `transition_vel`。
  - 在 `BARRIER_RELEASE` 的 `LateUpdate()` 末尾、新场景激活前，将 `Hero`、`CameraTarget`、`CameraController`（含 `xLimit`/`yLimit`/`lockZoneList`）与 `mainCamera` 临时归位至 **`(+8192f, +8192f)`**（保持原 Z 轴）。
  - 坐标选取依据：扫描全部 499 个 `level*` 场景、586,086 个 `Transform` 确认全游戏坐标区间为 `X ∈ [-3603, +1009.29]`、`Y ∈ [-25004.10, +756.83]`。`(+8192, +8192)` 为精确 `float32` 二次幂（$2^{13}$），位于空白正向象限，距全图任意对象欧氏距离 `>= 10,337` 单位（远超 `Walker` 60 单位唤醒半径），彻底消除旧房坐标提前唤醒新房敌怪与粒子错位。

### 4.6 全场景单位探针（[EntityProbe.cs](../src/HKTASv1/EntityProbe.cs)）

默认关闭，仅在设置 `HKTAS_ENTITY_DUMP_SCENE`（逗号分隔场景名或 `*`）时激活。进入目标场景后连续 `HKTAS_ENTITY_DUMP_FRAMES`（默认 105）帧，以 C++ 侧 `GetComponentsInChildren<T>` 过滤采集 `Hero` 及全部含 `HealthManager`、`Rigidbody2D`、`DamageHero`、`PlayMakerFSM`、`Animator` 的活跃节点，借助每场景 `InstanceID` 路径/组件缓存消除重复遍历开销，按字典序输出 `[HKTAS:PROBE]` 供 `room-audit.ts` 执行逐单位浮点位对比。

---

## 5. 关键原版引擎状态机与 API 事实

以下签名与行为均经 Hollow Knight `1.4.3.2` 二进制反汇编核实：

1. **`GameManager.BeginSceneTransitionRoutine`**（状态机 `GameManager+<BeginSceneTransitionRoutine>c__Iterator0`）：
   - `DesktopPlatform` 下 `FetchScenesBeforeFade` 为 `false`，先以 `Time.unscaledDeltaTime` 扣减 `cameraFadeTimer`（初值 `0.5f`），淡出结束后才同时开放 `sceneLoad.IsFetchAllowed` 与 `IsActivationAllowed`。
   - `ActivationComplete` 回调原版存在两处非确定性分支：
     - `GameManager.IsUnloadAssetsRequired` 调用 `GCManager.GetMemoryUsage()` 与 `2.62 GB / 2.20 GB` 内存阈值比较；
     - 依据 `Time.realtimeSinceStartup - sceneLoad.BeginTime` 决定 `sceneLoad.IsGarbageCollectRequired`。
   - 上述两处分支均已由 `SceneControl` 织入点接管为确定性值。
2. **`SceneLoad.BeginRoutine`**（状态机 `SceneLoad+<BeginRoutine>c__Iterator0`）：
   - `$PC = 3`：`while (loadOperation.progress < 0.9f) yield return null;`（由 `SceneBarrier.GetProgress` 锁定至第 `K` 帧）。
   - `$PC = 5`：`loadOperation.allowSceneActivation = true; yield return loadOperation;`（由 `SceneBarrier.SetAllowSceneActivation` 与 `OnLateUpdate` 锁定放行时机）。
   - `$PC = 6`：`unloadOperation = Resources.UnloadUnusedAssets(); yield return unloadOperation;`（由 `SceneBarrier.UnloadUnusedAssets` 与 `FilterSceneLoadUnloadFlag` 跳过）。
3. **全程序集切图与卸载覆盖范围**：`SceneBarrier` 类别的 46 处钩子覆盖 `SceneLoad`、`SceneAdditiveLoadConditional`、`ScenePreloader`、`GameManager`（`LoadSceneAdditive`、`RunContinueGame`、`ReturnToMainMenu`）、`QuitToMenu`、`StartManager`、`OpeningSequence`、`PlayMaker.Actions.LoadLevel`、`Language` 与 `InControl.TouchControl`。
