using System;
using System.Collections.Generic;
using System.Globalization;
using UnityEngine;
using UnityEngine.SceneManagement;
using USceneManager = UnityEngine.SceneManagement.SceneManager;

namespace HKTASv1
{
    public static class SceneBarrier
    {
        private sealed class TrackedLoad
        {
            public AsyncOperation Op;
            public string SceneName;
            public LoadSceneMode Mode;
            public int StartFrame;
            public int BarrierK;
            public int SiteId;
            public bool CallerWantsActivation;
            public bool BarrierReleased;
            public bool ActivationIssued;
            public bool ActivationPendingLateUpdate;
            public int ActivateFrame;
            public bool OverrunReported;
            public bool PreAlignScheduled;
        }

        private static readonly List<TrackedLoad> ActiveLoads = new List<TrackedLoad>(4);

        public static AsyncOperation LoadSceneAsync(string sceneName, LoadSceneMode mode, int siteId)
        {
            Bootstrap.EnsureInitialized();
            AsyncOperation op = USceneManager.LoadSceneAsync(sceneName, mode);
            RegisterOperation(op, sceneName ?? string.Empty, mode, siteId);
            return op;
        }

        public static AsyncOperation LoadSceneAsync(int sceneBuildIndex, LoadSceneMode mode, int siteId)
        {
            Bootstrap.EnsureInitialized();
            AsyncOperation op = USceneManager.LoadSceneAsync(sceneBuildIndex, mode);
            RegisterOperation(op, "buildIndex:" + sceneBuildIndex.ToString(CultureInfo.InvariantCulture), mode, siteId);
            return op;
        }

        public static void SetAllowSceneActivation(AsyncOperation op, bool value, int siteId)
        {
            if (op == null)
                return;

            TrackedLoad tracked = FindTracked(op);
            if (tracked == null)
            {
                op.allowSceneActivation = value;
                return;
            }

            tracked.CallerWantsActivation = value;
            if (!value)
            {
                op.allowSceneActivation = false;
                return;
            }

            if (tracked.ActivationIssued)
                return;

            int currentFrame = Bootstrap.LogicalFrame;
            int elapsed = currentFrame - tracked.StartFrame;
            if (elapsed < tracked.BarrierK)
            {
                // Hold activation until exact barrier frame K.
                return;
            }

            float realProgress = op.progress;
            if (realProgress < 0.9f)
            {
                ReportOverrun(tracked, currentFrame, realProgress, "SetAllowSceneActivation");
                return;
            }

            tracked.BarrierReleased = true;
            IssueActivation(tracked, currentFrame);
        }

        public static bool GetAllowSceneActivation(AsyncOperation op, int siteId)
        {
            if (op == null)
                return false;
            TrackedLoad tracked = FindTracked(op);
            if (tracked != null)
                return tracked.CallerWantsActivation;
            return op.allowSceneActivation;
        }

        public static float GetProgress(AsyncOperation op, int siteId)
        {
            if (op == null)
                return 0f;

            TrackedLoad tracked = FindTracked(op);
            if (tracked == null)
                return op.progress;

            float realProgress = op.progress;
            if (tracked.BarrierReleased)
                return realProgress;

            int currentFrame = Bootstrap.LogicalFrame;
            int elapsed = currentFrame - tracked.StartFrame;
            if (elapsed < tracked.BarrierK)
                return realProgress < 0.89f ? realProgress : 0.89f;

            if (realProgress < 0.9f)
            {
                ReportOverrun(tracked, currentFrame, realProgress, "GetProgress");
                return realProgress;
            }

            tracked.BarrierReleased = true;
            if (tracked.OverrunReported)
            {
                Bootstrap.WriteStdout(string.Format(
                    CultureInfo.InvariantCulture,
                    "[HKTAS:ERROR] BARRIER_OVERRUN_RECOVERED scene={0} actualElapsed={1} k={2} src=GetProgress",
                    Sanitize(tracked.SceneName),
                    elapsed,
                    tracked.BarrierK), true);
            }
            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:SCENE] event=FETCH_READY f={0} scene={1} fetchFrames={2} k={3} site={4}",
                currentFrame,
                Sanitize(tracked.SceneName),
                elapsed,
                tracked.BarrierK,
                tracked.SiteId));
            return realProgress;
        }

        public static bool GetIsDone(AsyncOperation op, int siteId)
        {
            if (op == null)
                return true;
            TrackedLoad tracked = FindTracked(op);
            if (tracked != null && !tracked.ActivationIssued)
                return false;
            return op.isDone;
        }

        public static AsyncOperation UnloadUnusedAssets(int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (Bootstrap.Config.Enabled && Bootstrap.Config.SkipUnloadUnusedAssets)
            {
                Bootstrap.WriteStdout(string.Format(
                    CultureInfo.InvariantCulture,
                    "[HKTAS:SCENE] event=SKIP_UNLOAD_ASSETS f={0} site={1}",
                    Bootstrap.LogicalFrame,
                    siteId));
                return null;
            }
            return Resources.UnloadUnusedAssets();
        }

        public static void OnSyncLoadScene(string sceneName, LoadSceneMode mode, int siteId)
        {
            Bootstrap.EnsureInitialized();
            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:SCENE] event=SYNC_LOAD f={0} scene={1} mode={2} site={3}",
                Bootstrap.LogicalFrame,
                Sanitize(sceneName),
                mode,
                siteId));
            if (Bootstrap.Config.Enabled)
                DeterministicRng.OnSceneActivating(sceneName);
        }

        public static void Tick(int currentFrame)
        {
            for (int i = ActiveLoads.Count - 1; i >= 0; i--)
            {
                TrackedLoad tracked = ActiveLoads[i];
                if (tracked.Op == null)
                {
                    ActiveLoads.RemoveAt(i);
                    continue;
                }

                if (tracked.ActivationIssued)
                {
                    if (!tracked.ActivationPendingLateUpdate && tracked.Op.isDone)
                    {
                        int fetchFrames = tracked.ActivateFrame - tracked.StartFrame;
                        int activateFrames = currentFrame - tracked.ActivateFrame;
                        int totalFrames = currentFrame - tracked.StartFrame;
                        Bootstrap.WriteStdout(string.Format(
                            CultureInfo.InvariantCulture,
                            "[HKTAS:SCENE] event=ACTIVATED f={0} scene={1} fetchFrames={2} activateFrames={3} totalFrames={4} k={5}",
                            currentFrame,
                            Sanitize(tracked.SceneName),
                            fetchFrames,
                            activateFrames,
                            totalFrames,
                            tracked.BarrierK));
                        ActiveLoads.RemoveAt(i);
                    }
                    continue;
                }

                int elapsed = currentFrame - tracked.StartFrame;
                if (!tracked.PreAlignScheduled && tracked.BarrierK >= 2 && elapsed == tracked.BarrierK - 1 && tracked.Op.progress >= 0.9f)
                {
                    tracked.PreAlignScheduled = true;
                    TftAligner.SchedulePreAlignForBarrier(tracked.SceneName);
                }

                if (tracked.CallerWantsActivation && elapsed >= tracked.BarrierK)
                {
                    float realProgress = tracked.Op.progress;
                    if (realProgress < 0.9f)
                    {
                        ReportOverrun(tracked, currentFrame, realProgress, "Tick");
                        continue;
                    }

                    tracked.BarrierReleased = true;
                    IssueActivation(tracked, currentFrame);
                }
            }
        }

        public static void OnLateUpdate(int currentFrame)
        {
            for (int i = 0; i < ActiveLoads.Count; i++)
            {
                TrackedLoad tracked = ActiveLoads[i];
                if (!tracked.ActivationPendingLateUpdate || tracked.Op == null)
                    continue;

                tracked.ActivationPendingLateUpdate = false;
                // Park transitional camera/hero coords uniformly for :clean teleports so old-room coordinates
                // cannot wake enemies (e.g. Walker.UpdateWaitingForConditions) on the activation frame.
                TeleportController.ApplyPendingCleanTransitionCoords();
                // Reseed and unlock scene activation at the end of LateUpdate so no old-scene Update()
                // (e.g. Walker::BeginStopped) can consume the newly seeded room RNG before activation.
                DeterministicRng.OnSceneActivating(tracked.SceneName);
                tracked.Op.allowSceneActivation = true;
            }
        }

        private static void RegisterOperation(AsyncOperation op, string sceneName, LoadSceneMode mode, int siteId)
        {
            if (op == null)
                return;

            int k = Bootstrap.Config.Enabled ? Bootstrap.Config.BarrierK : 0;
            int frame = Bootstrap.LogicalFrame;
            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:SCENE] event=LOAD_START f={0} scene={1} mode={2} k={3} site={4}",
                frame,
                Sanitize(sceneName),
                mode,
                k,
                siteId));

            if (k <= 0)
            {
                if (Bootstrap.Config.Enabled)
                    DeterministicRng.OnSceneActivating(sceneName);
                return;
            }

            op.allowSceneActivation = false;
            TrackedLoad tracked = new TrackedLoad
            {
                Op = op,
                SceneName = sceneName,
                Mode = mode,
                StartFrame = frame,
                BarrierK = k,
                SiteId = siteId,
                CallerWantsActivation = true,
                BarrierReleased = false,
                ActivationIssued = false,
                ActivateFrame = -1,
                OverrunReported = false
            };
            ActiveLoads.Add(tracked);
        }

        private static void IssueActivation(TrackedLoad tracked, int currentFrame)
        {
            if (tracked.ActivationIssued)
                return;

            tracked.ActivationIssued = true;
            tracked.ActivationPendingLateUpdate = true;
            tracked.ActivateFrame = currentFrame;
            int elapsed = currentFrame - tracked.StartFrame;
            if (tracked.OverrunReported)
            {
                Bootstrap.WriteStdout(string.Format(
                    CultureInfo.InvariantCulture,
                    "[HKTAS:ERROR] BARRIER_OVERRUN_RECOVERED scene={0} actualElapsed={1} k={2} src=IssueActivation",
                    Sanitize(tracked.SceneName),
                    elapsed,
                    tracked.BarrierK), true);
            }

            TftAligner.ScheduleAlignOnNextFrame(tracked.SceneName);

            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:SCENE] event=BARRIER_RELEASE f={0} scene={1} fetchFrames={2} k={3} site={4}",
                currentFrame,
                Sanitize(tracked.SceneName),
                elapsed,
                tracked.BarrierK,
                tracked.SiteId));
        }

        private static void ReportOverrun(TrackedLoad tracked, int currentFrame, float progress, string source)
        {
            if (tracked.OverrunReported)
                return;

            tracked.OverrunReported = true;
            int elapsed = currentFrame - tracked.StartFrame;
            string msg = string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:ERROR] BARRIER_OVERRUN scene={0} startFrame={1} currentFrame={2} elapsed={3} k={4} progress={5:F4} src={6} site={7}",
                Sanitize(tracked.SceneName),
                tracked.StartFrame,
                currentFrame,
                elapsed,
                tracked.BarrierK,
                progress,
                source,
                tracked.SiteId);

            Debug.LogError(msg);
            Bootstrap.WriteStdout(msg, true);
            Bootstrap.TriggerPause("BARRIER_OVERRUN", tracked.SceneName);
        }

        private static TrackedLoad FindTracked(AsyncOperation op)
        {
            for (int i = 0; i < ActiveLoads.Count; i++)
            {
                if (ReferenceEquals(ActiveLoads[i].Op, op))
                    return ActiveLoads[i];
            }
            return null;
        }

        private static string Sanitize(string s)
        {
            if (string.IsNullOrEmpty(s))
                return "-";
            return s.Replace(' ', '_').Replace('\t', '_');
        }
    }
}
