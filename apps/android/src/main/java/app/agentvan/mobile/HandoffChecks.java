package app.agentvan.mobile;

import java.text.Normalizer;
import java.util.regex.Pattern;

final class HandoffChecks {
    private final String grant, turn, original;
    final boolean readOnly;

    HandoffChecks(String grant, String turn, String original, boolean readOnly) {
        if (grant.isEmpty() || turn.isEmpty() || original.length() > 4000) throw new IllegalArgumentException();
        this.grant = grant;
        this.turn = turn;
        this.original = original;
        this.readOnly = readOnly;
    }

    boolean matches(String grant, String turn, String prompt, boolean readOnly) {
        return this.grant.equals(grant) && this.turn.equals(turn) && original.equals(prompt) && this.readOnly == readOnly;
    }

    boolean acceptsPatch(String grant, String turn, String base, String patch) {
        return !readOnly && this.grant.equals(grant) && this.turn.equals(turn) &&
            base.matches("[a-f0-9]{40}|[a-f0-9]{64}") && !patch.isEmpty() &&
            patch.getBytes(java.nio.charset.StandardCharsets.UTF_8).length <= 96 * 1024;
    }

    private static final Pattern UNSAFE = Pattern.compile("[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]");
    static boolean valid(String input) {
        if (input.length() > 4000 || UNSAFE.matcher(input).find()) return false;
        String text = Normalizer.normalize(input, Normalizer.Form.NFKC).trim();
        return !text.isEmpty() && "!/?#\\".indexOf(text.charAt(0)) < 0 && !text.endsWith("\\");
    }
}
