# Basket Studio connection and broker audit

Reviewed November 10, 2026. Baseline source: `5a517120d38031f0652d98a96a64899ab7f7d6b8`.

## Outcome

The review reproduced defects in OAuth discovery and validation, connection state management, local session recovery, and quote validation. Fixes and regression tests are included in this revision. **The user's Robinhood error after MFA remains unresolved: none of these defects has been established as its cause.**

This is a source and integration review, with mocked behavioral tests, a browser preview check, and public provider discovery/registration checks. It is not certification of successful sign-in, live financial data, trading access, or every possible defect in the program. No real orders were placed.

## Evidence for the reported sign-in failure

- The supplied screenshot shows Robinhood's own `/oauth/error` page after the user reports completing MFA.
- The earlier attempt at approximately 3:22:19 PM CST on November 10 created a connection request successfully. The available Site logs did not show a subsequent `/oauth/callback` request. This is evidence about the observed log window, not a guarantee that no callback could ever have occurred.
- A separate read-only check of the user's existing ChatGPT Robinhood connector succeeded. That connector has its own authorization; it does not establish that this Site's separate OAuth client is supported or authorized. Its credentials are not reused by Basket Studio.
- Opening Robinhood in a new tab and providing **Sign in again** did not establish a successful connection. A new tab alone is not a demonstrated solution to this error.

The failure is observed before Basket Studio receives the authorization result. The screenshot contains no provider error code that identifies a definitive cause. Provider policy, client compatibility, or the account-linking flow remain possible explanations, not conclusions.

## Confirmed defects and fixes

| Area | Reproduced defect | Resulting correction | Relationship to the reported MFA error |
| --- | --- | --- | --- |
| Authorization metadata | Missing auth-method metadata was treated as `none`; missing grant metadata implicitly enabled refresh tokens. Required response-type metadata was not required. | Apply RFC 8414 defaults, require response types, and reject malformed capability arrays. | Robinhood currently supplies these fields explicitly, so these fallback defects do not explain the observed attempt. |
| Metadata discovery | Authorization discovery used incorrect fallback URLs and omitted the OpenID discovery alternatives. Protected-resource discovery lacked the root fallback when no explicit metadata URL was supplied. | Use the documented discovery order and keep an explicitly supplied metadata URL authoritative. | Robinhood's primary URLs currently respond successfully; fallback behavior was not observed as the failing stage. |
| Issuer validation | URL normalization allowed issuer strings differing by case, default port, or trailing slash. Error callbacks did not consistently validate the issuer and pending attempt. | Compare the exact validated issuer string. Apply state, expiry, and issuer checks to both success and error callbacks before consuming an attempt or exchanging a code. | A security correction at the callback boundary. The observed failure did not reach that boundary. |
| Client registration | Explicit returned grants, response types, scope, or application type could conflict with the requested flow without stopping authorization. A missing returned auth method incorrectly echoed the request. | Validate returned capabilities; apply RFC 7591 defaults; identify hosted clients as `web` and local clients as `native`. Omitted optional response fields remain compatible with observed Robinhood responses. | The revised hosted registration request was accepted by Robinhood, but registration is before MFA. |
| UI connection state | Disconnected status, account authorization failures, and failures after disconnect could leave old accounts, balances, snapshots, or trade reviews visible. Older asynchronous results could restore stale state. | Clear financial context when verification fails or the connection changes; retain error status/codes; ignore superseded results; clear the disconnected state before the next status read. | A real presentation/state defect. Backend trade checks already existed; no unauthorized trade was demonstrated. |
| Local app lifecycle | Restarting sign-in did not invalidate old unsubmitted reviews. Expired MCP sessions could strand valid OAuth authorization because local requests omitted session preparation. | Invalidate and save old reviews before reconnecting; prepare sessions on applicable broker requests; serialize local connection operations, including callbacks. | Local-edition defects; they do not explain the hosted provider error. |
| Callback routing | Local and hosted paths handled errors differently; the local callback could display raw error JSON instead of returning to the app. Ambiguous callback parameters were not consistently rejected. | Share a callback parser and fixed, non-sensitive result labels. Reject duplicate or contradictory parameters and redirect failures back to the connection screen. | Improves diagnosis after a callback is actually received. |
| Quotes and valuation | A row labeled AAPL could carry an inner MSFT quote and still be used as an AAPL price. Future, malformed, or conflicting duplicate quotes could also be accepted by snapshot/basket code. | Share the performance quote normalizer: matching ticker, positive finite price, active/traded state, timezone-qualified timestamp no later than server observation, and no ambiguous duplicate result. Missing prices stay unavailable. | A post-connection valuation defect, unrelated to OAuth. |

The quote normalizer chooses the newest valid regular or non-regular trade. If one sample is invalid, a valid older sample can be used with its actual timestamp. Observation time is captured after fetching the quotes. This validates identity and time; it does not promise streaming or fresh market prices. The broker still supplies the final trade review.

## Verification against Robinhood's published interface

### Live public authorization metadata

Both metadata documents returned HTTP 200 during this review:

| Field | Observed value |
| --- | --- |
| Trading resource | `https://agent.robinhood.com/mcp/trading` |
| Authorization issuer | `https://agent.robinhood.com/mcp/trading` |
| Authorization endpoint | `https://robinhood.com/oauth` |
| Registration endpoint | `https://agent.robinhood.com/oauth/trading/register` |
| Token endpoint | `https://api.robinhood.com/oauth2/token/` |
| Scope | `internal` |
| PKCE | `S256` |
| Grants | `authorization_code`, `refresh_token` |
| Response type | `code` |
| Token authentication | `none` |
| Authorization-response issuer support | `true` |

The app continues to derive its scope and endpoints from the provider's metadata. It does not substitute undocumented stock APIs, invent broader scopes, enter the user's brokerage password, or use the separate crypto API for stock trading.

### Revised registration preflight

The revised `beginAuth()` was exercised once against the public provider using the hosted origin and an isolated, temporary in-memory client. The unauthenticated trading request returned the expected HTTP 401 challenge; metadata reads returned HTTP 200; registration returned HTTP 200. The registration response accepted the exact callback:

`https://basket-studio-xander.nerdygeneral.chatgpt.site/oauth/callback`

The request sent `application_type: web`. The response explicitly returned `token_endpoint_auth_method: none` and omitted application type. The generated authorization request used `response_type=code`, scope `internal`, PKCE `S256`, and the advertised trading resource. No account sign-in was attempted; no token exchange, account read, or order followed. The temporary pending client was discarded without changing the Site's saved connection.

**This proves that discovery and this registration payload are accepted. It does not prove completion of MFA, provider consent, callback delivery, or account access.**

### Broker and portfolio behavior

The official Robinhood catalog lists the core tools used for accounts, portfolio, positions, quotes, historical prices, tradability, reviews, and equity orders. The available ChatGPT connector metadata corroborates the main input and output fields, but it is not authenticated `tools/list` discovery for this hosted client.

The reviewed implementation keeps these distinctions:

- Account selection is explicit. Read access is separate from the account's caller-relative trading permission.
- Buying power comes from the portfolio response. Cash-only buying power, cash balance, and total account value are separate figures.
- Sales use reported available shares; basket ownership is app bookkeeping and does not select broker tax lots.
- A basket submission is a sequence of separate orders. Submission intent and stable order references are recorded; uncertainty stops the batch and requires reconciliation. A submitted order is not treated as a completed fill.
- Account value history is recorded observations. Stock price changes, open-position gains, and cash-flow-adjusted return estimates are not represented as interchangeable measures.

## Remaining compatibility gaps

1. **Hosted platform support is unconfirmed.** Robinhood lists supported platforms and localhost, and directs other platforms to support. This does not prove that the custom Site is rejected or approved. Account onboarding can occur during authentication, so absence of an already completed dedicated-account setup is not by itself an explanation for the error.
2. **Robinhood-side trade approvals are not tracked as a distinct lifecycle.** Robinhood documents approval requirements and lists approval-related tools. The app currently stops on unknown placement results and does not replay them. It does not query approval settings or display a verified pending-approval workflow. The necessary authoritative response schema was not available, so no response fields were invented.
3. **The MCP transport implements the existing 2025 protocol family.** It uses the initialization handshake and supports the configured 2025 versions. The 2026-07-28 revision uses different per-request behavior; merely adding its number to an allowlist would falsely claim support. A dual-era provider can serve a legacy client, but this hosted client's authenticated negotiation remains unverified.
4. **Some data adapters need live schema confirmation.** Realized P&L and trade-history adapters remain conditional on advertised tools. Their response shapes have not been verified through this Site. The available connector also allows nullable account/position lists; the Site currently requires arrays and fails visibly rather than treating unknown data as an empty portfolio.
5. **End-to-end connection is still unverified.** Successful callback, token exchange, provider tool discovery, live balance display, and real trading have not been established for this hosted app. Automated fixtures cannot establish these provider outcomes.

## Validation record

- Baseline: 197 automated tests passed before these changes. The new cases reproduce behavior those earlier tests did not cover.
- OAuth changes: 49 module tests and 12 hosted-broker tests passed.
- Quote changes: 70 broker/performance tests passed.
- Browser preview: connection state showed workspace sign-in required, no selected account, and account access not verified. Portfolio charts rendered with explicit demo labels. No authentication gate was bypassed.
- Final integrated test run: **236/236 passed**, with no skipped or cancelled tests; 39 more cases than the baseline. Command: `node --experimental-strip-types --test tests/*.test.mjs tests/*.test.ts`.
- TypeScript: `node node_modules/typescript/bin/tsc --noEmit --incremental false` passed. `git diff --check` passed.
- Local production bundle: `node node_modules/vite/bin/vite.js build --config vite.local.config.ts` passed. The downloadable package includes the new runtime helpers, source, regression tests, and this report.
- The publication workflow requires a successful hosted production build before saving and deploying this revision. Deployment success verifies that build/publication gate, not Robinhood sign-in.

## Primary references

Checked November 10, 2026:

- [Robinhood: Onboarding an external agent](https://robinhood.com/us/en/support/articles/onboarding-an-external-agent/)
- [Robinhood: Trading with your agent](https://robinhood.com/us/en/support/articles/trading-with-your-agent/)
- [Robinhood protected-resource metadata](https://agent.robinhood.com/.well-known/oauth-protected-resource/mcp/trading)
- [Robinhood authorization-server metadata](https://agent.robinhood.com/.well-known/oauth-authorization-server/mcp/trading)
- [RFC 8414: OAuth authorization-server metadata](https://www.rfc-editor.org/rfc/rfc8414.html)
- [RFC 7591: OAuth dynamic client registration](https://www.rfc-editor.org/rfc/rfc7591.html)
- [RFC 9207: OAuth authorization-server issuer identification](https://www.rfc-editor.org/rfc/rfc9207.html)
- [MCP 2025-11-25 authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)
- [MCP 2026-07-28 authorization-server discovery](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/authorization-server-discovery)
- [MCP 2026-07-28 versioning and compatibility](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)
