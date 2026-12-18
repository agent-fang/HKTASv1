using System;
using System.Globalization;
using UnityEngine;

namespace HKTASv1
{
    public static class DeterministicRng
    {
        private static readonly object Sync = new object();

        // Xoshiro256** state
        private static ulong _s0;
        private static ulong _s1;
        private static ulong _s2;
        private static ulong _s3;

        private static bool _initialized;
        private static ulong _baseSeed;
        private static ulong _sysRandomCounter;
        private static ulong _guidCounter;
        private static int _sceneTransitionSeq;

        // Per-frame & cumulative RNG call verification metrics
        private static ulong _totalCalls;
        private static uint _frameCalls;
        private static ulong _frameDigest = HashUtil.FnvOffsetBasis;

        // Isolated visual-only PRNG for screen-space post-processing (OnRenderImage film grain)
        // so render-frame skipping (libTAS fast-forward) and frameCount mod N never perturb gameplay RNG.
        private static ulong _visualState = 0x56495355414C3031UL;

        public static void Initialize(ulong baseSeed)
        {
            lock (Sync)
            {
                _baseSeed = baseSeed;
                _sysRandomCounter = 0;
                _guidCounter = 0;
                _sceneTransitionSeq = 0;
                _totalCalls = 0;
                _frameCalls = 0;
                _frameDigest = HashUtil.FnvOffsetBasis;
                _visualState = SplitMix64Step(baseSeed ^ 0x56495355414C3031UL);
                SeedStateUnlocked(baseSeed);
                _initialized = true;
            }
            SyncNativeUnityRng(baseSeed);
        }

        public static void OnSceneActivating(string sceneName)
        {
            ulong derivedSeed = 0;
            int seq;
            ulong stateHash;
            bool doReseed = Bootstrap.Config != null && Bootstrap.Config.ReseedOnSceneActivation;

            lock (Sync)
            {
                EnsureSeededUnlocked();
                _sceneTransitionSeq++;
                seq = _sceneTransitionSeq;
                if (doReseed)
                {
                    ulong sceneHash = HashUtil.Fnv1a64String(sceneName ?? string.Empty);
                    derivedSeed = SplitMix64Step(_baseSeed ^ sceneHash);
                    SeedStateUnlocked(derivedSeed);
                    _visualState = SplitMix64Step(_baseSeed ^ sceneHash ^ 0x56495355414C3031UL);
                }
                stateHash = ComputeStateHashUnlocked();
            }

            if (doReseed)
            {
                SyncNativeUnityRng(derivedSeed);
                Bootstrap.WriteStdout(string.Format(
                    CultureInfo.InvariantCulture,
                    "[HKTAS:RNG_SEED] f={0} seq={1} scene={2} seed={3:X16} state={4:X16}",
                    Bootstrap.LogicalFrame,
                    seq,
                    Sanitize(sceneName),
                    derivedSeed,
                    stateHash));
            }
        }

        public static void MutateSteps(uint steps, int bitCount, uint rawBits)
        {
            ulong stateHash;
            ulong syncSeed;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                ulong lastOut = 0UL;
                for (uint i = 0; i < steps; i++)
                    lastOut = NextUInt64Unlocked();
                RecordCallUnlocked(-1, 11, ((ulong)steps << 32) ^ (lastOut & 0xFFFFFFFFUL));
                stateHash = ComputeStateHashUnlocked();
                syncSeed = SplitMix64Step(_s0 ^ _s1 ^ _s2 ^ _s3);
            }

            if (steps > 0)
                SyncNativeUnityRng(syncSeed);

            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:RNG_MUTATE] f={0} steps={1} bits={2} raw={3} state={4:X16}",
                Bootstrap.LogicalFrame,
                steps,
                bitCount,
                rawBits,
                stateHash), true);
        }

        public static int VisualRangeInt(int min, int max)
        {
            if (min == max)
                return min;
            if (min > max)
            {
                int tmp = min;
                min = max;
                max = tmp;
            }
            uint raw;
            lock (Sync)
            {
                raw = (uint)(SplitMix64Next(ref _visualState) >> 32);
            }
            ulong span = (ulong)((long)max - (long)min);
            return (int)((long)min + (long)(((ulong)raw * span) >> 32));
        }

        public static float VisualRangeFloat(float min, float max)
        {
            if (min > max)
            {
                float tmp = min;
                min = max;
                max = tmp;
            }
            float unit = NextVisualUnitFloat();
            float result = min + (max - min) * unit;
            if (result < min) result = min;
            if (result > max) result = max;
            return result;
        }

        public static float VisualValue()
        {
            return NextVisualUnitFloat();
        }

        private static float NextVisualUnitFloat()
        {
            uint raw;
            lock (Sync)
            {
                raw = (uint)(SplitMix64Next(ref _visualState) >> 32);
            }
            return (raw >> 8) * (1.0f / 16777215.0f);
        }

        public static void InitState(int seed, int siteId)
        {
            ulong uSeed = (uint)seed;
            ulong stateHash;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                SeedStateUnlocked(uSeed);
                RecordCallUnlocked(siteId, 1, uSeed);
                stateHash = ComputeStateHashUnlocked();
            }
            UnityEngine.Random.InitState(seed);
            MaybeTrace(siteId, "InitState", uSeed, stateHash);
        }

        public static int RangeInt(int min, int max, int siteId)
        {
            if (min == max)
            {
                ulong stateHash;
                lock (Sync)
                {
                    EnsureSeededUnlocked();
                    RecordCallUnlocked(siteId, 2, (uint)min);
                    stateHash = ComputeStateHashUnlocked();
                }
                MaybeTrace(siteId, "RangeInt", (uint)min, stateHash);
                return min;
            }

            if (min > max)
            {
                int tmp = min;
                min = max;
                max = tmp;
            }

            int result;
            ulong hashAfter;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                ulong span = (ulong)((long)max - (long)min);
                uint raw = NextUInt32Unlocked();
                result = (int)((long)min + (long)(((ulong)raw * span) >> 32));
                RecordCallUnlocked(siteId, 2, (uint)result);
                hashAfter = ComputeStateHashUnlocked();
            }
            MaybeTrace(siteId, "RangeInt", (uint)result, hashAfter);
            return result;
        }

        public static float RangeFloat(float min, float max, int siteId)
        {
            if (min > max)
            {
                float tmp = min;
                min = max;
                max = tmp;
            }

            float result;
            ulong hashAfter;
            uint bits;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                float unit = NextUnitFloatUnlocked();
                result = min + (max - min) * unit;
                if (result < min) result = min;
                if (result > max) result = max;
                bits = (uint)HashUtil.FloatToInt32Bits(result);
                RecordCallUnlocked(siteId, 3, bits);
                hashAfter = ComputeStateHashUnlocked();
            }
            MaybeTrace(siteId, "RangeFloat", bits, hashAfter);
            return result;
        }

        public static float Value(int siteId)
        {
            float result;
            ulong hashAfter;
            uint bits;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                result = NextUnitFloatUnlocked();
                bits = (uint)HashUtil.FloatToInt32Bits(result);
                RecordCallUnlocked(siteId, 4, bits);
                hashAfter = ComputeStateHashUnlocked();
            }
            MaybeTrace(siteId, "Value", bits, hashAfter);
            return result;
        }

        public static Vector2 InsideUnitCircle(int siteId)
        {
            Vector2 result;
            ulong hashAfter;
            ulong bits;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                float angle = NextUnitFloatUnlocked() * (2.0f * Mathf.PI);
                float radius = Mathf.Sqrt(NextUnitFloatUnlocked());
                result = new Vector2(Mathf.Cos(angle) * radius, Mathf.Sin(angle) * radius);
                bits = ((ulong)(uint)HashUtil.FloatToInt32Bits(result.x)) |
                       (((ulong)(uint)HashUtil.FloatToInt32Bits(result.y)) << 32);
                RecordCallUnlocked(siteId, 5, bits);
                hashAfter = ComputeStateHashUnlocked();
            }
            MaybeTrace(siteId, "InsideUnitCircle", bits, hashAfter);
            return result;
        }

        public static Vector3 OnUnitSphere(int siteId)
        {
            Vector3 result;
            ulong hashAfter;
            ulong bits;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                float z = NextUnitFloatUnlocked() * 2.0f - 1.0f;
                float phi = NextUnitFloatUnlocked() * (2.0f * Mathf.PI);
                float r = Mathf.Sqrt(Mathf.Max(0.0f, 1.0f - z * z));
                result = new Vector3(r * Mathf.Cos(phi), r * Mathf.Sin(phi), z);
                bits = HashUtil.MixFloatBits(HashUtil.MixFloatBits(HashUtil.MixFloatBits(HashUtil.FnvOffsetBasis, result.x), result.y), result.z);
                RecordCallUnlocked(siteId, 6, bits);
                hashAfter = ComputeStateHashUnlocked();
            }
            MaybeTrace(siteId, "OnUnitSphere", bits, hashAfter);
            return result;
        }

        public static Vector3 InsideUnitSphere(int siteId)
        {
            Vector3 result;
            ulong hashAfter;
            ulong bits;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                float z = NextUnitFloatUnlocked() * 2.0f - 1.0f;
                float phi = NextUnitFloatUnlocked() * (2.0f * Mathf.PI);
                float r = Mathf.Sqrt(Mathf.Max(0.0f, 1.0f - z * z));
                float scale = Mathf.Pow(NextUnitFloatUnlocked(), 1.0f / 3.0f);
                result = new Vector3(r * Mathf.Cos(phi) * scale, r * Mathf.Sin(phi) * scale, z * scale);
                bits = HashUtil.MixFloatBits(HashUtil.MixFloatBits(HashUtil.MixFloatBits(HashUtil.FnvOffsetBasis, result.x), result.y), result.z);
                RecordCallUnlocked(siteId, 7, bits);
                hashAfter = ComputeStateHashUnlocked();
            }
            MaybeTrace(siteId, "InsideUnitSphere", bits, hashAfter);
            return result;
        }

        public static Quaternion Rotation(int siteId)
        {
            Quaternion result;
            ulong hashAfter;
            ulong bits;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                float u1 = NextUnitFloatUnlocked();
                float u2 = NextUnitFloatUnlocked() * (2.0f * Mathf.PI);
                float u3 = NextUnitFloatUnlocked() * (2.0f * Mathf.PI);
                float sq1 = Mathf.Sqrt(Mathf.Max(0.0f, 1.0f - u1));
                float sq2 = Mathf.Sqrt(Mathf.Max(0.0f, u1));
                result = new Quaternion(
                    sq1 * Mathf.Sin(u2),
                    sq1 * Mathf.Cos(u2),
                    sq2 * Mathf.Sin(u3),
                    sq2 * Mathf.Cos(u3));
                bits = HashUtil.MixFloatBits(
                    HashUtil.MixFloatBits(
                        HashUtil.MixFloatBits(
                            HashUtil.MixFloatBits(HashUtil.FnvOffsetBasis, result.x), result.y), result.z), result.w);
                RecordCallUnlocked(siteId, 8, bits);
                hashAfter = ComputeStateHashUnlocked();
            }
            MaybeTrace(siteId, "Rotation", bits, hashAfter);
            return result;
        }

        public static Color ColorHSV(float hueMin, float hueMax, float satMin, float satMax, float valMin, float valMax, float alphaMin, float alphaMax, int siteId)
        {
            float h = RangeFloat(hueMin, hueMax, siteId);
            float s = RangeFloat(satMin, satMax, siteId);
            float v = RangeFloat(valMin, valMax, siteId);
            float a = RangeFloat(alphaMin, alphaMax, siteId);
            Color c = Color.HSVToRGB(h, s, v, true);
            c.a = a;
            return c;
        }

        public static System.Random CreateSystemRandom(int siteId)
        {
            int seed;
            ulong hashAfter;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                _sysRandomCounter++;
                ulong mixed = SplitMix64Step(_baseSeed ^ (_sysRandomCounter * 0xBF58476D1CE4E5B9UL) ^ (ulong)(uint)siteId);
                seed = (int)(mixed & 0x7FFFFFFFUL);
                RecordCallUnlocked(siteId, 9, (uint)seed);
                hashAfter = ComputeStateHashUnlocked();
            }
            MaybeTrace(siteId, "SysRandom", (uint)seed, hashAfter);
            return new System.Random(seed);
        }

        public static Guid NextGuid(int siteId)
        {
            byte[] bytes = new byte[16];
            ulong a;
            ulong b;
            ulong hashAfter;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                _guidCounter++;
                a = SplitMix64Step(_baseSeed ^ (_guidCounter * 0x94D049BB133111EBUL) ^ (ulong)(uint)siteId);
                b = SplitMix64Step(a ^ 0xD6E8FEB86659FD93UL);
                RecordCallUnlocked(siteId, 10, a ^ b);
                hashAfter = ComputeStateHashUnlocked();
            }
            WriteUlongLE(bytes, 0, a);
            WriteUlongLE(bytes, 8, b);
            bytes[6] = (byte)((bytes[6] & 0x0F) | 0x40);
            bytes[8] = (byte)((bytes[8] & 0x3F) | 0x80);
            MaybeTrace(siteId, "Guid", a ^ b, hashAfter);
            return new Guid(bytes);
        }

        public static void CaptureAndResetFrameTelemetry(out ulong stateHash, out ulong totalCalls, out uint frameCalls, out ulong frameDigest)
        {
            lock (Sync)
            {
                EnsureSeededUnlocked();
                stateHash = ComputeStateHashUnlocked();
                totalCalls = _totalCalls;
                frameCalls = _frameCalls;
                frameDigest = _frameDigest;
                _frameCalls = 0;
                _frameDigest = HashUtil.FnvOffsetBasis;
            }
        }

        private static void EnsureSeededUnlocked()
        {
            if (!_initialized)
            {
                _baseSeed = 0x484B544153763101UL;
                SeedStateUnlocked(_baseSeed);
                _initialized = true;
            }
        }

        private static void SeedStateUnlocked(ulong seed)
        {
            ulong z = seed;
            _s0 = SplitMix64Next(ref z);
            _s1 = SplitMix64Next(ref z);
            _s2 = SplitMix64Next(ref z);
            _s3 = SplitMix64Next(ref z);
            if ((_s0 | _s1 | _s2 | _s3) == 0UL)
                _s0 = 0x9E3779B97F4A7C15UL;
        }

        private static ulong NextUInt64Unlocked()
        {
            ulong result = RotateLeft(_s1 * 5UL, 7) * 9UL;
            ulong t = _s1 << 17;

            _s2 ^= _s0;
            _s3 ^= _s1;
            _s1 ^= _s2;
            _s0 ^= _s3;

            _s2 ^= t;
            _s3 = RotateLeft(_s3, 45);
            return result;
        }

        private static uint NextUInt32Unlocked()
        {
            return (uint)(NextUInt64Unlocked() >> 32);
        }

        private static float NextUnitFloatUnlocked()
        {
            return (NextUInt32Unlocked() >> 8) * (1.0f / 16777215.0f);
        }

        private static void RecordCallUnlocked(int siteId, byte opKind, ulong outBits)
        {
            _totalCalls++;
            _frameCalls++;
            ulong d = _frameDigest;
            d = HashUtil.MixInt32(d, siteId);
            d = HashUtil.MixByte(d, opKind);
            d = HashUtil.MixUInt64(d, outBits);
            _frameDigest = d;
        }

        private static ulong ComputeStateHashUnlocked()
        {
            ulong h = HashUtil.FnvOffsetBasis;
            h = HashUtil.MixUInt64(h, _s0);
            h = HashUtil.MixUInt64(h, _s1);
            h = HashUtil.MixUInt64(h, _s2);
            h = HashUtil.MixUInt64(h, _s3);
            h = HashUtil.MixUInt64(h, _sysRandomCounter);
            h = HashUtil.MixUInt64(h, _guidCounter);
            return h;
        }

        private static void MaybeTrace(int siteId, string opName, ulong outBits, ulong stateHash)
        {
            ModConfig cfg = Bootstrap.Config;
            if (cfg == null || !cfg.RngTrace)
                return;
            int f = Bootstrap.LogicalFrame;
            if (f < cfg.RngTraceStartFrame || f > cfg.RngTraceEndFrame)
                return;

            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:RNG] f={0} seq={1} site={2} op={3} out={4:X16} s={5:X16}",
                f,
                _totalCalls,
                siteId,
                opName,
                outBits,
                stateHash));
        }

        private static void SyncNativeUnityRng(ulong seed)
        {
            int nativeSeed = (int)(seed ^ (seed >> 32));
            UnityEngine.Random.InitState(nativeSeed);
        }

        private static ulong RotateLeft(ulong x, int k)
        {
            return (x << k) | (x >> (64 - k));
        }

        private static ulong SplitMix64Next(ref ulong x)
        {
            x += 0x9E3779B97F4A7C15UL;
            return SplitMix64Step(x);
        }

        private static ulong SplitMix64Step(ulong z)
        {
            z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9UL;
            z = (z ^ (z >> 27)) * 0x94D049BB133111EBUL;
            return z ^ (z >> 31);
        }

        private static void WriteUlongLE(byte[] buf, int offset, ulong v)
        {
            for (int i = 0; i < 8; i++)
                buf[offset + i] = (byte)((v >> (i * 8)) & 0xFFUL);
        }

        private static string Sanitize(string s)
        {
            if (string.IsNullOrEmpty(s))
                return "-";
            return s.Replace(' ', '_').Replace('\t', '_');
        }
    }
}
