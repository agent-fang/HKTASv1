#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveHkDataDir, resolveRepoRoot } from "./paths.ts";

interface SerializedObject {
  pathId: bigint;
  offset: number;
  size: number;
  classId: number;
}

interface SerializedFile {
  raw: Buffer;
  objs: SerializedObject[];
  externals: string[];
}

function readUnityString(buf: Buffer, off: number): { value: string; next: number } {
  const len = buf.readInt32LE(off);
  const value = buf.subarray(off + 4, off + 4 + len).toString("utf8");
  const next = off + 4 + ((len + 3) & ~3);
  return { value, next };
}

function readCString(buf: Buffer, off: number): { value: string; next: number } {
  const end = buf.indexOf(0, off);
  const value = buf.subarray(off, end).toString("utf8");
  return { value, next: end + 1 };
}

function parseSerializedFile(filePath: string): SerializedFile {
  const raw = fs.readFileSync(filePath);
  const dataOffset = raw.readUInt32BE(12);
  let pos = 20;
  pos = readCString(raw, pos).next; // unity version
  pos += 5; // targetPlatform (int32) + enableTypeTree (bool)

  const typeCount = raw.readInt32LE(pos);
  pos += 4;
  const types: number[] = [];
  for (let i = 0; i < typeCount; i++) {
    const classId = raw.readInt32LE(pos);
    pos += 7; // classId(4) + isStripped(1) + scriptTypeIndex(2)
    if (classId === 114) pos += 16; // scriptId
    pos += 16; // oldTypeHash
    types.push(classId);
  }

  const objCount = raw.readInt32LE(pos);
  pos += 4;
  const objs: SerializedObject[] = [];
  for (let i = 0; i < objCount; i++) {
    pos = (pos + 3) & ~3;
    const pathId = raw.readBigInt64LE(pos);
    const byteStart = raw.readUInt32LE(pos + 8);
    const byteSize = raw.readUInt32LE(pos + 12);
    const typeId = raw.readInt32LE(pos + 16);
    pos += 20;
    objs.push({
      pathId,
      offset: dataOffset + byteStart,
      size: byteSize,
      classId: types[typeId] ?? -1,
    });
  }

  const scriptCount = raw.readInt32LE(pos);
  pos += 4;
  for (let i = 0; i < scriptCount; i++) {
    pos += 4; // localSerializedFileIndex
    pos = (pos + 3) & ~3;
    pos += 8; // localIdentifierInFile
  }

  const extCount = raw.readInt32LE(pos);
  pos += 4;
  const externals: string[] = [];
  for (let i = 0; i < extCount; i++) {
    pos = readCString(raw, pos).next; // tempEmpty
    pos += 20; // guid(16) + type(4)
    const p = readCString(raw, pos);
    externals.push(p.value);
    pos = p.next;
  }

  return { raw, objs, externals };
}

function extractSceneNames(ggmPath: string): string[] {
  const raw = fs.readFileSync(ggmPath);
  const text = raw.toString("latin1");
  const re = /Assets\/Scenes\/([A-Za-z0-9_/\- ]+)\.unity/g;
  const scenes: string[] = [];
  for (;;) {
    const m = re.exec(text);
    if (!m) break;
    const full = m[1];
    const slash = full.lastIndexOf("/");
    scenes.push(slash >= 0 ? full.slice(slash + 1) : full);
  }
  return scenes;
}

function findRespawnPointTag(ggm: SerializedFile): number {
  for (const o of ggm.objs) {
    if (o.classId !== 78) continue; // TagManager
    const cnt = ggm.raw.readInt32LE(o.offset);
    let p = o.offset + 4;
    for (let i = 0; i < cnt; i++) {
      const s = readUnityString(ggm.raw, p);
      if (s.value === "RespawnPoint") return 20000 + i;
      p = s.next;
    }
  }
  return 20005;
}

function findMonoScripts(ggmAssets: SerializedFile): Map<bigint, string> {
  const wanted = new Set(["TransitionPoint", "RestBench"]);
  const map = new Map<bigint, string>();
  for (const o of ggmAssets.objs) {
    if (o.classId !== 115) continue; // MonoScript
    const name = readUnityString(ggmAssets.raw, o.offset).value;
    if (wanted.has(name)) map.set(o.pathId, name);
  }
  return map;
}

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function main(): void {
  const args = process.argv.slice(2);
  const repoRoot = resolveRepoRoot(import.meta.url);
  const dataDir = resolveHkDataDir(parseFlag(args, "--data-dir"));
  const outPath = path.resolve(parseFlag(args, "--out") ?? path.join(repoRoot, "HKTASv1.teleports.ini"));

  const ggmPath = path.join(dataDir, "globalgamemanagers");
  const ggmAssetsPath = path.join(dataDir, "globalgamemanagers.assets");
  const scenes = extractSceneNames(ggmPath);
  const ggm = parseSerializedFile(ggmPath);
  const respawnTag = findRespawnPointTag(ggm);
  const scripts = findMonoScripts(parseSerializedFile(ggmAssetsPath));

  const lines: string[] = [
    "# HKTASv1 Teleport Rule KV Table (Hollow Knight 1.4.3.2)",
    "# Loaded ONCE at startup (no hot reload). Edit before launching the game.",
    "#",
    "# Key format:   <SceneName>_<n>",
    "# Inline queue syntax (no KV entry required): <SceneName>_{x,y}",
    "# Optional ':clean' suffix on any queue key (e.g. Tutorial_01_0:clean or Abyss_05_{131.96,17.41}:clean)",
    "# resets HeroController velocity/facing/carry-over states before transitioning.",
    "# Same-scene target repositions hero directly without reloading the scene.",
    "# Value format:",
    "#   gate:<entryGateName>[:left|right|top|bottom|door|unknown][:fade=0|1]",
    "#   respawn:<markerName>:<respawnType>[:right|left][:persist=0|1]",
    "#   pos:<x>,<y>[:right|left][:ground=0|1][:refGate=<gate>][:fade=0|1]",
    "#",
    "# Queue block inside .ltm annotations.txt (consumed sequentially on each 3f UDLR + 3f U + 3f UDLR):",
    "#   [HKTAS:TELEPORT]",
    "#   Abyss_05_0",
    "#   White_Palace_01_0",
    "#   White_Palace_01_{24.5,12.0}",
    "#   [/HKTAS:TELEPORT]",
    "",
  ];

  let sceneCount = 0;
  let totalEntries = 0;

  for (let idx = 0; idx < scenes.length; idx++) {
    const levelPath = path.join(dataDir, `level${idx}`);
    if (!fs.existsSync(levelPath)) continue;

    const sceneName = scenes[idx];
    const sf = parseSerializedFile(levelPath);
    const gaFileIds = new Set<number>();
    for (let i = 0; i < sf.externals.length; i++) {
      if (sf.externals[i].endsWith("globalgamemanagers.assets")) {
        gaFileIds.add(i + 1);
      }
    }

    const gameObjects = new Map<bigint, { name: string; tag: number }>();
    for (const o of sf.objs) {
      if (o.classId !== 1) continue; // GameObject
      const compCount = sf.raw.readInt32LE(o.offset);
      const p = o.offset + 4 + compCount * 12 + 4; // components + layer
      const nameRes = readUnityString(sf.raw, p);
      const tag = sf.raw.readUInt16LE(nameRes.next);
      gameObjects.set(o.pathId, { name: nameRes.value, tag });
    }

    const gateSet = new Set<string>();
    const benchGoIds = new Set<bigint>();
    for (const o of sf.objs) {
      if (o.classId !== 114 || o.size < 28) continue; // MonoBehaviour
      const goPid = sf.raw.readBigInt64LE(o.offset + 4);
      const scrFid = sf.raw.readInt32LE(o.offset + 16);
      const scrPid = sf.raw.readBigInt64LE(o.offset + 20);
      if (!gaFileIds.has(scrFid)) continue;
      const scriptName = scripts.get(scrPid);
      if (!scriptName) continue;
      const go = gameObjects.get(goPid);
      if (!go || !go.name) continue;
      if (scriptName === "TransitionPoint") {
        gateSet.add(go.name);
      } else if (scriptName === "RestBench") {
        benchGoIds.add(goPid);
      }
    }

    const respawnMap = new Map<string, number>();
    for (const [goPid, go] of gameObjects.entries()) {
      if (go.tag !== respawnTag || !go.name) continue;
      const rtype = benchGoIds.has(goPid) ? 1 : 0;
      const prev = respawnMap.get(go.name);
      if (prev === undefined || rtype > prev) {
        respawnMap.set(go.name, rtype);
      }
    }

    const gates = Array.from(gateSet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const respawns = Array.from(respawnMap.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    if (gates.length === 0 && respawns.length === 0) continue;

    sceneCount++;
    lines.push(`# [level${idx}] ${sceneName}`);
    let n = 0;
    for (const g of gates) {
      lines.push(`${sceneName}_${n}=gate:${g}`);
      n++;
      totalEntries++;
    }
    for (const [marker, rtype] of respawns) {
      lines.push(`${sceneName}_${n}=respawn:${marker}:${rtype}`);
      n++;
      totalEntries++;
    }
    lines.push("");
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, lines.join("\n"), "utf8");
  console.log(`Generated ${outPath}: scenes=${sceneCount}/${scenes.length}, entries=${totalEntries}`);
}

main();
