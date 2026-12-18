#!/usr/bin/env bash
# Shared portable path discovery for Hollow Knight and libTAS.

hktas_resolve_hk_root() {
  if [[ -n "${HK_ROOT:-}" ]]; then
    printf '%s\n' "$HK_ROOT"
    return 0
  fi
  if [[ -n "${HK_EXE:-}" ]]; then
    dirname "$HK_EXE"
    return 0
  fi
  if [[ -n "${HK_MANAGED_DIR:-}" ]]; then
    (cd "$HK_MANAGED_DIR/../.." 2>/dev/null && pwd) && return 0
  fi

  local xdg_data="${XDG_DATA_HOME:-$HOME/.local/share}"
  local steam_roots=(
    "$xdg_data/Steam"
    "$HOME/.local/share/Steam"
    "$HOME/.steam/steam"
    "$HOME/.var/app/com.valvesoftware.Steam/.local/share/Steam"
  )
  local candidates=()
  local sr vdf lib

  for sr in "${steam_roots[@]}"; do
    candidates+=("$sr/steamapps/common/Hollow Knight")
    vdf="$sr/steamapps/libraryfolders.vdf"
    if [[ -f "$vdf" ]]; then
      while IFS= read -r lib; do
        [[ -n "$lib" ]] && candidates+=("$lib/steamapps/common/Hollow Knight")
      done < <(sed -nE 's/^[[:space:]]*"path"[[:space:]]+"([^"]+)".*/\1/p' "$vdf")
    fi
  done
  candidates+=("$HOME/GOG Games/Hollow Knight/game")

  local dir
  for dir in "${candidates[@]}"; do
    if [[ -d "$dir/hollow_knight_Data/Managed" || -f "$dir/hollow_knight.x86_64" ]]; then
      printf '%s\n' "$dir"
      return 0
    fi
  done

  printf '%s\n' "$xdg_data/Steam/steamapps/common/Hollow Knight"
}

hktas_resolve_libtas_bin() {
  if [[ -n "${LIBTAS_BIN:-}" ]]; then
    printf '%s\n' "$LIBTAS_BIN"
    return 0
  fi

  local xdg_data="${XDG_DATA_HOME:-$HOME/.local/share}"
  local in_path
  in_path="$(command -v libTAS 2>/dev/null || true)"
  local candidates=(
    "$xdg_data/libtas/usr/bin/libTAS"
    "$HOME/.local/share/libtas/usr/bin/libTAS"
    "$in_path"
    "/opt/libtas/bin/libTAS"
    "/usr/local/bin/libTAS"
    "/usr/bin/libTAS"
  )
  local cand
  for cand in "${candidates[@]}"; do
    if [[ -n "$cand" && -x "$cand" ]]; then
      printf '%s\n' "$cand"
      return 0
    fi
  done

  printf '%s\n' "libTAS"
}
