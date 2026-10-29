---
status: active
date: 2026-10-29
---
# 0001: Email + one-time code is the built-in auth

## Decision
Access is an allowlist of emails/domains with a role. Sign-in is a 6-digit code sent to the email. Every
request re-checks the allowlist.

## Alternatives ruled out
- Shared password + self-asserted name (a client deck): no real identity, can't revoke one person.
- SSO handoff (an internal fund deck): reviewers must be in our org; not portable for an open source library.
- Accounts with passwords: signup friction and a credential store to protect.

## Why
It is the smallest model that gives real per-person identity and revocation without a user database.
