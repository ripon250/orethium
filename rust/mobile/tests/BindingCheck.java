package dev.orethium.wallet;

import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Arrays;

/** JVM-only integration check. Outputs one public, disposable signed transaction. */
public final class BindingCheck {
    private static String call(byte[] unlock, String request) {
        try {
            return new String(OthWallet.execute(unlock, request.getBytes(StandardCharsets.UTF_8)),
                              StandardCharsets.UTF_8);
        } finally {
            for (byte value : unlock) {
                if (value != 0) throw new AssertionError("Secret buffer retained");
            }
        }
    }

    private static String field(String json, String name) {
        String key = "\"" + name + "\":\"";
        int position = json.indexOf(key);
        if (position == -1) throw new AssertionError("Missing public field");
        int start = position + key.length();
        return json.substring(start, json.indexOf('"', start));
    }

    public static void main(String[] args) {
        SecureRandom random = new SecureRandom();
        byte[] seed = new byte[104];
        random.nextBytes(seed);
        try {
            byte[] other = new byte[104];
            random.nextBytes(other);
            String account = "{\"op\":\"address\"}";
            String from = field(call(seed.clone(), account), "address");
            String to = field(call(other, account), "address");
            String order = "{\"network\":\"" + "1".repeat(64) + "\",\"from\":\"" + from +
                "\",\"to\":\"" + to + "\",\"amount\":1100001,\"confirmedSequence\":2," +
                "\"available\":2000000,\"limit\":1200000,\"memo\":\"Local test\"}";
            String review = call(new byte[0], "{\"op\":\"review\",\"payment\":" + order + "}");
            if (!field(review, "displayOTH").equals("1.100001")) throw new AssertionError("Display mismatch");
            String approved = "{\"op\":\"sign\",\"reviewId\":\"" + field(review, "reviewId") +
                "\",\"payment\":" + order + "}";
            try {
                call(seed.clone(), approved.replace("1100001", "1100002"));
                throw new AssertionError("Approval allowed edits");
            } catch (IllegalArgumentException expected) {
                // Only the exact reviewed order is eligible.
            }
            System.out.println(call(seed, approved));
        } finally {
            Arrays.fill(seed, (byte) 0);
        }
    }
}
