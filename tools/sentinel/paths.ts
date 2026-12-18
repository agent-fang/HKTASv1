import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export function resolveXdgConfigHome(): string {
  const envVal = process.env.XDG_CONFIG_HOME?.trim();
  return envVal ? path.resolve(envVal) : path.join(os.homedir(), ".config");
}

export function resolveXdgDataHome(): string {
  const envVal = process.env.XDG_DATA_HOME?.trim();
  return envVal ? path.resolve(envVal) : path.join(os.homedir(), ".local", "share");
}

export function resolveRepoRoot(importMetaUrl: string): string {
  let dir = path.dirname(fileURLToPath(importMetaUrl));
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, "Makefile")) && fs.existsSync(path.join(dir, "src", "HKTASv1"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(path.dirname(fileURLToPath(importMetaUrl)), "../..");
}

function parseSteamLibraryFolders(vdfPath: string): string[] {
  if (!fs.existsSync(vdfPath)) return [];
  try {
    const content = fs.readFileSync(vdfPath, "utf8");
    const libs: string[] = [];
    const re = /"path"\s+"([^"]+)"/g;
    for (;;) {
      const m = re.exec(content);
      if (!m) break;
      libs.push(m[1].replace(/\\\\/g, "\\"));
    }
    return libs;
  } catch {
    return [];
  }
}

export function resolveHkRoot(overrideRoot?: string): string {
  if (overrideRoot && overrideRoot.trim().length > 0) {
    return path.resolve(overrideRoot.trim());
  }
  if (process.env.HK_ROOT && process.env.HK_ROOT.trim().length > 0) {
    return path.resolve(process.env.HK_ROOT.trim());
  }
  if (process.env.HK_EXE && process.env.HK_EXE.trim().length > 0) {
    return path.dirname(path.resolve(process.env.HK_EXE.trim()));
  }
  if (process.env.HK_MANAGED_DIR && process.env.HK_MANAGED_DIR.trim().length > 0) {
    return path.resolve(process.env.HK_MANAGED_DIR.trim(), "../..");
  }

  const home = os.homedir();
  const xdgData = resolveXdgDataHome();
  const steamRoots = [
    path.join(xdgData, "Steam"),
    path.join(home, ".local", "share", "Steam"),
    path.join(home, ".steam", "steam"),
    path.join(home, ".var", "app", "com.valvesoftware.Steam", ".local", "share", "Steam"),
  ];

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (p: string) => {
    const abs = path.resolve(p);
    if (!seen.has(abs)) {
      seen.add(abs);
      candidates.push(abs);
    }
  };

  for (const sr of steamRoots) {
    addCandidate(path.join(sr, "steamapps", "common", "Hollow Knight"));
    for (const lib of parseSteamLibraryFolders(path.join(sr, "steamapps", "libraryfolders.vdf"))) {
      addCandidate(path.join(lib, "steamapps", "common", "Hollow Knight"));
    }
  }
  addCandidate(path.join(home, "GOG Games", "Hollow Knight", "game"));

  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, "hollow_knight_Data", "Managed")) ||
      fs.existsSync(path.join(dir, "hollow_knight.x86_64"))
    ) {
      return dir;
    }
  }

  return candidates[0];
}

export function resolveHkExe(overrideExe?: string, overrideRoot?: string): string {
  if (overrideExe && overrideExe.trim().length > 0) return path.resolve(overrideExe.trim());
  if (process.env.HK_EXE && process.env.HK_EXE.trim().length > 0) return path.resolve(process.env.HK_EXE.trim());
  return path.join(resolveHkRoot(overrideRoot), "hollow_knight.x86_64");
}

export function resolveHkDataDir(overrideDataDir?: string, overrideRoot?: string): string {
  if (overrideDataDir && overrideDataDir.trim().length > 0) return path.resolve(overrideDataDir.trim());
  if (process.env.HK_MANAGED_DIR && process.env.HK_MANAGED_DIR.trim().length > 0) {
    return path.resolve(process.env.HK_MANAGED_DIR.trim(), "..");
  }
  return path.join(resolveHkRoot(overrideRoot), "hollow_knight_Data");
}

function findInPath(binName: string): string | null {
  const envPath = process.env.PATH ?? "";
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const full = path.join(dir, binName);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      // Continue searching
    }
  }
  return null;
}

export function resolveLibtasBin(overrideBin?: string): string {
  if (overrideBin && overrideBin.trim().length > 0) return path.resolve(overrideBin.trim());
  if (process.env.LIBTAS_BIN && process.env.LIBTAS_BIN.trim().length > 0) {
    return path.resolve(process.env.LIBTAS_BIN.trim());
  }

  const xdgData = resolveXdgDataHome();
  const home = os.homedir();
  const preferred = [
    path.join(xdgData, "libtas", "usr", "bin", "libTAS"),
    path.join(home, ".local", "share", "libtas", "usr", "bin", "libTAS"),
    findInPath("libTAS") ?? "",
    "/opt/libtas/bin/libTAS",
    "/usr/local/bin/libTAS",
    "/usr/bin/libTAS",
  ].filter((p) => p.length > 0);

  for (const cand of preferred) {
    try {
      fs.accessSync(cand, fs.constants.X_OK);
      return cand;
    } catch {
      // Continue
    }
  }

  return preferred[0] ?? "libTAS";
}

export function resolveMoviePath(cliOverride?: string): string {
  const raw = cliOverride?.trim() || process.env.HKTAS_BASE_MOVIE?.trim() || process.env.HKTAS_MOVIE?.trim() || "";
  return raw ? path.resolve(raw) : "";
}

export function ensureLua54CompatDir(outDir: string): string | null {
  if (fs.existsSync("/usr/lib/liblua5.4.so.5.4") || fs.existsSync("/usr/lib64/liblua5.4.so.5.4")) return null;
  const xdgData = resolveXdgDataHome();
  const home = os.homedir();
  const candidates = [
    process.env.HKTAS_LUA54_COMPAT?.trim() ?? "",
    "/opt/libtas/compat/lua54/liblua5.4.so.5.4",
    "/opt/libtas/compat/lua54/liblua5.4.so.0",
    path.join(xdgData, "libtas", "compat", "liblua5.4.so.5.4"),
    path.join(xdgData, "libtas", "compat", "liblua5.4.so.0"),
    path.join(home, ".local", "share", "libtas", "compat", "liblua5.4.so.5.4"),
    path.join(home, ".local", "share", "libtas", "compat", "liblua5.4.so.0"),
  ].filter((p) => p.length > 0);

  for (const src of candidates) {
    if (fs.existsSync(src)) {
      const dir = path.join(outDir, "compat_lib");
      fs.mkdirSync(dir, { recursive: true });
      const link = path.join(dir, "liblua5.4.so.5.4");
      try {
        if (fs.existsSync(link)) fs.unlinkSync(link);
        fs.symlinkSync(src, link);
      } catch {
        // Ignore race
      }
      return dir;
    }
  }
  return null;
}
