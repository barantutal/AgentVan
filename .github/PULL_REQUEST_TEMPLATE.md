## Summary

<!-- Briefly describe what changed and why. Link any related issue (e.g. Closes #123). -->

## Changes

- 

## Test Plan

- [ ] `npm run check` (`typecheck`, `build`, and `test`) passes locally
- [ ] Manual verification (if UI, desktop shell, or CLI adapter behavior changed):
  - 

## Checklist

- [ ] Does not modify global user CLI configs (`~/.claude/settings.json`, `~/.gemini/settings.json`, etc.) behind the scenes
- [ ] Preserves local-only security invariants (`127.0.0.1` binding, `Host`/`Origin` checks, token cookie auth) if daemon routes were touched
- [ ] Contains no personal session transcripts, machine-specific paths, or credentials
- [ ] Relevant `README.md` or `docs/` entries updated if user-facing behavior or flags changed
