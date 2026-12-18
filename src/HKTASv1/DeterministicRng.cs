using System;
using System.Globalization;
using UnityEngine;

namespace HKTASv1
{
    public static class DeterministicRng
    {
        private static readonly object Sync = new object();
        private static readonly object VisualSync = new object();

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

        // Cached config flags to avoid per-call config lookups and wasted FNV-1a state hashing
        private static bool _rngTraceEnabled;
        private static int _rngTraceStartFrame;
        private static int _rngTraceEndFrame = int.MaxValue;
        private static bool _recordTelemetry = true;

        // Precomputed GF(2) jump polynomials x^(2^m) mod P(x) for m = 9..23 (4 ulongs each).
        // Advances xoshiro256** state by any 24-bit step count in O(log steps) with bit-exact state.
        private static readonly ulong[] JumpPolys = new ulong[]
        {
            /* 2^ 9 */ 0xC7327D130E34B489UL, 0x81F675E7A4EF7D84UL, 0x6DD49B656055C9DAUL, 0xBE7976372E930435UL,
            /* 2^10 */ 0x060106BBBE4FF028UL, 0x1BE1D76854DDDA93UL, 0x8456FAEB6230D984UL, 0x65507439CF43F0E2UL,
            /* 2^11 */ 0x876C2301125A85C0UL, 0x15FE822628B16F04UL, 0x3C8CA36EC9A74FA7UL, 0x51EDEF31819E01FFUL,
            /* 2^12 */ 0xD7F4E8DA7E228B85UL, 0xD638D47EC5BCF595UL, 0xAA6EB691CBF9CE10UL, 0x0F41CCE3698FAD39UL,
            /* 2^13 */ 0x669DA12373880674UL, 0xB1DF898A4A6F1548UL, 0x32104B94FE2534D3UL, 0xDA66E09E52B341D1UL,
            /* 2^14 */ 0x4F20EB915E780231UL, 0x3886AF219B885248UL, 0x023ECBEE3F717FCEUL, 0x3CEC2C375BEF249CUL,
            /* 2^15 */ 0x449B3AE793888C8CUL, 0xC3CE2F061F077568UL, 0xA69393AC0D837E54UL, 0x1A9DCF944AE47603UL,
            /* 2^16 */ 0x7E89AC5CA2FBF2C7UL, 0x92AE7CA370C0BF6BUL, 0xEF43BEAA06F02FB8UL, 0xD87F8CE230817A21UL,
            /* 2^17 */ 0x6C4ADBE18E29DF8AUL, 0x54ADADE3697D477FUL, 0xF0C168649CDBA61FUL, 0xBD53027696368BBBUL,
            /* 2^18 */ 0x1A673FECF40E36B8UL, 0xF2C602FEB5ED002BUL, 0x1EA49B5067452594UL, 0xF78A97C0D882CD37UL,
            /* 2^19 */ 0xEF4606DA56224C47UL, 0x770323EAB8D437BDUL, 0x590923D02EC52531UL, 0x1639A36E0968E3C5UL,
            /* 2^20 */ 0x31D9D05C5D95F3CDUL, 0x7CDE241817A3CE0FUL, 0x2F679F694A74C76AUL, 0x8B3919A9D298A415UL,
            /* 2^21 */ 0x6B6622AE9590047AUL, 0xEACE6D3840B79FEFUL, 0xD9B36372FD70EC83UL, 0x624EB7B63C322E71UL,
            /* 2^22 */ 0x1B91FD9BA98D9E23UL, 0xEB2C7E29D3C33D2EUL, 0xCEBBFD2EF4E9AFF4UL, 0x2BAC5517C9469796UL,
            /* 2^23 */ 0x01F356E6083FE109UL, 0xBA0FFB6562A3A28AUL, 0x657A6B736317866BUL, 0xFB678BD3E5DAC186UL,
        };

        // Per-frame & cumulative RNG call verification metrics
        private static ulong _totalCalls;
        private static uint _frameCalls;
        private static ulong _frameDigest = HashUtil.FnvOffsetBasis;

        // Isolated visual-only PRNG for screen-space post-processing (OnRenderImage film grain)
        // so render-frame skipping (libTAS fast-forward) and frameCount mod N never perturb gameplay RNG.
        private static ulong _visualState = 0x56495355414C3031UL;

        public static void Initialize(ulong baseSeed)
        {
            ModConfig cfg = Bootstrap.Config;
            _rngTraceEnabled = cfg != null && cfg.RngTrace;
            _rngTraceStartFrame = cfg != null ? cfg.RngTraceStartFrame : 0;
            _rngTraceEndFrame = cfg != null ? cfg.RngTraceEndFrame : int.MaxValue;
            _recordTelemetry = cfg == null || cfg.Sentinel != SentinelMode.Off || _rngTraceEnabled;

            lock (Sync)
            {
                _baseSeed = baseSeed;
                _sysRandomCounter = 0;
                _guidCounter = 0;
                _sceneTransitionSeq = 0;
                _totalCalls = 0;
                _frameCalls = 0;
                _frameDigest = HashUtil.FnvOffsetBasis;
                SeedStateUnlocked(baseSeed);
                _initialized = true;
            }
            lock (VisualSync)
            {
                _visualState = SplitMix64Step(baseSeed ^ 0x56495355414C3031UL);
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
                    lock (VisualSync)
                    {
                        _visualState = SplitMix64Step(_baseSeed ^ sceneHash ^ 0x56495355414C3031UL);
                    }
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
                ulong lastOut = AdvanceStepsUnlocked(steps);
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
            lock (VisualSync)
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
            lock (VisualSync)
            {
                raw = (uint)(SplitMix64Next(ref _visualState) >> 32);
            }
            return (raw >> 8) * (1.0f / 16777215.0f);
        }

        public static void InitState(int seed, int siteId)
        {
            ulong uSeed = (uint)seed;
            bool doTrace = ShouldTraceNow();
            ulong stateHash = 0UL;
            ulong seq = 0UL;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                SeedStateUnlocked(uSeed);
                if (_recordTelemetry)
                    RecordCallUnlocked(siteId, 1, uSeed);
                if (doTrace)
                {
                    stateHash = ComputeStateHashUnlocked();
                    seq = _totalCalls;
                }
            }
            UnityEngine.Random.InitState(seed);
            if (doTrace)
                EmitTrace(siteId, "InitState", uSeed, stateHash, seq);
        }

        public static int RangeInt(int min, int max, int siteId)
        {
            bool doTrace = ShouldTraceNow();
            if (min == max)
            {
                ulong stateHash = 0UL;
                ulong seq = 0UL;
                if (_recordTelemetry || doTrace)
                {
                    lock (Sync)
                    {
                        EnsureSeededUnlocked();
                        if (_recordTelemetry)
                            RecordCallUnlocked(siteId, 2, (uint)min);
                        if (doTrace)
                        {
                            stateHash = ComputeStateHashUnlocked();
                            seq = _totalCalls;
                        }
                    }
                    if (doTrace)
                        EmitTrace(siteId, "RangeInt", (uint)min, stateHash, seq);
                }
                return min;
            }

            if (min > max)
            {
                int tmp = min;
                min = max;
                max = tmp;
            }

            int result;
            ulong hashAfter = 0UL;
            ulong seqAfter = 0UL;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                ulong span = (ulong)((long)max - (long)min);
                uint raw = NextUInt32Unlocked();
                result = (int)((long)min + (long)(((ulong)raw * span) >> 32));
                if (_recordTelemetry)
                    RecordCallUnlocked(siteId, 2, (uint)result);
                if (doTrace)
                {
                    hashAfter = ComputeStateHashUnlocked();
                    seqAfter = _totalCalls;
                }
            }
            if (doTrace)
                EmitTrace(siteId, "RangeInt", (uint)result, hashAfter, seqAfter);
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

            bool doTrace = ShouldTraceNow();
            float result;
            ulong hashAfter = 0UL;
            ulong seqAfter = 0UL;
            uint bits = 0U;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                float unit = NextUnitFloatUnlocked();
                result = min + (max - min) * unit;
                if (result < min) result = min;
                if (result > max) result = max;
                if (_recordTelemetry || doTrace)
                {
                    bits = (uint)HashUtil.FloatToInt32Bits(result);
                    if (_recordTelemetry)
                        RecordCallUnlocked(siteId, 3, bits);
                    if (doTrace)
                    {
                        hashAfter = ComputeStateHashUnlocked();
                        seqAfter = _totalCalls;
                    }
                }
            }
            if (doTrace)
                EmitTrace(siteId, "RangeFloat", bits, hashAfter, seqAfter);
            return result;
        }

        public static float Value(int siteId)
        {
            bool doTrace = ShouldTraceNow();
            float result;
            ulong hashAfter = 0UL;
            ulong seqAfter = 0UL;
            uint bits = 0U;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                result = NextUnitFloatUnlocked();
                if (_recordTelemetry || doTrace)
                {
                    bits = (uint)HashUtil.FloatToInt32Bits(result);
                    if (_recordTelemetry)
                        RecordCallUnlocked(siteId, 4, bits);
                    if (doTrace)
                    {
                        hashAfter = ComputeStateHashUnlocked();
                        seqAfter = _totalCalls;
                    }
                }
            }
            if (doTrace)
                EmitTrace(siteId, "Value", bits, hashAfter, seqAfter);
            return result;
        }

        public static Vector2 InsideUnitCircle(int siteId)
        {
            bool doTrace = ShouldTraceNow();
            Vector2 result;
            ulong hashAfter = 0UL;
            ulong seqAfter = 0UL;
            ulong bits = 0UL;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                float angle = NextUnitFloatUnlocked() * (2.0f * Mathf.PI);
                float radius = Mathf.Sqrt(NextUnitFloatUnlocked());
                result = new Vector2(Mathf.Cos(angle) * radius, Mathf.Sin(angle) * radius);
                if (_recordTelemetry || doTrace)
                {
                    bits = ((ulong)(uint)HashUtil.FloatToInt32Bits(result.x)) |
                           (((ulong)(uint)HashUtil.FloatToInt32Bits(result.y)) << 32);
                    if (_recordTelemetry)
                        RecordCallUnlocked(siteId, 5, bits);
                    if (doTrace)
                    {
                        hashAfter = ComputeStateHashUnlocked();
                        seqAfter = _totalCalls;
                    }
                }
            }
            if (doTrace)
                EmitTrace(siteId, "InsideUnitCircle", bits, hashAfter, seqAfter);
            return result;
        }

        public static Vector3 OnUnitSphere(int siteId)
        {
            bool doTrace = ShouldTraceNow();
            Vector3 result;
            ulong hashAfter = 0UL;
            ulong seqAfter = 0UL;
            ulong bits = 0UL;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                float z = NextUnitFloatUnlocked() * 2.0f - 1.0f;
                float phi = NextUnitFloatUnlocked() * (2.0f * Mathf.PI);
                float r = Mathf.Sqrt(Mathf.Max(0.0f, 1.0f - z * z));
                result = new Vector3(r * Mathf.Cos(phi), r * Mathf.Sin(phi), z);
                if (_recordTelemetry || doTrace)
                {
                    bits = HashUtil.MixFloatBits(HashUtil.MixFloatBits(HashUtil.MixFloatBits(HashUtil.FnvOffsetBasis, result.x), result.y), result.z);
                    if (_recordTelemetry)
                        RecordCallUnlocked(siteId, 6, bits);
                    if (doTrace)
                    {
                        hashAfter = ComputeStateHashUnlocked();
                        seqAfter = _totalCalls;
                    }
                }
            }
            if (doTrace)
                EmitTrace(siteId, "OnUnitSphere", bits, hashAfter, seqAfter);
            return result;
        }

        public static Vector3 InsideUnitSphere(int siteId)
        {
            bool doTrace = ShouldTraceNow();
            Vector3 result;
            ulong hashAfter = 0UL;
            ulong seqAfter = 0UL;
            ulong bits = 0UL;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                float z = NextUnitFloatUnlocked() * 2.0f - 1.0f;
                float phi = NextUnitFloatUnlocked() * (2.0f * Mathf.PI);
                float r = Mathf.Sqrt(Mathf.Max(0.0f, 1.0f - z * z));
                float scale = Mathf.Pow(NextUnitFloatUnlocked(), 1.0f / 3.0f);
                result = new Vector3(r * Mathf.Cos(phi) * scale, r * Mathf.Sin(phi) * scale, z * scale);
                if (_recordTelemetry || doTrace)
                {
                    bits = HashUtil.MixFloatBits(HashUtil.MixFloatBits(HashUtil.MixFloatBits(HashUtil.FnvOffsetBasis, result.x), result.y), result.z);
                    if (_recordTelemetry)
                        RecordCallUnlocked(siteId, 7, bits);
                    if (doTrace)
                    {
                        hashAfter = ComputeStateHashUnlocked();
                        seqAfter = _totalCalls;
                    }
                }
            }
            if (doTrace)
                EmitTrace(siteId, "InsideUnitSphere", bits, hashAfter, seqAfter);
            return result;
        }

        public static Quaternion Rotation(int siteId)
        {
            bool doTrace = ShouldTraceNow();
            Quaternion result;
            ulong hashAfter = 0UL;
            ulong seqAfter = 0UL;
            ulong bits = 0UL;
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
                if (_recordTelemetry || doTrace)
                {
                    bits = HashUtil.MixFloatBits(
                        HashUtil.MixFloatBits(
                            HashUtil.MixFloatBits(
                                HashUtil.MixFloatBits(HashUtil.FnvOffsetBasis, result.x), result.y), result.z), result.w);
                    if (_recordTelemetry)
                        RecordCallUnlocked(siteId, 8, bits);
                    if (doTrace)
                    {
                        hashAfter = ComputeStateHashUnlocked();
                        seqAfter = _totalCalls;
                    }
                }
            }
            if (doTrace)
                EmitTrace(siteId, "Rotation", bits, hashAfter, seqAfter);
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
            bool doTrace = ShouldTraceNow();
            int seed;
            ulong hashAfter = 0UL;
            ulong seqAfter = 0UL;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                _sysRandomCounter++;
                ulong mixed = SplitMix64Step(_baseSeed ^ (_sysRandomCounter * 0xBF58476D1CE4E5B9UL) ^ (ulong)(uint)siteId);
                seed = (int)(mixed & 0x7FFFFFFFUL);
                if (_recordTelemetry)
                    RecordCallUnlocked(siteId, 9, (uint)seed);
                if (doTrace)
                {
                    hashAfter = ComputeStateHashUnlocked();
                    seqAfter = _totalCalls;
                }
            }
            if (doTrace)
                EmitTrace(siteId, "SysRandom", (uint)seed, hashAfter, seqAfter);
            return new System.Random(seed);
        }

        public static Guid NextGuid(int siteId)
        {
            bool doTrace = ShouldTraceNow();
            byte[] bytes = new byte[16];
            ulong a;
            ulong b;
            ulong hashAfter = 0UL;
            ulong seqAfter = 0UL;
            lock (Sync)
            {
                EnsureSeededUnlocked();
                _guidCounter++;
                a = SplitMix64Step(_baseSeed ^ (_guidCounter * 0x94D049BB133111EBUL) ^ (ulong)(uint)siteId);
                b = SplitMix64Step(a ^ 0xD6E8FEB86659FD93UL);
                if (_recordTelemetry)
                    RecordCallUnlocked(siteId, 10, a ^ b);
                if (doTrace)
                {
                    hashAfter = ComputeStateHashUnlocked();
                    seqAfter = _totalCalls;
                }
            }
            WriteUlongLE(bytes, 0, a);
            WriteUlongLE(bytes, 8, b);
            bytes[6] = (byte)((bytes[6] & 0x0F) | 0x40);
            bytes[8] = (byte)((bytes[8] & 0x3F) | 0x80);
            if (doTrace)
                EmitTrace(siteId, "Guid", a ^ b, hashAfter, seqAfter);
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

        private static void AdvanceStateOnlyUnlocked()
        {
            ulong t = _s1 << 17;

            _s2 ^= _s0;
            _s3 ^= _s1;
            _s1 ^= _s2;
            _s0 ^= _s3;

            _s2 ^= t;
            _s3 = (_s3 << 45) | (_s3 >> 19);
        }

        private static ulong AdvanceStepsUnlocked(uint steps)
        {
            if (steps == 0U)
                return 0UL;

            if (steps <= 512U)
            {
                ulong lastOut = 0UL;
                for (uint i = 0U; i < steps; i++)
                    lastOut = NextUInt64Unlocked();
                return lastOut;
            }

            // Advance (steps - 1) via O(log steps) GF(2) jump polynomials, then 1 normal step for exact lastOut.
            uint rem = steps - 1U;
            uint high = rem >> 9;
            uint low = rem & 511U;

            for (int bit = 0; bit < 15; bit++)
            {
                if ((high & (1U << bit)) != 0U)
                    ApplyJumpPolyUnlocked(bit * 4);
            }
            for (uint i = 0U; i < low; i++)
                AdvanceStateOnlyUnlocked();

            return NextUInt64Unlocked();
        }

        private static void ApplyJumpPolyUnlocked(int polyOffset)
        {
            ulong a0 = 0UL;
            ulong a1 = 0UL;
            ulong a2 = 0UL;
            ulong a3 = 0UL;

            for (int i = 0; i < 4; i++)
            {
                ulong w = JumpPolys[polyOffset + i];
                for (int b = 0; b < 64; b++)
                {
                    if ((w & (1UL << b)) != 0UL)
                    {
                        a0 ^= _s0;
                        a1 ^= _s1;
                        a2 ^= _s2;
                        a3 ^= _s3;
                    }
                    AdvanceStateOnlyUnlocked();
                }
            }

            _s0 = a0;
            _s1 = a1;
            _s2 = a2;
            _s3 = a3;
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

        private static bool ShouldTraceNow()
        {
            if (!_rngTraceEnabled)
                return false;
            int f = Bootstrap.LogicalFrame;
            return f >= _rngTraceStartFrame && f <= _rngTraceEndFrame;
        }

        private static void EmitTrace(int siteId, string opName, ulong outBits, ulong stateHash, ulong seq)
        {
            Bootstrap.WriteStdout(string.Format(
                CultureInfo.InvariantCulture,
                "[HKTAS:RNG] f={0} seq={1} site={2} op={3} out={4:X16} s={5:X16}",
                Bootstrap.LogicalFrame,
                seq,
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
