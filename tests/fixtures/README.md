# 测试夹具说明

本目录用于本地存放自动化稳定性压测所需的存档夹具（`.zip` 与 `.dat` 文件均已加入 `.gitignore`，不会提交至仓库）。

## 夹具边界说明

- `107_Savestates.zip`（用户自备，已忽略）：由 Hollow Knight DebugMod 导出的游戏内存档 JSON 快照集合（如 `0/savestate0.json`、`7/savestate4.json`），用于构造多进度节点与复杂房间存档。
- 概念区分：上述文件属于游戏存档 JSON 快照；`libTAS` 运行时进程即时存档（savestate）由 `libTAS` 在 `~/.local/share/libTAS/states/` 独立管理。

## DebugMod 快照转原版 `1.4.3.2` `.dat` 存档

[savestate-to-dat.ts](../../tools/sentinel/savestate-to-dat.ts) 将 DebugMod 导出的 JSON（含 `1.5.78.11833` 格式）裁剪 `1.5` 独占字段（`awardAllAchievements`）、规范化 `version=1.4.3.2`、按需重写 `respawnScene`/`respawnMarkerName`/`respawnType`，并按原版 AES-256-ECB + Base64 + `.NET BinaryFormatter` 封装为标准 `.dat` 存档。

示例（基于 `7/savestate4.json` `107 - Kingsoul` 生成进入白宫前的测试存档）：

```bash
# 1) 出生在宫殿广场（Abyss_05）国王傀儡尸体旁
node tools/sentinel/savestate-to-dat.ts \
  --zip tests/fixtures/107_Savestates.zip \
  --entry "7/savestate4.json" \
  --respawn-scene "Abyss_05" \
  --respawn-marker "Death Respawn Marker" \
  --respawn-type 0 \
  --out tests/fixtures/pre_white_palace_abyss05.dat

# 2) 出生在隐藏鹿角站椅子上（Abyss_22，可先换护符再前往宫殿广场）
node tools/sentinel/savestate-to-dat.ts \
  --zip tests/fixtures/107_Savestates.zip \
  --entry "7/savestate4.json" \
  --respawn-scene "Abyss_22" \
  --respawn-marker "RestBench" \
  --respawn-type 1 \
  --out tests/fixtures/pre_white_palace_bench_abyss22.dat
```
