# Basket Studio connection follow-up

Reviewed November 11, 2026. Baseline: local release `2026.11.11.2`, source commit `1ca8a62423704a2e380c4417aef609168eeb34e7`. Corrections are released as `2026.11.11.3`.

## Outcome and limits

The review reproduced connection defects using the actual app modules with controlled provider responses. It also checked the current public Robinhood authorization-server metadata and the relevant MCP/OAuth specifications. These are code and compatibility findings; they do not establish which response Robinhood sent during the owner's earlier sign-in attempt.

**The previously reported hosted error remains unresolved:** `Mismatching Redirect URI: https://basket-studio-xander.nerdygeneral.chatgpt.site/oauth/callback`. That message is a provider rejection before the callback reaches this app. Registration, authorization, and code exchange use the same configured callback, but the provider's eventual acceptance of that hosted callback has not been demonstrated. Opening another tab or changing a local hostname has not been shown to fix it.

No account authorization, token exchange, account read, or trade was performed against Robinhood during this follow-up. The owner completing sign-in, the app receiving the callback, and a successful live balance read are still required to establish that the connection works end to end. Automated tests cannot establish provider approval or account eligibility.

## Reproduced defects and corrections

| Finding in the previous release | User-visible consequence | Correction |
| --- | --- | --- |
| The streaming parser attempted to parse an empty SSE `data:` event as JSON. It also recognized only LF/CRLF, not valid CR-only event framing. | A valid stream could fail before its real initialization or account response arrived. | Ignore empty priming events and parse CR, LF, and CRLF correctly, including boundaries between network chunks. Continue rejecting malformed nonempty JSON and oversized responses. |
| An incoming server `ping` request was ignored while waiting for the client's result. | A server using this keepalive mechanism could regard the client as unresponsive. Actual Robinhood use of this message was not observed. | Send a bounded authenticated protocol response with the current protocol/session context and original request deadline. Unsupported client methods receive a method-not-found response; no extra client capability is executed. |
| A failed refresh token request could erase credentials but return only a generic HTTP error, such as HTTP 400. | The UI could keep showing the earlier “authorization saved” status even though the server had disconnected. | Return an explicit authorization-required error whenever that renewal failure clears credentials. Existing UI guards then clear the old connection/account/balance context. Generic HTTP 400 errors elsewhere are not treated as an authorization failure. |
| A callback explanation was set during page load and immediately cleared by the initial connection refresh. | Cancellation, expiry, state mismatch, and other explanations disappeared before the user could act on them. | Keep a separate, dismissible callback notice. Status refreshes cannot erase it. A new sign-in or disconnect clears it deliberately. Only fixed public message labels are accepted from the URL. |
| A temporary MCP initialization or tool-catalog failure after a successful, checkpointed OAuth exchange discarded valid credentials. | A temporary setup problem could unnecessarily require another complete sign-in. | Preserve the completed authorization for transient setup errors, reset MCP readiness/session/tools, and let the next account-verification request initialize a fresh session. Permanent authorization, token exchange, and persistence failures still fail closed. |
| A write could be labeled uncertain when preparation failed before its fetch adapter was entered. | An unsent order could trigger an unnecessary unknown-outcome pause. | Track whether the order request reached the fetch adapter. Failures before that boundary remain unsent. Adapter entry is not proof of delivery, so failures afterward remain conservative and are never automatically replayed. |

The streaming and ping findings are verified against legal protocol inputs, not evidence that Robinhood used those exact inputs in the failed attempt. The UI and refresh-error findings are directly reproduced state inconsistencies.

## Recovery and order handling

A completed OAuth exchange and a ready MCP session are separate states. A transient failure while listing the available tools does not invalidate an already-issued authorization grant. Returning through the successful authorization callback in that case allows the ordinary status/account verification to retry session setup and report its actual outcome.

An uncertain refresh-token exchange is different: the provider may rotate the refresh token even if the response is lost. This patch does not automatically replay a failed refresh or assume the old token remains usable. If the transport clears its credentials, the UI now accurately asks for another sign-in.

No trading request is automatically resubmitted. A request that reached the fetch adapter may have reached the broker, even when the adapter fails. The existing durable pre-dispatch order journal, unknown-outcome handling, explicit review, and reconciliation protections remain in place. Limited ping/error replies during shutdown only help finish an already-dispatched request; they cannot start account work or another order.

## Documentation comparison

Robinhood's public authorization-server metadata still advertises its trading resource/issuer, authorization and token endpoints, dynamic registration, `authorization_code` and `refresh_token`, PKCE `S256`, scope `internal`, client authentication `none`, and issuer identification in the authorization response. The implementation's core OAuth choices match those advertised capabilities.

Robinhood explicitly supports localhost platforms. The current onboarding documentation distinguishes account-data access from trading in an eligible Agentic/MCP account. That supports the local connection approach, but does not verify this owner's successful local sign-in.

The app continues to implement the 2025 MCP handshake protocol family. The newer stateless protocol family requires a different implementation; adding its version string alone would be incorrect. Robinhood's authenticated protocol negotiation with this custom client remains unverified. Resuming interrupted SSE streams is not implemented; the app reports an uncertain write instead of re-posting an order.

## Validation

The new cases cover empty and fragmented streaming events, supported line endings, ping replies and unsupported inbound requests, authorization invalidation, recoverable session setup, callback notice behavior, and the distinction between unsent and uncertain writes. The complete suite also retains the earlier shutdown, persistence, basket accounting, and order-safety checks.

The final suite passed **293 Node tests and 7 package tests** with no failed or skipped Node cases; TypeScript checking passed. Two independent reviews found no blocking issue in the final connection changes. Browser QA of the built local interface with an isolated disconnected-status fixture verified that the callback cancellation message survives initial and manual status refreshes, callback parameters are removed, and dismissal works. The screenshot below captures the message after a manual refresh; it is a test fixture, not a live Robinhood callback.

![The built local connection page retaining its test cancellation notice after a manual status refresh](qa/connection-message.jpg)

Additional release validation is recorded in the README. Native Windows execution and an owner-authorized Robinhood session were not available for this audit. A fresh Site error-log query returned no events in its default recent window; that is not evidence of successful provider authentication.

## Primary references

Checked November 11, 2026:

- [Robinhood authorization-server metadata](https://agent.robinhood.com/.well-known/oauth-authorization-server/mcp/trading)
- [Robinhood: Onboarding an external agent](https://robinhood.com/us/en/support/articles/onboarding-an-external-agent/)
- [MCP 2025-11-25 streamable HTTP transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- [MCP 2025-11-25 ping behavior](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/ping)
- [HTML standard: Server-sent event parsing](https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation)
- [RFC 6749: OAuth token errors and refresh grants](https://www.rfc-editor.org/rfc/rfc6749#section-5.2)
- [RFC 9700: Refresh-token protection](https://www.rfc-editor.org/rfc/rfc9700#section-4.14.2)
- [Official TypeScript MCP SDK protocol versions](https://ts.sdk.modelcontextprotocol.io/v2/protocol-versions)
