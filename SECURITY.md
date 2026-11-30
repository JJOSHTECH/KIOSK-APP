# Security policy

## Reporting a vulnerability

Please do **not** open a public issue for security problems.

Report them privately instead:

- on GitHub via *Security → Report a vulnerability* in this repository, or
- by e-mail to info@jjosh.de.

Please include what is affected (app, backend, admin interface), the version, steps to reproduce and, if known, the
impact. We will get back to you as soon as possible. Once a fix is released, the issue will be disclosed in the release
notes; tell us if you want to be credited.

## Supported versions

Only the latest release of the app and the current state of `main` for the server receive security fixes.

## Known limitations

These are by design and documented in the [README](README.md#security):

- NFC: only the card UID is read, so a cloned UID can be used to buy.
- Account PIN hashes are stored on every tablet (needed for offline use), so a 4-digit PIN can be brute-forced by
  someone who can read a tablet's app data.
