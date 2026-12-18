using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Reflection;

namespace HKTASv1
{
    public enum SentinelMode
    {
        Off = 0,
        Record = 1,
        Verify = 2
    }

    public sealed class ModConfig
    {
        public bool Enabled = true;
        public int BarrierK = 15;
        public int CaptureFramerate = 0; // 0 preserves libTAS variable framerate and {f_n} TFT rates
        public bool SkipUnloadUnusedAssets = true;
        public bool DeterministicSceneGc = true;
        public bool ForceSceneGcValue = true;
        public ulong BaseSeed = 0x484B544153763101UL; // "HKTASv1\x01"
        public bool ReseedOnSceneActivation = true;
        public bool RngTrace = false;
        public int RngTraceStartFrame = 0;
        public int RngTraceEndFrame = int.MaxValue;
        public SentinelMode Sentinel = SentinelMode.Record;
        public string VerifyBaselinePath = string.Empty;
        public bool PauseOnError = true;
        public bool FlushStdoutEveryFrame = false;
        public string OutputStream = "stderr"; // stderr bypasses Unity 2017 Player.log freopen(stdout)
        public bool TeleportEnabled = false;
        public string TeleportKvPath = string.Empty;
        public string TeleportQueuePath = string.Empty;
        public bool RngMutateEnabled = true;
        public bool RoomTftAlign = true;
        public int RoomTftNumerator = 163; // 163 / 2^13 = 163/8192 s = 19.8974609375 ms (exact binary)
        public int RoomTftShift = 13;
        public string LoadedConfigPath = string.Empty;

        public static ModConfig Load()
        {
            ModConfig cfg = new ModConfig();
            Dictionary<string, string> fileValues = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

            string configPath = ResolveConfigPath();
            if (!string.IsNullOrEmpty(configPath) && File.Exists(configPath))
            {
                cfg.LoadedConfigPath = configPath;
                ParseIniFile(configPath, fileValues);
            }

            cfg.Enabled = ReadBool(fileValues, "Enabled", "HKTAS_ENABLED", cfg.Enabled);
            cfg.BarrierK = ReadInt(fileValues, "BarrierK", "HKTAS_BARRIER_K", cfg.BarrierK);
            cfg.CaptureFramerate = ReadInt(fileValues, "CaptureFramerate", "HKTAS_CAPTURE_FPS", cfg.CaptureFramerate);
            cfg.SkipUnloadUnusedAssets = ReadBool(fileValues, "SkipUnloadUnusedAssets", "HKTAS_SKIP_UNLOAD_ASSETS", cfg.SkipUnloadUnusedAssets);
            cfg.DeterministicSceneGc = ReadBool(fileValues, "DeterministicSceneGc", "HKTAS_DETERMINISTIC_GC", cfg.DeterministicSceneGc);
            cfg.ForceSceneGcValue = ReadBool(fileValues, "ForceSceneGcValue", "HKTAS_FORCE_SCENE_GC", cfg.ForceSceneGcValue);
            cfg.BaseSeed = ReadUlong(fileValues, "BaseSeed", "HKTAS_RNG_SEED", cfg.BaseSeed);
            cfg.ReseedOnSceneActivation = ReadBool(fileValues, "ReseedOnSceneActivation", "HKTAS_RNG_RESEED_ON_SCENE", cfg.ReseedOnSceneActivation);
            cfg.RngTrace = ReadBool(fileValues, "RngTrace", "HKTAS_RNG_TRACE", cfg.RngTrace);
            cfg.PauseOnError = ReadBool(fileValues, "PauseOnError", "HKTAS_PAUSE_ON_ERROR", cfg.PauseOnError);
            cfg.FlushStdoutEveryFrame = ReadBool(fileValues, "FlushStdoutEveryFrame", "HKTAS_FLUSH_STDOUT", cfg.FlushStdoutEveryFrame);
            cfg.OutputStream = ReadString(fileValues, "OutputStream", "HKTAS_OUTPUT", cfg.OutputStream);
            cfg.VerifyBaselinePath = ReadString(fileValues, "VerifyBaselinePath", "HKTAS_VERIFY_FILE", cfg.VerifyBaselinePath);
            cfg.TeleportEnabled = ReadBool(fileValues, "TeleportEnabled", "HKTAS_TELEPORT_ENABLED", cfg.TeleportEnabled);
            cfg.TeleportKvPath = ReadString(fileValues, "TeleportKvPath", "HKTAS_TELEPORT_KV", cfg.TeleportKvPath);
            cfg.TeleportQueuePath = ReadString(fileValues, "TeleportQueuePath", "HKTAS_TELEPORT_QUEUE", cfg.TeleportQueuePath);
            cfg.RngMutateEnabled = ReadBool(fileValues, "RngMutateEnabled", "HKTAS_RNG_MUTATE_ENABLED", cfg.RngMutateEnabled);
            cfg.RoomTftAlign = ReadBool(fileValues, "RoomTftAlign", "HKTAS_TFT_ALIGN", cfg.RoomTftAlign);
            cfg.RoomTftNumerator = ReadInt(fileValues, "RoomTftNumerator", "HKTAS_TFT_NUM", cfg.RoomTftNumerator);
            cfg.RoomTftShift = ReadInt(fileValues, "RoomTftShift", "HKTAS_TFT_SHIFT", cfg.RoomTftShift);

            string sentinelStr = ReadString(fileValues, "SentinelMode", "HKTAS_SENTINEL_MODE", cfg.Sentinel.ToString());
            cfg.Sentinel = ParseSentinelMode(sentinelStr, cfg.Sentinel);

            string traceRange = ReadString(fileValues, "RngTraceRange", "HKTAS_RNG_TRACE_RANGE", string.Empty);
            if (!string.IsNullOrEmpty(traceRange))
            {
                ParseRange(traceRange, out cfg.RngTraceStartFrame, out cfg.RngTraceEndFrame);
                cfg.RngTrace = true;
            }

            return cfg;
        }

        private static string ResolveConfigPath()
        {
            string envPath = Environment.GetEnvironmentVariable("HKTAS_CONFIG");
            if (!string.IsNullOrEmpty(envPath))
                return envPath;

            try
            {
                string asmDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
                if (!string.IsNullOrEmpty(asmDir))
                {
                    string inManaged = Path.Combine(asmDir, "HKTASv1.ini");
                    if (File.Exists(inManaged))
                        return inManaged;

                    DirectoryInfo dataDir = Directory.GetParent(asmDir);
                    if (dataDir != null && dataDir.Parent != null)
                    {
                        string inRoot = Path.Combine(dataDir.Parent.FullName, "HKTASv1.ini");
                        if (File.Exists(inRoot))
                            return inRoot;
                    }
                }
            }
            catch
            {
                // Keep defaults when path probing is unavailable.
            }

            return string.Empty;
        }

        private static void ParseIniFile(string path, Dictionary<string, string> values)
        {
            try
            {
                string[] lines = File.ReadAllLines(path);
                for (int i = 0; i < lines.Length; i++)
                {
                    string line = lines[i].Trim();
                    if (line.Length == 0 || line[0] == '#' || line[0] == ';' || line[0] == '[')
                        continue;
                    int eq = line.IndexOf('=');
                    if (eq <= 0)
                        continue;
                    string key = line.Substring(0, eq).Trim();
                    string val = line.Substring(eq + 1).Trim();
                    if (key.Length > 0)
                        values[key] = val;
                }
            }
            catch
            {
                // Ignore unreadable INI file and continue with env/defaults.
            }
        }

        private static string ReadString(Dictionary<string, string> fileValues, string iniKey, string envKey, string fallback)
        {
            string envVal = Environment.GetEnvironmentVariable(envKey);
            if (!string.IsNullOrEmpty(envVal))
                return envVal.Trim();
            string iniVal;
            if (fileValues.TryGetValue(iniKey, out iniVal) && !string.IsNullOrEmpty(iniVal))
                return iniVal;
            return fallback;
        }

        private static int ReadInt(Dictionary<string, string> fileValues, string iniKey, string envKey, int fallback)
        {
            string raw = ReadString(fileValues, iniKey, envKey, string.Empty);
            int parsed;
            if (int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed))
                return parsed;
            return fallback;
        }

        private static ulong ReadUlong(Dictionary<string, string> fileValues, string iniKey, string envKey, ulong fallback)
        {
            string raw = ReadString(fileValues, iniKey, envKey, string.Empty);
            if (string.IsNullOrEmpty(raw))
                return fallback;
            ulong parsed;
            if (raw.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
            {
                if (ulong.TryParse(raw.Substring(2), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out parsed))
                    return parsed;
            }
            else if (ulong.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed))
            {
                return parsed;
            }
            return fallback;
        }

        private static bool ReadBool(Dictionary<string, string> fileValues, string iniKey, string envKey, bool fallback)
        {
            string raw = ReadString(fileValues, iniKey, envKey, string.Empty);
            if (string.IsNullOrEmpty(raw))
                return fallback;
            if (raw == "1" || raw.Equals("true", StringComparison.OrdinalIgnoreCase) || raw.Equals("yes", StringComparison.OrdinalIgnoreCase) || raw.Equals("on", StringComparison.OrdinalIgnoreCase))
                return true;
            if (raw == "0" || raw.Equals("false", StringComparison.OrdinalIgnoreCase) || raw.Equals("no", StringComparison.OrdinalIgnoreCase) || raw.Equals("off", StringComparison.OrdinalIgnoreCase))
                return false;
            return fallback;
        }

        private static SentinelMode ParseSentinelMode(string raw, SentinelMode fallback)
        {
            if (string.IsNullOrEmpty(raw))
                return fallback;
            if (raw.Equals("Off", StringComparison.OrdinalIgnoreCase))
                return SentinelMode.Off;
            if (raw.Equals("Record", StringComparison.OrdinalIgnoreCase))
                return SentinelMode.Record;
            if (raw.Equals("Verify", StringComparison.OrdinalIgnoreCase))
                return SentinelMode.Verify;
            return fallback;
        }

        private static void ParseRange(string raw, out int startFrame, out int endFrame)
        {
            startFrame = 0;
            endFrame = int.MaxValue;
            int sep = raw.IndexOf(':');
            if (sep < 0)
                sep = raw.IndexOf('-');
            if (sep < 0)
            {
                int single;
                if (int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out single))
                {
                    startFrame = single;
                    endFrame = single;
                }
                return;
            }
            int parsedStart;
            int parsedEnd;
            if (int.TryParse(raw.Substring(0, sep), NumberStyles.Integer, CultureInfo.InvariantCulture, out parsedStart))
                startFrame = parsedStart;
            if (int.TryParse(raw.Substring(sep + 1), NumberStyles.Integer, CultureInfo.InvariantCulture, out parsedEnd))
                endFrame = parsedEnd;
        }
    }
}
