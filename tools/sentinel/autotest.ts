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
} from "./paths.ts";

interface IpcResponse {
  id?: number;
  ok?: boolean;
  error?: string;
  event?: string;
  frame?: number;
  status?: number;
  [k: string]: unknown;
}

class LibTasIpcClient {
  private sock: net.Socket;
  private nextId = 1;
  private pending = new Map<number, (r: IpcResponse) => void>();
  private buffer = "";
  public onEvent: (ev: IpcResponse) => void = () => {};

  constructor(sock: net.Socket) {
    this.sock = sock;
    this.sock.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      let start = 0;
      for (;;) {
        const nl = this.buffer.indexOf("\n", start);
        if (nl < 0) break;
        const line = this.buffer.slice(start, nl).trim();
        start = nl + 1;
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as IpcResponse;
          if (typeof msg.id === "number" && this.pending.has(msg.id)) {
            const cb = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            cb(msg);
          } else {
            this.onEvent(msg);
          }
        } catch {
          // Ignore non-JSON lines
        }
      }
      if (start > 0) this.buffer = this.buffer.slice(start);
    });
  }

  public request(cmd: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<IpcResponse> {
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
      this.sock.write(JSON.stringify({ id, cmd, ...params }) + "\n");
    });
  }

  public close(): void {
    this.sock.end();
    this.sock.destroy();
  }
}

async function connectWithRetry(socketPath: string, timeoutMs: number): Promise<LibTasIpcClient> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(socketPath)) {
      try {
        const sock = await new Promise<net.Socket>((resolve, reject) => {
          const s = net.createConnection(socketPath, () => resolve(s));
          s.on("error", reject);
        });
        return new LibTasIpcClient(sock);
      } catch {
        // Retry until ready
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for libTAS IPC socket: ${socketPath}`);
}

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function buildLibtasEnv(libtasBin: string, outDir: string, headless: boolean, extra: Record<string, string>): NodeJS.ProcessEnv {
  const backendDir = path.dirname(libtasBin);
  const ldPaths: string[] = [];
  if (fs.existsSync("/opt/libtas/compat/sdl2")) ldPaths.push("/opt/libtas/compat/sdl2");
  const luaCompat = ensureLua54CompatDir(outDir);
  if (luaCompat) ldPaths.push(luaCompat);
  if (process.env.LD_LIBRARY_PATH) ldPaths.push(process.env.LD_LIBRARY_PATH);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LP_NUM_THREADS: process.env.LP_NUM_THREADS ?? "1",
    LIBGL_ALWAYS_SOFTWARE: "1",
    QT_QPA_PLATFORM: "xcb",
    SDL_VIDEODRIVER: "x11",
    LIBTAS_SO_PATH: path.join(backendDir, "libtas.so"),
    LD_LIBRARY_PATH: ldPaths.join(":"),
    HKTAS_ENABLED: process.env.HKTAS_ENABLED ?? "1",
    HKTAS_BARRIER_K: process.env.HKTAS_BARRIER_K ?? "15",
    HKTAS_CAPTURE_FPS: process.env.HKTAS_CAPTURE_FPS ?? "0",
    HKTAS_SENTINEL_MODE: process.env.HKTAS_SENTINEL_MODE ?? "Record",
    HKTAS_FLUSH_STDOUT: process.env.HKTAS_FLUSH_STDOUT ?? "1",
    HKTAS_OUTPUT: "stderr",
    ...extra,
  };

  if (headless) {
    const rtDir = extra.XDG_RUNTIME_DIR ?? path.join(os.tmpdir(), `hktas-cage-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(rtDir, { recursive: true, mode: 0o700 });
    env.XDG_RUNTIME_DIR = rtDir;
    env.WLR_BACKENDS = "headless";
    env.WLR_LIBINPUT_NO_DEVICES = "1";
    env.WLR_RENDERER = "pixman";
    if (fs.existsSync("/usr/share/glvnd/egl_vendor.d/50_mesa.json")) {
      env.__EGL_VENDOR_LIBRARY_FILENAMES = "/usr/share/glvnd/egl_vendor.d/50_mesa.json";
    }
  }
  return env;
}

async function runSingleReplay(opts: {
  runIndex: number;
  totalRuns: number;
  libtasBin: string;
  gameExe: string;
  moviePath: string;
  maxFrames: number;
  timeoutSec: number;
  headless: boolean;
  isolateTmp: boolean;
  cpuCores?: string;
  extraEnv: Record<string, string>;
  outDir: string;
}): Promise<{ outFile: string; rawFile: string; frames: number; errors: number; elapsedMs: number }> {
  const outFile = path.join(opts.outDir, `run-${opts.runIndex}.hktas`);
  const rawFile = path.join(opts.outDir, `run-${opts.runIndex}.raw.log`);

  let isoStageDir: string | null = null;
  let effectiveMoviePath = opts.moviePath;
  let sockPath = path.join(os.tmpdir(), `hktas-ipc-${process.pid}-${opts.runIndex}.sock`);
  let rtOverride: string | undefined;

  if (opts.isolateTmp) {
    const outInTmp = path.resolve(opts.outDir) === "/tmp" || path.resolve(opts.outDir).startsWith("/tmp/");
    const stageBase = outInTmp
      ? fs.mkdtempSync(path.join(fs.existsSync("/dev/shm") ? "/dev/shm" : path.join(os.homedir(), ".cache"), "hktas-iso-"))
      : opts.outDir;
    if (outInTmp) isoStageDir = stageBase;
    sockPath = path.join(stageBase, `ipc-${opts.runIndex}.sock`);
    rtOverride = path.join(stageBase, `rt-${opts.runIndex}`);
    if (effectiveMoviePath === "/tmp" || effectiveMoviePath.startsWith("/tmp/")) {
      const stagedMovie = path.join(stageBase, `movie-${opts.runIndex}.ltm`);
      fs.copyFileSync(effectiveMoviePath, stagedMovie);
      effectiveMoviePath = stagedMovie;
    }
  }
  if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);

  const env = buildLibtasEnv(opts.libtasBin, isoStageDir ?? opts.outDir, opts.headless, {
    HKTAS_MOVIE: effectiveMoviePath,
    ...(rtOverride ? { XDG_RUNTIME_DIR: rtOverride } : {}),
    ...opts.extraEnv,
  });
  const libtasArgs: string[] = [
    "--ipc",
    sockPath,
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
  ];
  if (opts.cpuCores !== undefined) {
    libtasArgs.push("-s", `cpu_cores=${opts.cpuCores}`);
  }
  libtasArgs.push(opts.gameExe);

  const innerCmd = opts.headless ? "cage" : opts.libtasBin;
  const innerArgs = opts.headless ? ["--", opts.libtasBin, ...libtasArgs] : libtasArgs;
  const spawnCmd = opts.isolateTmp ? "bwrap" : innerCmd;
  const spawnArgs = opts.isolateTmp
    ? ["--dev-bind", "/", "/", "--proc", "/proc", "--tmpfs", "/tmp", "--unshare-pid", "--die-with-parent", "--", innerCmd, ...innerArgs]
    : innerArgs;

  console.log(
    `\n=== Replay Run ${opts.runIndex}/${opts.totalRuns} (movie=${path.basename(opts.moviePath)}, targetFrames=${opts.maxFrames}, headless=${opts.headless}, k=${env.HKTAS_BARRIER_K}, LP_NUM_THREADS=${env.LP_NUM_THREADS}) ===`
  );

  const t0 = Date.now();
  const proc = cp.spawn(spawnCmd, spawnArgs, {
    cwd: path.dirname(opts.gameExe),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const outStream = fs.createWriteStream(outFile, { encoding: "utf8" });
  const rawStream = fs.createWriteStream(rawFile, { encoding: "utf8" });
  let capturedFrames = 0;
  let lastFrame = 0;
  let errorCount = 0;
  let leftover = "";
  let notifyDone: (() => void) | null = null;

  const processLine = (line: string) => {
    if (!line.startsWith("[HKTAS:")) return;
    outStream.write(line + "\n");
    if (line.startsWith("[HKTAS:FRAME] ")) {
      capturedFrames++;
      if (line.charCodeAt(14) === 102 /* 'f' */ && line.charCodeAt(15) === 61 /* '=' */) {
        let f = 0;
        let p = 16;
        while (p < line.length) {
          const d = line.charCodeAt(p) - 48;
          if (d < 0 || d > 9) break;
          f = f * 10 + d;
          p++;
        }
        if (p > 16) {
          lastFrame = f;
          if (lastFrame >= opts.maxFrames && notifyDone) notifyDone();
        }
      }
    } else if (line.startsWith("[HKTAS:ERROR]")) {
      errorCount++;
      console.error(`  ${line}`);
    } else if (!line.startsWith("[HKTAS:RNG] ")) {
      console.log(`  ${line}`);
    }
  };

  const onData = (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    rawStream.write(text);
    leftover += text;
    let start = 0;
    for (;;) {
      const nl = leftover.indexOf("\n", start);
      if (nl < 0) break;
      const end = nl > start && leftover.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      processLine(leftover.slice(start, end));
      start = nl + 1;
    }
    if (start > 0) leftover = leftover.slice(start);
  };
  proc.stdout.on("data", onData);
  proc.stderr.on("data", onData);

  let client: LibTasIpcClient | null = null;
  try {
    client = await connectWithRetry(sockPath, 15000);
    await client.request("movie.open", { path: effectiveMoviePath });
    await client.request("movie.recording", { recording: false });
    await client.request("control.fastforward", { on: true });
    await client.request("control.pauseAtFrame", { frame: opts.maxFrames + 5 });
    await client.request("control.start", { args: "-force-gfx-direct" });
    await client.request("control.pause", { paused: false });

    if (lastFrame < opts.maxFrames && proc.exitCode === null) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          notifyDone = null;
          proc.off("close", finish);
          resolve();
        };
        notifyDone = finish;
        const timeoutTimer = setTimeout(finish, opts.timeoutSec * 1000);
        proc.on("close", finish);
        if (lastFrame >= opts.maxFrames || proc.exitCode !== null) finish();
      });
    }

    await client.request("control.stop").catch(() => {});
  } finally {
    client?.close();
    if (proc.exitCode === null) proc.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        if (proc.exitCode === null) proc.kill("SIGKILL");
        resolve();
      }, 3000);
      proc.on("close", () => {
        clearTimeout(t);
        resolve();
      });
    });
    if (leftover.length > 0) processLine(leftover.replace(/\r$/, ""));
    await new Promise<void>((r) => outStream.end(r));
    await new Promise<void>((r) => rawStream.end(r));
    if (fs.existsSync(sockPath)) fs.unlinkSync(sockPath);
    if (opts.headless && env.XDG_RUNTIME_DIR && (env.XDG_RUNTIME_DIR.startsWith(os.tmpdir()) || env.XDG_RUNTIME_DIR.startsWith(opts.outDir) || (isoStageDir && env.XDG_RUNTIME_DIR.startsWith(isoStageDir)))) {
      fs.rmSync(env.XDG_RUNTIME_DIR, { recursive: true, force: true });
    }
    if (isoStageDir) {
      fs.rmSync(isoStageDir, { recursive: true, force: true });
    }
  }

  const elapsedMs = Date.now() - t0;
  console.log(`  Run ${opts.runIndex} done in ${(elapsedMs / 1000).toFixed(1)}s: frames=${capturedFrames}, lastFrame=${lastFrame}, errors=${errorCount}`);
  return { outFile, rawFile, frames: capturedFrames, errors: errorCount, elapsedMs };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const moviePath = resolveMoviePath(parseFlag(args, "--movie"));
  if (!moviePath) {
    console.error("Usage:");
    console.error("  node autotest.ts --movie <file.ltm> [--game <exe>] [--libtas <bin>] [--runs 3] [--jobs 1] [--frames 2400] [--timeout 90] [--headless] [--isolate-tmp] [--cpu-cores 1] [--manifest <json>] [--out-dir <dir>]");
    process.exit(2);
  }
  if (!fs.existsSync(moviePath)) {
    console.error(`Movie file not found: ${moviePath}`);
    process.exit(2);
  }

  const repoRoot = resolveRepoRoot(import.meta.url);
  const gameExe = resolveHkExe(parseFlag(args, "--game"));
  const libtasBin = resolveLibtasBin(parseFlag(args, "--libtas"));
  const runs = Number.parseInt(parseFlag(args, "--runs") ?? "3", 10);
  const maxFrames = Number.parseInt(parseFlag(args, "--frames") ?? "2400", 10);
  const timeoutSec = Number.parseInt(parseFlag(args, "--timeout") ?? "90", 10);
  const headless = args.includes("--headless");
  const isolateTmp = args.includes("--isolate-tmp");
  const jobsArg = Number.parseInt(parseFlag(args, "--jobs") ?? "1", 10);
  const jobs = isolateTmp && Number.isFinite(jobsArg) && jobsArg > 1 ? Math.min(jobsArg, runs) : 1;
  const cpuCores = parseFlag(args, "--cpu-cores");
  const manifestPath = parseFlag(args, "--manifest");
  const outDir = path.resolve(parseFlag(args, "--out-dir") ?? path.join(repoRoot, "tmp", "autotest"));

  fs.mkdirSync(outDir, { recursive: true });
  const results = new Array<Awaited<ReturnType<typeof runSingleReplay>>>(runs);
  let nextIdx = 0;
  const worker = async () => {
    for (;;) {
      const i = ++nextIdx;
      if (i > runs) break;
      results[i - 1] = await runSingleReplay({
        runIndex: i,
        totalRuns: runs,
        libtasBin,
        gameExe,
        moviePath,
        maxFrames,
        timeoutSec,
        headless,
        isolateTmp,
        cpuCores,
        extraEnv: {},
        outDir,
      });
    }
  };
  await Promise.all(Array.from({ length: jobs }, () => worker()));

  const sentinelPath = path.join(repoRoot, "tools", "sentinel", "sentinel.ts");
  let overallExit = 0;
  for (let i = 1; i < results.length; i++) {
    console.log(`\n=== Verifying Run ${i + 1} vs Run 1 ===`);
    const diffArgs = [sentinelPath, "diff", results[0].outFile, results[i].outFile];
    if (manifestPath) diffArgs.push("--manifest", manifestPath);
    const res = cp.spawnSync(process.execPath, diffArgs, { stdio: "inherit" });
    if ((res.status ?? 1) !== 0) overallExit = 1;
  }

  process.exit(overallExit);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
