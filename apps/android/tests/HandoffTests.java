package app.agentvan.mobile;

// Standalone JDK test. Run with -ea to enable assertions.
public final class HandoffTests {
    public static void main(String[] args) {
        if (!HandoffTests.class.desiredAssertionStatus()) throw new IllegalStateException("Run with -ea");
        HandoffChecks source = new HandoffChecks("grant", "turn", "Original", false);
        assert source.matches("grant", "turn", "Original", false);
        assert !source.matches("new", "turn", "Original", false);
        assert !source.matches("grant", "turn2", "Original", false);
        assert !source.matches("grant", "turn", "Original", true);
        assert !source.matches("grant", "turn", "Changed", false);
        String base = "a".repeat(40);
        assert source.acceptsPatch("grant", "turn", base, "diff");
        assert !source.acceptsPatch("other", "turn", base, "diff");
        assert !source.acceptsPatch("grant", "other", base, "diff");
        assert !source.acceptsPatch("grant", "turn", "bad", "diff");
        assert !source.acceptsPatch("grant", "turn", base, "🚀".repeat(25000));
        assert !new HandoffChecks("grant", "turn", "Original", true).acceptsPatch("grant", "turn", base, "diff");
        assert HandoffChecks.valid("🚀".repeat(2000));
        assert HandoffChecks.valid("Reviewed\nmessage");
        for (String bad : new String[]{"", "  ／command", "!run", "bad\u202e", "bad\\", "🚀".repeat(2001)})
            assert !HandoffChecks.valid(bad);
        System.out.println("Android handoff checks passed");
    }
}
