using System;
using System.Globalization;
using UnityEngine;

namespace HKTASv1
{
    public static class Bootstrap
    {
        private sealed class RunnerBehaviour : MonoBehaviour
        {
            private void Update()
            {
                if (_firstUpdatePending)
                    _firstUpdatePending = false;
                else
                    LogicalFrame++;
                if (Config != null && Config.Enabled)
                {
                    TftAligner.OnUpdate();
                    SceneBarrier.Tick(LogicalFrame);
                    TeleportController.Tick(LogicalFrame);
                }
            }

            private void FixedUpdate()
            {
                if (Config != null && Config.Enabled)
                {
                    TftAligner.OnFixedUpdate();
                    FrameSentinel.OnFixedUpdate();
                }
            }

            private void LateUpdate()
            {
                if (Config != null && Config.Enabled)
                {
                    FrameSentinel.CaptureFrame(LogicalFrame);
                    EntityProbe.OnLateUpdate(LogicalFrame);
                    TftAligner.OnLateUpdate(LogicalFrame);
                    SceneBarrier.OnLateUpdate(LogicalFrame);
                }
            }

            private void OnApplicationQuit()
            {
                WriteStdout(string.Format(
                    CultureInfo.InvariantCulture,
                    "[HKTAS:QUIT] f={0}",
                    LogicalFrame), true);
            }
        }

        private static bool _initialized;
        private static bool _firstUpdatePending;
        private static RunnerBehaviour _runner;
        private static bool _outputToErr = true;
        private static bool _outputToOut;

        public static ModConfig Config { get; private set; }
        public static int LogicalFrame { get; private set; }

        public static void EnsureInitialized()
        {
            if (_initialized)
                return;
            _initialized = true;
            LogicalFrame = 1;
            _firstUpdatePending = true;

            Config = ModConfig.Load();
            string outMode = Config.OutputStream ?? "stderr";
            _outputToErr = outMode.Equals("stderr", StringComparison.OrdinalIgnoreCase) || outMode.Equals("both", StringComparison.OrdinalIgnoreCase);
            _outputToOut = outMode.Equals("stdout", StringComparison.OrdinalIgnoreCase) || outMode.Equals("both", StringComparison.OrdinalIgnoreCase);

            if (Config.Enabled)
            {
                if (Config.CaptureFramerate > 0)
                    Time.captureFramerate = Config.CaptureFramerate;

                DeterministicRng.Initialize(Config.BaseSeed);
                FrameSentinel.Initialize(Config);
                TeleportController.Initialize(Config);
                TftAligner.Initialize(Config);
                EntityProbe.Initialize();
            }

            GameObject go = new GameObject("HKTASv1_Runner");
            UnityEngine.Object.DontDestroyOnLoad(go);
            go.hideFlags = HideFlags.HideAndDontSave;
            _runner = go.AddComponent<RunnerBehaviour>();

            string banner = string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:INIT] version=1.0.0 game={0} enabled={1} k={2} captureFps={3} skipUnload={4} detGc={5} sentinel={6} seed={7:X16} reseedOnScene={8} rngTrace={9} cfg={10}",
                Constants.GAME_VERSION,
                Config.Enabled ? 1 : 0,
                Config.BarrierK,
                Config.CaptureFramerate,
                Config.SkipUnloadUnusedAssets ? 1 : 0,
                Config.DeterministicSceneGc ? 1 : 0,
                Config.Sentinel,
                Config.BaseSeed,
                Config.ReseedOnSceneActivation ? 1 : 0,
                Config.RngTrace ? 1 : 0,
                string.IsNullOrEmpty(Config.LoadedConfigPath) ? "env/default" : Config.LoadedConfigPath);

            Debug.Log(banner);
            WriteStdout(banner, true);
        }

        public static void TriggerPause(string reason, string detail)
        {
            WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:PAUSE] f={0} reason={1} detail={2}",
                LogicalFrame,
                reason,
                string.IsNullOrEmpty(detail) ? "-" : detail.Replace(' ', '_')), true);

            if (Config != null && Config.PauseOnError)
                Time.timeScale = 0f;
        }

        public static void WriteStdout(string line, bool flush = false)
        {
            try
            {
                if (_outputToErr)
                {
                    Console.Error.WriteLine(line);
                    if (flush)
                        Console.Error.Flush();
                }
                if (_outputToOut)
                {
                    Console.Out.WriteLine(line);
                    if (flush)
                        Console.Out.Flush();
                }
            }
            catch
            {
                // Ignore closed pipe during shutdown.
            }
        }

        public static void WriteStdoutChars(char[] buf, int count, bool flush = false)
        {
            try
            {
                if (_outputToErr)
                {
                    Console.Error.Write(buf, 0, count);
                    if (flush)
                        Console.Error.Flush();
                }
                if (_outputToOut)
                {
                    Console.Out.Write(buf, 0, count);
                    if (flush)
                        Console.Out.Flush();
                }
            }
            catch
            {
                // Ignore closed pipe during shutdown.
            }
        }
    }
}
