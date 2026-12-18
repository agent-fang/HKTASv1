# HKTASv1 阶段 0 环境探测档案（v1.4.3.2）

探测日期：2026-12-17  
目标分支：`v1.4.3.2`

## 1. 游戏目录与运行环境

- **游戏根目录**：`~/.local/share/Steam/steamapps/common/Hollow Knight`
  - Steam 软链路径：`~/.steam/steam/steamapps/common/Hollow Knight`
- **游戏可执行文件**：`hollow_knight.x86_64`（32,380,600 bytes，Linux x86_64 原生）
- **Unity 配置与存档目录**：`~/.config/unity3d/Team Cherry/Hollow Knight`
  - 包含 `Player.log`、`prefs` 与槽位存档文件（如 `user1.dat`）
- **游戏内配置文件**：`hollow_knight_Data/Config.ini`（`Language=ZH`，`FrameRateCap=400`）、`boot.config`（`wait-for-native-debugger=0`）
- **libTAS 参考运行环境**：
  - 核心 Mod 与 `sentinel.ts` 兼容上游原版 `libTAS`；自动化压测脚本需支持 `--ipc` 参数的 `libTAS` 构建（可通过 `LIBTAS_BIN` 覆盖）
  - Per-game 配置：`~/.config/libTAS/hollow_knight.x86_64.ini`
    - 实测启用项：`gameargs=-force-gfx-direct`、`opengl_soft=true`、`framerate_num=100`、`framerate_den=1`、`prevent_savefiles=true`、`virtual_steam=true`、`audio_mute=true`、`sleep_handling=1`、`main_gettimes_threshold=-1`
    - 需补齐/核查项：`[env_overrides]` 为空（缺少 `LP_NUM_THREADS=1`）、`cpu_cores=0`（`Player.log` 记录 `Setting up 8 worker threads for Enlighten`）
  - 基准 `.ltm` 录像：通过 `--movie` / `--base-movie` 或环境变量 `HKTAS_BASE_MOVIE` 指定

## 2. 游戏版本与 Managed 目录实测

- **Steam 清单**（`appmanifest_367520.acf`）：
  - `appid`: `367520`
  - `BetaKey`: `1.4.3.2`
  - `buildid`: `4296065`
  - `InstalledDepots`: `367523`（Linux x86_64）
- **游戏内版本号常量**（`Assembly-CSharp.dll` 元数据实测）：
  - `Constants.GAME_VERSION = "1.4.3.2"`
- **引擎与 Mono 运行时**（`Player.log` 与文件结构实测）：
  - Unity 版本：`2017.4.10f1 (f2cce2a5991f)`
  - 渲染器：`llvmpipe (LLVM 23.1.3, 256 bits)`，Mesa `26.2.5-arch1.1`
  - Mono 运行时：`hollow_knight_Data/Mono/x86_64/libmono.so`（传统 Mono 2.0 / `.NET 3.5`）
- **`hollow_knight_Data/Managed/` 核心程序集（共 62 个 DLL）**：

| 文件名 | Assembly Version | CLR 元数据版本 | 大小 (bytes) | SHA256 前 16 位 |
| --- | --- | --- | ---: | --- |
| `Assembly-CSharp.dll` | `0.0.0.0` | `v2.0.50727` | 3,405,312 | `7FF1B01546B52DC1` |
| `Assembly-CSharp-firstpass.dll` | `0.0.0.0` | `v2.0.50727` | 353,792 | `3FF5386721A9B623` |
| `mscorlib.dll` | `2.0.0.0` | `v2.0.50727` | 2,497,024 | `D7D365D8F36C3F43` |
| `System.dll` | `2.0.0.0` | `v2.0.50727` | 1,069,568 | `AB6EFF596C03993E` |
| `System.Core.dll` | `3.5.0.0` | `v2.0.50727` | 265,728 | `7052AA2AD867700C` |
| `System.Xml.dll` | `2.0.0.0` | `v2.0.50727` | 1,232,384 | `23EEE1890ED661A0` |
| `PlayMaker.dll` | `1.6.0.0` | `v2.0.50727` | 211,456 | `4AAF33E680057A38` |
| `UnityEngine.dll` | `0.0.0.0` | `v2.0.50727` | 53,248 | `A6924385E4767B5A` |
| `UnityEngine.CoreModule.dll` | `0.0.0.0` | `v2.0.50727` | 680,960 | `E8498216ABF41550` |
| `UnityEngine.Physics2DModule.dll` | `0.0.0.0` | `v2.0.50727` | 72,192 | `96353C6A115E3C74` |
| `UnityEngine.UI.dll` | `1.0.0.0` | `v2.0.50727` | 250,880 | `089A909E99E3408C` |

（其余 51 个 Unity 模块及 `Mono.Security.dll`、`ConditionalExpression.dll` 均为 CLR `v2.0.50727`；仅 `zlib.net.dll` 为 `v1.1.4322`。）

## 3. Modding API 与 0Harmony.dll 状态

- **Hollow Knight Modding API**：**未安装**
  - `Assembly-CSharp.dll` 元数据扫描结果：`Modding.*` / `ModHooks` / `Harmony` 相关类型数为 `0`，确认为原版未打补丁程序集。
  - `hollow_knight_Data/Managed/Mods/` 目录不存在。
- **`0Harmony.dll`**：**未安装**
  - 游戏 `Managed/` 目录、系统路径与 `~/.nuget/packages` 均未发现 `0Harmony.dll` 或 `Lib.Harmony`。
- **说明**：
  - Hollow Knight `1.4.3.2` 经典 Modding API 自带 `MonoMod.RuntimeDetour.dll`，默认不包含 `0Harmony.dll`。
  - 沙盒离线环境下，`1.4.3.2` Linux Modding API 的确切单文件直链尚未通过实时网络响应逐字节校验；社区发布源为 `hk-modding/api`（历史分支/标签）、`hk-modding/modlinks`（`1.4.3.2` 历史清单）与 `HK-Speedrunning/HK-Resources`，`0Harmony.dll`（`net35` 目标）可从 `pardeike/Harmony` Release 或 NuGet `Lib.Harmony` `2.2.2` / `2.3.3` 包内 `lib/net35/0Harmony.dll` 获取。

## 4. .NET SDK 与 `net35` 离线编译验证

- **已安装 SDK**：`.NET SDK 10.0.114`（`/usr/bin/dotnet`，MSBuild `18.0.36`，RID `arch-x64`）
- **本地参考包状态**：`/usr/share/dotnet/packs` 仅含 `Microsoft.NETCore.App.*`，未预装 `Microsoft.NETFramework.ReferenceAssemblies.net35`
- **实测编译验证**：已通过最小探针项目验证，只要在 `.csproj` 中配置以下属性直接指向游戏 `Managed/` 目录，即可**零警告、零错误、纯离线**编译出面向 Mono 2.0 的 `net35` 类库：
  - `<TargetFramework>net35</TargetFramework>`
  - `<LangVersion>7.3</LangVersion>`
  - `<DisableImplicitFrameworkReferences>true</DisableImplicitFrameworkReferences>`
  - `<AutomaticallyUseReferenceAssemblyPackages>false</AutomaticallyUseReferenceAssemblyPackages>`
  - `<NoStdLib>true</NoStdLib>`
  - `<FrameworkPathOverride>$(HKManagedDir)</FrameworkPathOverride>`
  - 显式 `<Reference>` 指向游戏 `mscorlib.dll`、`System.dll`、`System.Core.dll` 及相关 Unity/游戏 DLL。
- **产物元数据实测**：探针产出 DLL 的 CLR 版本确认为 `v2.0.50727`，程序集引用表仅含 `mscorlib v2.0.0.0`。
- **`.NET 3.5` API 差异确认**：游戏 `mscorlib.dll v2.0.0.0` 的 `System.BitConverter` 不含 `SingleToInt32Bits`（仅有 `DoubleToInt64Bits`），浮点位读取应使用零分配 `[StructLayout(LayoutKind.Explicit)]` `FloatIntUnion` 实现。
