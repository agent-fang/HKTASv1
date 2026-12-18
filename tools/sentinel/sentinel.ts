#!/usr/bin/env node
import * as fs from "node:fs";
import * as net from "node:net";
import * as readline from "node:readline";

interface FrameRecord {
  frame: number;
  raw: string;
  h: string;
  sc: string;
  fs: string;
  dt: string;
  hx: string;
  hy: string;
  hvx: string;
  hvy: string;
  hs: string;
  rs: string;
  rc: string;
  rfc: string;
  rd: string;
  nrs: string;
  ec: string;
  eh: string;
}

interface RngTraceRecord {
  frame: number;
  seq: number;
  site: number;
  op: string;
  out: string;
  s: string;
}

interface SceneEvent {
  event: string;
  frame: number;
  scene: string;
  fetchFrames?: number;
  activateFrames?: number;
  totalFrames?: number;
  k?: number;
  site?: number;
  raw: string;
}

interface SiteManifestEntry {
  SiteId: number;
  Assembly: string;
  TypeName: string;
  MethodName: string;
  IlOffset: string;
  Category: string;
  OriginalTarget: string;
  HookTarget: string;
}

interface RunSummary {
  frames: Map<number, string>;
  framesMonotonic: boolean;
  rngLinesByFrame: Map<number, string[]>;
  scenes: SceneEvent[];
  errors: string[];
  pauses: string[];
  initLine: string;
}

const F32_BUF = new ArrayBuffer(4);
const F32_VIEW = new DataView(F32_BUF);

// Fast zero-regex extraction of f=<int> from "[HKTAS:FRAME] f=1234 h=..." or "[HKTAS:RNG] f=1234 ..."
function extractFrameNumFast(line: string, startAfterPrefix: number): number {
  if (line.charCodeAt(startAfterPrefix) !== 102 /* 'f' */ || line.charCodeAt(startAfterPrefix + 1) !== 61 /* '=' */) {
    return -1;
  }
  let val = 0;
  let i = startAfterPrefix + 2;
  const len = line.length;
  let digits = 0;
  while (i < len) {
    const ch = line.charCodeAt(i);
    if (ch === 32 /* ' ' */) break;
    const d = ch - 48;
    if (d < 0 || d > 9) return -1;
    val = val * 10 + d;
    digits++;
    i++;
  }
  return digits > 0 ? val : -1;
}

// Fast zero-regex extraction of h=<hex> from "[HKTAS:FRAME] f=<n> h=<16hex> ..."
function extractFrameHashFast(line: string): string {
  const sp1 = line.indexOf(" ", 14);
  if (sp1 < 0) return "";
  if (line.charCodeAt(sp1 + 1) === 104 /* 'h' */ && line.charCodeAt(sp1 + 2) === 61 /* '=' */) {
    const sp2 = line.indexOf(" ", sp1 + 3);
    return sp2 > 0 ? line.slice(sp1 + 3, sp2) : line.slice(sp1 + 3);
  }
  const hIdx = line.indexOf(" h=");
  if (hIdx < 0) return "";
  const sp2 = line.indexOf(" ", hIdx + 3);
  return sp2 > 0 ? line.slice(hIdx + 3, sp2) : line.slice(hIdx + 3);
}

function parseKvLine(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  const parts = line.trim().split(/\s+/);
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf("=");
    if (eq > 0) {
      out[parts[i].slice(0, eq)] = parts[i].slice(eq + 1);
    }
  }
  return out;
}

function parseFrameLine(line: string): FrameRecord | null {
  if (!line.startsWith("[HKTAS:FRAME] ")) return null;
  const kv = parseKvLine(line);
  const frame = Number.parseInt(kv.f ?? "", 10);
  if (!Number.isFinite(frame)) return null;
  return {
    frame,
    raw: line,
    h: kv.h ?? "",
    sc: kv.sc ?? "",
    fs: kv.fs ?? "",
    dt: kv.dt ?? "",
    hx: kv.hx ?? "",
    hy: kv.hy ?? "",
    hvx: kv.hvx ?? "",
    hvy: kv.hvy ?? "",
    hs: kv.hs ?? "",
    rs: kv.rs ?? "",
    rc: kv.rc ?? "",
    rfc: kv.rfc ?? "",
    rd: kv.rd ?? "",
    nrs: kv.nrs ?? "",
    ec: kv.ec ?? "",
    eh: kv.eh ?? "",
  };
}

function parseRngTraceLine(line: string): RngTraceRecord | null {
  if (!line.startsWith("[HKTAS:RNG] ")) return null;
  const kv = parseKvLine(line);
  const frame = Number.parseInt(kv.f ?? "", 10);
  const seq = Number.parseInt(kv.seq ?? "", 10);
  const site = Number.parseInt(kv.site ?? "", 10);
  if (!Number.isFinite(frame) || !Number.isFinite(seq)) return null;
  return {
    frame,
    seq,
    site: Number.isFinite(site) ? site : -1,
    op: kv.op ?? "",
    out: kv.out ?? "",
    s: kv.s ?? "",
  };
}

function parseSceneLine(line: string): SceneEvent | null {
  if (!line.startsWith("[HKTAS:SCENE] ")) return null;
  const kv = parseKvLine(line);
  const frame = Number.parseInt(kv.f ?? "", 10);
  return {
    event: kv.event ?? "",
    frame: Number.isFinite(frame) ? frame : -1,
    scene: kv.scene ?? "-",
    fetchFrames: kv.fetchFrames !== undefined ? Number.parseInt(kv.fetchFrames, 10) : undefined,
    activateFrames: kv.activateFrames !== undefined ? Number.parseInt(kv.activateFrames, 10) : undefined,
    totalFrames: kv.totalFrames !== undefined ? Number.parseInt(kv.totalFrames, 10) : undefined,
    k: kv.k !== undefined ? Number.parseInt(kv.k, 10) : undefined,
    site: kv.site !== undefined ? Number.parseInt(kv.site, 10) : undefined,
    raw: line,
  };
}

function hexBitsToFloat(hex: string): string {
  if (!/^[0-9A-Fa-f]{8}$/.test(hex)) return "NaN";
  F32_VIEW.setUint32(0, Number.parseInt(hex, 16) >>> 0, false);
  return F32_VIEW.getFloat32(0, false).toPrecision(7);
}

function findFirstFieldDiff(exp: FrameRecord, act: FrameRecord): { field: string; expected: string; actual: string } {
  if (exp.sc !== act.sc) return { field: "scene", expected: exp.sc, actual: act.sc };
  if (exp.fs !== act.fs) return { field: "fixedSteps", expected: exp.fs, actual: act.fs };
  if (exp.dt !== act.dt) {
    return {
      field: "deltaTime",
      expected: `${exp.dt} (${hexBitsToFloat(exp.dt)}s)`,
      actual: `${act.dt} (${hexBitsToFloat(act.dt)}s)`,
    };
  }
  if (exp.hx !== act.hx || exp.hy !== act.hy) {
    return {
      field: "heroPos",
      expected: `(${hexBitsToFloat(exp.hx)}, ${hexBitsToFloat(exp.hy)}) [${exp.hx},${exp.hy}]`,
      actual: `(${hexBitsToFloat(act.hx)}, ${hexBitsToFloat(act.hy)}) [${act.hx},${act.hy}]`,
    };
  }
  if (exp.hvx !== act.hvx || exp.hvy !== act.hvy) {
    return {
      field: "heroVel",
      expected: `(${hexBitsToFloat(exp.hvx)}, ${hexBitsToFloat(exp.hvy)}) [${exp.hvx},${exp.hvy}]`,
      actual: `(${hexBitsToFloat(act.hvx)}, ${hexBitsToFloat(act.hvy)}) [${act.hvx},${act.hvy}]`,
    };
  }
  if (exp.hs !== act.hs) return { field: "heroState", expected: exp.hs, actual: act.hs };
  if (exp.rfc !== act.rfc || exp.rc !== act.rc) {
    return {
      field: "rngCalls",
      expected: `total=${exp.rc} frame=+${exp.rfc}`,
      actual: `total=${act.rc} frame=+${act.rfc}`,
    };
  }
  if (exp.rd !== act.rd || exp.rs !== act.rs) {
    return {
      field: "rngState",
      expected: `state=${exp.rs} digest=${exp.rd}`,
      actual: `state=${act.rs} digest=${act.rd}`,
    };
  }
  if (exp.nrs !== act.nrs) return { field: "nativeRngState", expected: exp.nrs, actual: act.nrs };
  if (exp.ec !== act.ec || exp.eh !== act.eh) {
    return {
      field: "enemies",
      expected: `count=${exp.ec} hash=${exp.eh}`,
      actual: `count=${act.ec} hash=${act.eh}`,
    };
  }
  return { field: "hash", expected: exp.h, actual: act.h };
}

function loadManifest(manifestPath?: string): Map<number, SiteManifestEntry> {
  const map = new Map<number, SiteManifestEntry>();
  if (!manifestPath || !fs.existsSync(manifestPath)) return map;
  const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { sites?: SiteManifestEntry[] };
  for (const s of parsed.sites ?? []) {
    map.set(s.SiteId, s);
  }
  return map;
}

// Fast-path loader: stores raw [HKTAS:FRAME] lines keyed by integer frame without splitting all 18 fields.
// Full KV parsing happens lazily ONLY on the first mismatched frame.
function loadRunFile(filePath: string, collectRng = true): RunSummary {
  const summary: RunSummary = {
    frames: new Map(),
    framesMonotonic: true,
    rngLinesByFrame: new Map(),
    scenes: [],
    errors: [],
    pauses: [],
    initLine: "",
  };
  const content = fs.readFileSync(filePath, "utf8");
  const len = content.length;
  let start = 0;
  let lastFrame = -1;

  while (start < len) {
    let end = content.indexOf("\n", start);
    if (end < 0) end = len;
    const lineEnd = end > start && content.charCodeAt(end - 1) === 13 ? end - 1 : end;
    if (lineEnd - start >= 7 && content.startsWith("[HKTAS:", start)) {
      const line = content.slice(start, lineEnd);
      if (line.startsWith("[HKTAS:FRAME] ")) {
        const f = extractFrameNumFast(line, 14);
        if (f >= 0) {
          if (f <= lastFrame) summary.framesMonotonic = false;
          lastFrame = f;
          summary.frames.set(f, line);
        }
      } else if (line.startsWith("[HKTAS:RNG] ")) {
        if (collectRng) {
          const f = extractFrameNumFast(line, 12);
          if (f >= 0) {
            let list = summary.rngLinesByFrame.get(f);
            if (!list) {
              list = [];
              summary.rngLinesByFrame.set(f, list);
            }
            list.push(line);
          }
        }
      } else if (line.startsWith("[HKTAS:SCENE] ")) {
        const sc = parseSceneLine(line);
        if (sc) summary.scenes.push(sc);
      } else if (line.startsWith("[HKTAS:INIT]")) {
        summary.initLine = line;
      } else if (line.startsWith("[HKTAS:ERROR]")) {
        summary.errors.push(line);
      } else if (line.startsWith("[HKTAS:PAUSE]")) {
        summary.pauses.push(line);
      }
    }
    start = end + 1;
  }

  return summary;
}

function sendLibtasIpcPause(socketPath: string): Promise<void> {
  return new Promise((resolve) => {
    const client = net.createConnection(socketPath, () => {
      client.write(JSON.stringify({ id: 1, cmd: "control.pause", paused: true }) + "\n");
      client.end();
      resolve();
    });
    client.on("error", () => resolve());
    client.setTimeout(1000, () => {
      client.destroy();
      resolve();
    });
  });
}

function printSceneSummary(scenes: SceneEvent[]): void {
  const releases = scenes.filter((s) => s.event === "BARRIER_RELEASE");
  const activated = scenes.filter((s) => s.event === "ACTIVATED");
  const skipped = scenes.filter((s) => s.event === "SKIP_UNLOAD_ASSETS");
  console.log(`Scene barrier releases: ${releases.length}, activations: ${activated.length}, skipped UnloadUnusedAssets: ${skipped.length}`);
  for (const a of activated) {
    console.log(`  f=${a.frame} scene=${a.scene} fetchFrames=${a.fetchFrames} (K=${a.k}) activateFrames=${a.activateFrames} totalFrames=${a.totalFrames}`);
  }
}

function runDiff(basePath: string, testPath: string, manifestPath?: string): number {
  const base = loadRunFile(basePath, true);
  const test = loadRunFile(testPath, true);

  console.log(`Baseline: ${basePath} (${base.frames.size} frames, ${base.errors.length} errors)`);
  console.log(`Test run: ${testPath} (${test.frames.size} frames, ${test.errors.length} errors)`);

  if (base.errors.length > 0) console.log(`Baseline errors:\n  ${base.errors.join("\n  ")}`);
  if (test.errors.length > 0) console.log(`Test errors:\n  ${test.errors.join("\n  ")}`);

  printSceneSummary(test.scenes);

  let commonCount = 0;
  let firstCommon = -1;
  let lastCommon = -1;
  let mismatches = 0;
  let firstDiffFrame = -1;

  const inspectPair = (f: number, lineB: string, lineT: string) => {
    commonCount++;
    if (firstCommon < 0) firstCommon = f;
    lastCommon = f;

    // Fast path: identical raw frame lines guarantee identical hash and every field.
    if (lineB === lineT) return;

    const hB = extractFrameHashFast(lineB);
    const hT = extractFrameHashFast(lineT);
    if (hB === hT) return;

    mismatches++;
    if (firstDiffFrame < 0) {
      firstDiffFrame = f;
      const b = parseFrameLine(lineB);
      const t = parseFrameLine(lineT);
      if (!b || !t) return;
      const d = findFirstFieldDiff(b, t);
      console.error(`\n[DESYNC] First divergence at frame ${f}:`);
      console.error(`  firstDiff : ${d.field}`);
      console.error(`  expected  : ${d.expected}`);
      console.error(`  actual    : ${d.actual}`);
      console.error(`  expHash   : ${b.h}`);
      console.error(`  actHash   : ${t.h}`);

      const bRngRaw = base.rngLinesByFrame.get(f) ?? [];
      const tRngRaw = test.rngLinesByFrame.get(f) ?? [];
      if (bRngRaw.length > 0 || tRngRaw.length > 0) {
        const manifest = loadManifest(manifestPath);
        const bRng = bRngRaw.map(parseRngTraceLine).filter((x): x is RngTraceRecord => x !== null);
        const tRng = tRngRaw.map(parseRngTraceLine).filter((x): x is RngTraceRecord => x !== null);
        const maxLen = Math.max(bRng.length, tRng.length);
        for (let i = 0; i < maxLen; i++) {
          const br = bRng[i];
          const tr = tRng[i];
          if (!br || !tr || br.site !== tr.site || br.op !== tr.op || br.out !== tr.out) {
            const siteId = tr?.site ?? br?.site ?? -1;
            const siteMeta = manifest.get(siteId);
            const siteLabel = siteMeta
              ? `${siteMeta.Assembly}::${siteMeta.TypeName}::${siteMeta.MethodName} @ ${siteMeta.IlOffset}`
              : `site#${siteId}`;
            console.error(`  firstRngDiff (call #${i + 1} in frame ${f}):`);
            console.error(`    site     : ${siteLabel}`);
            console.error(`    expected : ${br ? `${br.op} out=${br.out} site=${br.site}` : "<missing>"}`);
            console.error(`    actual   : ${tr ? `${tr.op} out=${tr.out} site=${tr.site}` : "<missing>"}`);
            break;
          }
        }
      }
    }
  };

  if (base.framesMonotonic) {
    for (const [f, lineB] of base.frames) {
      const lineT = test.frames.get(f);
      if (lineT !== undefined) inspectPair(f, lineB, lineT);
    }
  } else {
    const keys = [...base.frames.keys()].sort((a, b) => a - b);
    for (const f of keys) {
      const lineT = test.frames.get(f);
      if (lineT !== undefined) inspectPair(f, base.frames.get(f)!, lineT);
    }
  }

  if (commonCount === 0) {
    console.error("No overlapping frames found between baseline and test run.");
    return 2;
  }

  console.log(`\nCompared ${commonCount} overlapping frames (f=${firstCommon}..${lastCommon}): ${mismatches} mismatches.`);
  return mismatches === 0 && test.errors.length === 0 ? 0 : 1;
}

async function runStream(
  mode: "record" | "verify",
  opts: { out?: string; baseline?: string; ipc?: string; echo?: boolean }
): Promise<number> {
  const baseline = mode === "verify" && opts.baseline ? loadRunFile(opts.baseline, false) : null;
  if (mode === "verify" && !baseline) {
    console.error("Verify mode requires --baseline <file.hktas>");
    return 2;
  }

  const outStream = opts.out ? fs.createWriteStream(opts.out, { encoding: "utf8" }) : null;
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  let frameCount = 0;
  let mismatchCount = 0;
  let errorCount = 0;
  let firstDesyncPrinted = false;
  const scenes: SceneEvent[] = [];

  for await (const line of rl) {
    if (opts.echo) process.stdout.write(line + "\n");
    if (!line.startsWith("[HKTAS:")) continue;
    if (outStream) outStream.write(line + "\n");

    if (line.startsWith("[HKTAS:FRAME] ")) {
      const frame = extractFrameNumFast(line, 14);
      if (frame < 0) continue;
      frameCount++;

      if (baseline) {
        const expLine = baseline.frames.get(frame);
        if (expLine !== undefined && expLine !== line) {
          const expH = extractFrameHashFast(expLine);
          const actH = extractFrameHashFast(line);
          if (expH !== actH) {
            mismatchCount++;
            if (!firstDesyncPrinted) {
              firstDesyncPrinted = true;
              const exp = parseFrameLine(expLine);
              const rec = parseFrameLine(line);
              if (exp && rec) {
                const d = findFirstFieldDiff(exp, rec);
                console.error(
                  `[SENTINEL:DESYNC] f=${rec.frame} firstDiff=${d.field} expected=${d.expected} actual=${d.actual} expHash=${exp.h} actHash=${rec.h}`
                );
              }
              if (opts.ipc) await sendLibtasIpcPause(opts.ipc);
            }
          }
        }
      }
      continue;
    }

    if (line.startsWith("[HKTAS:ERROR]") || line.startsWith("[HKTAS:PAUSE]")) {
      if (line.startsWith("[HKTAS:ERROR]")) errorCount++;
      console.error(line);
      if (opts.ipc) await sendLibtasIpcPause(opts.ipc);
      continue;
    }

    if (line.startsWith("[HKTAS:SCENE] ")) {
      const sc = parseSceneLine(line);
      if (sc) {
        scenes.push(sc);
        if (sc.event === "BARRIER_RELEASE" || sc.event === "ACTIVATED") {
          console.error(line);
        }
      }
    }
  }

  if (outStream) {
    await new Promise<void>((resolve) => outStream.end(resolve));
  }

  console.error(`[SENTINEL:SUMMARY] mode=${mode} frames=${frameCount} mismatches=${mismatchCount} errors=${errorCount}`);
  printSceneSummary(scenes);
  return mismatchCount === 0 && errorCount === 0 ? 0 : 1;
}

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (cmd === "record") {
    const code = await runStream("record", {
      out: parseFlag(args, "--out"),
      ipc: parseFlag(args, "--ipc"),
      echo: args.includes("--echo"),
    });
    process.exit(code);
  }

  if (cmd === "verify") {
    const code = await runStream("verify", {
      baseline: parseFlag(args, "--baseline"),
      out: parseFlag(args, "--out"),
      ipc: parseFlag(args, "--ipc"),
      echo: args.includes("--echo"),
    });
    process.exit(code);
  }

  if (cmd === "diff" && args.length >= 3) {
    const code = runDiff(args[1], args[2], parseFlag(args, "--manifest"));
    process.exit(code);
  }

  console.error("Usage:");
  console.error("  node sentinel.ts record --out <baseline.hktas> [--ipc <sock>] [--echo]");
  console.error("  node sentinel.ts verify --baseline <baseline.hktas> [--out <run.hktas>] [--ipc <sock>] [--echo]");
  console.error("  node sentinel.ts diff <baseline.hktas> <run.hktas> [--manifest <patch-manifest.json>]");
  process.exit(2);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
