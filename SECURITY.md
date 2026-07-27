# Security Policy

## Reporting a vulnerability

Please report security issues **privately** — do not open a public GitHub
issue for anything security-sensitive.

- Email: **almir.salimov@wowmax.exchange**
- Include: affected endpoint or module, reproduction steps, and impact
  assessment if you have one.

We will acknowledge your report promptly and keep you informed while the
issue is investigated and fixed. Please give us a reasonable opportunity to
remediate before any public disclosure.

## Scope notes

- This service is **non-custodial**: it never holds user keys and never signs
  transactions. Reports about key custody therefore do not apply here, but
  reports about the correctness of quotes, ranking, or generated execution
  plans are very much in scope.
- The service binds to localhost and is exposed only through the WOWMAX API
  gateway; issues in the public gateway surface are also welcome.

## Supported versions

Only the `main` branch is supported. Production runs from `main`.
