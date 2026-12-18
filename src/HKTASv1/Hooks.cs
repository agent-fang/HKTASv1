using System;
using UnityEngine;
using UnityEngine.SceneManagement;
using USceneManager = UnityEngine.SceneManagement.SceneManager;

namespace HKTASv1
{
    // Entry points invoked directly by statically woven IL in game assemblies.
    public static class Hooks
    {
        // Lifecycle hooks
        public static void OnGameBootstrap()
        {
            Bootstrap.EnsureInitialized();
        }

        public static void OnHealthManagerEnable(HealthManager hm)
        {
            Bootstrap.EnsureInitialized();
            ModConfig cfg = Bootstrap.Config;
            if (cfg != null && cfg.Enabled && cfg.Sentinel != SentinelMode.Off)
                FrameSentinel.RegisterEnemy(hm);
        }

        public static bool FilterIsUnloadAssetsRequired(bool originalResult)
        {
            Bootstrap.EnsureInitialized();
            if (Bootstrap.Config.Enabled && Bootstrap.Config.SkipUnloadUnusedAssets)
                return false;
            return originalResult;
        }

        public static bool FilterSceneLoadUnloadFlag(bool value)
        {
            Bootstrap.EnsureInitialized();
            if (Bootstrap.Config.Enabled && Bootstrap.Config.SkipUnloadUnusedAssets)
                return false;
            return value;
        }

        public static bool FilterSceneLoadGcFlag(bool value)
        {
            Bootstrap.EnsureInitialized();
            if (Bootstrap.Config.Enabled && Bootstrap.Config.DeterministicSceneGc)
                return Bootstrap.Config.ForceSceneGcValue;
            return value;
        }

        // SceneManager / AsyncOperation / Resources hooks
        public static AsyncOperation LoadSceneAsyncName(string sceneName, int siteId)
        {
            return SceneBarrier.LoadSceneAsync(sceneName, LoadSceneMode.Single, siteId);
        }

        public static AsyncOperation LoadSceneAsyncNameMode(string sceneName, LoadSceneMode mode, int siteId)
        {
            return SceneBarrier.LoadSceneAsync(sceneName, mode, siteId);
        }

        public static AsyncOperation LoadSceneAsyncIndex(int sceneBuildIndex, int siteId)
        {
            return SceneBarrier.LoadSceneAsync(sceneBuildIndex, LoadSceneMode.Single, siteId);
        }

        public static AsyncOperation LoadSceneAsyncIndexMode(int sceneBuildIndex, LoadSceneMode mode, int siteId)
        {
            return SceneBarrier.LoadSceneAsync(sceneBuildIndex, mode, siteId);
        }

        public static void LoadSceneName(string sceneName, int siteId)
        {
            SceneBarrier.OnSyncLoadScene(sceneName, LoadSceneMode.Single, siteId);
            USceneManager.LoadScene(sceneName);
        }

        public static void LoadSceneNameMode(string sceneName, LoadSceneMode mode, int siteId)
        {
            SceneBarrier.OnSyncLoadScene(sceneName, mode, siteId);
            USceneManager.LoadScene(sceneName, mode);
        }

        public static void LoadSceneIndex(int sceneBuildIndex, int siteId)
        {
            SceneBarrier.OnSyncLoadScene("buildIndex:" + sceneBuildIndex, LoadSceneMode.Single, siteId);
            USceneManager.LoadScene(sceneBuildIndex);
        }

        public static void LoadSceneIndexMode(int sceneBuildIndex, LoadSceneMode mode, int siteId)
        {
            SceneBarrier.OnSyncLoadScene("buildIndex:" + sceneBuildIndex, mode, siteId);
            USceneManager.LoadScene(sceneBuildIndex, mode);
        }

        public static void SetAllowSceneActivation(AsyncOperation op, bool value, int siteId)
        {
            SceneBarrier.SetAllowSceneActivation(op, value, siteId);
        }

        public static bool GetAllowSceneActivation(AsyncOperation op, int siteId)
        {
            return SceneBarrier.GetAllowSceneActivation(op, siteId);
        }

        public static float GetProgress(AsyncOperation op, int siteId)
        {
            return SceneBarrier.GetProgress(op, siteId);
        }

        public static bool GetIsDone(AsyncOperation op, int siteId)
        {
            return SceneBarrier.GetIsDone(op, siteId);
        }

        public static AsyncOperation UnloadUnusedAssets(int siteId)
        {
            return SceneBarrier.UnloadUnusedAssets(siteId);
        }

        // Deterministic RNG hooks (with call-site ID for verification)
        public static void RngInitState(int seed, int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
            {
                UnityEngine.Random.InitState(seed);
                return;
            }
            DeterministicRng.InitState(seed, siteId);
        }

        public static int RngRangeInt(int min, int max, int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return UnityEngine.Random.Range(min, max);
            return DeterministicRng.RangeInt(min, max, siteId);
        }

        public static float RngRangeFloat(float min, float max, int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return UnityEngine.Random.Range(min, max);
            return DeterministicRng.RangeFloat(min, max, siteId);
        }

        public static int RngVisualRangeInt(int min, int max, int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return UnityEngine.Random.Range(min, max);
            return DeterministicRng.VisualRangeInt(min, max);
        }

        public static float RngVisualRangeFloat(float min, float max, int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return UnityEngine.Random.Range(min, max);
            return DeterministicRng.VisualRangeFloat(min, max);
        }

        public static float RngVisualValue(int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return UnityEngine.Random.value;
            return DeterministicRng.VisualValue();
        }

        public static float RngLayerIsolatedRangeFloat(float min, float max, int siteId, Component caller)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return UnityEngine.Random.Range(min, max);
            if (caller != null)
            {
                int layer = caller.gameObject.layer;
                // PhysLayers: PARTICLE (18), GRASS (21), CORPSE (26)
                if (layer == 18 || layer == 21 || layer == 26)
                    return DeterministicRng.VisualRangeFloat(min, max);
            }
            return DeterministicRng.RangeFloat(min, max, siteId);
        }

        public static float RngValue(int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return UnityEngine.Random.value;
            return DeterministicRng.Value(siteId);
        }

        public static Vector2 RngInsideUnitCircle(int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return UnityEngine.Random.insideUnitCircle;
            return DeterministicRng.InsideUnitCircle(siteId);
        }

        public static Vector3 RngInsideUnitSphere(int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return UnityEngine.Random.insideUnitSphere;
            return DeterministicRng.InsideUnitSphere(siteId);
        }

        public static Vector3 RngOnUnitSphere(int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return UnityEngine.Random.onUnitSphere;
            return DeterministicRng.OnUnitSphere(siteId);
        }

        public static Quaternion RngRotation(int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return UnityEngine.Random.rotation;
            return DeterministicRng.Rotation(siteId);
        }

        public static Color RngColorHSV0(int siteId)
        {
            return RngColorHSV8(0f, 1f, 0f, 1f, 0f, 1f, 1f, 1f, siteId);
        }

        public static Color RngColorHSV2(float hMin, float hMax, int siteId)
        {
            return RngColorHSV8(hMin, hMax, 0f, 1f, 0f, 1f, 1f, 1f, siteId);
        }

        public static Color RngColorHSV4(float hMin, float hMax, float sMin, float sMax, int siteId)
        {
            return RngColorHSV8(hMin, hMax, sMin, sMax, 0f, 1f, 1f, 1f, siteId);
        }

        public static Color RngColorHSV6(float hMin, float hMax, float sMin, float sMax, float vMin, float vMax, int siteId)
        {
            return RngColorHSV8(hMin, hMax, sMin, sMax, vMin, vMax, 1f, 1f, siteId);
        }

        public static Color RngColorHSV8(float hMin, float hMax, float sMin, float sMax, float vMin, float vMax, float aMin, float aMax, int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return UnityEngine.Random.ColorHSV(hMin, hMax, sMin, sMax, vMin, vMax, aMin, aMax);
            return DeterministicRng.ColorHSV(hMin, hMax, sMin, sMax, vMin, vMax, aMin, aMax, siteId);
        }

        public static System.Random CreateSystemRandom(int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return new System.Random();
            return DeterministicRng.CreateSystemRandom(siteId);
        }

        public static Guid NextGuid(int siteId)
        {
            Bootstrap.EnsureInitialized();
            if (!Bootstrap.Config.Enabled)
                return Guid.NewGuid();
            return DeterministicRng.NextGuid(siteId);
        }
    }
}
