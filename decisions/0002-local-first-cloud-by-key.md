---
status: active
date: 2026-10-29
---
# 0002: Local first, cloud target chosen by env keys

## Decision
`peanut-gallery dev` runs server + SQLite + console mailer locally with zero keys. `peanut-gallery watch` polls local SQLite or a
deployed `/api/changes`. `peanut-gallery deploy` picks a target from keys present (CLOUDFLARE_API_TOKEN first; Fly and
Railway reserved) and a mailer from RESEND_API_KEY / SMTP_URL. Secrets stay in env, never in peanut.config.json.

## Alternatives ruled out
- Hosted service first: needs us to run infra and hold other people's data.
- Single fixed cloud: blocks people without that account.

## Why
Most review is a few people over a few days; it should not require deploying anything. Requested by Nate 2026-10-29.
