#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$REPO_ROOT/scripts/common-paths.sh"
HK_ROOT="$(hktas_resolve_hk_root)"
HK_MANAGED_DIR="${HK_MANAGED_DIR:-$HK_ROOT/hollow_knight_Data/Managed}"
MONO_CECIL_DIR="${MONO_CECIL_DIR:-}"
MANIFEST_OUT="${MANIFEST_OUT:-$REPO_ROOT/tmp/patch-manifest-1.4.3.2.json}"

if [[ ! -d "$HK_MANAGED_DIR" ]]; then
  echo "[ERROR] Hollow Knight Managed directory not found: $HK_MANAGED_DIR" >&2
  exit 1
fi

echo "==> Building HKTASv1 (net35, Release)..."
dotnet build "$REPO_ROOT/src/HKTASv1/HKTASv1.csproj" -c Release -nologo -p:HKManagedDir="$HK_MANAGED_DIR"

echo "==> Building HKTAS.Patcher (net8.0, Release)..."
PATCHER_BUILD_ARGS=(-c Release -nologo)
if [[ -n "$MONO_CECIL_DIR" ]]; then
  PATCHER_BUILD_ARGS+=("-p:MonoCecilDir=$MONO_CECIL_DIR")
fi
dotnet build "$REPO_ROOT/tools/HKTAS.Patcher/HKTAS.Patcher.csproj" "${PATCHER_BUILD_ARGS[@]}"

MOD_DLL="$REPO_ROOT/src/HKTASv1/bin/Release/HKTASv1.dll"
PATCHER_DLL="$REPO_ROOT/tools/HKTAS.Patcher/bin/Release/HKTAS.Patcher.dll"

echo "==> Weaving hooks and deploying HKTASv1.dll to $HK_MANAGED_DIR ..."
mkdir -p "$(dirname "$MANIFEST_OUT")"
dotnet "$PATCHER_DLL" patch "$HK_MANAGED_DIR" "$MOD_DLL" "$MANIFEST_OUT"

MOD_MIRROR_DIR="$HK_MANAGED_DIR/Mods/HKDeterministicTAS"
mkdir -p "$MOD_MIRROR_DIR"
cp -f "$MOD_DLL" "$MOD_MIRROR_DIR/HKTASv1.dll"
cp -f "$REPO_ROOT/HKTASv1.ini.example" "$MOD_MIRROR_DIR/HKTASv1.ini.example"
if [[ -f "$REPO_ROOT/HKTASv1.teleports.ini" ]]; then
  cp -f "$REPO_ROOT/HKTASv1.teleports.ini" "$MOD_MIRROR_DIR/HKTASv1.teleports.ini"
  if [[ ! -f "$HK_ROOT/HKTASv1.teleports.ini" ]]; then
    cp "$REPO_ROOT/HKTASv1.teleports.ini" "$HK_ROOT/HKTASv1.teleports.ini"
    echo "==> Created default teleport KV table: $HK_ROOT/HKTASv1.teleports.ini"
  fi
fi
if [[ ! -f "$HK_ROOT/HKTASv1.ini" ]]; then
  cp "$REPO_ROOT/HKTASv1.ini.example" "$HK_ROOT/HKTASv1.ini"
  echo "==> Created default config: $HK_ROOT/HKTASv1.ini"
fi

echo "==> Deployment complete. Current Managed status:"
dotnet "$PATCHER_DLL" status "$HK_MANAGED_DIR"
