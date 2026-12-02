---
name: security-audit
description: Perform a thorough, practical application security audit covering authentication, authorization, IDOR, SSRF, injection, secret handling, rate limiting, and HTTP response hygiene. Use whenever reviewing auth flows, API routes, webhooks, sandbox/credential brokering, or when the user asks for a security review.
---

# Security Audit

Work like a pragmatic security engineer auditing production code. Prioritize real exploit paths over theoretical lint noise.

## 1. Authentication & Authorization (Fail Closed)
- Verify every mutation and private read checks authentication server-side (never rely solely on client-side redirects or hidden UI buttons).
- Check for **IDOR**: every DB query reading or mutating a user-owned resource must scope `WHERE id = $1 AND user_id = $sessionUserId`.
- Verify admin routes enforce admin checks at the **data/API layer**, not only in layout navigation (check RSC / direct API calls).
- Confirm sessions/tokens cannot be reused after revocation or logout.

## 2. Injection, SSRF & Input Boundaries
- Validate all external input with strict schemas (Zod) before touching DB, shell, or network.
- **SQL**: parameterized queries only; never interpolate user input into raw SQL.
- **Shell**: avoid shell interpolation; pass argv arrays or strict single-quote escaping; never embed secrets in CLI args or `.git/config`.
- **SSRF**: validate URLs at connect time (DNS-resolved IP check against private/loopback/link-local/IPv4-mapped IPv6 ranges) and require `https://` whenever sending credentials or headers.
- **Headers**: reject CR/LF/NUL control characters and forbidden hop-by-hop/Host override headers.

## 3. Secrets, Crypto & Data Exposure
- Secrets must never be logged, persisted in plaintext DB columns, returned in API error payloads, or echoed in tool output.
- Verify authenticated encryption (AES-256-GCM with 12-byte random IV and explicit 16-byte `authTagLength`).
- Check public/unauthenticated endpoints for accidental leakage of internal IDs, user-shaped fields without `Vary: Cookie`, or missing rate limits.

## 4. Reporting
- Group findings by severity (`Critical`, `High`, `Medium`, `Low`).
- For each finding, include exact file + line, concrete exploit scenario, and minimal fix.
- Verify fixes with targeted tests after patching.
