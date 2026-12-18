using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using UnityEngine;
using UnityEngine.SceneManagement;
using USceneManager = UnityEngine.SceneManagement.SceneManager;

namespace HKTASv1
{
    // Opt-in diagnostic dumper (disabled unless HKTAS_ENTITY_DUMP_SCENE is set).
    // Records all active scene units (Hero, HealthManager, Rigidbody2D, DamageHero, PlayMakerFSM)
    // for N frames after entering the target scene to verify cross-path state reproducibility.
    public static class EntityProbe
    {
        private static string[] _targetScenes = new string[0];
        private static bool _matchAllScenes;
        private static int _maxFrames;
        private static bool _active;
        private static int _runId;
        private static int _relFrame;
        private static string _lastActiveScene = string.Empty;

        public static void Initialize()
        {
            string raw = (Environment.GetEnvironmentVariable("HKTAS_ENTITY_DUMP_SCENE") ?? string.Empty).Trim();
            _matchAllScenes = raw == "*";
            if (raw.Length > 0 && !_matchAllScenes)
            {
                string[] parts = raw.Split(',');
                List<string> list = new List<string>(parts.Length);
                for (int i = 0; i < parts.Length; i++)
                {
                    string s = parts[i].Trim();
                    if (s.Length > 0)
                        list.Add(s);
                }
                _targetScenes = list.ToArray();
            }
            else
            {
                _targetScenes = new string[0];
            }

            string countStr = Environment.GetEnvironmentVariable("HKTAS_ENTITY_DUMP_FRAMES") ?? "105";
            int parsed;
            _maxFrames = int.TryParse(countStr.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed) && parsed > 0
                ? parsed
                : 105;
            _active = false;
            _runId = 0;
            _relFrame = 0;
            _lastActiveScene = string.Empty;
        }

        private static bool IsTargetScene(string sceneName)
        {
            if (string.IsNullOrEmpty(sceneName))
                return false;
            if (_matchAllScenes)
                return true;
            for (int i = 0; i < _targetScenes.Length; i++)
            {
                if (string.Equals(_targetScenes[i], sceneName, StringComparison.Ordinal))
                    return true;
            }
            return false;
        }

        public static void OnLateUpdate(int logicalFrame)
        {
            if (!_matchAllScenes && _targetScenes.Length == 0)
                return;

            Scene activeScene = USceneManager.GetActiveScene();
            string curName = activeScene.IsValid() ? (activeScene.name ?? string.Empty) : string.Empty;
            bool inScene = IsTargetScene(curName);

            if (inScene && !string.Equals(curName, _lastActiveScene, StringComparison.Ordinal))
            {
                _runId++;
                _relFrame = 0;
                _active = true;
            }
            else if (!inScene)
            {
                _active = false;
            }
            _lastActiveScene = curName;

            if (!_active)
                return;

            DumpCurrentUnits(logicalFrame, activeScene);
            _relFrame++;
            if (_relFrame >= _maxFrames)
                _active = false;
        }

        private static void DumpCurrentUnits(int logicalFrame, Scene activeScene)
        {
            Dictionary<Transform, string> units = new Dictionary<Transform, string>();

            HeroController hc = HeroController.instance;
            if (hc != null && hc.transform != null)
                units[hc.transform] = "Hero";

            GameObject[] roots = activeScene.GetRootGameObjects();
            for (int i = 0; i < roots.Length; i++)
            {
                GameObject root = roots[i];
                if (root == null)
                    continue;
                CollectRecursive(root.transform, root.name + "#" + i.ToString(CultureInfo.InvariantCulture), units);
            }

            List<KeyValuePair<string, Transform>> sorted = new List<KeyValuePair<string, Transform>>(units.Count);
            foreach (KeyValuePair<Transform, string> kv in units)
                sorted.Add(new KeyValuePair<string, Transform>(kv.Value, kv.Key));
            sorted.Sort(CompareUnitKey);

            StringBuilder sb = new StringBuilder(1024);
            sb.Append("[HKTAS:PROBE] run=").Append(_runId)
              .Append(" rel=").Append(_relFrame)
              .Append(" f=").Append(logicalFrame)
              .Append(" sc=").Append(activeScene.name)
              .Append(" tftMs=").Append((TftAligner.CurrentTrackedTftSec * 1000.0).ToString("F6", CultureInfo.InvariantCulture))
              .Append(" uTftMs=").Append((((double)Time.time - (double)Time.fixedTime) * 1000.0).ToString("F6", CultureInfo.InvariantCulture))
              .Append(" cnt=").Append(sorted.Count);

            for (int i = 0; i < sorted.Count; i++)
            {
                Transform t = sorted[i].Value;
                if (t == null)
                    continue;
                Vector3 p = t.position;
                int xb = HashUtil.FloatToInt32Bits(p.x);
                int yb = HashUtil.FloatToInt32Bits(p.y);
                HealthManager hm = t.GetComponent<HealthManager>();
                int hp = hm != null ? hm.hp : -999;

                sb.Append(" | ")
                  .Append(sorted[i].Key).Append('=')
                  .Append(((uint)xb).ToString("X8", CultureInfo.InvariantCulture)).Append(',')
                  .Append(((uint)yb).ToString("X8", CultureInfo.InvariantCulture));
                if (hm != null)
                    sb.Append(':').Append(hp);
            }

            Bootstrap.WriteStdout(sb.ToString(), false);
        }

        private static void CollectRecursive(Transform t, string path, Dictionary<Transform, string> units)
        {
            if (t == null || !t.gameObject.activeInHierarchy)
                return;

            if (!units.ContainsKey(t))
            {
                bool interesting =
                    t.GetComponent<HealthManager>() != null ||
                    t.GetComponent<Rigidbody2D>() != null ||
                    t.GetComponent<DamageHero>() != null ||
                    t.GetComponent("PlayMakerFSM") != null ||
                    t.GetComponent("Animator") != null;
                if (interesting)
                    units[t] = SanitizePath(path);
            }

            int childCount = t.childCount;
            for (int i = 0; i < childCount; i++)
            {
                Transform c = t.GetChild(i);
                CollectRecursive(c, path + "/" + c.name + "#" + i.ToString(CultureInfo.InvariantCulture), units);
            }
        }

        private static int CompareUnitKey(KeyValuePair<string, Transform> a, KeyValuePair<string, Transform> b)
        {
            return string.CompareOrdinal(a.Key, b.Key);
        }

        private static string SanitizePath(string s)
        {
            return s.Replace(' ', '_').Replace('|', '_').Replace('=', '_');
        }
    }
}
