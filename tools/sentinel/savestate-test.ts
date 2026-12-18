#!/usr/bin/env node
import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  ensureLua54CompatDir,
  resolveHkExe,
  resolveLibtasBin,
  resolveMoviePath,
  resolveRepoRoot,
  resolveXdgConfigHome,
} from "./paths.ts";

interface IpcMsg {
  id?: number;
  ok?: boolean;
  error?: string;
  event?: string;
  result?: Record<string, unknown>;
  [k: string]: unknown;
}

interface StateSnapshot {
  status: number;
  frame: number;
  paused: boolean;
  loadingSavestate: boolean;
  savestateFrames: number[];
  rerecords: number;
}

class IpcClient {
  private sock: net.Socket;
  private nextId = 1;
  private pending = new Map<number, (m: IpcMsg) => void>();
  private buf = "";

  constructor(sock: net.Socket) {
    this.sock = sock;
    this.sock.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      let start = 0;
      for (;;) {
        const nl = this.buf.indexOf("\n", start);
        if (nl < 0) break;
        const line = this.buf.slice(start, nl).trim();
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
          // Ignore malformed lines
        }
      }
      if (start > 0) this.buf = this.buf.slice(start);
    });
  }

  public request(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 15000): Promise<IpcMsg> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`IPC timeout for ${cmd}`));
      }, timeoutMs);
      this.pending.set(id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      this.sock.write(JSON.stringify({ id, cmd, ...args }) + "\n");
    });
  }

  public async getState(): Promise<StateSnapshot> {
    const resp = await this.request("state");
    const r = (resp.result ?? {}) as Record<string, unknown>;
    return {
      status: Number(r.status ?? 0),
      frame: Math.round(Number(r.frame ?? 0)),
      paused: Boolean(r.paused),
      loadingSavestate: Boolean(r.loadingSavestate),
      savestateFrames: Array.isArray(r.savestateFrames) ? r.savestateFrames.map((x) => Math.round(Number(x))) : [],
      rerecords: Math.round(Number(r.rerecords ?? 0)),
    };
  }

  public close(): void {
    this.sock.end();
    this.sock.destroy();
  }
}

async function connectWithRetry(sockPath: string, timeoutMs = 15000): Promise<IpcClient> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(sockPath)) {
      try {
        const sock = await new Promise<net.Socket>((resolve, reject) => {
          const s = net.createConnection(sockPath, () => resolve(s));
          s.on("error", reject);
        });
        return new IpcClient(sock);
      } catch {
        // Retry
      }
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for IPC socket ${sockPath}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

class SessionRunner {
  public proc: cp.ChildProcess;
  public client!: IpcClient;
  public sockPath: string;
  public rtDir: string;
  public rawStream: fs.WriteStream;
  public currentSegmentLines: string[] = [];
  public allEvents: string[] = [];
  public lastGameFrame = 0;
  public errorLines: string[] = [];
  public name: string;
  private leftover = "";

  constructor(
    name: string,
    libtasBin: string,
    gameExe: string,
    outDir: string
  ) {
    this.name = name;
    this.sockPath = path.join(os.tmpdir(), `hktas-ss-${process.pid}-${name}.sock`);
    if (fs.existsSync(this.sockPath)) fs.unlinkSync(this.sockPath);

    this.rtDir = path.join(os.tmpdir(), `hktas-cage-ss-${process.pid}-${name}`);
    fs.mkdirSync(this.rtDir, { recursive: true, mode: 0o700 });

    const xdgData = path.join(outDir, `xdg-data-${name}`);
    const xdgConfig = path.join(outDir, `xdg-config-${name}`);
    fs.mkdirSync(path.join(xdgData, "libTAS", "states"), { recursive: true });
    fs.mkdirSync(path.join(xdgConfig, "libTAS"), { recursive: true });
    // Copy per-game ini into isolated XDG_CONFIG_HOME and symlink unity3d saves (read-only under prevent_savefiles=1)
    const realIni = path.join(resolveXdgConfigHome(), "libTAS", "hollow_knight.x86_64.ini");
    if (fs.existsSync(realIni)) {
      fs.copyFileSync(realIni, path.join(xdgConfig, "libTAS", "hollow_knight.x86_64.ini"));
    }
    const realUnity = path.join(os.homedir(), ".config", "unity3d");
    const dstUnity = path.join(xdgConfig, "unity3d");
    if (fs.existsSync(realUnity) && !fs.existsSync(dstUnity)) {
      fs.symlinkSync(realUnity, dstUnity);
    }

    const ldPaths: string[] = [];
    if (fs.existsSync("/opt/libtas/compat/sdl2")) ldPaths.push("/opt/libtas/compat/sdl2");
    const luaCompat = ensureLua54CompatDir(outDir);
    if (luaCompat) ldPaths.push(luaCompat);
    if (process.env.LD_LIBRARY_PATH) ldPaths.push(process.env.LD_LIBRARY_PATH);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      XDG_RUNTIME_DIR: this.rtDir,
      XDG_DATA_HOME: xdgData,
      XDG_CONFIG_HOME: xdgConfig,
      WLR_BACKENDS: "headless",
      WLR_LIBINPUT_NO_DEVICES: "1",
      WLR_RENDERER: "pixman",
      __EGL_VENDOR_LIBRARY_FILENAMES: "/usr/share/glvnd/egl_vendor.d/50_mesa.json",
      LP_NUM_THREADS: "1",
      LIBGL_ALWAYS_SOFTWARE: "1",
      QT_QPA_PLATFORM: "xcb",
      SDL_VIDEODRIVER: "x11",
      LIBTAS_SO_PATH: path.join(path.dirname(libtasBin), "libtas.so"),
      LD_LIBRARY_PATH: ldPaths.join(":"),
      HKTAS_ENABLED: "1",
      HKTAS_BARRIER_K: "15",
      HKTAS_CAPTURE_FPS: "0",
      HKTAS_SENTINEL_MODE: "Record",
      HKTAS_FLUSH_STDOUT: "1",
      HKTAS_OUTPUT: "stderr",
    };

    const args = [
      "--",
      libtasBin,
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
      gameExe,
    ];

    this.rawStream = fs.createWriteStream(path.join(outDir, `${name}.raw.log`), { encoding: "utf8" });
    this.proc = cp.spawn("cage", args, {
      cwd: path.dirname(gameExe),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const onChunk = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      this.rawStream.write(text);
      this.leftover += text;
      let start = 0;
      for (;;) {
        const nl = this.leftover.indexOf("\n", start);
        if (nl < 0) break;
        const end = nl > start && this.leftover.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
        const line = this.leftover.slice(start, end);
        start = nl + 1;
        if (line.startsWith("[HKTAS:")) {
          this.currentSegmentLines.push(line);
          if (line.startsWith("[HKTAS:FRAME] ")) {
            const m = /\bf=(\d+)/.exec(line);
            if (m) this.lastGameFrame = Number.parseInt(m[1], 10);
          } else {
            this.allEvents.push(line);
            if (line.startsWith("[HKTAS:ERROR]") || line.startsWith("[HKTAS:PAUSE]")) {
              this.errorLines.push(line);
              console.error(`  [${this.name}] ${line}`);
            } else if (!line.startsWith("[HKTAS:RNG] ")) {
              console.log(`  [${this.name}] ${line}`);
            }
          }
        }
      }
      if (start > 0) this.leftover = this.leftover.slice(start);
    };
    this.proc.stdout?.on("data", onChunk);
    this.proc.stderr?.on("data", onChunk);
  }

  public async start(moviePath: string): Promise<void> {
    this.client = await connectWithRetry(this.sockPath, 15000);
    await this.client.request("movie.open", { path: moviePath });
    await this.client.request("movie.recording", { recording: false });
    await this.client.request("control.fastforward", { on: true });
    await this.client.request("control.start", { args: "-force-gfx-direct" });
  }

  public startNewSegment(): string[] {
    const prev = this.currentSegmentLines;
    this.currentSegmentLines = [];
    return prev;
  }

  public async runUntilPausedAt(targetLibtasFrame: number, timeoutSec = 120): Promise<StateSnapshot> {
    await this.client.request("control.pauseAtFrame", { frame: targetLibtasFrame });
    await this.client.request("control.fastforward", { on: true });
    await this.client.request("control.pause", { paused: false });

    const deadline = Date.now() + timeoutSec * 1000;
    while (Date.now() < deadline) {
      if (this.proc.exitCode !== null) {
        throw new Error(`[${this.name}] process exited early (code=${this.proc.exitCode})`);
      }
      const st = await this.client.getState();
      if (st.paused && st.frame >= targetLibtasFrame && !st.loadingSavestate) {
        await sleep(150); // Let stderr pipe drain
        return st;
      }
      await sleep(150);
    }
    const last = await this.client.getState().catch(() => null);
    throw new Error(`[${this.name}] timed out waiting for frame ${targetLibtasFrame}; last=${JSON.stringify(last)} lastGameFrame=${this.lastGameFrame}`);
  }

  public async saveSlot(slot: number): Promise<number> {
    const before = await this.client.getState();
    await this.client.request("control.save", { slot });
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const st = await this.client.getState();
      const savedFrame = st.savestateFrames[slot - 1] ?? -1;
      if (savedFrame >= 0 && savedFrame === before.frame) {
        console.log(`  [${this.name}] Saved slot ${slot} at libTAS frame=${savedFrame} (gameFrame=${this.lastGameFrame})`);
        return savedFrame;
      }
      await sleep(150);
    }
    throw new Error(`[${this.name}] timed out saving slot ${slot}`);
  }

  public async loadSlot(slot: number, branch = false): Promise<StateSnapshot> {
    const targetFrame = (await this.client.getState()).savestateFrames[slot - 1] ?? -1;
    await this.client.request(branch ? "control.loadBranch" : "control.load", { slot });
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (this.proc.exitCode !== null) {
        throw new Error(`[${this.name}] crashed while loading slot ${slot} (code=${this.proc.exitCode})`);
      }
      const st = await this.client.getState();
      if (!st.loadingSavestate && st.frame === targetFrame) {
        // Ensure paused after load before starting next segment
        if (!st.paused) {
          await this.client.request("control.pause", { paused: true });
        }
        await sleep(200);
        console.log(`  [${this.name}] Loaded ${branch ? "branch " : ""}slot ${slot} -> libTAS frame=${st.frame}, rerecords=${st.rerecords}`);
        return st;
      }
      await sleep(150);
    }
    const last = await this.client.getState().catch(() => null);
    throw new Error(`[${this.name}] timed out loading slot ${slot} (target=${targetFrame}, last=${JSON.stringify(last)})`);
  }

  public async close(): Promise<void> {
    try {
      await this.client?.request("control.stop", {}, 3000);
    } catch {
      // Ignore
    }
    this.client?.close();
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
    await new Promise<void>((r) => this.rawStream.end(r));
    if (fs.existsSync(this.sockPath)) fs.unlinkSync(this.sockPath);
    fs.rmSync(this.rtDir, { recursive: true, force: true });
  }
}

function diffSegment(sentinelPath: string, manifestPath: string, baseFile: string, segFile: string, label: string): number {
  console.log(`\n--- Diff [${label}] vs S1 Straight Baseline ---`);
  const res = cp.spawnSync(process.execPath, [sentinelPath, "diff", baseFile, segFile, "--manifest", manifestPath], {
    stdio: "inherit",
  });
  return res.status ?? 1;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const parseFlag = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
  };
  const moviePath = resolveMoviePath(parseFlag("--movie"));
  if (!moviePath || !fs.existsSync(moviePath)) {
    throw new Error("Base movie required: pass --movie <file.ltm> or set env HKTAS_BASE_MOVIE.");
  }
  const libtasBin = resolveLibtasBin(parseFlag("--libtas"));
  const gameExe = resolveHkExe(parseFlag("--game"));
  const repoRoot = resolveRepoRoot(import.meta.url);
  const sentinelPath = path.join(repoRoot, "tools/sentinel/sentinel.ts");
  const manifestPath = path.join(repoRoot, "docs/patch-manifest-1.4.3.2.json");
  const outDir = path.join(repoRoot, "tmp/savestate_stress");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  let failures = 0;

  // === S1: Straight-through baseline ===
  console.log("========== S1: Straight-Through Baseline (f=1..2080) ==========");
  const baseFile = path.join(outDir, "s1-straight.hktas");
  const s1 = new SessionRunner("s1", libtasBin, gameExe, outDir);
  try {
    await s1.start(moviePath);
    const st = await s1.runUntilPausedAt(2085, 130);
    console.log(`  [s1] Reached libTAS frame=${st.frame}, gameFrame=${s1.lastGameFrame}`);
    fs.writeFileSync(baseFile, s1.startNewSegment().join("\n") + "\n", "utf8");
  } finally {
    await s1.close();
  }

  // === S2 + S4: Gameplay Savestate Multi-Reload + Branch Reload ===
  console.log("\n========== S2 & S4: Gameplay Multi-Slot Reload + LoadBranch ==========");
  const s2 = new SessionRunner("s2", libtasBin, gameExe, outDir);
  try {
    await s2.start(moviePath);
    // Advance to f=1935 (Tutorial_01 gameplay with 6 enemies & active RNG)
    await s2.runUntilPausedAt(1935, 130);
    await s2.saveSlot(1);

    await s2.runUntilPausedAt(2015, 60);
    await s2.saveSlot(2);

    await s2.runUntilPausedAt(2055, 60);
    s2.startNewSegment(); // Discard pre-reload lines

    // Reload #1: slot 1 -> advance to 1995
    await s2.loadSlot(1, false);
    s2.startNewSegment();
    await s2.runUntilPausedAt(1995, 60);
    const seg1File = path.join(outDir, "s2-reload1-slot1.hktas");
    fs.writeFileSync(seg1File, s2.startNewSegment().join("\n") + "\n", "utf8");

    // Reload #2: slot 1 again -> advance to 2040
    await s2.loadSlot(1, false);
    s2.startNewSegment();
    await s2.runUntilPausedAt(2040, 60);
    const seg2File = path.join(outDir, "s2-reload2-slot1.hktas");
    fs.writeFileSync(seg2File, s2.startNewSegment().join("\n") + "\n", "utf8");

    // Reload #3: slot 2 -> advance to 2070
    await s2.loadSlot(2, false);
    s2.startNewSegment();
    await s2.runUntilPausedAt(2070, 60);
    const seg3File = path.join(outDir, "s2-reload3-slot2.hktas");
    fs.writeFileSync(seg3File, s2.startNewSegment().join("\n") + "\n", "utf8");

    // Reload #4 (S4): loadBranch slot 1 -> advance to 2080
    await s2.loadSlot(1, true);
    s2.startNewSegment();
    await s2.runUntilPausedAt(2080, 60);
    const seg4File = path.join(outDir, "s4-loadbranch-slot1.hktas");
    fs.writeFileSync(seg4File, s2.startNewSegment().join("\n") + "\n", "utf8");

    if (diffSegment(sentinelPath, manifestPath, baseFile, seg1File, "S2 Reload #1 (Slot 1)") !== 0) failures++;
    if (diffSegment(sentinelPath, manifestPath, baseFile, seg2File, "S2 Reload #2 (Slot 1 repeat)") !== 0) failures++;
    if (diffSegment(sentinelPath, manifestPath, baseFile, seg3File, "S2 Reload #3 (Slot 2 forward)") !== 0) failures++;
    if (diffSegment(sentinelPath, manifestPath, baseFile, seg4File, "S4 LoadBranch (Slot 1)") !== 0) failures++;
  } finally {
    await s2.close();
  }

  // === S3: Mid-Scene-Transition Savestate (INSIDE K=15 SceneBarrier!) ===
  console.log("\n========== S3: Mid-Scene-Transition Savestate (Inside K=15 Barrier!) ==========");
  const s3 = new SessionRunner("s3", libtasBin, gameExe, outDir);
  try {
    await s3.start(moviePath);
    // Tutorial_01 LOAD_START happens at gameFrame=1879, BARRIER_RELEASE at 1894.
    // Pause at libTAS frame 1890 (right in the middle of Tutorial_01 async load!)
    await s3.runUntilPausedAt(1890, 130);
    await s3.saveSlot(3);

    // Complete load & advance to 1960
    await s3.runUntilPausedAt(1960, 60);
    s3.startNewSegment();

    // Mid-barrier Reload #1 -> finish Tutorial_01 load & play to 2020
    await s3.loadSlot(3, false);
    s3.startNewSegment();
    await s3.runUntilPausedAt(2020, 60);
    const s3Seg1 = path.join(outDir, "s3-midbarrier-reload1.hktas");
    fs.writeFileSync(s3Seg1, s3.startNewSegment().join("\n") + "\n", "utf8");

    // Mid-barrier Reload #2 -> finish Tutorial_01 load AGAIN & play to 2000
    await s3.loadSlot(3, false);
    s3.startNewSegment();
    await s3.runUntilPausedAt(2000, 60);
    const s3Seg2 = path.join(outDir, "s3-midbarrier-reload2.hktas");
    fs.writeFileSync(s3Seg2, s3.startNewSegment().join("\n") + "\n", "utf8");

    if (diffSegment(sentinelPath, manifestPath, baseFile, s3Seg1, "S3 Mid-Barrier Reload #1") !== 0) failures++;
    if (diffSegment(sentinelPath, manifestPath, baseFile, s3Seg2, "S3 Mid-Barrier Reload #2") !== 0) failures++;
  } catch (err) {
    console.error(`[S3 EXCEPTION] ${err instanceof Error ? err.message : String(err)}`);
    failures++;
  } finally {
    await s3.close();
  }

  console.log(`\n========== SAVESTATE STRESS SUITE DONE: failures=${failures} ==========`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
