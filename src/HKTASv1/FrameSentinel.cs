using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Reflection.Emit;
using UnityEngine;
using UnityEngine.SceneManagement;
using USceneManager = UnityEngine.SceneManagement.SceneManager;

namespace HKTASv1
{
    public static class FrameSentinel
    {
        private delegate void NativeRngReader(ref UnityEngine.Random.State state, out int s0, out int s1, out int s2, out int s3);

        private struct TrackedEnemy
        {
            public HealthManager Hm;
            public GameObject Go;
            public Transform Tr;
            public int InstanceId;
            public ulong NameHash;
        }

        private struct EnemySnapshot
        {
            public ulong NameHash;
            public int XBits;
            public int YBits;
            public int Hp;
            public byte IsDead;
        }

        // Pointer-free unmanaged value type so Mono 2.0 Boehm GC allocates the array atomically (0 pointers scanned).
        private struct BaselineEntry
        {
            public byte Present;
            public int SceneId;
            public ulong Hash;
            public int FixedSteps;
            public int DtBits;
            public int HxBits;
            public int HyBits;
            public int HvxBits;
            public int HvyBits;
            public int HeroState;
            public ulong RngStateHash;
            public ulong RngTotalCalls;
            public uint RngFrameCalls;
            public ulong RngFrameDigest;
            public ulong NativeRngHash;
            public int EnemyCount;
            public ulong EnemyHash;
        }

        private static readonly List<TrackedEnemy> TrackedEnemies = new List<TrackedEnemy>(64);
        private static readonly Dictionary<int, int> TrackedEnemyIndices = new Dictionary<int, int>(64);
        private static readonly List<EnemySnapshot> EnemyBuffer = new List<EnemySnapshot>(64);
        private static char[] FrameLineBuf = new char[512];

        private static FieldInfo _rngS0;
        private static FieldInfo _rngS1;
        private static FieldInfo _rngS2;
        private static FieldInfo _rngS3;
        private static NativeRngReader _nativeRngReader;

        private static HeroController _cachedHero;
        private static Rigidbody2D _cachedHeroRb;

        private static int _cachedSceneHandle = int.MinValue;
        private static string _cachedSafeScene = "-";
        private static ulong _cachedSceneHash = HashUtil.Fnv1a64String("-");

        private static int _fixedStepsThisFrame;
        private static BaselineEntry[] _baselineArr;
        private static Dictionary<int, BaselineEntry> _baselineOverflow;
        private static List<string> _baselineScenePool;
        private static Dictionary<string, int> _baselineSceneIds;
        private static bool _hasBaseline;
        private static bool _desyncReported;

        public static void Initialize(ModConfig cfg)
        {
            Type stateType = typeof(UnityEngine.Random.State);
            BindingFlags flags = BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public;
            _rngS0 = stateType.GetField("s0", flags);
            _rngS1 = stateType.GetField("s1", flags);
            _rngS2 = stateType.GetField("s2", flags);
            _rngS3 = stateType.GetField("s3", flags);
            _nativeRngReader = BuildNativeRngReader(_rngS0, _rngS1, _rngS2, _rngS3);

            _cachedHero = null;
            _cachedHeroRb = null;
            _cachedSceneHandle = int.MinValue;
            _cachedSafeScene = "-";
            _cachedSceneHash = HashUtil.Fnv1a64String("-");

            TrackedEnemies.Clear();
            TrackedEnemyIndices.Clear();

            _fixedStepsThisFrame = 0;
            _desyncReported = false;
            _baselineArr = null;
            _baselineOverflow = null;
            _baselineScenePool = null;
            _baselineSceneIds = null;
            _hasBaseline = false;

            if (cfg.Sentinel == SentinelMode.Verify && !string.IsNullOrEmpty(cfg.VerifyBaselinePath))
                LoadBaseline(cfg.VerifyBaselinePath);
        }

        private static NativeRngReader BuildNativeRngReader(FieldInfo f0, FieldInfo f1, FieldInfo f2, FieldInfo f3)
        {
            if (f0 == null || f1 == null || f2 == null || f3 == null)
                return null;
            try
            {
                Type stateRefType = typeof(UnityEngine.Random.State).MakeByRefType();
                Type intRefType = typeof(int).MakeByRefType();
                DynamicMethod dm = new DynamicMethod(
                    "HKTAS_ReadNativeRngState",
                    typeof(void),
                    new Type[] { stateRefType, intRefType, intRefType, intRefType, intRefType },
                    typeof(FrameSentinel).Module,
                    true);
                ILGenerator il = dm.GetILGenerator();
                il.Emit(OpCodes.Ldarg_1);
                il.Emit(OpCodes.Ldarg_0);
                il.Emit(OpCodes.Ldfld, f0);
                il.Emit(OpCodes.Stind_I4);

                il.Emit(OpCodes.Ldarg_2);
                il.Emit(OpCodes.Ldarg_0);
                il.Emit(OpCodes.Ldfld, f1);
                il.Emit(OpCodes.Stind_I4);

                il.Emit(OpCodes.Ldarg_3);
                il.Emit(OpCodes.Ldarg_0);
                il.Emit(OpCodes.Ldfld, f2);
                il.Emit(OpCodes.Stind_I4);

                il.Emit(OpCodes.Ldarg_S, (byte)4);
                il.Emit(OpCodes.Ldarg_0);
                il.Emit(OpCodes.Ldfld, f3);
                il.Emit(OpCodes.Stind_I4);

                il.Emit(OpCodes.Ret);
                return (NativeRngReader)dm.CreateDelegate(typeof(NativeRngReader));
            }
            catch
            {
                return null;
            }
        }

        public static void OnFixedUpdate()
        {
            _fixedStepsThisFrame++;
        }

        public static void RegisterEnemy(HealthManager hm)
        {
            if (hm == null)
                return;
            int id = hm.GetInstanceID();
            GameObject go = hm.gameObject;
            ulong nameHash = go != null ? HashUtil.Fnv1a64String(go.name) : HashUtil.Fnv1a64String(string.Empty);

            int existingIdx;
            if (TrackedEnemyIndices.TryGetValue(id, out existingIdx))
            {
                TrackedEnemy updated = TrackedEnemies[existingIdx];
                updated.Hm = hm;
                updated.Go = go;
                updated.Tr = hm.transform;
                updated.NameHash = nameHash;
                TrackedEnemies[existingIdx] = updated;
                return;
            }

            TrackedEnemyIndices[id] = TrackedEnemies.Count;
            TrackedEnemies.Add(new TrackedEnemy
            {
                Hm = hm,
                Go = go,
                Tr = hm.transform,
                InstanceId = id,
                NameHash = nameHash
            });
        }

        public static void CaptureFrame(int logicalFrame)
        {
            ModConfig cfg = Bootstrap.Config;
            if (cfg == null || !cfg.Enabled || cfg.Sentinel == SentinelMode.Off)
            {
                _fixedStepsThisFrame = 0;
                ulong dummyState;
                ulong dummyTotal;
                uint dummyFrameCalls;
                ulong dummyDigest;
                DeterministicRng.CaptureAndResetFrameTelemetry(out dummyState, out dummyTotal, out dummyFrameCalls, out dummyDigest);
                return;
            }

            int fixedSteps = _fixedStepsThisFrame;
            _fixedStepsThisFrame = 0;

            Scene activeScene = USceneManager.GetActiveScene();
            int sceneHandle = activeScene.GetHashCode();
            if (sceneHandle == 0 || sceneHandle != _cachedSceneHandle)
            {
                string sceneName = activeScene.name;
                if (string.IsNullOrEmpty(sceneName))
                    sceneName = "-";
                _cachedSceneHandle = sceneHandle;
                _cachedSafeScene = Sanitize(sceneName);
                _cachedSceneHash = HashUtil.Fnv1a64String(sceneName);
            }
            string safeScene = _cachedSafeScene;
            ulong sceneHash = _cachedSceneHash;

            int dtBits = HashUtil.FloatToInt32Bits(Time.deltaTime);

            // Hero state
            int hxBits = 0;
            int hyBits = 0;
            int hvxBits = 0;
            int hvyBits = 0;
            int heroState = -1;
            HeroController hero = HeroController.instance;
            if (hero != null)
            {
                if (!ReferenceEquals(_cachedHero, hero))
                {
                    _cachedHero = hero;
                    _cachedHeroRb = hero.GetComponent<Rigidbody2D>();
                }
                Vector3 heroPos = hero.transform.position;
                hxBits = HashUtil.FloatToInt32Bits(heroPos.x);
                hyBits = HashUtil.FloatToInt32Bits(heroPos.y);

                Vector2 vel = _cachedHeroRb != null ? _cachedHeroRb.velocity : hero.current_velocity;
                hvxBits = HashUtil.FloatToInt32Bits(vel.x);
                hvyBits = HashUtil.FloatToInt32Bits(vel.y);
                heroState = (int)hero.hero_state;
            }
            else
            {
                _cachedHero = null;
                _cachedHeroRb = null;
            }

            // Deterministic RNG verification telemetry
            ulong rngStateHash;
            ulong rngTotalCalls;
            uint rngFrameCalls;
            ulong rngFrameDigest;
            DeterministicRng.CaptureAndResetFrameTelemetry(out rngStateHash, out rngTotalCalls, out rngFrameCalls, out rngFrameDigest);

            // Native Unity RNG state
            ulong nativeRngHash = HashNativeUnityRngState();

            // Active enemies sorted deterministically (O(1) swap-remove for destroyed enemies)
            EnemyBuffer.Clear();
            for (int i = TrackedEnemies.Count - 1; i >= 0; i--)
            {
                TrackedEnemy te = TrackedEnemies[i];
                HealthManager hm = te.Hm;
                if (hm == null)
                {
                    TrackedEnemyIndices.Remove(te.InstanceId);
                    int last = TrackedEnemies.Count - 1;
                    if (i != last)
                    {
                        TrackedEnemy moved = TrackedEnemies[last];
                        TrackedEnemies[i] = moved;
                        TrackedEnemyIndices[moved.InstanceId] = i;
                    }
                    TrackedEnemies.RemoveAt(last);
                    continue;
                }
                GameObject go = te.Go;
                if (go == null || !go.activeInHierarchy)
                    continue;

                Vector3 epos = te.Tr.position;
                EnemyBuffer.Add(new EnemySnapshot
                {
                    NameHash = te.NameHash,
                    XBits = HashUtil.FloatToInt32Bits(epos.x),
                    YBits = HashUtil.FloatToInt32Bits(epos.y),
                    Hp = hm.hp,
                    IsDead = hm.isDead ? (byte)1 : (byte)0
                });
            }

            int enemyCount = EnemyBuffer.Count;
            if (enemyCount > 1)
                EnemyBuffer.Sort(CompareEnemies);

            ulong enemyHash = HashUtil.FnvOffsetBasis;
            enemyHash = HashUtil.MixInt32(enemyHash, enemyCount);
            for (int i = 0; i < enemyCount; i++)
            {
                EnemySnapshot e = EnemyBuffer[i];
                enemyHash = HashUtil.MixUInt64(enemyHash, e.NameHash);
                enemyHash = HashUtil.MixInt32(enemyHash, e.XBits);
                enemyHash = HashUtil.MixInt32(enemyHash, e.YBits);
                enemyHash = HashUtil.MixInt32(enemyHash, e.Hp);
                enemyHash = HashUtil.MixByte(enemyHash, e.IsDead);
            }

            // Combined 64-bit FNV-1a frame hash
            ulong h = HashUtil.FnvOffsetBasis;
            h = HashUtil.MixInt32(h, logicalFrame);
            h = HashUtil.MixUInt64(h, sceneHash);
            h = HashUtil.MixInt32(h, fixedSteps);
            h = HashUtil.MixInt32(h, dtBits);
            h = HashUtil.MixInt32(h, hxBits);
            h = HashUtil.MixInt32(h, hyBits);
            h = HashUtil.MixInt32(h, hvxBits);
            h = HashUtil.MixInt32(h, hvyBits);
            h = HashUtil.MixInt32(h, heroState);
            h = HashUtil.MixUInt64(h, rngStateHash);
            h = HashUtil.MixUInt64(h, rngTotalCalls);
            h = HashUtil.MixUInt32(h, rngFrameCalls);
            h = HashUtil.MixUInt64(h, rngFrameDigest);
            h = HashUtil.MixUInt64(h, nativeRngHash);
            h = HashUtil.MixInt32(h, enemyCount);
            h = HashUtil.MixUInt64(h, enemyHash);

            int needed = 280 + safeScene.Length;
            if (FrameLineBuf.Length < needed)
                FrameLineBuf = new char[needed + 128];

            char[] buf = FrameLineBuf;
            int pos = 0;
            HashUtil.AppendString(buf, ref pos, "[HKTAS:FRAME] f=");
            HashUtil.AppendInt32(buf, ref pos, logicalFrame);
            HashUtil.AppendString(buf, ref pos, " h=");
            HashUtil.AppendHex16(buf, ref pos, h);
            HashUtil.AppendString(buf, ref pos, " sc=");
            HashUtil.AppendString(buf, ref pos, safeScene);
            HashUtil.AppendString(buf, ref pos, " fs=");
            HashUtil.AppendInt32(buf, ref pos, fixedSteps);
            HashUtil.AppendString(buf, ref pos, " dt=");
            HashUtil.AppendHex8(buf, ref pos, (uint)dtBits);
            HashUtil.AppendString(buf, ref pos, " hx=");
            HashUtil.AppendHex8(buf, ref pos, (uint)hxBits);
            HashUtil.AppendString(buf, ref pos, " hy=");
            HashUtil.AppendHex8(buf, ref pos, (uint)hyBits);
            HashUtil.AppendString(buf, ref pos, " hvx=");
            HashUtil.AppendHex8(buf, ref pos, (uint)hvxBits);
            HashUtil.AppendString(buf, ref pos, " hvy=");
            HashUtil.AppendHex8(buf, ref pos, (uint)hvyBits);
            HashUtil.AppendString(buf, ref pos, " hs=");
            HashUtil.AppendInt32(buf, ref pos, heroState);
            HashUtil.AppendString(buf, ref pos, " rs=");
            HashUtil.AppendHex16(buf, ref pos, rngStateHash);
            HashUtil.AppendString(buf, ref pos, " rc=");
            HashUtil.AppendUInt64(buf, ref pos, rngTotalCalls);
            HashUtil.AppendString(buf, ref pos, " rfc=");
            HashUtil.AppendUInt64(buf, ref pos, rngFrameCalls);
            HashUtil.AppendString(buf, ref pos, " rd=");
            HashUtil.AppendHex16(buf, ref pos, rngFrameDigest);
            HashUtil.AppendString(buf, ref pos, " nrs=");
            HashUtil.AppendHex16(buf, ref pos, nativeRngHash);
            HashUtil.AppendString(buf, ref pos, " ec=");
            HashUtil.AppendInt32(buf, ref pos, enemyCount);
            HashUtil.AppendString(buf, ref pos, " eh=");
            HashUtil.AppendHex16(buf, ref pos, enemyHash);
            buf[pos++] = '\n';

            Bootstrap.WriteStdoutChars(buf, pos, cfg.FlushStdoutEveryFrame);

            if (cfg.Sentinel == SentinelMode.Verify && _hasBaseline && !_desyncReported)
            {
                VerifyAgainstBaseline(
                    logicalFrame, h, safeScene, fixedSteps, dtBits,
                    hxBits, hyBits, hvxBits, hvyBits, heroState,
                    rngStateHash, rngTotalCalls, rngFrameCalls, rngFrameDigest,
                    nativeRngHash, enemyCount, enemyHash);
            }
        }

        private static ulong HashNativeUnityRngState()
        {
            UnityEngine.Random.State state = UnityEngine.Random.state;
            int s0;
            int s1;
            int s2;
            int s3;
            if (_nativeRngReader != null)
            {
                _nativeRngReader(ref state, out s0, out s1, out s2, out s3);
            }
            else
            {
                object boxed = state;
                s0 = _rngS0 != null ? (int)_rngS0.GetValue(boxed) : 0;
                s1 = _rngS1 != null ? (int)_rngS1.GetValue(boxed) : 0;
                s2 = _rngS2 != null ? (int)_rngS2.GetValue(boxed) : 0;
                s3 = _rngS3 != null ? (int)_rngS3.GetValue(boxed) : 0;
            }
            ulong h = HashUtil.FnvOffsetBasis;
            h = HashUtil.MixInt32(h, s0);
            h = HashUtil.MixInt32(h, s1);
            h = HashUtil.MixInt32(h, s2);
            h = HashUtil.MixInt32(h, s3);
            return h;
        }

        private static int CompareEnemies(EnemySnapshot a, EnemySnapshot b)
        {
            int c = a.NameHash.CompareTo(b.NameHash);
            if (c != 0) return c;
            c = a.XBits.CompareTo(b.XBits);
            if (c != 0) return c;
            c = a.YBits.CompareTo(b.YBits);
            if (c != 0) return c;
            c = a.Hp.CompareTo(b.Hp);
            if (c != 0) return c;
            return a.IsDead.CompareTo(b.IsDead);
        }

        private static int InternSceneName(string scene)
        {
            if (string.IsNullOrEmpty(scene))
                scene = "-";
            int id;
            if (_baselineSceneIds.TryGetValue(scene, out id))
                return id;
            id = _baselineScenePool.Count;
            _baselineScenePool.Add(scene);
            _baselineSceneIds[scene] = id;
            return id;
        }

        private static void LoadBaseline(string path)
        {
            if (!File.Exists(path))
            {
                Bootstrap.WriteStdout("[HKTAS:ERROR] VERIFY_BASELINE_NOT_FOUND path=" + path, true);
                return;
            }

            _baselineScenePool = new List<string>(64);
            _baselineSceneIds = new Dictionary<string, int>(64, StringComparer.Ordinal);
            BaselineEntry[] arr = new BaselineEntry[16384];
            Dictionary<int, BaselineEntry> overflow = null;
            int loadedCount = 0;

            using (StreamReader reader = new StreamReader(path))
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (!line.StartsWith("[HKTAS:FRAME] ", StringComparison.Ordinal))
                        continue;
                    int frame;
                    BaselineEntry entry;
                    if (!ParseFrameLine(line, out frame, out entry))
                        continue;

                    if (frame >= 0 && frame < 2000000)
                    {
                        if (frame >= arr.Length)
                        {
                            int newCap = arr.Length * 2;
                            while (newCap <= frame)
                                newCap *= 2;
                            Array.Resize(ref arr, newCap);
                        }
                        if (arr[frame].Present == 0)
                            loadedCount++;
                        arr[frame] = entry;
                    }
                    else
                    {
                        if (overflow == null)
                            overflow = new Dictionary<int, BaselineEntry>();
                        if (!overflow.ContainsKey(frame))
                            loadedCount++;
                        overflow[frame] = entry;
                    }
                }
            }

            _baselineArr = arr;
            _baselineOverflow = overflow;
            _hasBaseline = loadedCount > 0;
            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:VERIFY_LOAD] path={0} frames={1}",
                path,
                loadedCount), true);
        }

        private static bool ParseFrameLine(string line, out int frame, out BaselineEntry entry)
        {
            frame = -1;
            entry = default(BaselineEntry);
            entry.Present = 1;
            entry.SceneId = -1;

            int len = line.Length;
            int idx = 14; // skip "[HKTAS:FRAME] "
            while (idx < len)
            {
                while (idx < len && line[idx] == ' ')
                    idx++;
                if (idx >= len)
                    break;
                int tokStart = idx;
                int eq = -1;
                while (idx < len && line[idx] != ' ')
                {
                    if (eq < 0 && line[idx] == '=')
                        eq = idx;
                    idx++;
                }
                if (eq <= tokStart)
                    continue;

                int kLen = eq - tokStart;
                int vStart = eq + 1;
                int vLen = idx - vStart;
                if (vLen <= 0)
                    continue;

                char c0 = line[tokStart];
                if (kLen == 1)
                {
                    if (c0 == 'f') ParseIntSlice(line, vStart, vLen, out frame);
                    else if (c0 == 'h') ParseHexUlongSlice(line, vStart, vLen, out entry.Hash);
                }
                else if (kLen == 2)
                {
                    char c1 = line[tokStart + 1];
                    if (c0 == 's' && c1 == 'c') entry.SceneId = InternSceneName(line.Substring(vStart, vLen));
                    else if (c0 == 'f' && c1 == 's') ParseIntSlice(line, vStart, vLen, out entry.FixedSteps);
                    else if (c0 == 'd' && c1 == 't') ParseHexIntSlice(line, vStart, vLen, out entry.DtBits);
                    else if (c0 == 'h' && c1 == 'x') ParseHexIntSlice(line, vStart, vLen, out entry.HxBits);
                    else if (c0 == 'h' && c1 == 'y') ParseHexIntSlice(line, vStart, vLen, out entry.HyBits);
                    else if (c0 == 'h' && c1 == 's') ParseIntSlice(line, vStart, vLen, out entry.HeroState);
                    else if (c0 == 'r' && c1 == 's') ParseHexUlongSlice(line, vStart, vLen, out entry.RngStateHash);
                    else if (c0 == 'r' && c1 == 'c') ParseUlongSlice(line, vStart, vLen, out entry.RngTotalCalls);
                    else if (c0 == 'r' && c1 == 'd') ParseHexUlongSlice(line, vStart, vLen, out entry.RngFrameDigest);
                    else if (c0 == 'e' && c1 == 'c') ParseIntSlice(line, vStart, vLen, out entry.EnemyCount);
                    else if (c0 == 'e' && c1 == 'h') ParseHexUlongSlice(line, vStart, vLen, out entry.EnemyHash);
                }
                else if (kLen == 3)
                {
                    char c1 = line[tokStart + 1];
                    char c2 = line[tokStart + 2];
                    if (c0 == 'h' && c1 == 'v' && c2 == 'x') ParseHexIntSlice(line, vStart, vLen, out entry.HvxBits);
                    else if (c0 == 'h' && c1 == 'v' && c2 == 'y') ParseHexIntSlice(line, vStart, vLen, out entry.HvyBits);
                    else if (c0 == 'r' && c1 == 'f' && c2 == 'c')
                    {
                        ulong tmp;
                        if (ParseUlongSlice(line, vStart, vLen, out tmp))
                            entry.RngFrameCalls = (uint)tmp;
                    }
                    else if (c0 == 'n' && c1 == 'r' && c2 == 's') ParseHexUlongSlice(line, vStart, vLen, out entry.NativeRngHash);
                }
            }

            return frame >= 0;
        }

        private static bool ParseIntSlice(string s, int start, int len, out int val)
        {
            val = 0;
            int i = start;
            int end = start + len;
            bool neg = false;
            if (i < end && s[i] == '-')
            {
                neg = true;
                i++;
            }
            if (i >= end)
                return false;
            long acc = 0;
            for (; i < end; i++)
            {
                int d = s[i] - '0';
                if ((uint)d > 9U)
                    return false;
                acc = acc * 10 + d;
            }
            val = neg ? (int)(-acc) : (int)acc;
            return true;
        }

        private static bool ParseUlongSlice(string s, int start, int len, out ulong val)
        {
            val = 0UL;
            int end = start + len;
            for (int i = start; i < end; i++)
            {
                int d = s[i] - '0';
                if ((uint)d > 9U)
                    return false;
                val = val * 10UL + (ulong)d;
            }
            return true;
        }

        private static bool ParseHexUlongSlice(string s, int start, int len, out ulong val)
        {
            val = 0UL;
            int end = start + len;
            for (int i = start; i < end; i++)
            {
                char ch = s[i];
                int nib;
                if (ch >= '0' && ch <= '9') nib = ch - '0';
                else if (ch >= 'A' && ch <= 'F') nib = ch - 'A' + 10;
                else if (ch >= 'a' && ch <= 'f') nib = ch - 'a' + 10;
                else return false;
                val = (val << 4) | (ulong)(uint)nib;
            }
            return true;
        }

        private static bool ParseHexIntSlice(string s, int start, int len, out int val)
        {
            ulong u;
            bool ok = ParseHexUlongSlice(s, start, len, out u);
            val = (int)(uint)u;
            return ok;
        }

        private static bool TryGetBaseline(int frame, out BaselineEntry entry)
        {
            if (_baselineArr != null && frame >= 0 && frame < _baselineArr.Length)
            {
                entry = _baselineArr[frame];
                return entry.Present != 0;
            }
            if (_baselineOverflow != null)
                return _baselineOverflow.TryGetValue(frame, out entry);
            entry = default(BaselineEntry);
            return false;
        }

        private static void VerifyAgainstBaseline(
            int frame, ulong hash, string scene, int fs, int dtBits,
            int hxBits, int hyBits, int hvxBits, int hvyBits, int hs,
            ulong rsHash, ulong rc, uint rfc, ulong rdHash, ulong nrsHash,
            int ec, ulong ehHash)
        {
            BaselineEntry exp;
            if (!TryGetBaseline(frame, out exp))
                return;
            if (exp.Hash == hash)
                return;

            _desyncReported = true;
            string expScene = exp.SceneId >= 0 && exp.SceneId < _baselineScenePool.Count ? _baselineScenePool[exp.SceneId] : "-";
            string expHashHex = exp.Hash.ToString("X16", CultureInfo.InvariantCulture);
            string actHashHex = hash.ToString("X16", CultureInfo.InvariantCulture);

            string field = "hash";
            string expVal = expHashHex;
            string actVal = actHashHex;

            if (!string.Equals(expScene, scene, StringComparison.Ordinal))
            {
                field = "scene";
                expVal = expScene;
                actVal = scene;
            }
            else if (exp.FixedSteps != fs)
            {
                field = "fixedSteps";
                expVal = exp.FixedSteps.ToString(CultureInfo.InvariantCulture);
                actVal = fs.ToString(CultureInfo.InvariantCulture);
            }
            else if (exp.DtBits != dtBits)
            {
                field = "deltaTimeBits";
                expVal = ((uint)exp.DtBits).ToString("X8", CultureInfo.InvariantCulture);
                actVal = ((uint)dtBits).ToString("X8", CultureInfo.InvariantCulture);
            }
            else if (exp.HxBits != hxBits || exp.HyBits != hyBits)
            {
                field = "heroPos";
                expVal = ((uint)exp.HxBits).ToString("X8", CultureInfo.InvariantCulture) + "," + ((uint)exp.HyBits).ToString("X8", CultureInfo.InvariantCulture);
                actVal = ((uint)hxBits).ToString("X8", CultureInfo.InvariantCulture) + "," + ((uint)hyBits).ToString("X8", CultureInfo.InvariantCulture);
            }
            else if (exp.HvxBits != hvxBits || exp.HvyBits != hvyBits)
            {
                field = "heroVel";
                expVal = ((uint)exp.HvxBits).ToString("X8", CultureInfo.InvariantCulture) + "," + ((uint)exp.HvyBits).ToString("X8", CultureInfo.InvariantCulture);
                actVal = ((uint)hvxBits).ToString("X8", CultureInfo.InvariantCulture) + "," + ((uint)hvyBits).ToString("X8", CultureInfo.InvariantCulture);
            }
            else if (exp.HeroState != hs)
            {
                field = "heroState";
                expVal = exp.HeroState.ToString(CultureInfo.InvariantCulture);
                actVal = hs.ToString(CultureInfo.InvariantCulture);
            }
            else if (exp.RngFrameCalls != rfc || exp.RngTotalCalls != rc)
            {
                field = "rngCalls";
                expVal = exp.RngTotalCalls.ToString(CultureInfo.InvariantCulture) + "(+" + exp.RngFrameCalls.ToString(CultureInfo.InvariantCulture) + ")";
                actVal = rc.ToString(CultureInfo.InvariantCulture) + "(+" + rfc.ToString(CultureInfo.InvariantCulture) + ")";
            }
            else if (exp.RngFrameDigest != rdHash || exp.RngStateHash != rsHash)
            {
                field = "rngState";
                expVal = exp.RngStateHash.ToString("X16", CultureInfo.InvariantCulture) + "/" + exp.RngFrameDigest.ToString("X16", CultureInfo.InvariantCulture);
                actVal = rsHash.ToString("X16", CultureInfo.InvariantCulture) + "/" + rdHash.ToString("X16", CultureInfo.InvariantCulture);
            }
            else if (exp.NativeRngHash != nrsHash)
            {
                field = "nativeRngState";
                expVal = exp.NativeRngHash.ToString("X16", CultureInfo.InvariantCulture);
                actVal = nrsHash.ToString("X16", CultureInfo.InvariantCulture);
            }
            else if (exp.EnemyCount != ec || exp.EnemyHash != ehHash)
            {
                field = "enemies";
                expVal = exp.EnemyCount.ToString(CultureInfo.InvariantCulture) + ":" + exp.EnemyHash.ToString("X16", CultureInfo.InvariantCulture);
                actVal = ec.ToString(CultureInfo.InvariantCulture) + ":" + ehHash.ToString("X16", CultureInfo.InvariantCulture);
            }

            string msg = string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:DESYNC] f={0} firstDiff={1} expected={2} actual={3} expHash={4} actHash={5}",
                frame,
                field,
                expVal,
                actVal,
                expHashHex,
                actHashHex);
            Debug.LogError(msg);
            Bootstrap.WriteStdout(msg, true);
            Bootstrap.TriggerPause("SENTINEL_DESYNC", field);
        }

        private static string Sanitize(string s)
        {
            if (s.IndexOf(' ') < 0 && s.IndexOf('\t') < 0)
                return s;
            return s.Replace(' ', '_').Replace('\t', '_');
        }
    }
}
