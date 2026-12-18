using System;
using System.Collections.Generic;
using System.Globalization;
using System.Reflection;
using System.Text;
using UnityEngine;
using UnityEngine.SceneManagement;
using USceneManager = UnityEngine.SceneManagement.SceneManager;

namespace HKTASv1
{
    // Opt-in diagnostic dumper (disabled unless HKTAS_ENTITY_DUMP_SCENE is set).
    // Records all active scene units (Hero, HealthManager, Rigidbody2D, DamageHero, PlayMakerFSM, Animator)
    // for N frames after entering the target scene to verify cross-path state reproducibility.
    public static class EntityProbe
    {
        private struct CachedUnitMeta
        {
            public string Key;
            public HealthManager Hm;
            public int ParentId;
            public int SiblingIndex;
            public int RootId;
            public int RootIndex;
        }

        private struct FrameUnit
        {
            public string Key;
            public Transform Tr;
            public HealthManager Hm;
        }

        private static string[] _targetScenes = new string[0];
        private static bool _matchAllScenes;
        private static int _maxFrames;
        private static bool _active;
        private static int _runId;
        private static int _relFrame;
        private static int _lastSceneHandle = int.MinValue;
        private static string _lastActiveScene = string.Empty;

        private static Type _playMakerFsmType;
        private static Type _animatorType;

        private static readonly List<GameObject> RootBuffer = new List<GameObject>(128);
        private static readonly List<HealthManager> HmBuffer = new List<HealthManager>(64);
        private static readonly List<Rigidbody2D> RbBuffer = new List<Rigidbody2D>(128);
        private static readonly List<DamageHero> DhBuffer = new List<DamageHero>(64);
        private static readonly Dictionary<int, int> RootIndexByTransformId = new Dictionary<int, int>(128);
        private static readonly Dictionary<int, CachedUnitMeta> UnitCache = new Dictionary<int, CachedUnitMeta>(512);
        private static readonly HashSet<int> FrameSeenIds = new HashSet<int>();
        private static readonly List<FrameUnit> FrameUnits = new List<FrameUnit>(256);
        private static readonly List<Transform> PathStack = new List<Transform>(16);
        private static readonly StringBuilder PathBuilder = new StringBuilder(128);
        private static readonly StringBuilder DumpBuilder = new StringBuilder(8192);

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
            _lastSceneHandle = int.MinValue;
            _lastActiveScene = string.Empty;
            UnitCache.Clear();

            if (_matchAllScenes || _targetScenes.Length > 0)
            {
                _playMakerFsmType = FindLoadedType("PlayMakerFSM");
                _animatorType = FindLoadedType("UnityEngine.Animator");
            }
        }

        private static Type FindLoadedType(string fullName)
        {
            Type direct = Type.GetType(fullName, false);
            if (direct != null)
                return direct;
            Assembly[] asms = AppDomain.CurrentDomain.GetAssemblies();
            for (int i = 0; i < asms.Length; i++)
            {
                Type t = asms[i].GetType(fullName, false);
                if (t != null)
                    return t;
            }
            return null;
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
            int curHandle = activeScene.GetHashCode();
            string curName = activeScene.IsValid() ? (activeScene.name ?? string.Empty) : string.Empty;
            bool inScene = IsTargetScene(curName);

            bool sceneChanged = curHandle != _lastSceneHandle || !string.Equals(curName, _lastActiveScene, StringComparison.Ordinal);
            if (sceneChanged)
            {
                UnitCache.Clear();
                _lastSceneHandle = curHandle;
            }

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

            DumpCurrentUnits(logicalFrame, activeScene, curName);
            _relFrame++;
            if (_relFrame >= _maxFrames)
                _active = false;
        }

        private static void DumpCurrentUnits(int logicalFrame, Scene activeScene, string sceneName)
        {
            FrameSeenIds.Clear();
            FrameUnits.Clear();
            RootBuffer.Clear();
            RootIndexByTransformId.Clear();

            HeroController hc = HeroController.instance;
            if (hc != null && hc.transform != null)
            {
                Transform htr = hc.transform;
                int hid = htr.GetInstanceID();
                FrameSeenIds.Add(hid);
                FrameUnits.Add(new FrameUnit
                {
                    Key = "Hero",
                    Tr = htr,
                    Hm = null
                });
            }

            activeScene.GetRootGameObjects(RootBuffer);
            int rootCount = RootBuffer.Count;
            for (int i = 0; i < rootCount; i++)
            {
                GameObject root = RootBuffer[i];
                if (root != null)
                    RootIndexByTransformId[root.transform.GetInstanceID()] = i;
            }

            for (int i = 0; i < rootCount; i++)
            {
                GameObject root = RootBuffer[i];
                if (root == null || !root.activeInHierarchy)
                    continue;

                HmBuffer.Clear();
                root.GetComponentsInChildren<HealthManager>(false, HmBuffer);
                for (int j = 0; j < HmBuffer.Count; j++)
                {
                    HealthManager hm = HmBuffer[j];
                    if (hm != null)
                        AddInterestingTransform(hm.transform, hm, true);
                }

                RbBuffer.Clear();
                root.GetComponentsInChildren<Rigidbody2D>(false, RbBuffer);
                for (int j = 0; j < RbBuffer.Count; j++)
                {
                    Rigidbody2D rb = RbBuffer[j];
                    if (rb != null)
                        AddInterestingTransform(rb.transform, null, false);
                }

                DhBuffer.Clear();
                root.GetComponentsInChildren<DamageHero>(false, DhBuffer);
                for (int j = 0; j < DhBuffer.Count; j++)
                {
                    DamageHero dh = DhBuffer[j];
                    if (dh != null)
                        AddInterestingTransform(dh.transform, null, false);
                }

                if (_playMakerFsmType != null)
                {
                    Component[] fsms = root.GetComponentsInChildren(_playMakerFsmType, false);
                    for (int j = 0; j < fsms.Length; j++)
                    {
                        Component c = fsms[j];
                        if (c != null)
                            AddInterestingTransform(c.transform, null, false);
                    }
                }

                if (_animatorType != null)
                {
                    Component[] anims = root.GetComponentsInChildren(_animatorType, false);
                    for (int j = 0; j < anims.Length; j++)
                    {
                        Component c = anims[j];
                        if (c != null)
                            AddInterestingTransform(c.transform, null, false);
                    }
                }
            }

            if (FrameUnits.Count > 1)
                FrameUnits.Sort(CompareFrameUnit);

            DumpBuilder.Length = 0;
            DumpBuilder.Append("[HKTAS:PROBE] run=").Append(_runId)
              .Append(" rel=").Append(_relFrame)
              .Append(" f=").Append(logicalFrame)
              .Append(" sc=").Append(sceneName)
              .Append(" tftMs=").Append((TftAligner.CurrentTrackedTftSec * 1000.0).ToString("F6", CultureInfo.InvariantCulture))
              .Append(" uTftMs=").Append((((double)Time.time - (double)Time.fixedTime) * 1000.0).ToString("F6", CultureInfo.InvariantCulture))
              .Append(" cnt=").Append(FrameUnits.Count);

            for (int i = 0; i < FrameUnits.Count; i++)
            {
                FrameUnit u = FrameUnits[i];
                Transform t = u.Tr;
                if (t == null)
                    continue;
                Vector3 p = t.position;
                uint xb = (uint)HashUtil.FloatToInt32Bits(p.x);
                uint yb = (uint)HashUtil.FloatToInt32Bits(p.y);

                DumpBuilder.Append(" | ").Append(u.Key).Append('=');
                HashUtil.AppendHex8(DumpBuilder, xb);
                DumpBuilder.Append(',');
                HashUtil.AppendHex8(DumpBuilder, yb);
                if (u.Hm != null)
                    DumpBuilder.Append(':').Append(u.Hm.hp);
            }

            Bootstrap.WriteStdout(DumpBuilder.ToString(), false);
        }

        private static void AddInterestingTransform(Transform t, HealthManager knownHm, bool hmKnown)
        {
            if (t == null)
                return;
            int id = t.GetInstanceID();
            if (!FrameSeenIds.Add(id))
                return;

            Transform parent = t.parent;
            int parentId = parent != null ? parent.GetInstanceID() : 0;
            int sibIdx = parent != null ? t.GetSiblingIndex() : -1;

            CachedUnitMeta meta;
            if (UnitCache.TryGetValue(id, out meta) && meta.ParentId == parentId && meta.SiblingIndex == sibIdx)
            {
                int curRootIdx;
                if (RootIndexByTransformId.TryGetValue(meta.RootId, out curRootIdx) && curRootIdx == meta.RootIndex)
                {
                    HealthManager hm = hmKnown ? knownHm : meta.Hm;
                    if (hmKnown && !ReferenceEquals(meta.Hm, knownHm))
                    {
                        meta.Hm = knownHm;
                        UnitCache[id] = meta;
                    }
                    FrameUnits.Add(new FrameUnit { Key = meta.Key, Tr = t, Hm = hm });
                    return;
                }
            }

            int rootId;
            int rootIndex;
            string key = BuildSanitizedPath(t, out rootId, out rootIndex);
            HealthManager resolvedHm = hmKnown ? knownHm : t.GetComponent<HealthManager>();
            UnitCache[id] = new CachedUnitMeta
            {
                Key = key,
                Hm = resolvedHm,
                ParentId = parentId,
                SiblingIndex = sibIdx,
                RootId = rootId,
                RootIndex = rootIndex
            };
            FrameUnits.Add(new FrameUnit { Key = key, Tr = t, Hm = resolvedHm });
        }

        private static string BuildSanitizedPath(Transform t, out int rootId, out int rootIndex)
        {
            PathStack.Clear();
            Transform cur = t;
            while (cur != null)
            {
                PathStack.Add(cur);
                cur = cur.parent;
            }

            int top = PathStack.Count - 1;
            Transform root = PathStack[top];
            rootId = root.GetInstanceID();
            if (!RootIndexByTransformId.TryGetValue(rootId, out rootIndex))
                rootIndex = root.GetSiblingIndex();

            PathBuilder.Length = 0;
            AppendSanitized(PathBuilder, root.name);
            PathBuilder.Append('#').Append(rootIndex);

            for (int i = top - 1; i >= 0; i--)
            {
                Transform node = PathStack[i];
                PathBuilder.Append('/');
                AppendSanitized(PathBuilder, node.name);
                PathBuilder.Append('#').Append(node.GetSiblingIndex());
            }

            return PathBuilder.ToString();
        }

        private static void AppendSanitized(StringBuilder sb, string s)
        {
            if (string.IsNullOrEmpty(s))
                return;
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                sb.Append((c == ' ' || c == '|' || c == '=') ? '_' : c);
            }
        }

        private static int CompareFrameUnit(FrameUnit a, FrameUnit b)
        {
            return string.CompareOrdinal(a.Key, b.Key);
        }
    }
}
