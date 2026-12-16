# Contributing

Read [AGENTS.md](AGENTS.md) for repository conventions and safety boundaries.
Follow [Development](README.md#development) to install dependencies and run the checks.

## Define the change

Check open issues, pull requests, and local edits for overlapping work.
Agree on one writer per shared resource and preserve unrelated changes.
Once the scope is clear, create a task branch in the existing checkout or a separate worktree.

Issues are optional.
Record the problem, evidence, scope, acceptance criteria, owner, and next action in the task or pull request.
If you open an issue, use the [bug report](.github/ISSUE_TEMPLATE/bug_report.yml) or [improvement request](.github/ISSUE_TEMPLATE/improvement.yml).
Supply the same fields when filing through the CLI or API.
Track separate requirements where reviewers can verify them independently.

Report suspected vulnerabilities through the [private reporting process](SECURITY.md#report-a-vulnerability).

## Verification

Select checks using the [validation rules](AGENTS.md#validation).
Run host and socket tests against disposable fixtures.
For documentation changes, inspect the rendered pages and follow links from each entry point.

Record the command, exit status, coverage, and limitations for each check.

| Result | Evidence to include |
| --- | --- |
| ACTUAL | Give the result of the command you ran. |
| REUSED | Identify the prior result and confirm its inputs, configuration, and toolchain still match. |
| NOT RUN | Explain what prevented the check and who can finish it. |
| FAILED | Record the failed attempt and its cause even if a retry passes. |

Distinguish source and fixture checks from execution in the intended host and observed model behavior.

### Check Markdown rules in this repository

The [imported copy guide](docs/copy-markdown-rules.md) describes the original pnpm profile.
Its source paths and Vitest command apply to that profile.
For this checkout, use the [local rules](rules/), [Markdownlint configuration](.markdownlint-cli2.jsonc), and Node.js tests.

```sh
pnpm check:markdownlint-cli2
node --test tests/markdown-rules.test.ts tests/no-em-dash.test.ts
pnpm check:typescript-scripts
```

Use `pnpm check:typescript-scripts` for script extensions and `pnpm check:typecheck` for TypeScript types.
For a host that requires a `.cjs` or `.mjs` entry point, add the exact path and reason to the [script allowlist](rules/typescript-script-allowlist.json).

## Submit a pull request

1. Inspect the full diff against the target branch and check for unintended or untracked files.
2. Remove credentials, private environment details, and external work-item identifiers from outgoing material.
3. Use repository-relative paths and portable examples.
4. Write a descriptive commit title, leave a blank line, and explain the reason, changes, verification, and limitations.
5. Use the [pull request template](.github/pull_request_template.md) and link any related issue.
6. Use a closing reference only when the change meets all of the issue's acceptance criteria.

Put each commit body sentence on its own line and leave a blank line between paragraphs.
Run the normal Git hooks.
Never force-push or rewrite shared history.

Obtain independent review of the complete posted change.
Resolve acceptance blockers and check the diff and verification evidence again before merging.
Report any remaining blocker with its owner and next action.
Verify the result on the named remote base branch before retiring task-owned branches and worktrees.

## Update plugin versions

For a plugin version update, use `yyyy.M.d-seq` in the [host manifest](.claude-plugin/plugin.json) and [marketplace entry](.claude-plugin/marketplace.json).
Use the same format for date-based release tags.
Use four digits for the year and omit leading zeros to comply with [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Start each day's sequence at `1` and increment it for subsequent releases that day.
Keep the npm package version separate because npm needs a version to pack the executables.

Pass the previous version to the [version check](release/check-plugin-version.ts) to verify that both entries agree and the new version is later.
For example, if the previous version was `2026.12.1-1`, run the following command.

```sh
pnpm check:plugin-version 2026.12.1-1
```

Run both Claude Code validators in [Development](README.md#development) before publishing the branch.
After review and merge, verify the upstream `main` branch before [updating an installation](README.md#version-updates).
