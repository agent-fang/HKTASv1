using System.Runtime.InteropServices;

namespace HKTASv1
{
    internal static class HashUtil
    {
        public const ulong FnvOffsetBasis = 14695981039346656037UL;
        public const ulong FnvPrime = 1099511628211UL;

        [StructLayout(LayoutKind.Explicit)]
        private struct FloatIntUnion
        {
            [FieldOffset(0)] public float FloatValue;
            [FieldOffset(0)] public int IntValue;
        }

        public static int FloatToInt32Bits(float value)
        {
            FloatIntUnion u = default(FloatIntUnion);
            u.FloatValue = value;
            return u.IntValue;
        }

        public static ulong MixByte(ulong hash, byte value)
        {
            return (hash ^ value) * FnvPrime;
        }

        public static ulong MixInt32(ulong hash, int value)
        {
            uint u = (uint)value;
            hash = (hash ^ (u & 0xFFU)) * FnvPrime;
            hash = (hash ^ ((u >> 8) & 0xFFU)) * FnvPrime;
            hash = (hash ^ ((u >> 16) & 0xFFU)) * FnvPrime;
            hash = (hash ^ ((u >> 24) & 0xFFU)) * FnvPrime;
            return hash;
        }

        public static ulong MixUInt32(ulong hash, uint value)
        {
            hash = (hash ^ (value & 0xFFU)) * FnvPrime;
            hash = (hash ^ ((value >> 8) & 0xFFU)) * FnvPrime;
            hash = (hash ^ ((value >> 16) & 0xFFU)) * FnvPrime;
            hash = (hash ^ ((value >> 24) & 0xFFU)) * FnvPrime;
            return hash;
        }

        public static ulong MixUInt64(ulong hash, ulong value)
        {
            hash = MixUInt32(hash, (uint)value);
            hash = MixUInt32(hash, (uint)(value >> 32));
            return hash;
        }

        public static ulong MixFloatBits(ulong hash, float value)
        {
            return MixInt32(hash, FloatToInt32Bits(value));
        }

        public static ulong MixString(ulong hash, string value)
        {
            if (value == null)
                return MixInt32(hash, -1);

            hash = MixInt32(hash, value.Length);
            for (int i = 0; i < value.Length; i++)
            {
                uint ch = value[i];
                hash = (hash ^ (ch & 0xFFU)) * FnvPrime;
                hash = (hash ^ ((ch >> 8) & 0xFFU)) * FnvPrime;
            }
            return hash;
        }

        public static ulong Fnv1a64String(string value)
        {
            return MixString(FnvOffsetBasis, value);
        }
    }
}
