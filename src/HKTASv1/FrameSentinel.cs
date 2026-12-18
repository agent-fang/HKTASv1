using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Text;
using UnityEngine;
using UnityEngine.SceneManagement;
using USceneManager = UnityEngine.SceneManagement.SceneManager;

namespace HKTASv1
{
    public static class FrameSentinel
    {
        private struct EnemySnapshot
        {
            public ulong NameHash;
            public int XBits;
            public int YBits;
            public int Hp;
            public byte IsDead;
        }

        private sealed class BaselineRecord
        {
            public string RawLine;
            public string HashHex;
            public string Scene;
            public string FixedSteps;
            public string DtHex;
            public string HxHex;
            public string HyHex;
            public string HvxHex;
            public string HvyHex;
            public string HeroState;
            public string RngStateHex;
            public string RngTotalCalls;
            public string RngFrameCalls;
            public string RngDigestHex;
            public string NativeRngHex;
            public string EnemyCount;
            public string EnemyHashHex;
        }

        private static readonly List<HealthManager> TrackedEnemies = new List<HealthManager>(64);
        private static readonly List<EnemySnapshot> EnemyBuffer = new List<EnemySnapshot>(64);
        private static readonly StringBuilder LineBuilder = new StringBuilder(256);

        private static FieldInfo _rngS0;
        private static FieldInfo _rngS1;
        private static FieldInfo _rngS2;
        private static FieldInfo _rngS3;

        private static HeroController _cachedHero;
        private static Rigidbody2D _cachedHeroRb;

        private static int _fixedStepsThisFrame;
        private static Dictionary<int, BaselineRecord> _baseline;
        private static bool _desyncReported;

        public static void Initialize(ModConfig cfg)
        {
            Type stateType = typeof(UnityEngine.Random.State);
            BindingFlags flags = BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public;
            _rngS0 = stateType.GetField("s0", flags);
            _rngS1 = stateType.GetField("s1", flags);
            _rngS2 = stateType.GetField("s2", flags);
            _rngS3 = stateType.GetField("s3", flags);

            _fixedStepsThisFrame = 0;
            _desyncReported = false;
            _baseline = null;

            if (cfg.Sentinel == SentinelMode.Verify && !string.IsNullOrEmpty(cfg.VerifyBaselinePath))
                LoadBaseline(cfg.VerifyBaselinePath);
        }

        public static void OnFixedUpdate()
        {
            _fixedStepsThisFrame++;
        }

        public static void RegisterEnemy(HealthManager hm)
        {
            if (hm == null)
                return;
            for (int i = 0; i < TrackedEnemies.Count; i++)
            {
                if (ReferenceEquals(TrackedEnemies[i], hm))
                    return;
            }
            TrackedEnemies.Add(hm);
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

            string sceneName = USceneManager.GetActiveScene().name;
            if (string.IsNullOrEmpty(sceneName))
                sceneName = "-";
            string safeScene = Sanitize(sceneName);
            ulong sceneHash = HashUtil.Fnv1a64String(sceneName);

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
                Vector3 pos = hero.transform.position;
                hxBits = HashUtil.FloatToInt32Bits(pos.x);
                hyBits = HashUtil.FloatToInt32Bits(pos.y);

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

            // Active enemies sorted deterministically
            EnemyBuffer.Clear();
            for (int i = TrackedEnemies.Count - 1; i >= 0; i--)
            {
                HealthManager hm = TrackedEnemies[i];
                if (hm == null)
                {
                    TrackedEnemies.RemoveAt(i);
                    continue;
                }
                GameObject go = hm.gameObject;
                if (go == null || !go.activeInHierarchy)
                    continue;

                Vector3 epos = hm.transform.position;
                EnemySnapshot snap = new EnemySnapshot
                {
                    NameHash = HashUtil.Fnv1a64String(go.name),
                    XBits = HashUtil.FloatToInt32Bits(epos.x),
                    YBits = HashUtil.FloatToInt32Bits(epos.y),
                    Hp = hm.hp,
                    IsDead = hm.isDead ? (byte)1 : (byte)0
                };
                EnemyBuffer.Add(snap);
            }

            if (EnemyBuffer.Count > 1)
                EnemyBuffer.Sort(CompareEnemies);

            ulong enemyHash = HashUtil.FnvOffsetBasis;
            enemyHash = HashUtil.MixInt32(enemyHash, EnemyBuffer.Count);
            for (int i = 0; i < EnemyBuffer.Count; i++)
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
            h = HashUtil.MixInt32(h, EnemyBuffer.Count);
            h = HashUtil.MixUInt64(h, enemyHash);

            string hashHex = h.ToString("X16", CultureInfo.InvariantCulture);
            string dtHex = ((uint)dtBits).ToString("X8", CultureInfo.InvariantCulture);
            string hxHex = ((uint)hxBits).ToString("X8", CultureInfo.InvariantCulture);
            string hyHex = ((uint)hyBits).ToString("X8", CultureInfo.InvariantCulture);
            string hvxHex = ((uint)hvxBits).ToString("X8", CultureInfo.InvariantCulture);
            string hvyHex = ((uint)hvyBits).ToString("X8", CultureInfo.InvariantCulture);
            string rsHex = rngStateHash.ToString("X16", CultureInfo.InvariantCulture);
            string rdHex = rngFrameDigest.ToString("X16", CultureInfo.InvariantCulture);
            string nrsHex = nativeRngHash.ToString("X16", CultureInfo.InvariantCulture);
            string ehHex = enemyHash.ToString("X16", CultureInfo.InvariantCulture);

            LineBuilder.Length = 0;
            LineBuilder.Append("[HKTAS:FRAME] f=").Append(logicalFrame);
            LineBuilder.Append(" h=").Append(hashHex);
            LineBuilder.Append(" sc=").Append(safeScene);
            LineBuilder.Append(" fs=").Append(fixedSteps);
            LineBuilder.Append(" dt=").Append(dtHex);
            LineBuilder.Append(" hx=").Append(hxHex);
            LineBuilder.Append(" hy=").Append(hyHex);
            LineBuilder.Append(" hvx=").Append(hvxHex);
            LineBuilder.Append(" hvy=").Append(hvyHex);
            LineBuilder.Append(" hs=").Append(heroState);
            LineBuilder.Append(" rs=").Append(rsHex);
            LineBuilder.Append(" rc=").Append(rngTotalCalls);
            LineBuilder.Append(" rfc=").Append(rngFrameCalls);
            LineBuilder.Append(" rd=").Append(rdHex);
            LineBuilder.Append(" nrs=").Append(nrsHex);
            LineBuilder.Append(" ec=").Append(EnemyBuffer.Count);
            LineBuilder.Append(" eh=").Append(ehHex);

            Bootstrap.WriteStdout(LineBuilder.ToString(), cfg.FlushStdoutEveryFrame);

            if (cfg.Sentinel == SentinelMode.Verify && _baseline != null && !_desyncReported)
            {
                VerifyAgainstBaseline(
                    logicalFrame, hashHex, safeScene,
                    fixedSteps.ToString(CultureInfo.InvariantCulture),
                    dtHex, hxHex, hyHex, hvxHex, hvyHex,
                    heroState.ToString(CultureInfo.InvariantCulture),
                    rsHex,
                    rngTotalCalls.ToString(CultureInfo.InvariantCulture),
                    rngFrameCalls.ToString(CultureInfo.InvariantCulture),
                    rdHex, nrsHex,
                    EnemyBuffer.Count.ToString(CultureInfo.InvariantCulture),
                    ehHex);
            }
        }

        private static ulong HashNativeUnityRngState()
        {
            object boxed = UnityEngine.Random.state;
            int s0 = _rngS0 != null ? (int)_rngS0.GetValue(boxed) : 0;
            int s1 = _rngS1 != null ? (int)_rngS1.GetValue(boxed) : 0;
            int s2 = _rngS2 != null ? (int)_rngS2.GetValue(boxed) : 0;
            int s3 = _rngS3 != null ? (int)_rngS3.GetValue(boxed) : 0;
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

        private static void LoadBaseline(string path)
        {
            if (!File.Exists(path))
            {
                Bootstrap.WriteStdout("[HKTAS:ERROR] VERIFY_BASELINE_NOT_FOUND path=" + path, true);
                return;
            }

            Dictionary<int, BaselineRecord> map = new Dictionary<int, BaselineRecord>(16384);
            string[] lines = File.ReadAllLines(path);
            for (int i = 0; i < lines.Length; i++)
            {
                string line = lines[i];
                if (!line.StartsWith("[HKTAS:FRAME] ", StringComparison.Ordinal))
                    continue;
                int frame;
                BaselineRecord rec = ParseFrameLine(line, out frame);
                if (rec != null)
                    map[frame] = rec;
            }
            _baseline = map;
            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:VERIFY_LOAD] path={0} frames={1}",
                path,
                map.Count), true);
        }

        private static BaselineRecord ParseFrameLine(string line, out int frame)
        {
            frame = -1;
            BaselineRecord rec = new BaselineRecord { RawLine = line };
            string[] parts = line.Split(' ');
            for (int i = 1; i < parts.Length; i++)
            {
                int eq = parts[i].IndexOf('=');
                if (eq <= 0) continue;
                string k = parts[i].Substring(0, eq);
                string v = parts[i].Substring(eq + 1);
                if (k == "f") int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out frame);
                else if (k == "h") rec.HashHex = v;
                else if (k == "sc") rec.Scene = v;
                else if (k == "fs") rec.FixedSteps = v;
                else if (k == "dt") rec.DtHex = v;
                else if (k == "hx") rec.HxHex = v;
                else if (k == "hy") rec.HyHex = v;
                else if (k == "hvx") rec.HvxHex = v;
                else if (k == "hvy") rec.HvyHex = v;
                else if (k == "hs") rec.HeroState = v;
                else if (k == "rs") rec.RngStateHex = v;
                else if (k == "rc") rec.RngTotalCalls = v;
                else if (k == "rfc") rec.RngFrameCalls = v;
                else if (k == "rd") rec.RngDigestHex = v;
                else if (k == "nrs") rec.NativeRngHex = v;
                else if (k == "ec") rec.EnemyCount = v;
                else if (k == "eh") rec.EnemyHashHex = v;
            }
            return frame >= 0 ? rec : null;
        }

        private static void VerifyAgainstBaseline(
            int frame, string hashHex, string scene, string fs, string dtHex,
            string hxHex, string hyHex, string hvxHex, string hvyHex, string hs,
            string rsHex, string rc, string rfc, string rdHex, string nrsHex,
            string ec, string ehHex)
        {
            BaselineRecord exp;
            if (!_baseline.TryGetValue(frame, out exp))
                return;
            if (string.Equals(exp.HashHex, hashHex, StringComparison.Ordinal))
                return;

            _desyncReported = true;
            string field = "hash";
            string expVal = exp.HashHex;
            string actVal = hashHex;

            if (exp.Scene != scene) { field = "scene"; expVal = exp.Scene; actVal = scene; }
            else if (exp.FixedSteps != fs) { field = "fixedSteps"; expVal = exp.FixedSteps; actVal = fs; }
            else if (exp.DtHex != dtHex) { field = "deltaTimeBits"; expVal = exp.DtHex; actVal = dtHex; }
            else if (exp.HxHex != hxHex || exp.HyHex != hyHex) { field = "heroPos"; expVal = exp.HxHex + "," + exp.HyHex; actVal = hxHex + "," + hyHex; }
            else if (exp.HvxHex != hvxHex || exp.HvyHex != hvyHex) { field = "heroVel"; expVal = exp.HvxHex + "," + exp.HvyHex; actVal = hvxHex + "," + hvyHex; }
            else if (exp.HeroState != hs) { field = "heroState"; expVal = exp.HeroState; actVal = hs; }
            else if (exp.RngFrameCalls != rfc || exp.RngTotalCalls != rc) { field = "rngCalls"; expVal = exp.RngTotalCalls + "(+" + exp.RngFrameCalls + ")"; actVal = rc + "(+" + rfc + ")"; }
            else if (exp.RngDigestHex != rdHex || exp.RngStateHex != rsHex) { field = "rngState"; expVal = exp.RngStateHex + "/" + exp.RngDigestHex; actVal = rsHex + "/" + rdHex; }
            else if (exp.NativeRngHex != nrsHex) { field = "nativeRngState"; expVal = exp.NativeRngHex; actVal = nrsHex; }
            else if (exp.EnemyCount != ec || exp.EnemyHashHex != ehHex) { field = "enemies"; expVal = exp.EnemyCount + ":" + exp.EnemyHashHex; actVal = ec + ":" + ehHex; }

            string msg = string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:DESYNC] f={0} firstDiff={1} expected={2} actual={3} expHash={4} actHash={5}",
                frame,
                field,
                expVal,
                actVal,
                exp.HashHex,
                hashHex);
            Debug.LogError(msg);
            Bootstrap.WriteStdout(msg, true);
            Bootstrap.TriggerPause("SENTINEL_DESYNC", field);
        }

        private static string Sanitize(string s)
        {
            return s.Replace(' ', '_').Replace('\t', '_');
        }
    }
}
