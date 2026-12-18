#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$REPO_ROOT/scripts/common-paths.sh"
HK_ROOT="$(hktas_resolve_hk_root)"
HK_MANAGED_DIR="${HK_MANAGED_DIR:-$HK_ROOT/hollow_knight_Data/Managed}"
MONO_CECIL_DIR="${MONO_CECIL_DIR:-}"
PATCHER_DLL="$REPO_ROOT/tools/HKTAS.Patcher/bin/Release/HKTAS.Patcher.dll"

if [[ ! -f "$PATCHER_DLL" ]]; then
  PATCHER_BUILD_ARGS=(-c Release -nologo)
  [[ -n "$MONO_CECIL_DIR" ]] && PATCHER_BUILD_ARGS+=("-p:MonoCecilDir=$MONO_CECIL_DIR")
  dotnet build "$REPO_ROOT/tools/HKTAS.Patcher/HKTAS.Patcher.csproj" "${PATCHER_BUILD_ARGS[@]}"
fi

dotnet "$PATCHER_DLL" restore "$HK_MANAGED_DIR"
rm -rf "$HK_MANAGED_DIR/Mods/HKDeterministicTAS"
dotnet "$PATCHER_DLL" status "$HK_MANAGED_DIR"
