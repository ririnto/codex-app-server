# Security policy

## Report a vulnerability

> [!IMPORTANT]
>
> Report suspected vulnerabilities through [GitHub's private reporting form](https://github.com/ririnto/codex-app-server/security/advisories/new).
> Keep undisclosed vulnerabilities out of public issues.

Include the affected release, host and CLI versions, reproduction steps, expected behavior, and potential impact.
Remove credentials, personal paths, socket addresses, private thread identifiers, and message contents from the evidence.

The maintainer assesses reports and coordinates fixes and disclosure through the private advisory.

## Supported releases

Security fixes target the current release on `main`.
[Update your installation](README.md#version-updates) before testing a report against that release.

## Runtime boundary

The plugin can inspect and control the authenticated local Codex app-server through its Unix socket.
Trust the socket and the selected executables only if you trust them with the host's privileges.
Use host trust controls and authorize each mutation explicitly.

The [method policy](lib/policy.ts) refuses reset-credit consumption and routes thread cleanup to the native CLI.
The [connection layer](lib/connection.ts) refuses server-initiated requests, including approvals.
Use [disposable socket fixtures](tests/server.test.ts) for regression tests.
Never test mutations on a live daemon.
