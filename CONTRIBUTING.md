# Contributing

Thanks for helping out. Bug reports, ideas and pull requests are welcome.

## Before you start

- Read [agentichandoff.md](agentichandoff.md) (how the project fits together and its pitfalls) and the
  [README](README.md) (how it works and how to set it up).
- For anything bigger than a small fix, open an issue first so we can agree on the approach.

## Pull requests

1. Work on a branch and open a pull request into `main`. A merge into `main` deploys the site, so `main` must always work.
2. Keep changes small and minimal: add exactly what the change needs.
3. Run the tests before you push:
   ```bash
   (cd worker && npm test)                          # Worker unit tests
   node eval/run.mjs --out eval/reports/replay.json   # evaluation replay gate (from the repository root)
   python -m unittest discover -s tests               # scope gate tests (from the repository root)
   ```
4. For a change to the site's look, check it in a browser at desktop and phone widths, in December (the Christmas
   theme) and outside it.
5. Describe what changed and why in the pull request. CI must pass before it is merged.

## Never commit secrets

API keys and tokens go in `.env` or `worker/.dev.vars` (both git-ignored) or in GitHub and Cloudflare secrets, never in
the code. If you find a security problem, follow [SECURITY.md](SECURITY.md) instead of opening an issue.

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE) and that you follow the
[Code of Conduct](CODE_OF_CONDUCT.md).
