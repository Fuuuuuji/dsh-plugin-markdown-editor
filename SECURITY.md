# Security policy

## Reporting a vulnerability

Do not open a public issue for security problems.

Report privately to the repository maintainers through GitHub's **Security → Report a vulnerability** flow, or contact the maintainer listed on the repository profile. Include:

- affected plugin and DSH versions;
- reproduction steps or a minimal proof of concept;
- impact and any known mitigation.

Please allow reasonable time for a fix before public disclosure.

## Scope

The plugin runs in the DSH Web/Desktop renderer and uses one authenticated Host write route. Reports about arbitrary file writes, path traversal, sandbox bypass, XSS in rendered Markdown, or credential leakage are especially relevant.

## Supported versions

Security fixes target the latest release on the default branch.
