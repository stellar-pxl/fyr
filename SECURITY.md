# Security

## Reporting a Vulnerability

Please report security issues privately through [GitHub Security Advisories](https://github.com/stellar-pxl/fyr/security/advisories/new) instead of opening a public issue.

Include reproduction steps, affected files or endpoints, and potential impact. We will acknowledge reports promptly and coordinate a fix before disclosure.

## Security Model

- Status pages ship inline CSS and JS locked to SHA-256 Content-Security-Policy hashes with no `unsafe-inline`, external scripts, or external stylesheets.
- Alert webhook URLs must use `https://` and `"${ENV_VAR}"` placeholders in `monitors.json` so secret URLs stay in `.env` and Cloudflare Worker Secrets.
- HTTP probes cap response reads at 512 KiB, disable redirects by default, and strip custom headers on cross-origin redirects when `followRedirects` is enabled.
