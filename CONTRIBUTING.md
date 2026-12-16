# Contributing to browserclaw

Contributions welcome! Please:

1. Fork the repository
2. Create a feature branch (`git checkout -b my-feature`)
3. Make your changes
4. For code changes, run `npm run format:check && npm run lint && npm run typecheck && npm run build && npm test`
5. Submit a pull request

Integration tests need Chromium: `npx playwright-core install chromium`.

The pre-push hook runs `format:check` and `lint`; `git push --no-verify` skips it.

## Release definition of done

Apply this checklist to every PR that changes shipped code or runtime dependencies, including OpenClaw syncs. Documentation-only changes need no version bump.

1. Compare `package.json` with `npm view browserclaw version`. If the package is already ahead of npm, keep that unreleased version and skip the bump.
2. When a bump is needed, propose the exact next version and explain why. For a compatible fix, propose a patch release. Get the maintainer's agreement on that version before changing any version files.
3. Once approved, run `npm version <approved-version> --no-git-tag-version`. The version script syncs the plugin and marketplace manifests. Verify that they match the package and lockfile.
4. Include the approved bump in the PR, state the published and next versions in its description, and verify CI on the latest commit. A proposal alone does not complete the PR.

Only the maintainer publishes to npm.

## OpenClaw sync: code, docs, and skills

Use this definition of done for each OpenClaw sync PR.

- Follow the [release checklist](#release-definition-of-done) for changes to shipped code or runtime dependencies.
- Review newly added code comments. Keep a short explanation where the reason for the code would otherwise be unclear.
- Check `README.md`, `docs/api.md`, `docs/credential-handling.md`, and `examples/` against the resulting Browserclaw API and behavior: signatures, defaults, timeouts, cancellation, security policy, resource ownership, and requirements.
- Edit `docs/agent-guide.md` for the guide and `.claude/skills/browserclaw/SKILL.md` for the entry skill, then run `npm run sync:agent-skills`. `npm version` runs the same sync through the `version` script, so manifests follow every bump. Never edit the generated copies; `src/agent-docs.test.ts` fails on drift.
- Verify affected snippets against the implementation and exported types. Check skill frontmatter, local links, and `git diff --check`. Code changes still require the full verification commands above.
- Record the documentation reviewed and any updates in the PR summary and sync run log. If no updates are needed, record that conclusion and its scope.
- Reuse applicable worktrees, cached releases, and review evidence. Recheck documentation affected by follow-up fixes before pushing them.
