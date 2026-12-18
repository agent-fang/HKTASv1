#!/usr/bin/env node
import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  resolveHkExe,
  resolveHkRoot,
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
  framesByAbs: Map<number, string>;
  rawLines: string[];
}

interface ParsedUnitVal {
  xh: string;
  yh: string;
  x: number;
  y: number;
  hp: string;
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

const UDLR = "|Kff51:ff52:ff53:ff54|";
const UP = "|Kff52|";
const DOWN = "|Kff54|";
const LEFT = "|Kff51|";
const RIGHT = "|Kff53|";
const TP_CMD = [UDLR, UDLR, UDLR, UP, UP, UP, UDLR, UDLR, UDLR];
const RNG5 = [UDLR, UDLR, UDLR, DOWN, DOWN, DOWN, RIGHT, LEFT, RIGHT, UDLR, UDLR, UDLR];
const RNG11 = [UDLR, UDLR, UDLR, DOWN, DOWN, DOWN, RIGHT, RIGHT, LEFT, RIGHT, UDLR, UDLR, UDLR];
const RNG22 = [UDLR, UDLR, UDLR, DOWN, DOWN, DOWN, LEFT, RIGHT, RIGHT, LEFT, RIGHT, UDLR, UDLR, UDLR];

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

function f32(hex: string): number {
  return Buffer.from(hex, "hex").readFloatBE(0);
}

function parseVal(v: string): ParsedUnitVal {
  const [xy, hp] = v.split(":");
  const [xh, yh] = xy.split(",");
  return { xh, yh, x: f32(xh), y: f32(yh), hp: hp ?? "" };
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

function buildLtm(
  workRoot: string,
  baseMovie: string,
  name: string,
  totalFrames: number,
  annotations: string,
  edits: Array<[number, string[]]>
): string {
  const wdir = path.join(workRoot, `work_${name}`);
  fs.mkdirSync(wdir, { recursive: true });
  cp.execFileSync("tar", ["-xzf", baseMovie, "-C", wdir]);
  const lines = fs.readFileSync(path.join(wdir, "inputs"), "utf8").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  while (lines.length < totalFrames) lines.push("|");
  for (let f = 1950; f < lines.length; f++) lines[f] = "|";
  for (const [start, seq] of edits) {
    for (let i = 0; i < seq.length; i++) lines[start + i] = seq[i];
  }
  fs.writeFileSync(path.join(wdir, "inputs"), lines.join("\n") + "\n", "utf8");
  let cfgIni = fs.readFileSync(path.join(wdir, "config.ini"), "utf8");
  cfgIni = cfgIni.replace(/^frame_count=.*$/m, `frame_count=${totalFrames}`);
  fs.writeFileSync(path.join(wdir, "config.ini"), cfgIni, "utf8");
  fs.writeFileSync(path.join(wdir, "annotations.txt"), annotations, "utf8");
  const ltmPath = path.join(workRoot, `${name}.ltm`);
  cp.execFileSync("tar", ["-czf", ltmPath, "-C", wdir, "inputs", "config.ini", "editor.ini", "annotations.txt"]);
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

function parseProbeSegments(
  lines: string[],
  routeName: string
): Array<{ runId: number; scene: string; probes: Map<number, ProbeFrame> }> {
  const byRun = new Map<number, { runId: number; scene: string; probes: Map<number, ProbeFrame> }>();
  for (const l of lines) {
    if (!l.startsWith("[HKTAS:PROBE] ")) continue;
    const segs = l.split(" | ");
    const hdr = segs[0];
    const runM = /\brun=(\d+)/.exec(hdr);
    const relM = /\brel=(\d+)/.exec(hdr);
    const frameM = /\bf=(\d+)/.exec(hdr);
    const scM = /\bsc=(\S+)/.exec(hdr);
    const tftM = /\btftMs=([0-9.\-+]+)/.exec(hdr);
    const uTftM = /\buTftMs=([0-9.\-+]+)/.exec(hdr);
    if (!runM || !relM || !frameM || !scM) continue;
    const runId = Number(runM[1]);
    const scene = scM[1];
    let seg = byRun.get(runId);
    if (!seg) {
      seg = { runId, scene, probes: new Map<number, ProbeFrame>() };
      byRun.set(runId, seg);
    }
    const units = new Map<string, string>();
    for (let i = 1; i < segs.length; i++) {
      const eq = segs[i].indexOf("=");
      if (eq >= 0) units.set(segs[i].slice(0, eq), segs[i].slice(eq + 1));
    }
    seg.probes.set(Number(relM[1]), {
      frame: Number(frameM[1]),
      tftMs: tftM ? tftM[1] : "-",
      uTftMs: uTftM ? uTftM[1] : "-",
      units,
    });
  }
  return [...byRun.values()].sort((a, b) => a.runId - b.runId);
}

function parseFramesByAbs(lines: string[]): Map<number, string> {
  const m = new Map<number, string>();
  for (const l of lines) {
    const x = /^\[HKTAS:FRAME\] f=(\d+) /.exec(l);
    if (x) m.set(Number(x[1]), l);
  }
  return m;
}

function findNearestTaggedLine(lines: string[], prefix: string, scene: string, refFrame: number): string {
  let best = "";
  let bestDist = Infinity;
  for (const l of lines) {
    if (!l.startsWith(prefix) || !l.includes(`scene=${scene}`)) continue;
    const fm = /\bf=(\d+)/.exec(l);
    if (!fm) continue;
    const f = Number(fm[1]);
    const dist = Math.abs(f - refFrame);
    if (dist <= 5 && dist < bestDist) {
      bestDist = dist;
      best = l;
    }
  }
  return best;
}

function getField(line: string, key: string): string {
  const m = new RegExp(`\\b${key}=(\\S+)`).exec(line);
  return m ? m[1] : "";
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

  const unitStartA = new Map<string, string>();
  const unitEndA = new Map<string, string>();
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

    const fA = segA.framesByAbs.get(pA.frame) ?? "";
    const fB = segB.framesByAbs.get(pB.frame) ?? "";
    if (getField(fA, "fs") === getField(fB, "fs")) fsMatches++;
    if (getField(fA, "rs") === getField(fB, "rs")) rsMatches++;
    else if (firstRngDiffRel < 0) firstRngDiffRel = rel;
    if (getField(fA, "nrs") === getField(fB, "nrs")) nrsMatches++;
    if (getField(fA, "eh") === getField(fB, "eh")) ehMatches++;

    const allKeys = new Set<string>([...pA.units.keys(), ...pB.units.keys()]);
    let frameExact = true;
    for (const k of allKeys) {
      const vA = pA.units.get(k);
      const vB = pB.units.get(k);
      if (vA) {
        if (!unitStartA.has(k)) unitStartA.set(k, vA);
        unitEndA.set(k, vA);
        const s = parseVal(unitStartA.get(k)!);
        const c = parseVal(vA);
        const d = Math.hypot(c.x - s.x, c.y - s.y);
        if (d > (unitMaxDistA.get(k) ?? 0)) unitMaxDistA.set(k, d);
        if (vA !== unitStartA.get(k)) unitMoved.add(k);
      }
      if (vA !== vB) {
        frameExact = false;
        const err = vA && vB ? Math.hypot(parseVal(vA).x - parseVal(vB).x, parseVal(vA).y - parseVal(vB).y) : Infinity;
        if (!unitFirstDiff.has(k)) unitFirstDiff.set(k, rel);
        if (!unitMaxErr.has(k) || err > unitMaxErr.get(k)!) unitMaxErr.set(k, err);
      }
    }
    if (frameExact) bitExactFrames++;
  }

  const summaries: UnitDiffSummary[] = [];
  for (const k of unitStartA.keys()) {
    const err = unitMaxErr.get(k) ?? 0;
    const firstRel = unitFirstDiff.get(k) ?? -1;
    let category: UnitDiffSummary["category"] = "BIT_EXACT";
    if (firstRel >= 0) {
      if (err <= 1e-4) category = "SUBPIXEL_BOX2D";
      else if (isCosmeticUnitKey(k)) category = "AMPLIFIED_COSMETIC";
      else category = "AMPLIFIED_GAMEPLAY";
    }
    const s = parseVal(unitStartA.get(k)!);
    const e = parseVal(unitEndA.get(k)!);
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
    BIT_EXACT: summaries.filter((s) => s.category === "BIT_EXACT").length,
    SUBPIXEL_BOX2D: summaries.filter((s) => s.category === "SUBPIXEL_BOX2D").length,
    AMPLIFIED_COSMETIC: summaries.filter((s) => s.category === "AMPLIFIED_COSMETIC").length,
    AMPLIFIED_GAMEPLAY: summaries.filter((s) => s.category === "AMPLIFIED_GAMEPLAY").length,
  };

  const totalCompared = maxRel + 1;
  let verdict: Verdict = "PASS_SUBPIXEL_ONLY";
  if (
    countByCat.AMPLIFIED_GAMEPLAY > 0 ||
    rsMatches < totalCompared ||
    fsMatches < totalCompared ||
    nrsMatches < totalCompared
  ) {
    verdict = "WARN_BUTTERFLY_DETECTED";
  } else if (countByCat.SUBPIXEL_BOX2D === 0 && countByCat.AMPLIFIED_COSMETIC === 0) {
    verdict = "PASS_BIT_EXACT";
  }

  let rngContagionDetail: string | null = null;
  if (traceRng && firstRngDiffRel >= 0 && siteMap.size > 0) {
    const fA = segA.probes.get(firstRngDiffRel)?.frame ?? -1;
    const fB = segB.probes.get(firstRngDiffRel)?.frame ?? -1;
    const getSites = (lines: string[], targetF: number) =>
      lines
        .filter((l) => l.startsWith(`[HKTAS:RNG] f=${targetF} `) || l.startsWith(`[HKTAS:RNG] f=${targetF - 1} `))
        .map((l) => {
          const fm = /\bf=(\d+)/.exec(l);
          const sm = /\bsite=(\d+)/.exec(l);
          const sid = sm ? Number(sm[1]) : -1;
          const tag = fm && Number(fm[1]) === targetF - 1 ? "pre:" : "";
          return `${tag}${sid}(${siteMap.get(sid) ?? "?"})`;
        });
    const listA = getSites(segA.rawLines, fA);
    const listB = getSites(segB.rawLines, fB);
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

async function auditSingleRoom(opts: {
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

    const segsA = parseProbeSegments(linesA, "PathA").filter((s) => s.scene === targetScene);
    const segsB = parseProbeSegments(linesB, "PathB").filter((s) => s.scene === targetScene);
    if (segsA.length === 0 || segsB.length === 0) {
      throw new Error(`Target scene '${targetScene}' was never captured by EntityProbe (A=${segsA.length}, B=${segsB.length}).`);
    }

    const lastA = segsA[segsA.length - 1];
    const lastB = segsB[segsB.length - 1];
    const f0A = lastA.probes.get(0)?.frame ?? 0;
    const f0B = lastB.probes.get(0)?.frame ?? 0;
    const seedLineA = findNearestTaggedLine(linesA, "[HKTAS:RNG_SEED]", targetScene, f0A);
    const seedLineB = findNearestTaggedLine(linesB, "[HKTAS:RNG_SEED]", targetScene, f0B);
    const tftLineA = findNearestTaggedLine(linesA, "[HKTAS:TFT]", targetScene, f0A);
    const tftLineB = findNearestTaggedLine(linesB, "[HKTAS:TFT]", targetScene, f0B);

    const cmp = compareProbeRuns(
      {
        label: "PathA",
        routeName: "PathA",
        hopIndex: 1,
        isReentry: false,
        runId: lastA.runId,
        scene: targetScene,
        seedLine: seedLineA,
        tftLine: tftLineA,
        probes: lastA.probes,
        framesByAbs: parseFramesByAbs(linesA),
        rawLines: linesA,
      },
      {
        label: "PathB",
        routeName: "PathB",
        hopIndex: 2,
        isReentry: false,
        runId: lastB.runId,
        scene: targetScene,
        seedLine: seedLineB,
        tftLine: tftLineB,
        probes: lastB.probes,
        framesByAbs: parseFramesByAbs(linesB),
        rawLines: linesB,
      },
      opts.probeFrames,
      opts.traceRng,
      opts.siteMap
    );

    return {
      target: opts.targetArg,
      effectiveTarget,
      targetScene,
      detour: detourKey,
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
      elapsedMs: Date.now() - t0,
    };
  } catch (err) {
    return {
      target: opts.targetArg,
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
      elapsedMs: Date.now() - t0,
    };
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
    // Optional pre-entry RNG perturbation on non-first routes
    if (r > 0) {
      edits.push([cursor - 20, rngPatterns[(r - 1) % rngPatterns.length]]);
    }
    for (let h = 0; h <= n; h++) {
      edits.push([cursor, TP_CMD]);
      if (h < n) {
        // Insert an RNG mutate right before the next teleport on alternating hops to scramble pre-entry RNG state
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

  // Group captured occurrences by scene name
  const byScene = new Map<string, ProbeRunSegment[]>();
  for (const s of uniqueScenes) byScene.set(s, []);

  for (const { rd, lines } of routeOutputs) {
    const framesByAbs = parseFramesByAbs(lines);
    const segs = parseProbeSegments(lines, rd.routeName);
    const seenInRoute = new Set<string>();
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (!byScene.has(seg.scene)) continue;
      const isReentry = seenInRoute.has(seg.scene);
      seenInRoute.add(seg.scene);
      const hopIndex = i + 1;
      const f0 = seg.probes.get(0)?.frame ?? 0;
      const seedLine = findNearestTaggedLine(lines, "[HKTAS:RNG_SEED]", seg.scene, f0);
      const tftLine = findNearestTaggedLine(lines, "[HKTAS:TFT]", seg.scene, f0);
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
        framesByAbs,
        rawLines: lines,
      });
    }
  }

  const sceneReports: CycleSceneReport[] = [];
  for (let idx = 0; idx < opts.cycleKeys.length; idx++) {
    const scene = sceneNames[idx];
    const occs = byScene.get(scene) ?? [];
    // Sort so hop #1 (direct first entry) comes first, then #2..#n, then re-entry last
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
      const seedM = /\bseed=([0-9A-F]+)/.exec(o.seedLine);
      const errM = /\berrUs=([0-9.\-+]+)/.exec(o.tftLine);
      console.log(
        `  occ ${o.label.padEnd(18)} f0=${String(o.startFrame).padStart(4)} captured=${String(o.framesCaptured).padStart(3)} seed=${
          seedM ? seedM[1] : "-"
        } tftErrUs=${errM ? errM[1] : "-"}`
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
    console.log("  --timeout <sec>          Timeout per worker in seconds (default: 180)");
    console.log("  --safe-mode              Explicitly enable Safe Mode (DEFAULT: enabled)");
    console.log("  --no-safe-mode|--unsafe  Disable Safe Mode (skip auto :clean and relax frame/path limits)");
    console.log("  --trace-rng              Enable per-call RNG trace in target rooms to pinpoint contagion sites");
    console.log("  --json-out <file.json>   Optional path to save structured JSON report");
    process.exit(targetArg || targetsArg || suiteArg || cycleArg ? 0 : 2);
  }

  const disableSafe = args.includes("--no-safe-mode") || args.includes("--unsafe");
  const safeMode = !disableSafe;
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

    console.log(
      `\nQueued ${targets.length} room(s) [jobs=${jobs}, probeFrames=${probeFrames}, traceRng=${traceRng ? "ON" : "OFF"}]: ${targets.join(", ")}`
    );
    const results = await Promise.all(
      targets.map((t, idx) =>
        auditSingleRoom({
          roomIdx: idx,
          targetArg: t,
          detourOverride,
          tmpRoot,
          baseMovie,
          saveFile,
          autotestScript,
          siteMap,
          probeFrames,
          timeoutSec,
          safeMode,
          traceRng,
          sem,
        })
      )
    );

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
