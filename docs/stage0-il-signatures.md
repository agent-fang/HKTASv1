# HKTASv1 阶段 0 IL 反汇编与真实签名档案（v1.4.3.2）

本文档全部方法签名、状态机类名与 IL 偏移均基于 `~/.local/share/Steam/steamapps/common/Hollow Knight/hollow_knight_Data/Managed/` 实测二进制（`Assembly-CSharp.dll` SHA256 前 16 位 `7FF1B01546B52DC1`）提取。

## 1. 核心切图链路：`GameManager` -> `SceneLoad`

### 1.1 `GameManager.BeginSceneTransition` 与 `BeginSceneTransitionRoutine`

- 入口方法：
  - `public void GameManager.BeginSceneTransition(GameManager.SceneLoadInfo info)`
  - `private IEnumerator GameManager.BeginSceneTransitionRoutine(GameManager.SceneLoadInfo info)`
- 编译器生成状态机与闭包类（真实元数据名）：
  - `GameManager+<BeginSceneTransitionRoutine>c__Iterator0`
    - 关键方法：`public bool MoveNext()`
    - 关键字段：`$PC`, `$current`, `$disposing`, `$this`, `info`, `$locvar0`, `<cameraFadeTimer>__0`, `<isActivationBlocked>__1`
  - `GameManager+<BeginSceneTransitionRoutine>c__Iterator0+<BeginSceneTransitionRoutine>c__AnonStorey13`
    - `<>m__0()`：`FetchComplete` 回调，调用 `info.NotifyFetchComplete()`
    - `<>m__1()`：`WillActivate` 回调，清理 `DestroyPersonalPools` 并设置 `entryDelay`
    - `<>m__2()`：`ActivationComplete` 回调：
      - `IL_0006`: `SceneManager.UnloadScene(lastSceneName)`
      - `IL_0022`: `RefreshTilemapInfo(info.SceneName)`
      - `IL_003D..IL_006B`: 按 `info.AlwaysUnloadUnusedAssets || IsUnloadAssetsRequired(lastSceneName, info.SceneName)` 设置 `sceneLoad.IsUnloadAssetsRequired`
      - `IL_0079..IL_0132`: **读取 `Time.realtimeSinceStartup - sceneLoad.BeginTime`** 与 `Platform.Current.MaximumLoadDurationForNonCriticalGarbageCollection`（基类返回 `0f`）比较，决定 `sceneLoad.IsGarbageCollectRequired` 与 `sceneLoadsWithoutGarbageCollect`
    - `<>m__3()`：`Complete` 回调，调用 `SetupSceneRefs(false)`、`BeginScene()`、`GameMap.LevelReady()`
    - `<>m__4()`：`Finish` 回调，清理 `sceneLoad`/`isLoading`/`waitForManualLevelStart`，调用 `info.NotifyFinished()`、`OnNextLevelReady()`、`IsInSceneTransition = false`、触发 `OnFinishedSceneTransition`
- **关键时序事实**：
  - `Platform.get_FetchScenesBeforeFade()` 返回 `false`（`DesktopPlatform` 未重写）。
  - 因此 `BeginSceneTransitionRoutine` 在 `IL_0419` 调用 `sceneLoad.Begin()` 时，`IsFetchAllowed` 在默认淡出场景下为 `false`、`IsActivationAllowed` 为 `false`。
  - 随后进入循环（`IL_0429..IL_04B5`）：每帧以 `Time.unscaledDeltaTime` 扣减 `cameraFadeTimer`（初值 `0.5f`），直至淡出结束且 `info.IsReadyToActivate()` 为真，才在 `IL_04C6`、`IL_04D7` 同时把 `sceneLoad.IsFetchAllowed = true` 和 `sceneLoad.IsActivationAllowed = true`。

### 1.2 `SceneLoad.BeginRoutine`（真实执行异步加载与卸载的状态机）

- 类与方法：
  - `public class SceneLoad`
  - `public void Begin()`
  - `private IEnumerator BeginRoutine()`
  - 关键属性：`TargetSceneName`, `IsFetchAllowed`, `IsActivationAllowed`, `IsUnloadAssetsRequired`, `IsGarbageCollectRequired`, `IsFinished`, `BeginTime`
- 状态机类名：`SceneLoad+<BeginRoutine>c__Iterator0`
  - 关键字段：
    - `internal UnityEngine.AsyncOperation <loadOperation>__1`
    - `internal UnityEngine.AsyncOperation <unloadOperation>__2`
    - `internal SceneLoad $this`
    - `internal object $current`
    - `internal bool $disposing`
    - `internal int $PC`
- `MoveNext()` 完整阶段状态机（按 `$PC` 分支）：
  - `$PC = 0` (`IL_003D`): 设 `SceneAdditiveLoadConditional.loadInSequence = true`，`yield return runner.StartCoroutine(ScenePreloader.FinishPendingOperations())` (`$PC = 1`)
  - `$PC = 1 / 2` (`IL_0072..IL_00A9`): 循环 `while (!IsFetchAllowed) yield return null;`
  - 进入 Fetch (`IL_00AE..IL_00E9`):
    - `IL_00D3`: `<loadOperation>__1 = SceneManager.LoadSceneAsync(targetSceneName, LoadSceneMode.Additive)`
    - `IL_00E4`: `<loadOperation>__1.allowSceneActivation = false`
  - `$PC = 3` (`IL_00EE..IL_0119`): **非确定性抖动点 1** —— `while (<loadOperation>__1.progress < 0.9f) yield return null;`
  - Fetch 完成 (`IL_011E..IL_0165`): 触发 `FetchComplete` 事件
  - `$PC = 4` (`IL_0176..IL_019C`): 循环 `while (!IsActivationAllowed) yield return null;`
  - 进入激活 (`IL_01A1..IL_021B`):
    - 触发 `WillActivate` 事件
    - `IL_01FB`: `<loadOperation>__1.allowSceneActivation = true`
    - `IL_0207`: `yield return <loadOperation>__1;`（`$PC = 5`，**非确定性抖动点 2**）
  - `$PC = 5` 完成后 (`IL_0220..IL_0267`): 触发 `ActivationComplete` 事件（含卸载旧场景与判定 `IsUnloadAssetsRequired`）
  - 资源卸载 (`IL_0267..IL_02A9`):
    - 若 `IsUnloadAssetsRequired` 为真：
      - `IL_0284`: `<unloadOperation>__2 = Resources.UnloadUnusedAssets()`
      - `IL_0295`: `yield return <unloadOperation>__2;`（`$PC = 6`，**非确定性抖动点 3**）
  - `$PC = 6` 完成后 (`IL_02AE..IL_0346`):
    - 若 `IsGarbageCollectRequired` 为真：调用 `GCManager.Collect()`（即 `GC.Collect()`）
    - 触发 `Complete` 事件
    - `yield return null;`（`$PC = 7`）
  - `$PC = 7` 完成后 (`IL_034B..IL_03D4`):
    - 触发 `StartCalled` 事件
    - 若 `SceneAdditiveLoadConditional.ShouldLoadBoss` 为真：`yield return runner.StartCoroutine(SceneAdditiveLoadConditional.LoadAll())`（`$PC = 8`）
  - `$PC = 8` 完成后 (`IL_03D9..IL_04AD`):
    - 触发 `BossLoaded`、`GameManager.instance.LoadedBoss()`、`ScenePreloader.Cleanup()`、设 `IsFinished = true`、触发 `Finish` 事件。

### 1.3 `GameManager.IsUnloadAssetsRequired`（内存阈值非确定性源）

- 签名：`public bool GameManager.IsUnloadAssetsRequired(string sourceSceneName, string destinationSceneName)`
- 行为（`IL_0095..IL_0113`）：调用 `GCManager.GetMemoryUsage()`（`Profiler.GetTotalReservedMemoryLong() - Profiler.GetTotalUnusedReservedMemoryLong()`），与高阈值 `0x9C400000`（~2.62 GB）和跨区域低阈值 `0x83400000`（~2.20 GB）比较返回 `true/false`。

## 2. 全程序集 `LoadSceneAsync` / `UnloadUnusedAssets` 调用点清单

### 2.1 所有 `SceneManager.LoadSceneAsync` 调用点（共 9 个状态机/类）

| 调用类型与方法 | 真实签名 | 场景用途 |
| --- | --- | --- |
| `SceneLoad+<BeginRoutine>c__Iterator0::MoveNext` (`IL_00D3`) | `LoadSceneAsync(string, LoadSceneMode)` (Additive) | 主 gameplay 切图 |
| `SceneAdditiveLoadConditional+<LoadRoutine>c__Iterator1::MoveNext` (`IL_0058`) | `LoadSceneAsync(string, LoadSceneMode)` (Additive) | Boss 房附加场景加载 |
| `ScenePreloader+<LoadRoutine>c__Iterator0::MoveNext` (`IL_004D`) | `LoadSceneAsync(string, LoadSceneMode)` (Additive) | 场景预加载（`allowSceneActivation = false`） |
| `GameManager+<LoadSceneAdditive>c__Iterator5::MoveNext` (`IL_00B5`) | `LoadSceneAsync(string, LoadSceneMode)` (Additive) | 旧式叠加切图（`allowSceneActivation = true`） |
| `GameManager+<RunContinueGame>c__Iterator10::MoveNext` (`IL_00F9`) | `LoadSceneAsync(string, LoadSceneMode)` (Additive) | 读档时加载 `Knight_Pickup` |
| `GameManager+<ReturnToMainMenu>c__Iterator11::MoveNext` (`IL_02BF`) | `LoadSceneAsync(string, LoadSceneMode)` | 退回主菜单 |
| `QuitToMenu+<Start>c__Iterator0::MoveNext` (`IL_017F`) | `LoadSceneAsync(string, LoadSceneMode)` (Single) | 退回 `Menu_Title`（丢弃返回值） |
| `StartManager+<Start>c__Iterator0::MoveNext` (`IL_0061`) | `LoadSceneAsync(string)` | 启动画面异步加载 `Menu_Title` |
| `OpeningSequence+<StartAsync>c__Iterator0::MoveNext` (`IL_00C7`, `IL_00EE`) & `<StartSync>c__Iterator1::MoveNext` (`IL_014A`, `IL_01A0`) | `LoadSceneAsync(string, LoadSceneMode)` | 开场过场序列加载 |
| `HutongGames.PlayMaker.Actions.LoadLevel::OnEnter` (`IL_007C`, `IL_00E9`) | `LoadSceneAsync(string, LoadSceneMode)` | PlayMaker FSM 异步切图 |

### 2.2 所有 `Resources.UnloadUnusedAssets()` 调用点（共 4 处）

1. `SceneLoad+<BeginRoutine>c__Iterator0::MoveNext` (`IL_0284`)：`yield return unloadOperation;`
2. `GameManager+<LoadSceneAdditive>c__Iterator5::MoveNext` (`IL_013B`)：`yield return Resources.UnloadUnusedAssets();`
3. `Language.Language::LoadAvailableLanguages` (`IL_00DB`)：调用后丢弃返回值
4. `InControl.TouchControl::OnDisable` (`IL_0006`)：调用后丢弃返回值

## 3. Unity 2017.4.10f1 与游戏状态关键 API 签名

- **`UnityEngine.Time`**（`UnityEngine.CoreModule.dll`）：
  - `public static int captureFramerate { get; set; }`（整数型；**2017.4.10f1 不存在 `Time.captureDeltaTime`**）
  - `deltaTime`, `unscaledDeltaTime`, `fixedDeltaTime`, `timeScale`, `frameCount`, `realtimeSinceStartup`
- **`UnityEngine.Random` 与 `UnityEngine.Random+State`**：
  - `public static void InitState(int seed)`
  - `public static Random.State state { get; set; }`
  - `Random+State` 为 `SequentialLayout` 结构体，含 4 个私有 `int` 字段：`s0`, `s1`, `s2`, `s3`
- **`System.Random`**（`mscorlib.dll v2.0.0.0`）：
  - `public Random()`：`IL_0001: call System.Environment::get_TickCount()` -> `IL_0006: call System.Random::.ctor(int Seed)`
  - `public Random(int Seed)`
- **`HeroController`**（`Assembly-CSharp.dll`）：
  - 单例：`HeroController.instance`
  - 坐标：`transform.position`（`Vector3`）
  - 速度：`public Vector2 current_velocity` 与 `private Rigidbody2D rb2d`（`rb2d.velocity`）
- **`HealthManager`**（`Assembly-CSharp.dll`）：
  - `public int hp`、`public bool isDead`、`transform.position`
  - 生命周期钩子：`protected void OnEnable()`、`protected void Start()`、`protected void Update()`
