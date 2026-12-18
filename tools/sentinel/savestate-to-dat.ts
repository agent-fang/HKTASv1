#!/usr/bin/env node
import * as cp from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const HK_AES_KEY = Buffer.from("UKu52ePUBwetZ9wNX88o54dnfKRu0T1l", "utf8");
const BINARY_FORMATTER_HEADER = Buffer.from([
  0x00, 0x01, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0x01, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x06, 0x01, 0x00, 0x00, 0x00,
]);
const BINARY_FORMATTER_END = Buffer.from([0x0b]);

function encode7BitInt(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeDat(saveGameData: Record<string, unknown>): Buffer {
  const jsonText = JSON.stringify(saveGameData);
  const cipher = crypto.createCipheriv("aes-256-ecb", HK_AES_KEY, null);
  const encrypted = Buffer.concat([cipher.update(Buffer.from(jsonText, "utf8")), cipher.final()]);
  const b64 = Buffer.from(encrypted.toString("base64"), "utf8");
  return Buffer.concat([BINARY_FORMATTER_HEADER, encode7BitInt(b64.length), b64, BINARY_FORMATTER_END]);
}

function decodeDat(filePath: string): Record<string, unknown> {
  const buf = fs.readFileSync(filePath);
  let pos = BINARY_FORMATTER_HEADER.length;
  let strLen = 0;
  let shift = 0;
  for (;;) {
    const b = buf[pos++];
    strLen |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  const b64 = buf.subarray(pos, pos + strLen).toString("utf8");
  const dec = crypto.createDecipheriv("aes-256-ecb", HK_AES_KEY, null);
  const plain = Buffer.concat([dec.update(Buffer.from(b64, "base64")), dec.final()]).toString("utf8");
  return JSON.parse(plain) as Record<string, unknown>;
}

function parseFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function main(): void {
  const args = process.argv.slice(2);
  const zipPath = parseFlag(args, "--zip");
  const entry = parseFlag(args, "--entry");
  const jsonPath = parseFlag(args, "--json");
  const outPath = parseFlag(args, "--out");
  const respawnScene = parseFlag(args, "--respawn-scene");
  const respawnMarker = parseFlag(args, "--respawn-marker");
  const respawnTypeStr = parseFlag(args, "--respawn-type");
  const targetVersion = parseFlag(args, "--version") ?? "1.4.3.2";

  if (!outPath || (!jsonPath && (!zipPath || !entry))) {
    console.error("Usage:");
    console.error("  node savestate-to-dat.ts --zip <107_Savestates.zip> --entry <7/savestate4.json> --out <user.dat> [--respawn-scene Abyss_05] [--respawn-marker 'Death Respawn Marker'] [--respawn-type 0]");
    console.error("  node savestate-to-dat.ts --json <savestate.json> --out <user.dat> [...]");
    process.exit(2);
  }

  let rawText: string;
  if (jsonPath) {
    rawText = fs.readFileSync(jsonPath, "utf8");
  } else {
    rawText = cp.execFileSync("unzip", ["-p", zipPath!, entry!], { encoding: "utf8" });
  }
  const parsed = JSON.parse(rawText.replace(/^\uFEFF/, "")) as {
    saveStateIdentifier?: string;
    saveScene?: string;
    savedPd?: Record<string, unknown>;
    savedSd?: Record<string, unknown>;
  };

  if (!parsed.savedPd || !parsed.savedSd) {
    throw new Error("Input JSON does not contain DebugMod savedPd/savedSd fields.");
  }

  const pd: Record<string, unknown> = { ...parsed.savedPd };
  const sd: Record<string, unknown> = { ...parsed.savedSd };

  // Strip 1.5-only PlayerData fields and normalize version to 1.4.3.2
  delete pd.awardAllAchievements;
  pd.version = targetVersion;

  if (respawnScene) pd.respawnScene = respawnScene;
  if (respawnMarker) pd.respawnMarkerName = respawnMarker;
  if (respawnTypeStr !== undefined) pd.respawnType = Number.parseInt(respawnTypeStr, 10);
  if (respawnScene === "Abyss_05" || respawnScene === "Abyss_22") {
    pd.atBench = respawnTypeStr === "1";
    const visited = Array.isArray(pd.scenesVisited) ? (pd.scenesVisited as string[]) : [];
    if (!visited.includes(respawnScene)) {
      visited.push(respawnScene);
      pd.scenesVisited = visited;
    }
  }

  const saveGameData = { playerData: pd, sceneData: sd };
  const encoded = encodeDat(saveGameData);
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, encoded);

  // Round-trip self-check
  const rt = decodeDat(outPath) as { playerData: Record<string, unknown> };
  console.log(`Converted ${entry ?? jsonPath} (${parsed.saveStateIdentifier ?? "-"}) -> ${outPath} (${encoded.length} bytes)`);
  console.log(
    `  version=${rt.playerData.version} respawnScene=${rt.playerData.respawnScene} marker=${rt.playerData.respawnMarkerName} type=${rt.playerData.respawnType} dreamNailUpgraded=${rt.playerData.dreamNailUpgraded} royalCharmState=${rt.playerData.royalCharmState} visitedWhitePalace=${rt.playerData.visitedWhitePalace}`
  );
}

main();
