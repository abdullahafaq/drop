# Contributing

Bug reports and pull requests are welcome.

1. For anything bigger than a fix, open an issue first.
2. `npm run check` and `npm run e2e` must pass.
3. Changes to `src/crypto`, `src/net` or `worker` need a test, and an update to `docs/PROTOCOL.md` if behaviour changes.
4. Limits and tuning numbers belong in `src/shared/config.ts`.

Found a security problem? See [SECURITY.md](SECURITY.md) instead of opening an issue.
