# HKTASv1

面向 Linux x86_64 原生《空洞骑士》（Hollow Knight **`1.4.3.2`**）与 `libTAS` 的确定性 Mod、帧状态哨兵与跨路径稳定性审计工具集。

## 概述

HKTASv1 锁定《空洞骑士》在 `libTAS` 下的核心逻辑状态机，使同一份 `.ltm` 录像在多次冷重启和即时存档回溯中保持逐帧位级一致，并支持帧级 Desync 定位、方向键确定性传送、游戏内二进制 RNG 步进，以及多房间跨路径蝴蝶效应自动体检。

实现采用离线 `Mono.Cecil` 静态 IL 织入与零外部依赖的 `net35` 运行时（`HKTASv1.dll`），直接作用于原版游戏程序集并自动生成 `.orig` 备份，全程不引入 BepInEx、Doorstop 或运行时 Harmony，避免与 `libTAS` 的 `LD_PRELOAD` 注入冲突。

---

## 全局结构

```mermaid
flowchart LR
    subgraph Offline["离线构建与织入 (.NET 8+)"]
        P["tools/HKTAS.Patcher"] -->|"备份 .orig 并静态织入 472 处钩子"| G["Managed/*.dll + HKTASv1.dll"]
        KV["tools/sentinel/gen-teleport-kv.ts"] -->|"解析 level* 资源"| T["HKTASv1.teleports.ini"]
    end

    subgraph Runtime["游戏运行时 (Mono 2.0 / net35 + libTAS)"]
        G --> B["Bootstrap & RunnerBehaviour"]
        B --> SB["SceneBarrier (定帧栅栏 K)"]
        B --> RNG["DeterministicRng (Xoshiro256**)"]
        B --> TFT["TftAligner (T-FT = 163/8192 s)"]
        B --> TP["TeleportController (顺序/索引传送 & RNG 步进)"]
        B --> FS["FrameSentinel & EntityProbe"]
    end

    subgraph Harness["外部哨兵与自动化体检 (Node.js 22.6+)"]
        FS -->|"[HKTAS:*] stderr 流"| S["tools/sentinel/sentinel.ts"]
        S -->|"record / verify / diff --manifest"| M["docs/patch-manifest-1.4.3.2.json"]
        B <-->|"bwrap 隔离 + libTAS IPC"| RA["autotest.ts / room-audit.ts / savestate-test.ts"]
    end
```

### 核心能力

1. **异步切图定帧栅栏**：拦截 `SceneManager.LoadSceneAsync`，固定在精确第 `K` 帧（默认 `K = 15`）的 `LateUpdate()` 末尾放行并重播种，超帧立即报警暂停；跳过非确定性的 `Resources.UnloadUnusedAssets()` 与墙钟 GC 阈值判断。
2. **房间独立 Xoshiro256\*\* RNG 与视觉隔离**：覆盖 472 处静态织入点，房间种子按 `BaseSeed ^ Fnv1a64(sceneName)` 独立派生；将 176 处后处理噪点、音效与装饰粒子及 `ObjectBounce` 物理层 `18/21/26` 隔离至 `RngVisual` 流；支持 $O(\log N)$ GF(2) 矩阵跳转的 24-bit 二进制 `RNG_MUTATE`。
3. **可变帧率保留与 `T - FT` 栅栏内预对齐**：默认 `CaptureFramerate=0` 保留 100fps、`10000/10001` 及 `{f_n}` 调帧；在栅栏 `K - 1` 帧完成预对齐，使进房首帧恒定处于 `scale=1.0`、`dt=10.0 ms`、`fs=0`、`T - FT = 163/8192 s`（`19.8974609375 ms`，`0x3CA30000`）。
4. **帧状态 Hash 哨兵**：每逻辑帧以零分配格式化输出场景、主角位姿与速度浮点位、托管/原生 RNG 与排序活跃敌人 64-bit FNV-1a 哈希；支持进程内 Boehm-GC 原子数组 Verify 与离线 `sentinel.ts diff --manifest` 调用点溯源。
5. **方向键传送指令与 `:clean` 基线**：支持 `.ltm` 内联传送队列、合法入口键（`房间名_n`）、坐标键（`房间名_{x,y}`）、顺序/16-bit 索引双触发协议与 `:clean` 跨房清零归位。
6. **隔离多进程体检工具链**：基于 `bwrap` 私有 `/tmp` 与 PID 命名空间隔离和 `libTAS` IPC Savestate 复用池，自动化执行冷重启回归、即时存档压测、单房/多房套件与循环轮换交叉审计。

---

## 5 分钟快速开始

### 前置依赖

- **核心链路（构建、部署、手动录制/核验）**：Linux x86_64 Hollow Knight `1.4.3.2`、原版 `libTAS`、`.NET SDK >= 8.0`、`Node.js >= 22.6.0`（原生运行 `.ts`，无需 `npm install`）。
- **可选自动化体检链路**：支持 `--ipc` 的 `libTAS`、`bubblewrap`（`bwrap`）、`cage`、用户自备的 `.ltm` 基准录像与 `.dat` 存档夹具。

### 构建、部署与还原

```bash
# 1. 编译 HKTASv1.dll 与 HKTAS.Patcher，备份 .orig 并静态织入游戏程序集
make deploy

# 2. 查看当前补丁状态与 SHA256
make status

# 3. 随时无损还原原版 DLL（也可用 Steam「验证游戏文件完整性」兜底）
make restore
```

### 录制基准与冷重启核验

```bash
# 第 1 轮：录制帧状态哨兵基准流
scripts/launch-libtas.sh --record tmp/run1.hktas

# 第 2 轮：冷重启并在进程内 + 外部双路 Verify
scripts/launch-libtas.sh --verify tmp/run1.hktas --out tmp/run2.hktas

# 离线比对两次运行并定位差异调用点
node tools/sentinel/sentinel.ts diff tmp/run1.hktas tmp/run2.hktas \
  --manifest docs/patch-manifest-1.4.3.2.json
```

> 完整的 `libTAS` 必选配置项、环境变量覆写与游戏内指令语法见 [docs/user-guide.md](docs/user-guide.md)。

---

## 仓库目录与文档索引

```text
src/HKTASv1/              net35 零外部依赖游戏内运行时（栅栏、RNG、T-FT、哨兵、传送、实体探针）
tools/HKTAS.Patcher/      net8.0 离线 Mono.Cecil 静态 IL 织入、审计与还原工具
tools/sentinel/           Node.js 22.6+ 哨兵比对、传送表生成、存档转换与隔离多进程体检脚本
scripts/                  构建部署、原版还原、libTAS 启动封装与通用路径发现脚本
docs/                     全局架构、使用手册、工具与协议规范、实测验证与 472 处织入清单
tests/fixtures/           测试夹具说明与 DebugMod 快照转原版 .dat 存档示例（不含版权资产）
```

按职责划分的唯一权威文档地图（每项事实仅由一份文档主责维护）：

| 文档 | 面向读者 | 核心内容 |
| --- | --- | --- |
| [docs/architecture.md](docs/architecture.md) | 维护者、贡献者、Agent | 全局四层架构、静态 IL 织入表（472 处）、单帧执行时序、六大确定性子系统不变量与 `1.4.3.2` 引擎元数据 |
| [docs/user-guide.md](docs/user-guide.md) | TAS 作者与终端用户 | 依赖边界、`libTAS` 必选配置、`HKTASv1.ini` 与环境变量全表、方向键传送/RNG 指令语法、`:clean` 视觉边界与排障 |
| [docs/tooling-and-protocol.md](docs/tooling-and-protocol.md) | 高级用户、前端接入方 | `Makefile` 与全部 CLI 工具用法、安全模式与 Savestate 复用工作池架构、`[HKTAS:*]` 外部前端与 IPC 通信协议 |
| [docs/verification-and-limits.md](docs/verification-and-limits.md) | 评估者与研究者 | 冷重启/VFR/Savestate/12 房套件/80 对循环轮换实测结果、性能优化基准，以及已知物理与版本边界 |
| [docs/patch-manifest-1.4.3.2.json](docs/patch-manifest-1.4.3.2.json) | 机器消费（`sentinel.ts` / `room-audit.ts`） | 472 处静态织入点完整清单（`SiteId` → 程序集/类型/方法/IL 偏移/钩子名） |
| [tests/fixtures/README.md](tests/fixtures/README.md) | 自动化测试者 | 夹具目录边界与 DebugMod JSON 快照转原版 `1.4.3.2` `.dat` 存档命令 |
| [HKTASv1.ini.example](HKTASv1.ini.example) | 终端用户 | 带注释的运行时默认配置模板 |

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
