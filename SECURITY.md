# Reporting a vulnerability

If you find a security vulnerability in browserclaw, send a [private vulnerability report](https://github.com/idan-rubin/browserclaw/security/advisories/new). Include the browserclaw version, your Node.js and browser versions, the impact, and a minimal script that reproduces it. Keep passwords, cookies, tokens and private page content out of the report.

That includes ways around the [SSRF policy](docs/api.md#ssrf-policy-navigating-agent-supplied-urls) or the redaction that keeps secrets out of snapshots. For the agent or the desktop app, report to [browserclaw-agent](https://github.com/idan-rubin/browserclaw-agent/security/advisories/new) or [browserclaw-desktop](https://github.com/idan-rubin/browserclaw-desktop/security/advisories/new).
