using System.Runtime.InteropServices;
using System.Text;

namespace HKTASv1
{
    internal static class HashUtil
    {
        public const ulong FnvOffsetBasis = 14695981039346656037UL;
        public const ulong FnvPrime = 1099511628211UL;

        private static readonly char[] HexDigits = "0123456789ABCDEF".ToCharArray();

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

        public static void AppendHex8(StringBuilder sb, uint value)
        {
            for (int shift = 28; shift >= 0; shift -= 4)
                sb.Append(HexDigits[(int)((value >> shift) & 0xFU)]);
        }

        public static void AppendString(char[] buf, ref int pos, string s)
        {
            if (string.IsNullOrEmpty(s))
                return;
            int len = s.Length;
            s.CopyTo(0, buf, pos, len);
            pos += len;
        }

        public static void AppendHex8(char[] buf, ref int pos, uint value)
        {
            buf[pos++] = HexDigits[(int)((value >> 28) & 0xFU)];
            buf[pos++] = HexDigits[(int)((value >> 24) & 0xFU)];
            buf[pos++] = HexDigits[(int)((value >> 20) & 0xFU)];
            buf[pos++] = HexDigits[(int)((value >> 16) & 0xFU)];
            buf[pos++] = HexDigits[(int)((value >> 12) & 0xFU)];
            buf[pos++] = HexDigits[(int)((value >> 8) & 0xFU)];
            buf[pos++] = HexDigits[(int)((value >> 4) & 0xFU)];
            buf[pos++] = HexDigits[(int)(value & 0xFU)];
        }

        public static void AppendHex16(char[] buf, ref int pos, ulong value)
        {
            AppendHex8(buf, ref pos, (uint)(value >> 32));
            AppendHex8(buf, ref pos, (uint)value);
        }

        public static void AppendInt32(char[] buf, ref int pos, int value)
        {
            if (value == 0)
            {
                buf[pos++] = '0';
                return;
            }
            uint mag;
            if (value < 0)
            {
                buf[pos++] = '-';
                mag = (uint)(-(long)value);
            }
            else
            {
                mag = (uint)value;
            }
            AppendUInt64(buf, ref pos, mag);
        }

        public static void AppendUInt64(char[] buf, ref int pos, ulong value)
        {
            if (value == 0UL)
            {
                buf[pos++] = '0';
                return;
            }
            int start = pos;
            while (value > 0UL)
            {
                ulong q = value / 10UL;
                buf[pos++] = (char)('0' + (int)(value - q * 10UL));
                value = q;
            }
            int left = start;
            int right = pos - 1;
            while (left < right)
            {
                char tmp = buf[left];
                buf[left] = buf[right];
                buf[right] = tmp;
                left++;
                right--;
            }
        }
    }
}
