#!/usr/bin/env node
import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import {
  ensureLua54CompatDir,
  resolveHkExe,
  resolveLibtasBin,
  resolveMoviePath,
  resolveRepoRoot,
  resolveXdgConfigHome,
  resolveXdgDataHome,
} from "./paths.ts";

interface ProbeFrame {
  frame: number;
  tftMs: string;
  uTftMs: string;
  units: Map<string, string>;
}

interface ParsedFrameFields {
  fs: string;
  rs: string;
  nrs: string;
  eh: string;
}

interface ParsedLogIndex {
  probesByRun: Array<{ runId: number; scene: string; probes: Map<number, ProbeFrame> }>;
  framesByAbs: Map<number, ParsedFrameFields>;
  seedLinesByScene: Map<string, Array<{ frame: number; line: string }>>;
  tftLinesByScene: Map<string, Array<{ frame: number; line: string }>>;
  rngLinesByFrame: Map<number, string[]>;
}

interface ProbeRunSegment {
  label: string;
  routeName: string;
  hopIndex: number;
  isReentry: boolean;
  runId: number;
  scene: string;
  seedLine: string;
  tftLine: string;
  probes: Map<number, ProbeFrame>;
  framesByAbs: Map<number, ParsedFrameFields>;
  rngLinesByFrame: Map<number, string[]>;
}

interface UnitDiffSummary {
  key: string;
  category: "BIT_EXACT" | "SUBPIXEL_BOX2D" | "AMPLIFIED_COSMETIC" | "AMPLIFIED_GAMEPLAY";
  moved: boolean;
  maxDisp: number;
  firstDiffRel: number;
  maxErr: number;
  startPos: string;
  endPos: string;
}

type Verdict = "PASS_BIT_EXACT" | "PASS_SUBPIXEL_ONLY" | "WARN_BUTTERFLY_DETECTED" | "ERROR";

interface PairComparison {
  labelA: string;
  labelB: string;
  framesCompared: number;
  verdict: Verdict;
  metrics: {
    fsMatches: number;
    rsMatches: number;
    nrsMatches: number;
    ehMatches: number;
    bitExactFrames: number;
    firstRngDiffRel: number;
  };
  unitCounts: {
    total: number;
    moving: number;
    BIT_EXACT: number;
    SUBPIXEL_BOX2D: number;
    AMPLIFIED_COSMETIC: number;
    AMPLIFIED_GAMEPLAY: number;
  };
  rngContagionDetail: string | null;
  movingUnits: UnitDiffSummary[];
  gameplayDiffUnits: UnitDiffSummary[];
}

interface RoomAuditResult {
  target: string;
  effectiveTarget: string;
  targetScene: string;
  detour: string;
  seedLineA: string;
  seedLineB: string;
  tftLineA: string;
  tftLineB: string;
  framesCompared: number;
  verdict: Verdict;
  errorMessage?: string;
  metrics: PairComparison["metrics"];
  unitCounts: PairComparison["unitCounts"];
  rngContagionDetail: string | null;
  movingUnits: UnitDiffSummary[];
  gameplayDiffUnits: UnitDiffSummary[];
  elapsedMs: number;
}

interface CycleSceneReport {
  scene: string;
  targetKey: string;
  occurrences: Array<{
    label: string;
    routeName: string;
    hopIndex: number;
    isReentry: boolean;
    framesCaptured: number;
    startFrame: number;
    seedLine: string;
    tftLine: string;
  }>;
  pairCount: number;
  passBitExact: number;
  passSubpixelOnly: number;
  warnButterfly: number;
  overallVerdict: Verdict;
  pairs: PairComparison[];
}

interface BaseMovieTemplate {
  inputs: string[];
  configIni: string;
  editorIni: string;
}

interface IpcMsg {
  id?: number;
  ok?: boolean;
  error?: string;
  result?: Record<string, unknown>;
  [k: string]: unknown;
}

const SUITES: Record<string, string[]> = {
  default: [
    "Tutorial_01_0",
    "Crossroads_07_1",
    "Fungus1_01_1",
    "Ruins1_03_0",
    "White_Palace_03_hub_3",
    "Deepnest_01_2",
  ],
  extended: [
    "Tutorial_01_0",
    "Crossroads_07_1",
    "Fungus1_01_1",
    "Ruins1_03_0",
    "White_Palace_03_hub_3",
    "Deepnest_01_2",
    "Fungus2_01_0",
    "Fungus3_01_0",
    "Mines_01_1",
    "Waterways_01_1",
    "Deepnest_East_02_2",
    "Town_7",
  ],
};

const DEFAULT_CYCLE_ROOMS = [
  "Tutorial_01_0",
  "Fungus1_01_1",
  "Ruins1_03_0",
  "White_Palace_03_hub_3",
];

const KEY_LEFT = 0xff51;
const KEY_UP = 0xff52;
const KEY_RIGHT = 0xff53;
const KEY_DOWN = 0xff54;

const UDLR = "|Kff51:ff52:ff53:ff54|";
const UP = "|Kff52|";
const DOWN = "|Kff54|";
const LEFT = "|Kff51|";
const RIGHT = "|Kff53|";
const TP_CMD = [UDLR, UDLR, UDLR, UP, UP, UP, UDLR, UDLR, UDLR];
const RNG5 = [UDLR, UDLR, UDLR, DOWN, DOWN, DOWN, RIGHT, LEFT, RIGHT, UDLR, UDLR, UDLR];
const RNG11 = [UDLR, UDLR, UDLR, DOWN, DOWN, DOWN, RIGHT, RIGHT, LEFT, RIGHT, UDLR, UDLR, UDLR];
const RNG22 = [UDLR, UDLR, UDLR, DOWN, DOWN, DOWN, LEFT, RIGHT, RIGHT, LEFT, RIGHT, UDLR, UDLR, UDLR];

const BIT_UP = 1;
const BIT_DOWN = 2;
const BIT_LEFT = 4;
const BIT_RIGHT = 8;
const BIT_UDLR = BIT_UP | BIT_DOWN | BIT_LEFT | BIT_RIGHT;

type FrameKeySeq = number[];

function encodeBitsMask(val: number): FrameKeySeq {
  if (val === 0) return [BIT_LEFT];
  const out: FrameKeySeq = [];
  let v = val >>> 0;
  while (v > 0) {
    out.push((v & 1) !== 0 ? BIT_RIGHT : BIT_LEFT);
    v >>>= 1;
  }
  return out;
}

function makeTpIdxKeys(idx: number): FrameKeySeq {
  return [BIT_UDLR, BIT_UDLR, BIT_UDLR, BIT_UP, BIT_UP, BIT_UP, ...encodeBitsMask(idx), BIT_UDLR, BIT_UDLR, BIT_UDLR];
}

function makeRngKeys(steps: number): FrameKeySeq {
  return [BIT_UDLR, BIT_UDLR, BIT_UDLR, BIT_DOWN, BIT_DOWN, BIT_DOWN, ...encodeBitsMask(steps), BIT_UDLR, BIT_UDLR, BIT_UDLR];
}

const RNG5_KEYS = makeRngKeys(5);
const RNG22_KEYS = makeRngKeys(22);

// Reusable 4-byte DataView eliminates millions of per-call Buffer allocations in compareProbeRuns.
const F32_BUF = new ArrayBuffer(4);
const F32_VIEW = new DataView(F32_BUF);

function f32Fast(hex: string): number {
  F32_VIEW.setUint32(0, Number.parseInt(hex, 16) >>> 0, false);
  return F32_VIEW.getFloat32(0, false);
}

function decodeXYFast(raw: string): { x: number; y: number } {
  const comma = raw.indexOf(",");
  if (comma < 0) return { x: NaN, y: NaN };
  const colon = raw.indexOf(":", comma + 1);
  const xh = raw.slice(0, comma);
  const yh = colon >= 0 ? raw.slice(comma + 1, colon) : raw.slice(comma + 1);
  return { x: f32Fast(xh), y: f32Fast(yh) };
}

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function deriveSceneName(targetKey: string): string {
  let base = targetKey.trim();
  if (base.toLowerCase().endsWith(":clean")) {
    base = base.slice(0, -":clean".length).trim();
  }
  const braceIdx = base.lastIndexOf("_{");
  if (braceIdx > 0 && base.endsWith("}")) {
    return base.slice(0, braceIdx).trim();
  }
  const underIdx = base.lastIndexOf("_");
  if (underIdx > 0) {
    return base.slice(0, underIdx).trim();
  }
  return base;
}

function isCosmeticUnitKey(key: string): boolean {
  return /Simple_Rock|Collapser_Rubble|Rubble|Debris|Glow_Bug|Grass|Water_Drip|Particle|Corpse|Petal|Leaf|Dust|Dusty|Crystal_Piece|break_wall|Breakable|mines_particles|Area_Title_Controller/i.test(
    key
  );
}

function computeDefaultJobs(): { maxJobs: number; defaultJobs: number; freeGiB: number } {
  const cpuCount = Math.max(1, os.cpus().length);
  const freeGiB = os.freemem() / 1024 ** 3;
  // Measured per headless worker: ~1.04 CPU core and ~2.7 GiB RSS; budget 3.5 GiB per worker.
  const memBudgetJobs = Math.max(1, Math.floor(freeGiB / 3.5));
  return {
    maxJobs: cpuCount,
    defaultJobs: Math.max(1, Math.min(cpuCount, memBudgetJobs)),
    freeGiB,
  };
}

// === In-memory .ltm (tar.gz) template loader & packer (zero external tar spawns) ===
const baseMovieCache = new Map<string, BaseMovieTemplate>();

function loadBaseMovieTemplate(baseMovie: string): BaseMovieTemplate {
  const cached = baseMovieCache.get(baseMovie);
  if (cached) return cached;

  const tarBuf = zlib.gunzipSync(fs.readFileSync(baseMovie));
  const files = new Map<string, string>();
  let pos = 0;
  while (pos + 512 <= tarBuf.length) {
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (tarBuf[pos + i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    let nameEnd = pos;
    while (nameEnd < pos + 100 && tarBuf[nameEnd] !== 0) nameEnd++;
    let name = tarBuf.subarray(pos, nameEnd).toString("utf8").trim();
    while (name.startsWith("./")) name = name.slice(2);

    const sizeStr = tarBuf.subarray(pos + 124, pos + 136).toString("ascii").replace(/\0.*$/, "").trim();
    const size = sizeStr.length > 0 ? Number.parseInt(sizeStr, 8) : 0;
    const dataStart = pos + 512;
    if (!Number.isFinite(size) || size < 0 || dataStart + size > tarBuf.length) break;

    if (name === "inputs" || name === "config.ini" || name === "editor.ini") {
      files.set(name, tarBuf.subarray(dataStart, dataStart + size).toString("utf8"));
    }
    pos = dataStart + Math.ceil(size / 512) * 512;
  }

  const rawInputs = files.get("inputs") ?? "";
  const inputs = rawInputs.split("\n");
  if (inputs.length > 0 && inputs[inputs.length - 1] === "") inputs.pop();

  const tpl: BaseMovieTemplate = {
    inputs,
    configIni: files.get("config.ini") ?? "",
    editorIni: files.get("editor.ini") ?? "",
  };
  baseMovieCache.set(baseMovie, tpl);
  return tpl;
}

function writeTarEntry(name: string, content: Buffer): Buffer {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(name, 0, Math.min(name.length, 100), "utf8");
  hdr.write("0000644\0", 100, 8, "ascii");
  hdr.write("0000000\0", 108, 8, "ascii");
  hdr.write("0000000\0", 116, 8, "ascii");
  hdr.write(content.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  hdr.write("00000000000\0", 136, 12, "ascii");
  hdr.fill(0x20, 148, 156);
  hdr[156] = 0x30; // '0' regular file
  hdr.write("ustar  \0", 257, 8, "ascii");
  let chksum = 0;
  for (let i = 0; i < 512; i++) chksum += hdr[i];
  hdr.write(chksum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");

  const padLen = (512 - (content.length % 512)) % 512;
  return padLen > 0 ? Buffer.concat([hdr, content, Buffer.alloc(padLen, 0)]) : Buffer.concat([hdr, content]);
}

function buildLtm(
  workRoot: string,
  baseMovie: string,
  name: string,
  totalFrames: number,
  annotations: string,
  edits: Array<[number, string[]]>
): string {
  const tpl = loadBaseMovieTemplate(baseMovie);
  const lines = tpl.inputs.slice(0, Math.min(tpl.inputs.length, 1950));
  while (lines.length < totalFrames) lines.push("|");
  for (const [start, seq] of edits) {
    for (let i = 0; i < seq.length; i++) lines[start + i] = seq[i];
  }
  const inputsBuf = Buffer.from(lines.join("\n") + "\n", "utf8");
  const cfgBuf = Buffer.from(tpl.configIni.replace(/^frame_count=.*$/m, `frame_count=${totalFrames}`), "utf8");
  const editorBuf = Buffer.from(tpl.editorIni, "utf8");
  const annBuf = Buffer.from(annotations, "utf8");

  const tar = Buffer.concat([
    writeTarEntry("inputs", inputsBuf),
    writeTarEntry("config.ini", cfgBuf),
    writeTarEntry("editor.ini", editorBuf),
    writeTarEntry("annotations.txt", annBuf),
    Buffer.alloc(1024, 0),
  ]);
  const ltmPath = path.join(workRoot, `${name}.ltm`);
  fs.writeFileSync(ltmPath, zlib.gzipSync(tar, { level: 1 }));
  return ltmPath;
}

function createIsolatedSandbox(sandboxRoot: string, saveFile: string): { xdgCfg: string; xdgData: string } {
  const xdgCfg = path.join(sandboxRoot, "cfg");
  const xdgData = path.join(sandboxRoot, "data");
  const unityDir = path.join(xdgCfg, "unity3d", "Team Cherry", "Hollow Knight");
  fs.mkdirSync(unityDir, { recursive: true });
  fs.mkdirSync(path.join(xdgCfg, "libTAS"), { recursive: true });
  fs.mkdirSync(path.join(xdgData, "libTAS", "states"), { recursive: true });
  fs.mkdirSync(path.join(xdgData, "libTAS", "movie"), { recursive: true });

  const hostCfg = resolveXdgConfigHome();
  const hostPrefs = path.join(hostCfg, "unity3d", "Team Cherry", "Hollow Knight", "prefs");
  if (fs.existsSync(hostPrefs)) {
    fs.copyFileSync(hostPrefs, path.join(unityDir, "prefs"));
  }
  const hostLibtasIni = path.join(hostCfg, "libTAS", "hollow_knight.x86_64.ini");
  if (fs.existsSync(hostLibtasIni)) {
    fs.copyFileSync(hostLibtasIni, path.join(xdgCfg, "libTAS", "hollow_knight.x86_64.ini"));
  }
  fs.copyFileSync(saveFile, path.join(unityDir, "user1.dat"));
  return { xdgCfg, xdgData };
}

// === Single-pass zero-RegExp-compilation log parser ===
function extractTokenFast(line: string, keyPrefix: string, fromIdx = 0): string {
  const idx = line.indexOf(keyPrefix, fromIdx);
  if (idx < 0) return "";
  const valStart = idx + keyPrefix.length;
  const end = line.indexOf(" ", valStart);
  return end >= 0 ? line.slice(valStart, end) : line.slice(valStart);
}

function extractFrameIntFast(line: string, startIdx: number): number {
  if (line.charCodeAt(startIdx) !== 102 /* 'f' */ || line.charCodeAt(startIdx + 1) !== 61 /* '=' */) return -1;
  let val = 0;
  let i = startIdx + 2;
  const len = line.length;
  let digits = 0;
  while (i < len) {
    const ch = line.charCodeAt(i);
    if (ch === 32) break;
    const d = ch - 48;
    if (d < 0 || d > 9) return -1;
    val = val * 10 + d;
    digits++;
    i++;
  }
  return digits > 0 ? val : -1;
}

function parseRunLog(lines: string[], collectRng: boolean): ParsedLogIndex {
  const byRun = new Map<number, { runId: number; scene: string; probes: Map<number, ProbeFrame> }>();
  const framesByAbs = new Map<number, ParsedFrameFields>();
  const seedLinesByScene = new Map<string, Array<{ frame: number; line: string }>>();
  const tftLinesByScene = new Map<string, Array<{ frame: number; line: string }>>();
  const rngLinesByFrame = new Map<number, string[]>();

  for (let li = 0; li < lines.length; li++) {
    const l = lines[li];
    if (l.length < 12 || !l.startsWith("[HKTAS:")) continue;

    if (l.startsWith("[HKTAS:FRAME] ")) {
      const f = extractFrameIntFast(l, 14);
      if (f >= 0) {
        framesByAbs.set(f, {
          fs: extractTokenFast(l, " fs=", 16),
          rs: extractTokenFast(l, " rs=", 16),
          nrs: extractTokenFast(l, " nrs=", 16),
          eh: extractTokenFast(l, " eh=", 16),
        });
      }
      continue;
    }

    if (l.startsWith("[HKTAS:PROBE] ")) {
      const sep = l.indexOf(" | ");
      const hdr = sep >= 0 ? l.slice(0, sep) : l;
      const runStr = extractTokenFast(hdr, " run=", 13);
      const relStr = extractTokenFast(hdr, " rel=", 13);
      const frameStr = extractTokenFast(hdr, " f=", 13);
      const scene = extractTokenFast(hdr, " sc=", 13);
      if (!runStr || !relStr || !frameStr || !scene) continue;
      const runId = Number(runStr);
      const rel = Number(relStr);
      const frame = Number(frameStr);
      const tftMs = extractTokenFast(hdr, " tftMs=", 13) || "-";
      const uTftMs = extractTokenFast(hdr, " uTftMs=", 13) || "-";

      let seg = byRun.get(runId);
      if (!seg) {
        seg = { runId, scene, probes: new Map<number, ProbeFrame>() };
        byRun.set(runId, seg);
      }

      const units = new Map<string, string>();
      if (sep >= 0) {
        let pos = sep + 3;
        const len = l.length;
        while (pos < len) {
          const nextSep = l.indexOf(" | ", pos);
          const itemEnd = nextSep >= 0 ? nextSep : len;
          const eq = l.indexOf("=", pos);
          if (eq > pos && eq < itemEnd) {
            units.set(l.slice(pos, eq), l.slice(eq + 1, itemEnd));
          }
          if (nextSep < 0) break;
          pos = nextSep + 3;
        }
      }
      seg.probes.set(rel, { frame, tftMs, uTftMs, units });
      continue;
    }

    if (l.startsWith("[HKTAS:RNG] ")) {
      if (collectRng) {
        const f = extractFrameIntFast(l, 12);
        if (f >= 0) {
          let list = rngLinesByFrame.get(f);
          if (!list) {
            list = [];
            rngLinesByFrame.set(f, list);
          }
          list.push(l);
        }
      }
      continue;
    }

    if (l.startsWith("[HKTAS:RNG_SEED] ")) {
      const f = extractFrameIntFast(l, 17);
      const scene = extractTokenFast(l, " scene=", 17);
      if (f >= 0 && scene) {
        let arr = seedLinesByScene.get(scene);
        if (!arr) {
          arr = [];
          seedLinesByScene.set(scene, arr);
        }
        arr.push({ frame: f, line: l });
      }
      continue;
    }

    if (l.startsWith("[HKTAS:TFT] ")) {
      const f = extractFrameIntFast(l, 12);
      const scene = extractTokenFast(l, " scene=", 12);
      if (f >= 0 && scene) {
        let arr = tftLinesByScene.get(scene);
        if (!arr) {
          arr = [];
          tftLinesByScene.set(scene, arr);
        }
        arr.push({ frame: f, line: l });
      }
    }
  }

  return {
    probesByRun: [...byRun.values()].sort((a, b) => a.runId - b.runId),
    framesByAbs,
    seedLinesByScene,
    tftLinesByScene,
    rngLinesByFrame,
  };
}

function findNearestFromList(list: Array<{ frame: number; line: string }> | undefined, refFrame: number): string {
  if (!list || list.length === 0) return "";
  let best = "";
  let bestDist = Infinity;
  for (let i = 0; i < list.length; i++) {
    const dist = Math.abs(list[i].frame - refFrame);
    if (dist <= 5 && dist < bestDist) {
      bestDist = dist;
      best = list[i].line;
    }
  }
  return best;
}

function assertSafeOutPath(outPath: string, hkRoot: string): void {
  const resolved = path.resolve(outPath);
  const home = os.homedir();
  const hostCfg = resolveXdgConfigHome();
  const hostData = resolveXdgDataHome();
  const forbidden = [
    path.join(hostCfg, "unity3d"),
    path.join(home, ".config", "unity3d"),
    path.join(hostData, "libTAS"),
    path.join(home, ".local", "share", "libTAS"),
    path.resolve(hkRoot),
  ];
  for (const dir of forbidden) {
    if (resolved === dir || resolved.startsWith(dir + path.sep)) {
      throw new Error(`[SAFE MODE] Refusing to write report inside protected directory: ${resolved}`);
    }
  }
}

class Semaphore {
  private permits: number;
  private queue: Array<() => void> = [];

  constructor(permits: number) {
    this.permits = Math.max(1, permits);
  }

  async acquire(): Promise<void> {
    if (this.permits > 0) {
      this.permits--;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
  }

  release(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.permits++;
  }
}

function spawnAutotestAsync(
  autotestScript: string,
  args: string[],
  env: NodeJS.ProcessEnv
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(process.execPath, [autotestScript, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => outChunks.push(d));
    child.stderr.on("data", (d: Buffer) => errChunks.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        status: code ?? 1,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

function loadSiteMap(manifestPath: string): Map<number, string> {
  const siteMap = new Map<number, string>();
  if (!fs.existsSync(manifestPath)) return siteMap;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { sites: Array<Record<string, unknown>> };
  for (const s of manifest.sites) {
    const id = Number(s.siteId ?? s.SiteId);
    siteMap.set(id, `${s.typeName ?? s.TypeName}::${s.methodName ?? s.MethodName} @ ${s.ilOffset ?? s.IlOffset}`);
  }
  return siteMap;
}

// Optimized probe comparator: pre-parsed frame fields + lazy DataView f32 decoding + static-unit short-circuit.
function compareProbeRuns(
  segA: ProbeRunSegment,
  segB: ProbeRunSegment,
  probeFrames: number,
  traceRng: boolean,
  siteMap: Map<number, string>
): PairComparison {
  const maxRel = Math.min(probeFrames, segA.probes.size - 1, segB.probes.size - 1);
  if (maxRel < 0) {
    return {
      labelA: segA.label,
      labelB: segB.label,
      framesCompared: 0,
      verdict: "ERROR",
      metrics: { fsMatches: 0, rsMatches: 0, nrsMatches: 0, ehMatches: 0, bitExactFrames: 0, firstRngDiffRel: -1 },
      unitCounts: { total: 0, moving: 0, BIT_EXACT: 0, SUBPIXEL_BOX2D: 0, AMPLIFIED_COSMETIC: 0, AMPLIFIED_GAMEPLAY: 0 },
      rngContagionDetail: null,
      movingUnits: [],
      gameplayDiffUnits: [],
    };
  }

  const unitStartRaw = new Map<string, string>();
  const unitStartXY = new Map<string, { x: number; y: number }>();
  const unitEndRaw = new Map<string, string>();
  const unitMoved = new Set<string>();
  const unitMaxDistA = new Map<string, number>();
  const unitFirstDiff = new Map<string, number>();
  const unitMaxErr = new Map<string, number>();

  let fsMatches = 0;
  let rsMatches = 0;
  let nrsMatches = 0;
  let ehMatches = 0;
  let bitExactFrames = 0;
  let firstRngDiffRel = -1;

  for (let rel = 0; rel <= maxRel; rel++) {
    const pA = segA.probes.get(rel);
    const pB = segB.probes.get(rel);
    if (!pA || !pB) continue;

    const fA = segA.framesByAbs.get(pA.frame);
    const fB = segB.framesByAbs.get(pB.frame);
    const fsA = fA ? fA.fs : "";
    const fsB = fB ? fB.fs : "";
    const rsA = fA ? fA.rs : "";
    const rsB = fB ? fB.rs : "";
    const nrsA = fA ? fA.nrs : "";
    const nrsB = fB ? fB.nrs : "";
    const ehA = fA ? fA.eh : "";
    const ehB = fB ? fB.eh : "";

    if (fsA === fsB) fsMatches++;
    if (rsA === rsB) rsMatches++;
    else if (firstRngDiffRel < 0) firstRngDiffRel = rel;
    if (nrsA === nrsB) nrsMatches++;
    if (ehA === ehB) ehMatches++;

    let frameExact = true;
    const unitsA = pA.units;
    const unitsB = pB.units;

    for (const [k, vA] of unitsA) {
      let startRaw = unitStartRaw.get(k);
      if (startRaw === undefined) {
        startRaw = vA;
        unitStartRaw.set(k, vA);
      }
      unitEndRaw.set(k, vA);

      let decA: { x: number; y: number } | undefined;
      if (vA !== startRaw) {
        unitMoved.add(k);
        let sXY = unitStartXY.get(k);
        if (!sXY) {
          sXY = decodeXYFast(startRaw);
          unitStartXY.set(k, sXY);
        }
        decA = decodeXYFast(vA);
        const d = Math.hypot(decA.x - sXY.x, decA.y - sXY.y);
        if (d > (unitMaxDistA.get(k) ?? 0)) unitMaxDistA.set(k, d);
      }

      const vB = unitsB.get(k);
      if (vA !== vB) {
        frameExact = false;
        let err = Infinity;
        if (vB !== undefined) {
          if (!decA) decA = decodeXYFast(vA);
          const decB = decodeXYFast(vB);
          err = Math.hypot(decA.x - decB.x, decA.y - decB.y);
        }
        if (!unitFirstDiff.has(k)) unitFirstDiff.set(k, rel);
        if (!unitMaxErr.has(k) || err > unitMaxErr.get(k)!) unitMaxErr.set(k, err);
      }
    }

    // Check any keys present exclusively in B without allocating a merged Set
    for (const k of unitsB.keys()) {
      if (!unitsA.has(k)) {
        frameExact = false;
        if (!unitFirstDiff.has(k)) unitFirstDiff.set(k, rel);
        unitMaxErr.set(k, Infinity);
      }
    }

    if (frameExact) bitExactFrames++;
  }

  const summaries: UnitDiffSummary[] = [];
  let cExact = 0;
  let cSubpx = 0;
  let cCosm = 0;
  let cGame = 0;

  for (const [k, startRaw] of unitStartRaw) {
    const err = unitMaxErr.get(k) ?? 0;
    const firstRel = unitFirstDiff.get(k) ?? -1;
    let category: UnitDiffSummary["category"] = "BIT_EXACT";
    if (firstRel >= 0) {
      if (err <= 1e-4) {
        category = "SUBPIXEL_BOX2D";
        cSubpx++;
      } else if (isCosmeticUnitKey(k)) {
        category = "AMPLIFIED_COSMETIC";
        cCosm++;
      } else {
        category = "AMPLIFIED_GAMEPLAY";
        cGame++;
      }
    } else {
      cExact++;
    }
    const endRaw = unitEndRaw.get(k)!;
    const s = unitStartXY.get(k) ?? decodeXYFast(startRaw);
    const e = endRaw === startRaw ? s : decodeXYFast(endRaw);
    summaries.push({
      key: k,
      category,
      moved: unitMoved.has(k),
      maxDisp: unitMaxDistA.get(k) ?? 0,
      firstDiffRel: firstRel,
      maxErr: err,
      startPos: `(${s.x.toFixed(3)},${s.y.toFixed(3)})`,
      endPos: `(${e.x.toFixed(3)},${e.y.toFixed(3)})`,
    });
  }

  const countByCat = {
    total: summaries.length,
    moving: unitMoved.size,
    BIT_EXACT: cExact,
    SUBPIXEL_BOX2D: cSubpx,
    AMPLIFIED_COSMETIC: cCosm,
    AMPLIFIED_GAMEPLAY: cGame,
  };

  const totalCompared = maxRel + 1;
  let verdict: Verdict = "PASS_SUBPIXEL_ONLY";
  if (cGame > 0 || rsMatches < totalCompared || fsMatches < totalCompared || nrsMatches < totalCompared) {
    verdict = "WARN_BUTTERFLY_DETECTED";
  } else if (cSubpx === 0 && cCosm === 0) {
    verdict = "PASS_BIT_EXACT";
  }

  let rngContagionDetail: string | null = null;
  if (traceRng && firstRngDiffRel >= 0 && siteMap.size > 0) {
    const fA = segA.probes.get(firstRngDiffRel)?.frame ?? -1;
    const fB = segB.probes.get(firstRngDiffRel)?.frame ?? -1;
    const getSites = (rngMap: Map<number, string[]>, targetF: number) => {
      const out: string[] = [];
      const pre = rngMap.get(targetF - 1);
      if (pre) {
        for (const l of pre) {
          const sid = Number(extractTokenFast(l, " site=", 12) || "-1");
          out.push(`pre:${sid}(${siteMap.get(sid) ?? "?"})`);
        }
      }
      const cur = rngMap.get(targetF);
      if (cur) {
        for (const l of cur) {
          const sid = Number(extractTokenFast(l, " site=", 12) || "-1");
          out.push(`${sid}(${siteMap.get(sid) ?? "?"})`);
        }
      }
      return out;
    };
    const listA = getSites(segA.rngLinesByFrame, fA);
    const listB = getSites(segB.rngLinesByFrame, fB);
    let firstIdx = 0;
    while (firstIdx < listA.length && firstIdx < listB.length && listA[firstIdx] === listB[firstIdx]) firstIdx++;
    rngContagionDetail = `rel=${firstRngDiffRel} (idx=${firstIdx}): ${segA.label}(f=${fA - 1}..${fA})=[${listA
      .slice(firstIdx, firstIdx + 6)
      .join(", ")}] vs ${segB.label}(f=${fB - 1}..${fB})=[${listB.slice(firstIdx, firstIdx + 6).join(", ")}]`;
  }

  const movingSorted = summaries.filter((s) => s.moved).sort((a, b) => b.maxDisp - a.maxDisp);
  const gameplayDiffUnits = summaries.filter((s) => s.category === "AMPLIFIED_GAMEPLAY");

  return {
    labelA: segA.label,
    labelB: segB.label,
    framesCompared: totalCompared,
    verdict,
    metrics: { fsMatches, rsMatches, nrsMatches, ehMatches, bitExactFrames, firstRngDiffRel },
    unitCounts: countByCat,
    rngContagionDetail,
    movingUnits: movingSorted,
    gameplayDiffUnits,
  };
}

// === Persistent Savestate-Reuse Worker (eliminates repeated f=1..1950 cold boots) ===
class PersistentAuditSession {
  private proc: cp.ChildProcess;
  private sock!: net.Socket;
  private sockPath: string;
  private rtDir: string;
  private nextId = 1;
  private pending = new Map<number, (m: IpcMsg) => void>();
  private ipcBuf = "";
  private leftover = "";
  private segmentLines: string[] = [];
  private lastGameFrame = 0;
  private maxDirtyFrame = -1;
  private keyCols: [number, number, number, number] = [-1, -1, -1, -1]; // [UP, DOWN, LEFT, RIGHT]
  private tag: string;

  constructor(opts: {
    tag: string;
    workerDir: string;
    ltmPath: string;
    saveFile: string;
    gameExe: string;
    libtasBin: string;
    safeMode: boolean;
    dumpScenes: string;
    probeFrames: number;
    rngRange?: string;
  }) {
    this.tag = opts.tag;
    const sandbox = createIsolatedSandbox(path.join(opts.workerDir, "sb"), opts.saveFile);
    this.sockPath = path.join(opts.workerDir, "ipc.sock");
    if (fs.existsSync(this.sockPath)) fs.unlinkSync(this.sockPath);
    this.rtDir = path.join(opts.workerDir, "rt");
    fs.mkdirSync(this.rtDir, { recursive: true, mode: 0o700 });

    const ldPaths: string[] = [];
    if (fs.existsSync("/opt/libtas/compat/sdl2")) ldPaths.push("/opt/libtas/compat/sdl2");
    const luaCompat = ensureLua54CompatDir(opts.workerDir);
    if (luaCompat) ldPaths.push(luaCompat);
    if (process.env.LD_LIBRARY_PATH) ldPaths.push(process.env.LD_LIBRARY_PATH);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      XDG_CONFIG_HOME: sandbox.xdgCfg,
      XDG_DATA_HOME: sandbox.xdgData,
      XDG_RUNTIME_DIR: this.rtDir,
      WLR_BACKENDS: "headless",
      WLR_LIBINPUT_NO_DEVICES: "1",
      WLR_RENDERER: "pixman",
      ...(fs.existsSync("/usr/share/glvnd/egl_vendor.d/50_mesa.json")
        ? { __EGL_VENDOR_LIBRARY_FILENAMES: "/usr/share/glvnd/egl_vendor.d/50_mesa.json" }
        : {}),
      LP_NUM_THREADS: opts.safeMode ? "1" : (process.env.LP_NUM_THREADS ?? "1"),
      LIBGL_ALWAYS_SOFTWARE: "1",
      QT_QPA_PLATFORM: "xcb",
      SDL_VIDEODRIVER: "x11",
      LIBTAS_SO_PATH: path.join(path.dirname(opts.libtasBin), "libtas.so"),
      LD_LIBRARY_PATH: ldPaths.join(":"),
      HKTAS_ENABLED: "1",
      HKTAS_BARRIER_K: process.env.HKTAS_BARRIER_K ?? "15",
      HKTAS_CAPTURE_FPS: process.env.HKTAS_CAPTURE_FPS ?? "0",
      HKTAS_SENTINEL_MODE: "Record",
      HKTAS_FLUSH_STDOUT: "1",
      HKTAS_OUTPUT: "stderr",
      HKTAS_TELEPORT_ENABLED: "1",
      HKTAS_RNG_MUTATE_ENABLED: "1",
      HKTAS_TFT_ALIGN: "1",
      HKTAS_MOVIE: opts.ltmPath,
      HKTAS_ENTITY_DUMP_SCENE: opts.dumpScenes,
      HKTAS_ENTITY_DUMP_FRAMES: String(opts.probeFrames + 5),
      ...(opts.rngRange ? { HKTAS_RNG_TRACE_RANGE: opts.rngRange } : {}),
    };

    const libtasArgs = [
      "--ipc",
      this.sockPath,
      "-s",
      "virtual_steam=1",
      "-s",
      "prevent_savefiles=1",
      "-s",
      "opengl_soft=1",
      "-s",
      "fastforward_mode=3",
      "-s",
      "fastforward_render=0",
      opts.gameExe,
    ];

    this.proc = cp.spawn(
      "bwrap",
      ["--dev-bind", "/", "/", "--proc", "/proc", "--tmpfs", "/tmp", "--unshare-pid", "--die-with-parent", "--", "cage", "--", opts.libtasBin, ...libtasArgs],
      { cwd: path.dirname(opts.gameExe), env, stdio: ["ignore", "pipe", "pipe"] }
    );

    const onChunk = (chunk: Buffer) => {
      this.leftover += chunk.toString("utf8");
      let start = 0;
      for (;;) {
        const nl = this.leftover.indexOf("\n", start);
        if (nl < 0) break;
        const end = nl > start && this.leftover.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
        const line = this.leftover.slice(start, end);
        start = nl + 1;
        if (line.startsWith("[HKTAS:")) {
          this.segmentLines.push(line);
          if (line.startsWith("[HKTAS:FRAME] ")) {
            const f = extractFrameIntFast(line, 14);
            if (f >= 0) this.lastGameFrame = f;
          } else if (line.startsWith("[HKTAS:ERROR]") || line.startsWith("[HKTAS:PAUSE]")) {
            console.error(`  [${this.tag}] ${line}`);
          }
        }
      }
      if (start > 0) this.leftover = this.leftover.slice(start);
    };
    this.proc.stdout?.on("data", onChunk);
    this.proc.stderr?.on("data", onChunk);
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }

  public async connectAndStart(ltmPath: string): Promise<void> {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (this.proc.exitCode !== null) {
        throw new Error(`[${this.tag}] libTAS exited before IPC ready (code=${this.proc.exitCode})`);
      }
      if (fs.existsSync(this.sockPath)) {
        try {
          this.sock = await new Promise<net.Socket>((res, rej) => {
            const s = net.createConnection(this.sockPath, () => res(s));
            s.on("error", rej);
          });
          break;
        } catch {
          // Retry
        }
      }
      await this.sleep(100);
    }
    if (!this.sock) throw new Error(`[${this.tag}] timed out waiting for IPC socket`);

    this.sock.on("data", (chunk) => {
      this.ipcBuf += chunk.toString("utf8");
      let start = 0;
      for (;;) {
        const nl = this.ipcBuf.indexOf("\n", start);
        if (nl < 0) break;
        const line = this.ipcBuf.slice(start, nl).trim();
        start = nl + 1;
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as IpcMsg;
          if (typeof msg.id === "number" && this.pending.has(msg.id)) {
            const cb = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            cb(msg);
          }
        } catch {
          // Ignore
        }
      }
      if (start > 0) this.ipcBuf = this.ipcBuf.slice(start);
    });

    await this.request("movie.open", { path: ltmPath });
    await this.resolveArrowColumns();
    await this.request("control.fastforward", { on: true });
    await this.request("control.start", { args: "-force-gfx-direct" });
    await this.request("movie.recording", { recording: false }).catch(() => {});
  }

  private async resolveArrowColumns(): Promise<void> {
    const needed = [KEY_UP, KEY_DOWN, KEY_LEFT, KEY_RIGHT];
    const findCols = async (): Promise<[number, number, number, number]> => {
      const meta = await this.request("inputs.meta");
      const cols = ((meta.result as Record<string, unknown> | undefined)?.columns ?? []) as Array<{
        index: number;
        type: number;
        which: number;
      }>;
      return needed.map((k) => cols.find((c) => c.type === 0 && c.which === k)?.index ?? -1) as [
        number,
        number,
        number,
        number
      ];
    };
    let found = await findCols();
    let added = false;
    for (let i = 0; i < needed.length; i++) {
      if (found[i] < 0) {
        await this.request("inputs.addColumn", { type: 0, which: needed[i] });
        added = true;
      }
    }
    if (added) found = await findCols();
    if (found.some((c) => c < 0)) {
      throw new Error(`[${this.tag}] failed to resolve arrow key columns from inputs.meta: ${JSON.stringify(found)}`);
    }
    this.keyCols = found;
  }

  public request(cmd: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<IpcMsg> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`[${this.tag}] IPC timeout for ${cmd}`));
      }, timeoutMs);
      this.pending.set(id, (resp) => {
        clearTimeout(timer);
        if (resp.ok === false) reject(new Error(`[${this.tag}] IPC ${cmd} failed: ${resp.error ?? "unknown"}`));
        else resolve(resp);
      });
      this.sock.write(JSON.stringify({ id, cmd, ...params }) + "\n");
    });
  }

  private async getState(): Promise<{ frame: number; paused: boolean; loading: boolean; slots: number[] }> {
    const resp = await this.request("state");
    const r = (resp.result ?? {}) as Record<string, unknown>;
    return {
      frame: Math.round(Number(r.frame ?? 0)),
      paused: Boolean(r.paused),
      loading: Boolean(r.loadingSavestate),
      slots: Array.isArray(r.savestateFrames) ? r.savestateFrames.map((x) => Math.round(Number(x))) : [],
    };
  }

  public takeSegmentLines(): string[] {
    const out = this.segmentLines;
    this.segmentLines = [];
    return out;
  }

  public async clearDirtyFrames(minFrame = 1950): Promise<void> {
    if (this.maxDirtyFrame < minFrame) return;
    for (let k = 0; k < 4; k++) {
      await this.request("inputs.set", {
        frame: minFrame,
        last: this.maxDirtyFrame,
        column: this.keyCols[k],
        value: 0,
      });
    }
    this.maxDirtyFrame = minFrame - 1;
  }

  public async writeKeySequences(edits: Array<[number, FrameKeySeq]>): Promise<void> {
    const bits = [BIT_UP, BIT_DOWN, BIT_LEFT, BIT_RIGHT];
    for (const [start, seq] of edits) {
      const endFrame = start + seq.length - 1;
      if (endFrame > this.maxDirtyFrame) this.maxDirtyFrame = endFrame;
      for (let k = 0; k < 4; k++) {
        const bit = bits[k];
        let runStart = -1;
        for (let i = 0; i <= seq.length; i++) {
          const on = i < seq.length && (seq[i] & bit) !== 0;
          if (on && runStart < 0) {
            runStart = start + i;
          } else if (!on && runStart >= 0) {
            await this.request("inputs.set", {
              frame: runStart,
              last: start + i - 1,
              column: this.keyCols[k],
              value: 1,
            });
            runStart = -1;
          }
        }
      }
    }
  }

  public async runToFrame(targetFrame: number, timeoutSec: number): Promise<number> {
    await this.request("control.pauseAtFrame", { frame: targetFrame });
    await this.request("control.fastforward", { on: true });
    await this.request("control.pause", { paused: false });

    const deadline = Date.now() + timeoutSec * 1000;
    while (Date.now() < deadline) {
      if (this.proc.exitCode !== null) {
        throw new Error(`[${this.tag}] process exited early (code=${this.proc.exitCode})`);
      }
      const st = await this.getState();
      if (st.paused && st.frame >= targetFrame && !st.loading) {
        await this.sleep(80); // Allow stderr pipe to drain
        return st.frame;
      }
      await this.sleep(80);
    }
    throw new Error(`[${this.tag}] timed out waiting for frame ${targetFrame} (lastGameFrame=${this.lastGameFrame})`);
  }

  public async saveSlot(slot: number, expectedFrame: number): Promise<void> {
    await this.request("control.save", { slot });
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const st = await this.getState();
      if ((st.slots[slot - 1] ?? -1) === expectedFrame) return;
      await this.sleep(60);
    }
    throw new Error(`[${this.tag}] timed out saving slot ${slot} at f=${expectedFrame}`);
  }

  public async loadSlot(slot: number, expectedFrame: number): Promise<void> {
    await this.request("control.load", { slot });
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (this.proc.exitCode !== null) {
        throw new Error(`[${this.tag}] crashed loading slot ${slot} (code=${this.proc.exitCode})`);
      }
      const st = await this.getState();
      if (!st.loading && st.frame === expectedFrame) {
        if (!st.paused) await this.request("control.pause", { paused: true });
        await this.sleep(40);
        return;
      }
      await this.sleep(60);
    }
    throw new Error(`[${this.tag}] timed out loading slot ${slot} (expected f=${expectedFrame})`);
  }

  public async close(): Promise<void> {
    try {
      await this.request("control.stop", {}, 3000);
    } catch {
      // Ignore
    }
    this.sock?.end();
    this.sock?.destroy();
    if (this.proc.exitCode === null) this.proc.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
        resolve();
      }, 3000);
      this.proc.on("close", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

function evaluateRoomPair(opts: {
  targetArg: string;
  effectiveTarget: string;
  targetScene: string;
  detourKey: string;
  linesA: string[];
  linesB: string[];
  probeFrames: number;
  traceRng: boolean;
  siteMap: Map<number, string>;
  elapsedMs: number;
}): RoomAuditResult {
  const idxA = parseRunLog(opts.linesA, opts.traceRng);
  const idxB = parseRunLog(opts.linesB, opts.traceRng);
  const segsA = idxA.probesByRun.filter((s) => s.scene === opts.targetScene);
  const segsB = idxB.probesByRun.filter((s) => s.scene === opts.targetScene);
  if (segsA.length === 0 || segsB.length === 0) {
    throw new Error(`Target scene '${opts.targetScene}' was never captured by EntityProbe (A=${segsA.length}, B=${segsB.length}).`);
  }

  const lastA = segsA[segsA.length - 1];
  const lastB = segsB[segsB.length - 1];
  const f0A = lastA.probes.get(0)?.frame ?? 0;
  const f0B = lastB.probes.get(0)?.frame ?? 0;
  const seedLineA = findNearestFromList(idxA.seedLinesByScene.get(opts.targetScene), f0A);
  const seedLineB = findNearestFromList(idxB.seedLinesByScene.get(opts.targetScene), f0B);
  const tftLineA = findNearestFromList(idxA.tftLinesByScene.get(opts.targetScene), f0A);
  const tftLineB = findNearestFromList(idxB.tftLinesByScene.get(opts.targetScene), f0B);

  const cmp = compareProbeRuns(
    {
      label: "PathA",
      routeName: "PathA",
      hopIndex: 1,
      isReentry: false,
      runId: lastA.runId,
      scene: opts.targetScene,
      seedLine: seedLineA,
      tftLine: tftLineA,
      probes: lastA.probes,
      framesByAbs: idxA.framesByAbs,
      rngLinesByFrame: idxA.rngLinesByFrame,
    },
    {
      label: "PathB",
      routeName: "PathB",
      hopIndex: 2,
      isReentry: false,
      runId: lastB.runId,
      scene: opts.targetScene,
      seedLine: seedLineB,
      tftLine: tftLineB,
      probes: lastB.probes,
      framesByAbs: idxB.framesByAbs,
      rngLinesByFrame: idxB.rngLinesByFrame,
    },
    opts.probeFrames,
    opts.traceRng,
    opts.siteMap
  );

  return {
    target: opts.targetArg,
    effectiveTarget: opts.effectiveTarget,
    targetScene: opts.targetScene,
    detour: opts.detourKey,
    seedLineA,
    seedLineB,
    tftLineA,
    tftLineB,
    framesCompared: cmp.framesCompared,
    verdict: cmp.verdict,
    metrics: cmp.metrics,
    unitCounts: cmp.unitCounts,
    rngContagionDetail: cmp.rngContagionDetail,
    movingUnits: cmp.movingUnits,
    gameplayDiffUnits: cmp.gameplayDiffUnits,
    elapsedMs: opts.elapsedMs,
  };
}

function makeErrorResult(targetArg: string, effectiveTarget: string, targetScene: string, detourKey: string, err: unknown, elapsedMs: number): RoomAuditResult {
  return {
    target: targetArg,
    effectiveTarget,
    targetScene,
    detour: detourKey,
    seedLineA: "",
    seedLineB: "",
    tftLineA: "",
    tftLineB: "",
    framesCompared: 0,
    verdict: "ERROR",
    errorMessage: err instanceof Error ? err.message : String(err),
    metrics: { fsMatches: 0, rsMatches: 0, nrsMatches: 0, ehMatches: 0, bitExactFrames: 0, firstRngDiffRel: -1 },
    unitCounts: { total: 0, moving: 0, BIT_EXACT: 0, SUBPIXEL_BOX2D: 0, AMPLIFIED_COSMETIC: 0, AMPLIFIED_GAMEPLAY: 0 },
    rngContagionDetail: null,
    movingUnits: [],
    gameplayDiffUnits: [],
    elapsedMs,
  };
}

async function auditRoomsWithSavestateReuse(opts: {
  workerId: number;
  rooms: Array<{ idx: number; targetArg: string }>;
  detourOverride?: string;
  tmpRoot: string;
  baseMovie: string;
  saveFile: string;
  gameExe: string;
  libtasBin: string;
  siteMap: Map<number, string>;
  probeFrames: number;
  timeoutSec: number;
  safeMode: boolean;
  traceRng: boolean;
}): Promise<Array<{ idx: number; result: RoomAuditResult }>> {
  const workerDir = path.join(opts.tmpRoot, `pw${opts.workerId}`);
  fs.mkdirSync(workerDir, { recursive: true });

  const plan = opts.rooms.map((r) => {
    const targetScene = deriveSceneName(r.targetArg);
    const effectiveTarget =
      opts.safeMode && !r.targetArg.toLowerCase().endsWith(":clean") ? `${r.targetArg}:clean` : r.targetArg;
    const detourKey = opts.detourOverride ?? (targetScene === "White_Palace_01" ? "Abyss_22_0" : "White_Palace_01_0");
    return { ...r, targetScene, effectiveTarget, detourKey };
  });

  // Build single immutable Queue loaded once at startup: unique detours + unique effective targets.
  const queueKeys: string[] = [];
  const keyToIdx = new Map<string, number>();
  const addKey = (k: string): number => {
    let idx = keyToIdx.get(k);
    if (idx === undefined) {
      idx = queueKeys.length;
      queueKeys.push(k);
      keyToIdx.set(k, idx);
    }
    return idx;
  };
  for (const p of plan) addKey(p.detourKey);
  for (const p of plan) addKey(p.effectiveTarget);

  const uniqueScenes = [...new Set(plan.map((p) => p.targetScene))];
  const maxFramesA = 2120 + opts.probeFrames;
  const maxFramesB = 2460 + opts.probeFrames;
  const ltmTotalFrames = Math.max(maxFramesB + 100, 2900);
  const bootLtm = buildLtm(
    workerDir,
    opts.baseMovie,
    "boot",
    ltmTotalFrames,
    `[HKTAS:TELEPORT]\n${queueKeys.join("\n")}\n[/HKTAS:TELEPORT]\n`,
    []
  );

  const session = new PersistentAuditSession({
    tag: `W${opts.workerId}`,
    workerDir,
    ltmPath: bootLtm,
    saveFile: opts.saveFile,
    gameExe: opts.gameExe,
    libtasBin: opts.libtasBin,
    safeMode: opts.safeMode,
    dumpScenes: uniqueScenes.join(","),
    probeFrames: opts.probeFrames,
    rngRange: opts.traceRng ? `1980:${maxFramesB + 20}` : undefined,
  });

  const pathALines = new Map<number, string[]>();
  const pathBLines = new Map<number, string[]>();
  const roomStartMs = new Map<number, number>();
  const outputs: Array<{ idx: number; result: RoomAuditResult }> = [];

  try {
    const bootT0 = Date.now();
    console.log(`  [W${opts.workerId}] Cold-booting once for ${plan.length} room(s): ${uniqueScenes.join(", ")}...`);
    await session.connectAndStart(bootLtm);
    const f1950 = await session.runToFrame(1950, opts.timeoutSec);
    await session.saveSlot(1, f1950);
    session.takeSegmentLines();
    console.log(`  [W${opts.workerId}] Boot snapshot Slot 1 ready at f=${f1950} (${((Date.now() - bootT0) / 1000).toFixed(1)}s)`);

    // Phase 1: Path A for every assigned room (reusing Slot 1 @ f=1950; never touches f < 1950)
    for (const p of plan) {
      roomStartMs.set(p.idx, Date.now());
      await session.loadSlot(1, f1950);
      await session.clearDirtyFrames(1950);
      await session.writeKeySequences([[1980, makeTpIdxKeys(keyToIdx.get(p.effectiveTarget)!)]]);
      session.takeSegmentLines();
      await session.runToFrame(maxFramesA + 5, opts.timeoutSec);
      pathALines.set(p.idx, session.takeSegmentLines());
      console.log(`  [W${opts.workerId}] ${p.targetScene}:A done (reused f=${f1950})`);
    }

    // Phase 2: Group rooms by detourKey and snapshot Slot 2 @ f=2300 once per unique detour!
    const byDetour = new Map<string, typeof plan>();
    for (const p of plan) {
      let arr = byDetour.get(p.detourKey);
      if (!arr) {
        arr = [];
        byDetour.set(p.detourKey, arr);
      }
      arr.push(p);
    }

    for (const [detourKey, group] of byDetour) {
      await session.loadSlot(1, f1950);
      await session.clearDirtyFrames(1950);
      await session.writeKeySequences([
        [1960, RNG5_KEYS],
        [1990, makeTpIdxKeys(keyToIdx.get(detourKey)!)],
        [2220, RNG22_KEYS],
      ]);
      session.takeSegmentLines();
      const f2300 = await session.runToFrame(2300, opts.timeoutSec);
      await session.saveSlot(2, f2300);
      session.takeSegmentLines();
      console.log(`  [W${opts.workerId}] Detour snapshot Slot 2 (${detourKey}) ready at f=${f2300} for ${group.length} room(s)`);

      for (const p of group) {
        await session.loadSlot(2, f2300);
        await session.clearDirtyFrames(2300);
        await session.writeKeySequences([[2311, makeTpIdxKeys(keyToIdx.get(p.effectiveTarget)!)]]);
        session.takeSegmentLines();
        await session.runToFrame(maxFramesB + 5, opts.timeoutSec);
        pathBLines.set(p.idx, session.takeSegmentLines());
        console.log(`  [W${opts.workerId}] ${p.targetScene}:B done (reused f=${f2300})`);
      }
    }

    for (const p of plan) {
      const elapsed = Date.now() - (roomStartMs.get(p.idx) ?? bootT0);
      try {
        const res = evaluateRoomPair({
          targetArg: p.targetArg,
          effectiveTarget: p.effectiveTarget,
          targetScene: p.targetScene,
          detourKey: p.detourKey,
          linesA: pathALines.get(p.idx) ?? [],
          linesB: pathBLines.get(p.idx) ?? [],
          probeFrames: opts.probeFrames,
          traceRng: opts.traceRng,
          siteMap: opts.siteMap,
          elapsedMs: elapsed,
        });
        outputs.push({ idx: p.idx, result: res });
      } catch (err) {
        outputs.push({ idx: p.idx, result: makeErrorResult(p.targetArg, p.effectiveTarget, p.targetScene, p.detourKey, err, elapsed) });
      }
    }
  } catch (err) {
    for (const p of plan) {
      if (!outputs.some((o) => o.idx === p.idx)) {
        outputs.push({ idx: p.idx, result: makeErrorResult(p.targetArg, p.effectiveTarget, p.targetScene, p.detourKey, err, 0) });
      }
    }
  } finally {
    await session.close();
  }

  return outputs;
}

async function runIsolatedReplay(opts: {
  sem: Semaphore;
  runDir: string;
  tag: string;
  ltmPath: string;
  saveFile: string;
  autotestScript: string;
  gameExe: string;
  libtasBin: string;
  maxFrames: number;
  timeoutSec: number;
  safeMode: boolean;
  dumpScenes: string;
  probeFrames: number;
  rngRange?: string;
}): Promise<string[]> {
  await opts.sem.acquire();
  try {
    const safeDirTag = opts.tag.replace(/[^A-Za-z0-9._-]/g, "_");
    const sandbox = createIsolatedSandbox(path.join(opts.runDir, `sb_${safeDirTag}`), opts.saveFile);
    const outDir = path.join(opts.runDir, `o_${safeDirTag}`);
    fs.mkdirSync(outDir, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      XDG_CONFIG_HOME: sandbox.xdgCfg,
      XDG_DATA_HOME: sandbox.xdgData,
      LP_NUM_THREADS: opts.safeMode ? "1" : (process.env.LP_NUM_THREADS ?? "1"),
      HKTAS_TELEPORT_ENABLED: "1",
      HKTAS_RNG_MUTATE_ENABLED: "1",
      HKTAS_TFT_ALIGN: "1",
      HKTAS_ENTITY_DUMP_SCENE: opts.dumpScenes,
      HKTAS_ENTITY_DUMP_FRAMES: String(opts.probeFrames + 5),
    };
    if (opts.rngRange) env.HKTAS_RNG_TRACE_RANGE = opts.rngRange;

    console.log(`  [${opts.tag}] Starting isolated worker (maxFrames=${opts.maxFrames})...`);
    const res = await spawnAutotestAsync(
      opts.autotestScript,
      [
        "--headless",
        "--isolate-tmp",
        "--game",
        opts.gameExe,
        "--libtas",
        opts.libtasBin,
        "--movie",
        opts.ltmPath,
        "--runs",
        "1",
        "--frames",
        String(opts.maxFrames),
        "--timeout",
        String(opts.timeoutSec),
        "--out-dir",
        outDir,
      ],
      env
    );
    if (res.status !== 0) {
      const tail = (res.stderr || res.stdout).split("\n").slice(-20).join("\n");
      throw new Error(`${opts.tag} exited with code ${res.status}:\n${tail}`);
    }
    return fs.readFileSync(path.join(outDir, "run-1.hktas"), "utf8").split("\n");
  } finally {
    opts.sem.release();
  }
}

async function auditSingleRoomColdBoot(opts: {
  roomIdx: number;
  targetArg: string;
  detourOverride?: string;
  tmpRoot: string;
  baseMovie: string;
  saveFile: string;
  autotestScript: string;
  gameExe: string;
  libtasBin: string;
  siteMap: Map<number, string>;
  probeFrames: number;
  timeoutSec: number;
  safeMode: boolean;
  traceRng: boolean;
  sem: Semaphore;
}): Promise<RoomAuditResult> {
  const t0 = Date.now();
  const targetScene = deriveSceneName(opts.targetArg);
  const effectiveTarget =
    opts.safeMode && !opts.targetArg.toLowerCase().endsWith(":clean") ? `${opts.targetArg}:clean` : opts.targetArg;
  const detourKey =
    opts.detourOverride ?? (targetScene === "White_Palace_01" ? "Abyss_22_0" : "White_Palace_01_0");

  const roomDir = path.join(opts.tmpRoot, `r${opts.roomIdx}`);
  fs.mkdirSync(roomDir, { recursive: true });

  const maxFramesA = 2120 + opts.probeFrames;
  const maxFramesB = 2460 + opts.probeFrames;

  const ltmA = buildLtm(
    roomDir,
    opts.baseMovie,
    "a",
    maxFramesA + 40,
    `[HKTAS:TELEPORT]\n${effectiveTarget}\n[/HKTAS:TELEPORT]\n`,
    [[1980, TP_CMD]]
  );
  const ltmB = buildLtm(
    roomDir,
    opts.baseMovie,
    "b",
    maxFramesB + 40,
    `[HKTAS:TELEPORT]\n${detourKey}\n${effectiveTarget}\n[/HKTAS:TELEPORT]\n`,
    [
      [1960, RNG5],
      [1990, TP_CMD],
      [2220, RNG22],
      [2311, TP_CMD],
    ]
  );

  try {
    const [linesA, linesB] = await Promise.all([
      runIsolatedReplay({
        sem: opts.sem,
        runDir: roomDir,
        tag: `${targetScene}:A`,
        ltmPath: ltmA,
        saveFile: opts.saveFile,
        autotestScript: opts.autotestScript,
        gameExe: opts.gameExe,
        libtasBin: opts.libtasBin,
        maxFrames: maxFramesA,
        timeoutSec: opts.timeoutSec,
        safeMode: opts.safeMode,
        dumpScenes: targetScene,
        probeFrames: opts.probeFrames,
        rngRange: opts.traceRng ? `2000:${maxFramesA}` : undefined,
      }),
      runIsolatedReplay({
        sem: opts.sem,
        runDir: roomDir,
        tag: `${targetScene}:B`,
        ltmPath: ltmB,
        saveFile: opts.saveFile,
        autotestScript: opts.autotestScript,
        gameExe: opts.gameExe,
        libtasBin: opts.libtasBin,
        maxFrames: maxFramesB,
        timeoutSec: opts.timeoutSec,
        safeMode: opts.safeMode,
        dumpScenes: targetScene,
        probeFrames: opts.probeFrames,
        rngRange: opts.traceRng ? `2320:${maxFramesB}` : undefined,
      }),
    ]);

    return evaluateRoomPair({
      targetArg: opts.targetArg,
      effectiveTarget,
      targetScene,
      detourKey,
      linesA,
      linesB,
      probeFrames: opts.probeFrames,
      traceRng: opts.traceRng,
      siteMap: opts.siteMap,
      elapsedMs: Date.now() - t0,
    });
  } catch (err) {
    return makeErrorResult(opts.targetArg, effectiveTarget, targetScene, detourKey, err, Date.now() - t0);
  }
}

async function runCycleAudit(opts: {
  cycleKeys: string[];
  tmpRoot: string;
  baseMovie: string;
  saveFile: string;
  autotestScript: string;
  gameExe: string;
  libtasBin: string;
  siteMap: Map<number, string>;
  probeFrames: number;
  timeoutSec: number;
  safeMode: boolean;
  traceRng: boolean;
  sem: Semaphore;
}): Promise<{ routes: string[]; scenes: CycleSceneReport[] }> {
  const n = opts.cycleKeys.length;
  const effectiveKeys = opts.cycleKeys.map((k) =>
    opts.safeMode && !k.toLowerCase().endsWith(":clean") ? `${k}:clean` : k
  );
  const sceneNames = opts.cycleKeys.map(deriveSceneName);
  const uniqueScenes = [...new Set(sceneNames)];
  const dumpScenes = uniqueScenes.join(",");
  const hopSpacingBase = opts.probeFrames + 145; // >= transition (~76f) + probeFrames + safety margin
  const routeOffsets = [0, 5, 12, 19, 24, 31];
  const hopJitter = [0, 7, 13, 3, 11, 5];
  const rngPatterns = [RNG5, RNG22, RNG11];

  const routeDefs: Array<{
    routeName: string;
    keys: string[];
    scenes: string[];
    ltmPath: string;
    maxFrames: number;
    runDir: string;
  }> = [];

  for (let r = 0; r < n; r++) {
    const keys: string[] = [];
    const scenes: string[] = [];
    for (let h = 0; h <= n; h++) {
      const idx = (r + h) % n;
      keys.push(effectiveKeys[idx]);
      scenes.push(sceneNames[idx]);
    }
    const routeName = `R${r + 1}(${scenes.map((_, i) => String.fromCharCode(65 + ((r + i) % n))).join("")})`;
    const runDir = path.join(opts.tmpRoot, `c${r}`);
    fs.mkdirSync(runDir, { recursive: true });

    const edits: Array<[number, string[]]> = [];
    let cursor = 1980 + routeOffsets[r % routeOffsets.length];
    if (r > 0) {
      edits.push([cursor - 20, rngPatterns[(r - 1) % rngPatterns.length]]);
    }
    for (let h = 0; h <= n; h++) {
      edits.push([cursor, TP_CMD]);
      if (h < n) {
        const step = hopSpacingBase + hopJitter[(r + h) % hopJitter.length];
        if ((r + h) % 2 === 1) {
          edits.push([cursor + step - 20, rngPatterns[(r + h) % rngPatterns.length]]);
        }
        cursor += step;
      }
    }
    const maxFrames = cursor + opts.probeFrames + 140;
    const ltmPath = buildLtm(
      runDir,
      opts.baseMovie,
      `r${r}`,
      maxFrames + 40,
      `[HKTAS:TELEPORT]\n${keys.join("\n")}\n[/HKTAS:TELEPORT]\n`,
      edits
    );
    routeDefs.push({ routeName, keys, scenes, ltmPath, maxFrames, runDir });
  }

  console.log("\n=== Cyclic Cross-Order Routes ===");
  for (let i = 0; i < n; i++) {
    console.log(`  ${String.fromCharCode(65 + i)} = ${effectiveKeys[i]} (${sceneNames[i]})`);
  }
  for (const rd of routeDefs) {
    console.log(`  ${rd.routeName}: ${rd.scenes.join(" -> ")} (maxFrames=${rd.maxFrames})`);
  }
  console.log("");

  const routeOutputs = await Promise.all(
    routeDefs.map(async (rd) => {
      const lines = await runIsolatedReplay({
        sem: opts.sem,
        runDir: rd.runDir,
        tag: rd.routeName,
        ltmPath: rd.ltmPath,
        saveFile: opts.saveFile,
        autotestScript: opts.autotestScript,
        gameExe: opts.gameExe,
        libtasBin: opts.libtasBin,
        maxFrames: rd.maxFrames,
        timeoutSec: Math.max(opts.timeoutSec, 240),
        safeMode: opts.safeMode,
        dumpScenes,
        probeFrames: opts.probeFrames,
        rngRange: opts.traceRng ? `1980:${rd.maxFrames}` : undefined,
      });
      return { rd, lines };
    })
  );

  // Group captured occurrences by scene name using single-pass parsed log index
  const byScene = new Map<string, ProbeRunSegment[]>();
  for (const s of uniqueScenes) byScene.set(s, []);

  for (const { rd, lines } of routeOutputs) {
    const idx = parseRunLog(lines, opts.traceRng);
    const seenInRoute = new Set<string>();
    for (let i = 0; i < idx.probesByRun.length; i++) {
      const seg = idx.probesByRun[i];
      if (!byScene.has(seg.scene)) continue;
      const isReentry = seenInRoute.has(seg.scene);
      seenInRoute.add(seg.scene);
      const hopIndex = i + 1;
      const f0 = seg.probes.get(0)?.frame ?? 0;
      const seedLine = findNearestFromList(idx.seedLinesByScene.get(seg.scene), f0);
      const tftLine = findNearestFromList(idx.tftLinesByScene.get(seg.scene), f0);
      byScene.get(seg.scene)!.push({
        label: `${rd.routeName}#${hopIndex}${isReentry ? "(re)" : ""}`,
        routeName: rd.routeName,
        hopIndex,
        isReentry,
        runId: seg.runId,
        scene: seg.scene,
        seedLine,
        tftLine,
        probes: seg.probes,
        framesByAbs: idx.framesByAbs,
        rngLinesByFrame: idx.rngLinesByFrame,
      });
    }
  }

  const sceneReports: CycleSceneReport[] = [];
  for (let idx = 0; idx < opts.cycleKeys.length; idx++) {
    const scene = sceneNames[idx];
    const occs = byScene.get(scene) ?? [];
    occs.sort((a, b) => (a.isReentry === b.isReentry ? a.hopIndex - b.hopIndex : a.isReentry ? 1 : -1));

    const pairs: PairComparison[] = [];
    for (let i = 0; i < occs.length; i++) {
      for (let j = i + 1; j < occs.length; j++) {
        pairs.push(compareProbeRuns(occs[i], occs[j], opts.probeFrames, opts.traceRng, opts.siteMap));
      }
    }

    const passBitExact = pairs.filter((p) => p.verdict === "PASS_BIT_EXACT").length;
    const passSubpixelOnly = pairs.filter((p) => p.verdict === "PASS_SUBPIXEL_ONLY").length;
    const warnButterfly = pairs.filter((p) => p.verdict === "WARN_BUTTERFLY_DETECTED").length;
    const errPairs = pairs.filter((p) => p.verdict === "ERROR").length;

    let overallVerdict: Verdict = "PASS_SUBPIXEL_ONLY";
    if (occs.length < 2 || errPairs > 0) overallVerdict = "ERROR";
    else if (warnButterfly > 0) overallVerdict = "WARN_BUTTERFLY_DETECTED";
    else if (passBitExact === pairs.length) overallVerdict = "PASS_BIT_EXACT";

    sceneReports.push({
      scene,
      targetKey: effectiveKeys[idx],
      occurrences: occs.map((o) => ({
        label: o.label,
        routeName: o.routeName,
        hopIndex: o.hopIndex,
        isReentry: o.isReentry,
        framesCaptured: o.probes.size,
        startFrame: o.probes.get(0)?.frame ?? -1,
        seedLine: o.seedLine,
        tftLine: o.tftLine,
      })),
      pairCount: pairs.length,
      passBitExact,
      passSubpixelOnly,
      warnButterfly,
      overallVerdict,
      pairs,
    });
  }

  return { routes: routeDefs.map((r) => `${r.routeName}: ${r.scenes.join("->")}`), scenes: sceneReports };
}

function printSingleReport(r: RoomAuditResult, safeMode: boolean): void {
  console.log("\n======================================================================");
  console.log(`=== Room Butterfly Audit Report: ${r.targetScene} (${r.effectiveTarget}) ===`);
  console.log(`Safe Mode:            ${safeMode ? "ENABLED" : "DISABLED"}`);
  console.log(`Detour (Path B):      ${r.detour} (+331f odd phase offset + 2x RNG mutate)`);
  if (r.verdict === "ERROR") {
    console.log(`VERDICT:              ERROR (${r.errorMessage})`);
    console.log("======================================================================");
    return;
  }
  console.log(`Seed Path A:          ${r.seedLineA || "-"}`);
  console.log(`Seed Path B:          ${r.seedLineB || "-"}`);
  console.log(`T-FT Path A:          ${r.tftLineA || "-"}`);
  console.log(`T-FT Path B:          ${r.tftLineB || "-"}`);
  const maxRel = Math.max(0, r.framesCompared - 1);
  console.log(`Compared Frames:      rel=0..${maxRel} (${r.framesCompared} frames = ${(maxRel / 100).toFixed(2)}s)`);
  console.log(`  FixedUpdate (fs):   ${r.metrics.fsMatches}/${r.framesCompared}`);
  console.log(
    `  Managed RNG (rs):   ${r.metrics.rsMatches}/${r.framesCompared}${
      r.metrics.firstRngDiffRel >= 0 ? ` (firstDiff@rel=${r.metrics.firstRngDiffRel})` : ""
    }`
  );
  console.log(`  Native RNG (nrs):   ${r.metrics.nrsMatches}/${r.framesCompared}`);
  console.log(`  Enemy Hash (eh):    ${r.metrics.ehMatches}/${r.framesCompared}`);
  console.log(`  All-unit BIT-EXACT: ${r.metrics.bitExactFrames}/${r.framesCompared}`);
  console.log(`Units (${r.unitCounts.total} total, ${r.unitCounts.moving} moving):`);
  console.log(`  BIT_EXACT:          ${r.unitCounts.BIT_EXACT}`);
  console.log(`  SUBPIXEL_BOX2D:     ${r.unitCounts.SUBPIXEL_BOX2D} (<= 1e-4, 1~2 ULP physics floor)`);
  console.log(`  AMPLIFIED_COSMETIC: ${r.unitCounts.AMPLIFIED_COSMETIC} (> 1e-4, decorative/particle only)`);
  console.log(`  AMPLIFIED_GAMEPLAY: ${r.unitCounts.AMPLIFIED_GAMEPLAY} (> 1e-4, gameplay/Hero/Enemy)`);
  if (r.rngContagionDetail) console.log(`RNG Contagion Trace:  ${r.rngContagionDetail}`);
  console.log(`VERDICT:              ${r.verdict}`);
  console.log("======================================================================");

  console.log("\n--- Moving Units (sorted by 1s displacement) ---");
  for (const u of r.movingUnits) {
    const tag =
      u.category === "BIT_EXACT"
        ? "BIT_EXACT"
        : `${u.category}@rel=${u.firstDiffRel} maxErr=${Number.isFinite(u.maxErr) ? u.maxErr.toFixed(6) : "missing"}`;
    console.log(`  ${u.key}: ${u.startPos} -> ${u.endPos} disp=${u.maxDisp.toFixed(3)} [${tag}]`);
  }
}

function printSuiteSummary(results: RoomAuditResult[], safeMode: boolean, totalElapsedMs: number): void {
  console.log("\n=========================================================================================================");
  console.log(`=== Multi-Room Butterfly Audit Summary (${results.length} rooms, Safe Mode=${safeMode ? "ENABLED" : "DISABLED"}, ${(totalElapsedMs / 1000).toFixed(1)}s) ===`);
  console.log("=========================================================================================================");
  const hdr = [
    "Room (Target)".padEnd(28),
    "Frames".padStart(7),
    "fs".padStart(7),
    "rs".padStart(7),
    "nrs".padStart(7),
    "Exact".padStart(6),
    "SubPx".padStart(6),
    "Cosm".padStart(5),
    "Game".padStart(5),
    "Verdict",
  ].join(" | ");
  console.log(hdr);
  console.log("-".repeat(hdr.length + 18));

  for (const r of results) {
    const label = `${r.targetScene} (${r.target})`.slice(0, 28).padEnd(28);
    if (r.verdict === "ERROR") {
      console.log(`${label} | ${"-".padStart(7)} | ${"-".padStart(7)} | ${"-".padStart(7)} | ${"-".padStart(7)} | ${"-".padStart(6)} | ${"-".padStart(6)} | ${"-".padStart(5)} | ${"-".padStart(5)} | ERROR: ${r.errorMessage}`);
      continue;
    }
    const n = r.framesCompared;
    console.log(
      [
        label,
        String(n).padStart(7),
        `${r.metrics.fsMatches}/${n}`.padStart(7),
        `${r.metrics.rsMatches}/${n}`.padStart(7),
        `${r.metrics.nrsMatches}/${n}`.padStart(7),
        String(r.unitCounts.BIT_EXACT).padStart(6),
        String(r.unitCounts.SUBPIXEL_BOX2D).padStart(6),
        String(r.unitCounts.AMPLIFIED_COSMETIC).padStart(5),
        String(r.unitCounts.AMPLIFIED_GAMEPLAY).padStart(5),
        r.verdict,
      ].join(" | ")
    );
  }
  console.log("=========================================================================================================");

  const passExact = results.filter((r) => r.verdict === "PASS_BIT_EXACT").length;
  const passSub = results.filter((r) => r.verdict === "PASS_SUBPIXEL_ONLY").length;
  const warn = results.filter((r) => r.verdict === "WARN_BUTTERFLY_DETECTED").length;
  const err = results.filter((r) => r.verdict === "ERROR").length;
  console.log(`Totals: PASS_BIT_EXACT=${passExact}, PASS_SUBPIXEL_ONLY=${passSub}, WARN_BUTTERFLY_DETECTED=${warn}, ERROR=${err}`);

  for (const r of results) {
    if (r.verdict !== "WARN_BUTTERFLY_DETECTED") continue;
    console.log(`\n[DETAIL WARN] ${r.targetScene} (${r.effectiveTarget}):`);
    if (r.rngContagionDetail) console.log(`  RNG Contagion Trace: ${r.rngContagionDetail}`);
    const gp = r.gameplayDiffUnits;
    for (const u of gp) {
      console.log(
        `  AMPLIFIED_GAMEPLAY: ${u.key} moved=${u.moved ? 1 : 0} ${u.startPos}->${u.endPos} disp=${u.maxDisp.toFixed(3)} firstDiff@rel=${u.firstDiffRel} maxErr=${
          Number.isFinite(u.maxErr) ? u.maxErr.toFixed(6) : "missing"
        }`
      );
    }
  }
}

function printCycleReport(scenes: CycleSceneReport[], safeMode: boolean, totalElapsedMs: number): void {
  console.log("\n=========================================================================================================");
  console.log(`=== Cyclic Cross-Order Audit Summary (${scenes.length} rooms, all same-name occurrences compared pairwise, Safe Mode=${safeMode ? "ENABLED" : "DISABLED"}, ${(totalElapsedMs / 1000).toFixed(1)}s) ===`);
  console.log("=========================================================================================================");

  const hdr = [
    "Scene".padEnd(22),
    "Occs".padStart(5),
    "Pairs".padStart(6),
    "BitEx".padStart(6),
    "SubPx".padStart(6),
    "Warn".padStart(5),
    "Overall Verdict",
  ].join(" | ");
  console.log(hdr);
  console.log("-".repeat(hdr.length + 12));
  for (const s of scenes) {
    console.log(
      [
        s.scene.slice(0, 22).padEnd(22),
        String(s.occurrences.length).padStart(5),
        String(s.pairCount).padStart(6),
        String(s.passBitExact).padStart(6),
        String(s.passSubpixelOnly).padStart(6),
        String(s.warnButterfly).padStart(5),
        s.overallVerdict,
      ].join(" | ")
    );
  }
  console.log("=========================================================================================================");

  for (const s of scenes) {
    console.log(`\n--- Scene: ${s.scene} (${s.targetKey}) [${s.occurrences.length} occurrences, ${s.pairCount} pairs] ---`);
    for (const o of s.occurrences) {
      const seed = extractTokenFast(o.seedLine, " seed=") || "-";
      const err = extractTokenFast(o.tftLine, " errUs=") || "-";
      console.log(
        `  occ ${o.label.padEnd(18)} f0=${String(o.startFrame).padStart(4)} captured=${String(o.framesCaptured).padStart(3)} seed=${seed} tftErrUs=${err}`
      );
    }
    for (const p of s.pairs) {
      const n = p.framesCompared;
      console.log(
        `  pair ${p.labelA.padEnd(18)} vs ${p.labelB.padEnd(18)} | fs=${p.metrics.fsMatches}/${n} rs=${p.metrics.rsMatches}/${n} nrs=${p.metrics.nrsMatches}/${n} | exact=${p.unitCounts.BIT_EXACT} subpx=${p.unitCounts.SUBPIXEL_BOX2D} cosm=${p.unitCounts.AMPLIFIED_COSMETIC} game=${p.unitCounts.AMPLIFIED_GAMEPLAY} | ${p.verdict}`
      );
      if (p.verdict === "WARN_BUTTERFLY_DETECTED") {
        if (p.rngContagionDetail) console.log(`      RNG Trace: ${p.rngContagionDetail}`);
        for (const u of p.gameplayDiffUnits) {
          console.log(
            `      GAMEPLAY: ${u.key} moved=${u.moved ? 1 : 0} ${u.startPos}->${u.endPos} firstDiff@rel=${u.firstDiffRel} maxErr=${
              Number.isFinite(u.maxErr) ? u.maxErr.toFixed(6) : "missing"
            }`
          );
        }
      }
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const targetArg = parseFlag(args, "--target");
  const targetsArg = parseFlag(args, "--targets");
  const suiteArg = parseFlag(args, "--suite");
  const cycleArg = parseFlag(args, "--cycle");
  const hw = computeDefaultJobs();

  if ((!targetArg && !targetsArg && !suiteArg && !cycleArg) || args.includes("--help") || args.includes("-h")) {
    console.log("Usage:");
    console.log("  node tools/sentinel/room-audit.ts --target <Key> [options]");
    console.log("  node tools/sentinel/room-audit.ts --targets <Key1,Key2,...> [options]");
    console.log("  node tools/sentinel/room-audit.ts --suite <default|extended> [options]");
    console.log("  node tools/sentinel/room-audit.ts --cycle <default|K1,K2,K3,K4> [options]");
    console.log("Options:");
    console.log("  --target <Key>           Single teleport key, e.g. Tutorial_01_0 or Abyss_05_{131.96,17.41}");
    console.log("  --targets <K1,K2,...>    Comma-separated list of target teleport keys");
    console.log(`  --suite <name>           Built-in multi-room suite: default (${SUITES.default.length} rooms) | extended (${SUITES.extended.length} rooms)`);
    console.log(`  --cycle <default|keys>   Cyclic rotation + re-entry cross-order audit (ABCDA/BCDAB/CDABC/DABCD; default: ${DEFAULT_CYCLE_ROOMS.join(",")})`);
    console.log("  --detour <Key>           Detour room key for Path B in single/suite mode (default: White_Palace_01_0)");
    console.log("  --save <file.dat>        Fixture savefile for isolated user1.dat (default: tests/fixtures/pre_white_palace_abyss05.dat)");
    console.log("  --base-movie <file.ltm>  Base .ltm movie to boot Slot 1 (or set env HKTAS_BASE_MOVIE)");
    console.log("  --game <exe>             Hollow Knight executable path (auto-discovered via HK_ROOT / Steam libraryfolders.vdf)");
    console.log("  --libtas <bin>           libTAS executable path (auto-discovered via LIBTAS_BIN / PATH)");
    console.log("  --probe-frames <N>       Frames after room entry to compare (default: 100 = 1.00s)");
    console.log(`  --jobs <N>               Concurrent isolated workers (auto default: ${hw.defaultJobs} from ${hw.maxJobs} CPUs / ${hw.freeGiB.toFixed(1)} GiB free; hard cap: ${hw.maxJobs})`);
    console.log("  --cold-boot              Force cold boot per path instead of f=1950/f=2300 savestate snapshot reuse");
    console.log("  --timeout <sec>          Timeout per worker in seconds (default: 180)");
    console.log("  --safe-mode              Explicitly enable Safe Mode (DEFAULT: enabled)");
    console.log("  --no-safe-mode|--unsafe  Disable Safe Mode (skip auto :clean and relax frame/path limits)");
    console.log("  --trace-rng              Enable per-call RNG trace in target rooms to pinpoint contagion sites");
    console.log("  --json-out <file.json>   Optional path to save structured JSON report");
    process.exit(args.includes("--help") || args.includes("-h") ? 0 : 2);
  }

  const disableSafe = args.includes("--no-safe-mode") || args.includes("--unsafe");
  const safeMode = !disableSafe;
  const coldBoot = args.includes("--cold-boot");
  const traceRng = args.includes("--trace-rng");
  const jsonOut = parseFlag(args, "--json-out");
  const detourOverride = parseFlag(args, "--detour");

  const repoRoot = resolveRepoRoot(import.meta.url);
  const autotestScript = path.join(repoRoot, "tools", "sentinel", "autotest.ts");
  const manifestPath = path.join(repoRoot, "docs", "patch-manifest-1.4.3.2.json");

  const gameExe = resolveHkExe(parseFlag(args, "--game"));
  const hkRoot = path.dirname(gameExe);
  const libtasBin = resolveLibtasBin(parseFlag(args, "--libtas"));
  const baseMovie = resolveMoviePath(parseFlag(args, "--base-movie"));
  const saveFile = path.resolve(
    parseFlag(args, "--save") ?? path.join(repoRoot, "tests", "fixtures", "pre_white_palace_abyss05.dat")
  );
  let probeFrames = Number.parseInt(parseFlag(args, "--probe-frames") ?? "100", 10);
  let timeoutSec = Number.parseInt(parseFlag(args, "--timeout") ?? "180", 10);
  let jobs = parseFlag(args, "--jobs") ? Number.parseInt(parseFlag(args, "--jobs")!, 10) : hw.defaultJobs;

  if (!Number.isFinite(probeFrames) || probeFrames < 1) probeFrames = 100;
  if (!Number.isFinite(timeoutSec) || timeoutSec < 30) timeoutSec = 180;
  if (!Number.isFinite(jobs) || jobs < 1) jobs = hw.defaultJobs;
  if (jobs > hw.maxJobs) {
    console.log(`[JOBS] Clamping --jobs from ${jobs} to host CPU count (${hw.maxJobs}).`);
    jobs = hw.maxJobs;
  }

  if (safeMode) {
    console.log("======================================================================");
    console.log("[HKTAS ROOM AUDIT - 安全模式: 已启用 (DEFAULT)]");
    console.log("  1. 命名空间隔离: 每路 worker 独立私有 /tmp tmpfs（零 /tmp/libTAS.socket 冲突）+ PID 树原子回收");
    console.log("  2. 只读保护: 独立沙箱存档 + prevent_savefiles=1，禁止报告写入游戏/存档/libTAS 目录");
    console.log("  3. 干净基线: 自动为目标键附加 :clean（清零 HeroController 跨房速度/朝向残留）");
    console.log(`  4. 统一硬件并发: 自动默认 ${hw.defaultJobs} 路（基于 ${hw.maxJobs} 核 / ${hw.freeGiB.toFixed(1)} GiB 可用内存），唯一硬上限=${hw.maxJobs} 核`);
    console.log("  (如需保留前房速度/超冲带入或放宽帧数/路径限制，请显式传入 --no-safe-mode)");
    console.log("======================================================================");
    if (probeFrames > 300) {
      console.log(`[SAFE MODE] Clamping --probe-frames from ${probeFrames} to 300.`);
      probeFrames = 300;
    }
    if (timeoutSec > 300) {
      console.log(`[SAFE MODE] Clamping --timeout from ${timeoutSec}s to 300s.`);
      timeoutSec = 300;
    }
    if (jsonOut) assertSafeOutPath(jsonOut, hkRoot);
  } else {
    console.log("======================================================================");
    console.log("[HKTAS ROOM AUDIT - 安全模式: 已禁用 (--no-safe-mode)]");
    console.log("  声明: 已关闭 :clean 自动注入与帧数/输出路径上限限制，按原始目标键实测跨房状态带入效应。");
    console.log("  注: 运行仍使用独立临时沙箱与私有 /tmp 命名空间隔离以防止覆盖宿主存档或发生 socket 冲突。");
    console.log("======================================================================");
  }

  if (!baseMovie) {
    throw new Error("Base movie required: pass --base-movie <file.ltm> or set env HKTAS_BASE_MOVIE.");
  }
  if (!fs.existsSync(baseMovie)) throw new Error(`Base movie not found: ${baseMovie}`);
  if (!fs.existsSync(saveFile)) throw new Error(`Save fixture not found: ${saveFile}`);

  const siteMap = traceRng ? loadSiteMap(manifestPath) : new Map<number, string>();
  // Use /dev/shm (outside /tmp) so unshare private /tmp tmpfs never hides ipc.sock / movies / sandboxes
  const shmBase = fs.existsSync("/dev/shm") ? "/dev/shm" : path.join(os.homedir(), ".cache");
  fs.mkdirSync(shmBase, { recursive: true });
  const tmpRoot = fs.mkdtempSync(path.join(shmBase, "hka-"));
  const cleanup = () => {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  };
  process.on("SIGINT", () => {
    cleanup();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(143);
  });

  const suiteStart = Date.now();
  try {
    const sem = new Semaphore(jobs);

    if (cycleArg) {
      const cycleKeys =
        cycleArg === "default"
          ? [...DEFAULT_CYCLE_ROOMS]
          : cycleArg
              .split(",")
              .map((s) => s.trim())
              .filter((s) => s.length > 0);
      if (cycleKeys.length < 2) {
        throw new Error("--cycle requires at least 2 comma-separated room keys (or 'default').");
      }
      console.log(
        `\nCyclic Cross-Order Audit [rooms=${cycleKeys.length}, routes=${cycleKeys.length}, jobs=${jobs}, probeFrames=${probeFrames}, traceRng=${
          traceRng ? "ON" : "OFF"
        }]`
      );
      const { routes, scenes } = await runCycleAudit({
        cycleKeys,
        tmpRoot,
        baseMovie,
        saveFile,
        autotestScript,
        gameExe,
        libtasBin,
        siteMap,
        probeFrames,
        timeoutSec,
        safeMode,
        traceRng,
        sem,
      });
      printCycleReport(scenes, safeMode, Date.now() - suiteStart);

      if (jsonOut) {
        fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
        fs.writeFileSync(
          jsonOut,
          JSON.stringify(
            {
              mode: "cycle",
              safeMode,
              jobs,
              probeFrames,
              elapsedMs: Date.now() - suiteStart,
              routes,
              scenes,
            },
            null,
            2
          ) + "\n",
          "utf8"
        );
        console.log(`\nWrote JSON report -> ${path.resolve(jsonOut)}`);
      }
      return;
    }

    let targets: string[] = [];
    if (suiteArg) {
      const preset = SUITES[suiteArg];
      if (!preset) {
        throw new Error(`Unknown --suite '${suiteArg}'. Available: ${Object.keys(SUITES).join(", ")}`);
      }
      targets.push(...preset);
    }
    if (targetsArg) {
      targets.push(
        ...targetsArg
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0)
      );
    }
    if (targetArg) {
      targets.push(targetArg.trim());
    }
    targets = [...new Set(targets)];
    if (targets.length === 0) {
      throw new Error("No valid target rooms specified.");
    }

    let results: RoomAuditResult[];
    if (coldBoot) {
      console.log(
        `\nQueued ${targets.length} room(s) [mode=cold-boot, jobs=${jobs}, probeFrames=${probeFrames}, traceRng=${traceRng ? "ON" : "OFF"}]: ${targets.join(", ")}`
      );
      results = await Promise.all(
        targets.map((t, idx) =>
          auditSingleRoomColdBoot({
            roomIdx: idx,
            targetArg: t,
            detourOverride,
            tmpRoot,
            baseMovie,
            saveFile,
            autotestScript,
            gameExe,
            libtasBin,
            siteMap,
            probeFrames,
            timeoutSec,
            safeMode,
            traceRng,
            sem,
          })
        )
      );
    } else {
      const workerCount = Math.min(jobs, targets.length);
      const buckets: Array<Array<{ idx: number; targetArg: string }>> = Array.from({ length: workerCount }, () => []);
      for (let i = 0; i < targets.length; i++) {
        buckets[i % workerCount].push({ idx: i, targetArg: targets[i] });
      }
      console.log(
        `\nQueued ${targets.length} room(s) [mode=savestate-reuse, workers=${workerCount}, probeFrames=${probeFrames}, traceRng=${traceRng ? "ON" : "OFF"}]: ${targets.join(", ")}`
      );
      const workerBatches = await Promise.all(
        buckets.map((rooms, wIdx) =>
          auditRoomsWithSavestateReuse({
            workerId: wIdx + 1,
            rooms,
            detourOverride,
            tmpRoot,
            baseMovie,
            saveFile,
            gameExe,
            libtasBin,
            siteMap,
            probeFrames,
            timeoutSec,
            safeMode,
            traceRng,
          })
        )
      );
      results = new Array<RoomAuditResult>(targets.length);
      for (const batch of workerBatches) {
        for (const item of batch) results[item.idx] = item.result;
      }
    }

    if (results.length === 1) {
      printSingleReport(results[0], safeMode);
    } else {
      printSuiteSummary(results, safeMode, Date.now() - suiteStart);
    }

    if (jsonOut) {
      const payload =
        results.length === 1
          ? { mode: "single", safeMode, jobs, ...results[0] }
          : {
              mode: "suite",
              safeMode,
              jobs,
              suite: suiteArg ?? "custom",
              roomsAudited: results.length,
              elapsedMs: Date.now() - suiteStart,
              results,
            };
      fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
      fs.writeFileSync(jsonOut, JSON.stringify(payload, null, 2) + "\n", "utf8");
      console.log(`\nWrote JSON report -> ${path.resolve(jsonOut)}`);
    }
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
