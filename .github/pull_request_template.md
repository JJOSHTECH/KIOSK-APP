## What and why

<!-- Short description. Link the issue: "Fixes #123" -->

## How was it tested?

- [ ] Backend: `cd backend && npx vitest run` (with `TEST_DATABASE_URL`)
- [ ] Admin web: `cd admin-web && npm run build`
- [ ] App: `cd android && ./gradlew testDebugUnitTest`
- [ ] Tried it on a device / emulator

## Checklist

- [ ] Works offline in the app (changes go to the server as sync operations)
- [ ] Older apps keep working (no endpoints removed, new fields optional)
- [ ] Every screen stays compact below 520 dp height
- [ ] No secrets, customer data or e-mail addresses in code, tests or screenshots
