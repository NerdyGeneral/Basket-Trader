# Basket Studio 2026.11.24.1 — local maintenance audit

## Scope and evidence

The actual `Basket-Studio-Windows.zip` version 2026.11.11.3 was recovered from the user's library. Its source, existing frontend and portable Windows x64 Node runtime are retained. The original archive's contained suite passed 272 Node tests. The previous 293 figure covered a broader historical suite and is not a count of tests available in this archive. The maintenance release adds eight test cases, expands the existing HTTP test, and updates the release identifiers.

| Defect reproduced with controlled fixtures | Correction |
| --- | --- |
| A matching OAuth callback arriving during a local edit could be refused as busy, losing the browser's sign-in return. | Allow one matching pending callback to wait up to five seconds for admitted work. Revalidate through the original authorization checks; refuse duplicates, unmatched callbacks and shutdown. |
| The shared callback decoder accepted an incorrect path or fragment. | Require the exact callback path and reject userinfo and fragments. |
| A JSON-RPC message with both error and result, or multiple conflicting same-request replies within one payload, could be accepted. | Fail closed as an invalid response; already-dispatched writes are uncertain, never replayed. |
| A truncated SSE frame could be accepted at EOF despite missing its mandatory blank-line delimiter. | Reject incomplete frames; keep valid CR/LF/CRLF and priming frames supported. |
| Later JSON failure blocks could be ignored after a successful-looking tool result, even with structured content. Conflicting fallback JSON results were silently resolved to the first. | Inspect all machine-readable text blocks for explicit failure; reject conflicting fallback objects instead of guessing. |
| A review could expire while the durable pre-dispatch order journal was being saved. | Recheck approval expiry after the journal write, mark the order not sent, stop the remaining batch, and persist that outcome. |
| The local console did not distinguish between discovery/registration, browser handoff, and return of a callback. | Log only fixed OAuth stage labels and a public loopback address. Never log the authorization URL, code, state, token, or raw provider error. |

## Validation and limitations

- Recovered archive baseline: 272/272 Node tests passed.
- Patched archive: 280/280 Node tests, 7/7 package tests, no skipped cases. Tests use synthetic broker responses, not real financial data.
- The old frontend build is reused unchanged except for its version literal and asset filename; the matching TypeScript source has the same version change. A full Vite/TypeScript rebuild was not performed because the required npm packages were not cached. No new client UI behavior is claimed.
- The portable runtime is the same bundled Windows x64 runtime, verified against the recorded manifest and pinned release metadata. It was not executed on native Windows. The local application HTTP and shutdown integration tests run on Linux Node 22.
- Robinhood currently documents localhost MCP platforms: https://robinhood.com/us/en/support/articles/onboarding-an-external-agent/ . Trading is limited to a dedicated eligible MCP/Agentic account. The prior hosted redirect mismatch remains unverified and has not been circumvented. No live authorization, account read, token exchange, or trade was attempted during this maintenance pass. An error on Robinhood before it sends the callback may still require Robinhood support.
- This is not production security certification. The existing application does not implement the earlier planned USB/PIN hardware gate or encrypted order-journal storage. Its journal contains financial records; protect and back it up. No automated trading behavior has been added. Use demo mode until live authentication and read-only balance verification have been completed; do not submit orders as a diagnostic test.

## Installation and troubleshooting

1. Extract into a new folder. Run `stop-windows.cmd` to stop the older copy; wait until the port is closed. Back up and copy the old `local/data/order-journal.json` to the matching new path if you have existing live records. Browser-local templates remain tied to the same browser profile and origin. Do not delete or overwrite existing records.
2. Run `start-windows.cmd`; confirm `Version 2026.11.24.1` and `OAuth callback: http://127.0.0.1:4179/oauth/callback`. Keep the terminal open. No npm install is required for the packaged edition.
3. Click Connect Robinhood and finish the provider's login yourself. The console will state whether an authorization link was created, whether a callback arrived, and whether authorization/MCP initialization completed. If Robinhood rejects the link before returning, preserve the exact error text (not a full callback URL). If callback logs are present, share only the fixed stage labels. Do not share passwords, MFA codes, OAuth codes, state values or tokens.
4. Verify the account list and read-only balance first. Shut down the local app when finished; sign-in tokens are memory-only and cleared on shutdown. Review Robinhood Activity for any previous uncertain orders rather than retrying them.
