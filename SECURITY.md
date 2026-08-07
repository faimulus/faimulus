# Security Policy

## Reporting a vulnerability

Please do not report security vulnerabilities in a public issue or discussion.
Use [GitHub's private vulnerability reporting](../../security/advisories/new) to
send a report to the maintainers.

Include, when possible:

- the affected version or commit;
- the security impact and affected component;
- steps or a minimal example that reproduces the issue; and
- any suggested mitigation or fix.

Remove secrets, credentials, personal data, and other sensitive information
from examples and logs. The maintainers will investigate the report and
coordinate remediation and disclosure with you. Please allow reasonable time
for a fix before publishing details.

## Security model

Faimulus handles tool permissions, secrets, trusted workflow code, MCP servers,
and an unauthenticated management API. Review the documented trust assumptions
and deployment requirements in the [README security section](README.md#security)
when assessing an issue. Reports that demonstrate a bypass of those boundaries
are especially useful.
