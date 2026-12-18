#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$REPO_ROOT/scripts/common-paths.sh"
HK_ROOT="$(hktas_resolve_hk_root)"
HK_EXE="${HK_EXE:-$HK_ROOT/hollow_knight.x86_64}"
LIBTAS_BIN="$(hktas_resolve_libtas_bin)"
XDG_CFG="${XDG_CONFIG_HOME:-$HOME/.config}"
XDG_DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
LIBTAS_INI="${LIBTAS_INI:-$XDG_CFG/libTAS/hollow_knight.x86_64.ini}"
SENTINEL_SCRIPT="$REPO_ROOT/tools/sentinel/sentinel.ts"

MODE="passthrough"
OUT_FILE=""
BASELINE_FILE=""
EXTRA_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --record)
      MODE="record"
      OUT_FILE="$2"
      shift 2
      ;;
    --verify)
      MODE="verify"
      BASELINE_FILE="$2"
      shift 2
      ;;
    --out)
      OUT_FILE="$2"
      shift 2
      ;;
    --)
      shift
      EXTRA_ARGS+=("$@")
      break
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

echo "==> Pre-flight checklist"
if [[ ! -f "$HK_ROOT/hollow_knight_Data/Managed/HKTASv1.dll" ]]; then
  echo "[WARN] HKTASv1.dll is not deployed in Managed/. Run scripts/build-and-deploy.sh first." >&2
fi

if [[ -f "$LIBTAS_INI" ]]; then
  for req in "prevent_savefiles=true" "opengl_soft=true" "virtual_steam=true" "gameargs=-force-gfx-direct"; do
    if ! grep -Fq "$req" "$LIBTAS_INI"; then
      echo "[WARN] $LIBTAS_INI missing recommended setting: $req" >&2
    fi
  done
  if grep -Fq "cpu_cores=0" "$LIBTAS_INI"; then
    echo "[NOTE] $LIBTAS_INI has cpu_cores=0 (Unity Enlighten spawns 8 threads); consider cpu_cores=1 if testing thread jitter." >&2
  fi
fi

# Enforce Mesa LLVMpipe single-threaded rasterization and X11/SDL compatibility
export LP_NUM_THREADS="${LP_NUM_THREADS:-1}"
export LIBGL_ALWAYS_SOFTWARE="${LIBGL_ALWAYS_SOFTWARE:-1}"
export QT_QPA_PLATFORM="${QT_QPA_PLATFORM:-xcb}"
export SDL_VIDEODRIVER="${SDL_VIDEODRIVER:-x11}"
export HKTAS_ENABLED="${HKTAS_ENABLED:-1}"
export HKTAS_BARRIER_K="${HKTAS_BARRIER_K:-15}"
export HKTAS_CAPTURE_FPS="${HKTAS_CAPTURE_FPS:-0}"
export HKTAS_SENTINEL_MODE="${HKTAS_SENTINEL_MODE:-Record}"

LIBTAS_DIR="$(dirname "$LIBTAS_BIN")"
if [[ -f "$LIBTAS_DIR/libtas.so" ]]; then
  export LIBTAS_SO_PATH="$LIBTAS_DIR/libtas.so"
fi
if [[ -d "/opt/libtas/compat/sdl2" ]]; then
  export LD_LIBRARY_PATH="/opt/libtas/compat/sdl2${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
fi
if ldd "$LIBTAS_BIN" 2>/dev/null | grep -q "liblua5.4.so.5.4 => not found"; then
  for cand in \
    "${HKTAS_LUA54_COMPAT:-}" \
    "/opt/libtas/compat/lua54/liblua5.4.so.5.4" \
    "/opt/libtas/compat/lua54/liblua5.4.so.0" \
    "$XDG_DATA/libtas/compat/liblua5.4.so.5.4" \
    "$XDG_DATA/libtas/compat/liblua5.4.so.0" \
    "$HOME/.local/share/libtas/compat/liblua5.4.so.5.4" \
    "$HOME/.local/share/libtas/compat/liblua5.4.so.0"; do
    if [[ -n "$cand" && -f "$cand" ]]; then
      COMPAT_LUA_DIR="$REPO_ROOT/tmp/compat_lib"
      mkdir -p "$COMPAT_LUA_DIR"
      ln -sf "$cand" "$COMPAT_LUA_DIR/liblua5.4.so.5.4"
      export LD_LIBRARY_PATH="$COMPAT_LUA_DIR${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
      break
    fi
  done
fi

# Verify shared libraries before launching
if ldd "$LIBTAS_BIN" 2>/dev/null | grep -q "not found"; then
  echo "[ERROR] Missing shared library for $LIBTAS_BIN:" >&2
  ldd "$LIBTAS_BIN" | grep "not found" >&2
  echo "Hint: On Arch Linux after lua 5.5 upgrade, install lua54 (sudo pacman -S lua54) or rebuild libTAS." >&2
  exit 1
fi

echo "==> Launching libTAS with LP_NUM_THREADS=$LP_NUM_THREADS HKTAS_BARRIER_K=$HKTAS_BARRIER_K HKTAS_CAPTURE_FPS=$HKTAS_CAPTURE_FPS"

case "$MODE" in
  record)
    export HKTAS_SENTINEL_MODE="Record"
    "$LIBTAS_BIN" "$HK_EXE" "${EXTRA_ARGS[@]}" 2>&1 | node "$SENTINEL_SCRIPT" record --out "$OUT_FILE" --echo
    ;;
  verify)
    export HKTAS_SENTINEL_MODE="Verify"
    export HKTAS_VERIFY_FILE="$BASELINE_FILE"
    if [[ -n "$OUT_FILE" ]]; then
      "$LIBTAS_BIN" "$HK_EXE" "${EXTRA_ARGS[@]}" 2>&1 | node "$SENTINEL_SCRIPT" verify --baseline "$BASELINE_FILE" --out "$OUT_FILE" --echo
    else
      "$LIBTAS_BIN" "$HK_EXE" "${EXTRA_ARGS[@]}" 2>&1 | node "$SENTINEL_SCRIPT" verify --baseline "$BASELINE_FILE" --echo
    fi
    ;;
  *)
    exec "$LIBTAS_BIN" "$HK_EXE" "${EXTRA_ARGS[@]}"
    ;;
esac
