using System;
using System.Runtime.InteropServices;

namespace Orethium
{
    /// <summary>Offline Suite 04 transfer requests. Load from a trusted app installation.</summary>
    public static class OthWallet
    {
        [DefaultDllImportSearchPaths(DllImportSearchPath.ApplicationDirectory | DllImportSearchPath.System32)]
        [DllImport("oth_wallet", ExactSpelling = true, CallingConvention = CallingConvention.Cdecl)]
        private static extern UIntPtr oth_wallet_v1(
            [In, Out] byte[] secret, UIntPtr secretLen,
            [In] byte[] input, UIntPtr inputLen,
            [Out] byte[] output, UIntPtr outputLen);

        /// <summary>Consumes a writable disposable secret. Use an empty array for review.</summary>
        public static byte[] Execute(byte[] secret, byte[] request)
        {
            if (secret == null) throw new ArgumentNullException("secret");
            try
            {
                if ((secret.Length != 0 && secret.Length != 104 && secret.Length != 211) ||
                    request == null || request == secret || request.Length == 0 || request.Length > 4096)
                    throw new ArgumentException("Invalid wallet buffers");
                byte[] result = new byte[65536];
                ulong count = oth_wallet_v1(secret, (UIntPtr)(uint)secret.Length,
                    request, (UIntPtr)(uint)request.Length, result, (UIntPtr)(uint)result.Length).ToUInt64();
                if (count == 0 || count > (ulong)result.Length)
                    throw new ArgumentException("Wallet request rejected");
                Array.Resize(ref result, (int)count);
                return result;
            }
            finally
            {
                Array.Clear(secret, 0, secret.Length);
            }
        }
    }
}
