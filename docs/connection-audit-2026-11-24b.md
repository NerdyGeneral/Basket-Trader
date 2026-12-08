# Basket Studio 2026.11.24.2 — connection diagnostics

Screenshot shows the local UI loaded, with the generic NETWORK error. The old handler discarded transport causes; it does not establish the cause. This version distinguishes endpoint discovery, resource and authorization metadata, registration and token exchange with fixed stages and allowlisted transport codes. Raw exceptions and credentials are never reported. Order uncertainty and non-retry protections are preserved.

Windows launcher now requests the OS-trusted CA store, supported by bundled Node 24.22.2, and keeps certificate validation enabled. This may resolve a Windows/Node trust-store mismatch; it is not proven to be the user's issue. Proxy settings and firewall policy remain unchanged.

The new diagnose-windows.cmd performs two unauthenticated requests to public MCP endpoints: initialize and metadata. No registration, account reads or trades. It writes connection-diagnostics.txt with categorized failures or HTTP status, without credentials or raw error data. An HTTP 401 on the initialize probe generally means the service is reachable, not that authentication is successful.

Stop the old server, preserve local/data/order-journal.json, extract this ZIP into a new folder and start. If sign-in still fails, run diagnose-windows.cmd, share connection-diagnostics.txt and the new banner. Never share authentication URLs, codes, passwords or MFA codes. Verify any previous uncertain order in Robinhood Activity; do not resubmit as a diagnostic.

Live authentication and native Windows execution are unverified. The frontend is reused except for the release identifier. Previous release limitations (including absent hardware gate and encrypted journal) remain. References: https://nodejs.org/api/cli.html and https://robinhood.com/us/en/support/articles/onboarding-an-external-agent/ .
