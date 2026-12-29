using System;
using System.Security.Cryptography;
using System.Text;
using Orethium;

// Exercise the actual C ABI with disposable keys. Only public transaction bytes leave this process.
public static class BindingCheck
{
    private static string Call(byte[] key, string request)
    {
        try
        {
            return Encoding.UTF8.GetString(OthWallet.Execute(key, Encoding.UTF8.GetBytes(request)));
        }
        finally
        {
            if (Array.Exists(key, value => value != 0))
                throw new InvalidOperationException("Secret buffer retained");
        }
    }

    private static string Field(string text, string name)
    {
        string label = "\"" + name + "\":\"";
        int pos = text.IndexOf(label, StringComparison.Ordinal);
        if (pos < 0) throw new InvalidOperationException("Missing public field");
        int start = pos + label.Length;
        return text.Substring(start, text.IndexOf('"', start) - start);
    }

    public static void Main()
    {
        byte[] seed = new byte[104];
        byte[] other = new byte[104];
        try
        {
            using (RandomNumberGenerator rng = RandomNumberGenerator.Create())
            {
                rng.GetBytes(seed);
                rng.GetBytes(other);
            }
            string account = "{\"op\":\"address\"}";
            string from = Field(Call((byte[])seed.Clone(), account), "address");
            string to = Field(Call(other, account), "address");
            string order = "{\"network\":\"" + new string('1', 64) + "\",\"from\":\"" + from +
                "\",\"to\":\"" + to + "\",\"amount\":1100001,\"confirmedSequence\":2," +
                "\"available\":2000000,\"limit\":1200000,\"memo\":\"Local test\"}";
            string review = Call(new byte[0], "{\"op\":\"review\",\"payment\":" + order + "}");
            if (Field(review, "displayOTH") != "1.100001") throw new InvalidOperationException("Wrong amount");
            string approved = "{\"op\":\"sign\",\"reviewId\":\"" + Field(review, "reviewId") +
                "\",\"payment\":" + order + "}";
            try
            {
                Call((byte[])seed.Clone(), approved.Replace("1100001", "1100002"));
                throw new InvalidOperationException("Approval allowed edits");
            }
            catch (ArgumentException)
            {
                // Only the exact reviewed order is eligible.
            }
            Console.WriteLine(Call(seed, approved));
        }
        finally
        {
            Array.Clear(seed, 0, seed.Length);
            Array.Clear(other, 0, other.Length);
        }
    }
}
