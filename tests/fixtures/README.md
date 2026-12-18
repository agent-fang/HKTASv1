# 测试夹具说明

- `107_Savestates.zip`（2.0 MB，已 gitignore）：由 Hollow Knight DebugMod 导出的特殊游戏内存档快照集合（`0/savestate0.json` 等，覆盖 107% 路线不同进度节点与场景状态），用于后续复杂房间与多存档回归测试。
- 区分说明：该压缩包内容为 DebugMod 导出的游戏内存档 JSON，属于游戏存档夹具；`libTAS` 运行时进程快照（savestate）由 `libTAS` 在 `~/.local/share/libTAS/states/` 独立管理。

## 从 DebugMod 快照转换原生 1.4.3.2 `.dat` 存档

`tools/sentinel/savestate-to-dat.ts` 可将 `107_Savestates.zip` 中的 DebugMod JSON（`1.5.78.11833`）裁剪 `1.5` 独占字段（`awardAllAchievements`）、规范化 `version=1.4.3.2`、按需重写 `respawnScene`/`respawnMarkerName`/`respawnType` 并按原版 AES-256-ECB + Base64 + .NET BinaryFormatter 封装为标准 `.dat` 存档（生成产物 `tests/fixtures/*.dat` 已 gitignore）。

示例（基于 `7/savestate4.json` `107 - Kingsoul` 生成进入白宫前的存档）：

```bash
# 1) 直接出生在宫殿广场（Abyss_05）国王傀儡尸体旁
node tools/sentinel/savestate-to-dat.ts \
  --zip tests/fixtures/107_Savestates.zip \
  --entry "7/savestate4.json" \
  --respawn-scene "Abyss_05" \
  --respawn-marker "Death Respawn Marker" \
  --respawn-type 0 \
  --out tests/fixtures/pre_white_palace_abyss05.dat

# 2) 出生在隐藏鹿角站椅子上（Abyss_22，可先换护符再出门即到宫殿广场）
node tools/sentinel/savestate-to-dat.ts \
  --zip tests/fixtures/107_Savestates.zip \
  --entry "7/savestate4.json" \
  --respawn-scene "Abyss_22" \
  --respawn-marker "RestBench" \
  --respawn-type 1 \
  --out tests/fixtures/pre_white_palace_bench_abyss22.dat
```
