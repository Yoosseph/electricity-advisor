# Security policy

## Reporting a vulnerability

Please don't open a public issue for a security problem. Report it privately instead:

- through GitHub: the repository's **Security** tab → **Report a vulnerability**, or
- by email to **122846703+Yoosseph@users.noreply.github.com**.

Describe the problem, how to reproduce it and what it could affect. We aim to reply within a week, and we'll let you know
when it is fixed.

## Scope

The code in this repository and the live site it deploys (the Cloudflare Worker, its API and `/mcp`). Problems in
the outside services it uses (Cloudflare, GitHub, ENTSO-E, SMHI, Open-Meteo, elprisetjustnu.se, NVIDIA, OpenAI) should
be reported to them.

## Secrets

All keys live in GitHub and Cloudflare secrets or in git-ignored files (`.env`, `worker/.dev.vars`). If you find a
key in the repository or its history, report it as above so it can be revoked.
