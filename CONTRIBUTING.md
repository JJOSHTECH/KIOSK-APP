# Contributing

Thanks for your interest! Bug reports, ideas and pull requests are welcome.

- **Issues:** use the templates. Security problems go through [SECURITY.md](SECURITY.md), not public issues.
- **Pull requests:** keep them small and focused and describe how you tested. Open an issue first for larger
  changes so we can agree on the approach.
- **Language:** issues and PRs in English or German. Code comments and the user interface are German.
- **Rules of the project:** the kiosk app must work fully offline; older apps (from 1.3) must keep working with a
  newer server; e-mail addresses never go to tablets; every screen must stay usable below 520 dp height.
- **License:** by contributing you agree that your contribution is licensed under the AGPL-3.0 and may also be
  offered under the commercial license (see [License](README.md#license)).

## Development

See [README.md → Development](README.md#development). Tests: backend with vitest against PostgreSQL, admin web
with `npm run build`, app with `./gradlew testDebugUnitTest`.
