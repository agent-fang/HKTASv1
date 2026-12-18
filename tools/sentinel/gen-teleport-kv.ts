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

interface SerializedMeta {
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

function readExact(fd: number, buf: Buffer, length: number, position: number): number {
  let done = 0;
  while (done < length) {
    const n = fs.readSync(fd, buf, done, length - done, position + done);
    if (n <= 0) break;
    done += n;
  }
  return done;
}

// Reads ONLY the [0, dataOffset) header + object table (~4.4% of file size) and filters to wanted classIds.
function parseSerializedMeta(fd: number, wantedClassIds: Set<number>): SerializedMeta {
  const hdr = Buffer.allocUnsafe(20);
  readExact(fd, hdr, 20, 0);
  const dataOffset = hdr.readUInt32BE(12);
  const meta = Buffer.allocUnsafe(dataOffset);
  readExact(fd, meta, dataOffset, 0);

  let pos = 20;
  pos = readCString(meta, pos).next; // unity version
  pos += 5; // targetPlatform (int32) + enableTypeTree (bool)

  const typeCount = meta.readInt32LE(pos);
  pos += 4;
  const types: number[] = new Array(typeCount);
  for (let i = 0; i < typeCount; i++) {
    const classId = meta.readInt32LE(pos);
    pos += 7; // classId(4) + isStripped(1) + scriptTypeIndex(2)
    if (classId === 114) pos += 16; // scriptId
    pos += 16; // oldTypeHash
    types[i] = classId;
  }

  const objCount = meta.readInt32LE(pos);
  pos += 4;
  const objs: SerializedObject[] = [];
  for (let i = 0; i < objCount; i++) {
    pos = (pos + 3) & ~3;
    const typeId = meta.readInt32LE(pos + 16);
    const classId = types[typeId] ?? -1;
    if (wantedClassIds.has(classId)) {
      const pathId = meta.readBigInt64LE(pos);
      const byteStart = meta.readUInt32LE(pos + 8);
      const byteSize = meta.readUInt32LE(pos + 12);
      objs.push({
        pathId,
        offset: dataOffset + byteStart,
        size: byteSize,
        classId,
      });
    }
    pos += 20;
  }

  const scriptCount = meta.readInt32LE(pos);
  pos += 4;
  for (let i = 0; i < scriptCount; i++) {
    pos += 4; // localSerializedFileIndex
    pos = (pos + 3) & ~3;
    pos += 8; // localIdentifierInFile
  }

  const extCount = meta.readInt32LE(pos);
  pos += 4;
  const externals: string[] = new Array(extCount);
  for (let i = 0; i < extCount; i++) {
    pos = readCString(meta, pos).next; // tempEmpty
    pos += 20; // guid(16) + type(4)
    const p = readCString(meta, pos);
    externals[i] = p.value;
    pos = p.next;
  }

  return { objs, externals };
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

function findRespawnPointTag(ggmPath: string): number {
  const fd = fs.openSync(ggmPath, "r");
  try {
    const meta = parseSerializedMeta(fd, new Set([78]));
    for (const o of meta.objs) {
      const buf = Buffer.allocUnsafe(o.size);
      readExact(fd, buf, o.size, o.offset);
      const cnt = buf.readInt32LE(0);
      let p = 4;
      for (let i = 0; i < cnt; i++) {
        const s = readUnityString(buf, p);
        if (s.value === "RespawnPoint") return 20000 + i;
        p = s.next;
      }
    }
    return 20005;
  } finally {
    fs.closeSync(fd);
  }
}

function findMonoScripts(ggmAssetsPath: string): Map<bigint, string> {
  const wanted = new Set(["TransitionPoint", "RestBench"]);
  const map = new Map<bigint, string>();
  const fd = fs.openSync(ggmAssetsPath, "r");
  try {
    const meta = parseSerializedMeta(fd, new Set([115]));
    const scratch = Buffer.allocUnsafe(256);
    for (const o of meta.objs) {
      const toRead = Math.min(o.size, scratch.length);
      readExact(fd, scratch, toRead, o.offset);
      const nameLen = scratch.readInt32LE(0);
      if (nameLen <= 0 || 4 + nameLen > toRead) continue;
      const name = scratch.subarray(4, 4 + nameLen).toString("utf8");
      if (wanted.has(name)) map.set(o.pathId, name);
    }
    return map;
  } finally {
    fs.closeSync(fd);
  }
}

interface ReadSpan {
  start: number;
  end: number;
  objs: SerializedObject[];
}

function coalesceSpans(objs: SerializedObject[], maxGap: number): ReadSpan[] {
  if (objs.length === 0) return [];
  objs.sort((a, b) => a.offset - b.offset);
  const spans: ReadSpan[] = [];
  let curStart = objs[0].offset;
  let curEnd = objs[0].offset + (objs[0].classId === 114 ? 28 : objs[0].size);
  let curObjs: SerializedObject[] = [objs[0]];

  for (let i = 1; i < objs.length; i++) {
    const o = objs[i];
    const oStart = o.offset;
    const oEnd = oStart + (o.classId === 114 ? 28 : o.size);
    if (oStart <= curEnd + maxGap) {
      if (oEnd > curEnd) curEnd = oEnd;
      curObjs.push(o);
    } else {
      spans.push({ start: curStart, end: curEnd, objs: curObjs });
      curStart = oStart;
      curEnd = oEnd;
      curObjs = [o];
    }
  }
  spans.push({ start: curStart, end: curEnd, objs: curObjs });
  return spans;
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
  const respawnTag = findRespawnPointTag(ggmPath);
  const scripts = findMonoScripts(ggmAssetsPath);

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

  const levelWanted = new Set([1, 114]);
  let spanScratch = Buffer.allocUnsafe(256 * 1024);

  let sceneCount = 0;
  let totalEntries = 0;

  for (let idx = 0; idx < scenes.length; idx++) {
    const levelPath = path.join(dataDir, `level${idx}`);
    if (!fs.existsSync(levelPath)) continue;

    const sceneName = scenes[idx];
    const fd = fs.openSync(levelPath, "r");
    try {
      const sf = parseSerializedMeta(fd, levelWanted);
      const gaFileIds = new Set<number>();
      for (let i = 0; i < sf.externals.length; i++) {
        if (sf.externals[i].endsWith("globalgamemanagers.assets")) {
          gaFileIds.add(i + 1);
        }
      }

      const toRead: SerializedObject[] = [];
      for (const o of sf.objs) {
        if (o.classId === 1 || (o.classId === 114 && o.size >= 28 && gaFileIds.size > 0)) {
          toRead.push(o);
        }
      }

      const gameObjects = new Map<bigint, { name: string; tag: number }>();
      const matchedMbs: Array<{ goPid: bigint; scriptName: string }> = [];

      // Coalesce nearby GameObject/MonoBehaviour offsets (gap <= 32 KiB) so we skip large mesh/texture blobs
      // while issuing only a handful of pread() syscalls per level file.
      const spans = coalesceSpans(toRead, 32 * 1024);
      for (const sp of spans) {
        const len = sp.end - sp.start;
        if (len > spanScratch.length) {
          spanScratch = Buffer.allocUnsafe(len + 65536);
        }
        readExact(fd, spanScratch, len, sp.start);
        for (const o of sp.objs) {
          const rel = o.offset - sp.start;
          if (o.classId === 1) {
            const compCount = spanScratch.readInt32LE(rel);
            const p = rel + 4 + compCount * 12 + 4; // components + layer
            const nameRes = readUnityString(spanScratch, p);
            const tag = spanScratch.readUInt16LE(nameRes.next);
            gameObjects.set(o.pathId, { name: nameRes.value, tag });
          } else {
            const scrFid = spanScratch.readInt32LE(rel + 16);
            if (!gaFileIds.has(scrFid)) continue;
            const scrPid = spanScratch.readBigInt64LE(rel + 20);
            const scriptName = scripts.get(scrPid);
            if (!scriptName) continue;
            const goPid = spanScratch.readBigInt64LE(rel + 4);
            matchedMbs.push({ goPid, scriptName });
          }
        }
      }

      const gateSet = new Set<string>();
      const benchGoIds = new Set<bigint>();
      for (const mb of matchedMbs) {
        const go = gameObjects.get(mb.goPid);
        if (!go || !go.name) continue;
        if (mb.scriptName === "TransitionPoint") {
          gateSet.add(go.name);
        } else if (mb.scriptName === "RestBench") {
          benchGoIds.add(mb.goPid);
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
    } finally {
      fs.closeSync(fd);
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, lines.join("\n"), "utf8");
  console.log(`Generated ${outPath}: scenes=${sceneCount}/${scenes.length}, entries=${totalEntries}`);
}

main();
