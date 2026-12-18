using System;
using System.Globalization;
using UnityEngine;

namespace HKTASv1
{
    public static class TftAligner
    {
        private static bool _enabled;
        private static int _numerator = 163;
        private static int _shift = 13;
        private static double _targetSec = 163.0 / 8192.0; // exact binary: 0.0198974609375 s = 19.8974609375 ms

        private static bool _clockInitialized;
        private static float _lastUnityTime = -1f;
        private static double _trackedTime;
        private static double _trackedFixedTime;

        private static bool _pendingPreAlign;
        private static string _pendingPreAlignScene = string.Empty;
        private static bool _preAlignActiveOnThisFrame;

        private static bool _pendingRelease;
        private static string _pendingReleaseScene = string.Empty;

        private static bool _alignActiveOnThisFrame;
        private static bool _verifyCleanActivationOnThisFrame;
        private static float _savedTimeScale = 1.0f;
        private static float _appliedScale = 1.0f;
        private static string _activeScene = string.Empty;

        public static double TargetSec
        {
            get { return _targetSec; }
        }

        public static double CurrentTrackedTftSec
        {
            get
            {
                if (!_clockInitialized)
                    return (double)Time.time - (double)Time.fixedTime;
                return _trackedTime - _trackedFixedTime;
            }
        }

        public static void Initialize(ModConfig cfg)
        {
            _clockInitialized = false;
            _lastUnityTime = -1f;
            _trackedTime = 0.0;
            _trackedFixedTime = 0.0;
            _pendingPreAlign = false;
            _pendingPreAlignScene = string.Empty;
            _preAlignActiveOnThisFrame = false;
            _pendingRelease = false;
            _pendingReleaseScene = string.Empty;
            _alignActiveOnThisFrame = false;
            _verifyCleanActivationOnThisFrame = false;
            _savedTimeScale = 1.0f;
            _appliedScale = 1.0f;
            _activeScene = string.Empty;

            _enabled = cfg != null && cfg.Enabled && cfg.RoomTftAlign;
            if (!_enabled)
                return;

            int num = cfg.RoomTftNumerator;
            int shift = cfg.RoomTftShift;
            if (num <= 0 || shift < 0 || shift > 30)
            {
                num = 163;
                shift = 13;
            }

            double denom = (double)(1L << shift);
            double candidate = (double)num / denom;
            double fdt = (double)Time.fixedDeltaTime;
            if (fdt <= 0.0)
                fdt = 0.02;

            if (candidate < 0.0 || candidate >= fdt)
            {
                Bootstrap.WriteStdout(string.Format(
                    CultureInfo.InvariantCulture,
                    "[HKTAS:WARN] TFT_TARGET_OUT_OF_RANGE num={0} shift={1} sec={2:F9} fdt={3:F9} fallback=163/8192",
                    num,
                    shift,
                    candidate,
                    fdt), true);
                num = 163;
                shift = 13;
                denom = 8192.0;
                candidate = 163.0 / 8192.0;
            }

            _numerator = num;
            _shift = shift;
            _targetSec = candidate;

            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:TFT_INIT] enabled=1 target={0}/{1} sec={2:F13} ms={3:F10} f32={4:X8}",
                _numerator,
                (long)denom,
                _targetSec,
                _targetSec * 1000.0,
                (uint)HashUtil.FloatToInt32Bits((float)_targetSec)), true);
        }

        public static void OnFixedUpdate()
        {
            if (_clockInitialized)
                _trackedFixedTime += (double)Time.fixedDeltaTime;
        }

        public static void OnUpdate()
        {
            float uTime = Time.time;
            if (!_clockInitialized)
            {
                _trackedTime = (double)uTime;
                _trackedFixedTime = (double)Time.fixedTime;
                _lastUnityTime = uTime;
                _clockInitialized = true;
            }
            else if (uTime > _lastUnityTime)
            {
                // Guard against duplicate Update() calls where Unity did not advance Time.time (e.g. LoadSceneMode.Single).
                _trackedTime += (double)Time.deltaTime;
                _lastUnityTime = uTime;
            }
        }

        public static void SchedulePreAlignForBarrier(string sceneName)
        {
            if (!_enabled)
                return;
            _pendingPreAlign = true;
            _pendingPreAlignScene = sceneName ?? string.Empty;
        }

        public static void ScheduleAlignOnNextFrame(string sceneName)
        {
            if (!_enabled)
                return;
            _pendingRelease = true;
            _pendingReleaseScene = sceneName ?? string.Empty;
        }

        public static void OnLateUpdate(int logicalFrame)
        {
            if (!_enabled)
                return;

            // 1. Finish any active alignment / verification that executed on this frame.
            if (_preAlignActiveOnThisFrame)
            {
                Time.timeScale = _savedTimeScale;
                _preAlignActiveOnThisFrame = false;
            }

            if (_alignActiveOnThisFrame)
            {
                Time.timeScale = _savedTimeScale;
                _alignActiveOnThisFrame = false;
                EmitTftLog(logicalFrame, _activeScene, _appliedScale, false);
            }
            else if (_verifyCleanActivationOnThisFrame)
            {
                _verifyCleanActivationOnThisFrame = false;
                EmitTftLog(logicalFrame, _activeScene, 1.0f, true);
            }

            double fdt = (double)Time.fixedDeltaTime;
            if (fdt <= 0.0)
                fdt = 0.02;

            double udt = (double)Time.unscaledDeltaTime;
            if (udt <= 0.0)
                udt = 0.01;

            double curTft = _clockInitialized
                ? (_trackedTime - _trackedFixedTime)
                : ((double)Time.time - (double)Time.fixedTime);
            curTft = curTft - Math.Floor(curTft / fdt) * fdt;

            // 2. If BARRIER_RELEASE occurred on this frame, check whether PreAlign already positioned
            //    T - FT cleanly at (_targetSec - udt) so ACTIVATED (rel=0) runs with scale=1.0 and fs=0.
            if (_pendingRelease)
            {
                _pendingRelease = false;
                string relScene = _pendingReleaseScene;
                _pendingReleaseScene = string.Empty;

                double predictedNextTft = curTft + udt;
                if (predictedNextTft < fdt && Math.Abs(predictedNextTft - _targetSec) <= 0.00005)
                {
                    // Already aligned during the barrier frame: ACTIVATED runs at native timeScale=1.0, fs=0.
                    _activeScene = relScene;
                    _verifyCleanActivationOnThisFrame = true;
                    return;
                }

                // Fallback (e.g. cold boot Menu_Title or K < 2): align directly on the activation frame.
                float curScale = Time.timeScale;
                if (curScale <= 0f)
                {
                    Bootstrap.WriteStdout(string.Format(
                        CultureInfo.InvariantCulture,
                        "[HKTAS:WARN] TFT_SKIP_TIMESCALE_ZERO f={0} scene={1}",
                        logicalFrame,
                        Sanitize(relScene)), true);
                    return;
                }

                double delta = _targetSec - curTft;
                while (delta < 0.001)
                    delta += fdt;

                float scale = (float)(delta / udt);
                _savedTimeScale = curScale;
                _appliedScale = scale;
                _activeScene = relScene;
                _alignActiveOnThisFrame = true;
                Time.timeScale = scale;
                return;
            }

            // 3. Pre-align 1 frame before BARRIER_RELEASE (at elapsed == K - 1) so any extra FixedUpdate
            //    required by odd/even phase alignment happens inside the loading barrier BEFORE the new scene activates.
            if (_pendingPreAlign)
            {
                _pendingPreAlign = false;
                string preScene = _pendingPreAlignScene;
                _pendingPreAlignScene = string.Empty;

                float curScale = Time.timeScale;
                if (curScale <= 0f)
                    return;

                double preTarget = _targetSec - udt;
                if (preTarget < 0.0)
                    return; // Non-standard low FPS where 1 normal frame already exceeds _targetSec; let fallback handle it.

                double delta = preTarget - curTft;
                while (delta < 0.001)
                    delta += fdt;

                float scale = (float)(delta / udt);
                _savedTimeScale = curScale;
                _appliedScale = scale;
                _activeScene = preScene;
                _preAlignActiveOnThisFrame = true;
                Time.timeScale = scale;
            }
        }

        private static void EmitTftLog(int logicalFrame, string sceneName, float scale, bool preAligned)
        {
            double trackedTft = _trackedTime - _trackedFixedTime;
            double unityTft = (double)Time.time - (double)Time.fixedTime;
            double errUs = (trackedTft - _targetSec) * 1000000.0;
            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:TFT] f={0} scene={1} target={2}/{3} targetMs={4:F6} trackedMs={5:F6} unityMs={6:F6} errUs={7:+0.00;-0.00;0.00} scale={8:F6} dtMs={9:F6} preAlign={10}",
                logicalFrame,
                Sanitize(sceneName),
                _numerator,
                1L << _shift,
                _targetSec * 1000.0,
                trackedTft * 1000.0,
                unityTft * 1000.0,
                errUs,
                scale,
                (double)Time.deltaTime * 1000.0,
                preAligned ? 1 : 0), true);
        }

        private static string Sanitize(string s)
        {
            if (string.IsNullOrEmpty(s))
                return "-";
            return s.Replace(' ', '_').Replace('\t', '_');
        }
    }
}
