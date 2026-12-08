# Basket Studio

A personal app for tracking stock and ETF baskets, allocating a chosen amount of buying power, reviewing the resulting trades, and submitting them as one batch.

## Windows release 2026.12.7.1

This release replaces the outdated 2026.11.11.1 Windows download with the current application source, a freshly compiled interface, and the pinned Windows x64 Node.js runtime. It includes the later connection and order-reliability fixes and **My baskets → Sell → Cash target**, including editable sale weights and visible shortfalls.

The Windows launcher uses Windows-trusted certificate authorities while retaining TLS verification. Sign-in failures after the browser returns now distinguish the authorization-code exchange from MCP connection setup, with fixed diagnostic messages that exclude credentials. Run `diagnose-windows.cmd` if the connection still fails; public endpoint checks cannot establish successful account authorization.

**Upgrade:** stop the old app, extract the entire new ZIP into a separate folder, preserve and copy `local/data/order-journal.json` if you have saved records, then double-click the top-level `start-windows.cmd`. Confirm **2026.12.7.1** in the terminal or Connection page. Use `http://127.0.0.1:4179`; the callback remains `http://127.0.0.1:4179/oauth/callback`. Reconnect after restarting because local sign-in credentials remain in memory only.

The Windows release workflow builds and checks the exact source revision before publishing its portable ZIP and checksums. Build and fixture checks do not establish completed Robinhood sign-in, live balance access, or trading eligibility; those remain subject to the connection limits below. Historical test totals in this document describe their respective earlier releases.

## Download

1. Download **Basket-Studio-Windows.zip** from the [latest release](https://github.com/NerdyGeneral/Basket-Trader/releases/latest).
2. Extract the entire ZIP, then double-click `start-windows.cmd` in the main **Basket-Studio** folder. Node.js and the compiled interface are included.
3. Use demo mode to try the workspace, or connect through the supported broker authorization flow.

GitHub's **Code → Download ZIP** and the automatically generated **Source code** archives contain development source, not the portable Windows application. Developers using that source must run `npm ci` and `npm run build` before `npm start`. The `source/` folder inside the portable download is for rebuilding; launch the file in its parent folder for normal use.

This download does not include personal allocations, brokerage credentials, or order history.

## What is included

- A private hosted workspace with server-saved baskets, explicit share assignments, Unassigned holdings, and reviewed reconciliation.
- Two purchase modes: buy by target percentages, or direct new money toward underweight holdings. Current weights and differences from target are shown alongside the chosen reserve.
- A dark navy and blue interface with a CRT-inspired logo, account and basket value charts, holding-level gains and losses, stock-price charts, return estimates, benchmark comparisons, and combined stock exposure.
- An official Robinhood OAuth integration for account selection, balances, broker reviews, and orders after successful authorization. Its current verification limits are described below.
- A downloadable local app with the same interface and Robinhood's official Trading MCP connection.
- Local shutdown from the app, a separate Windows stop file, or the terminal, with a port-closed check and saved-record preservation.
- Cash-only budgeting by default, with an explicit choice to include available margin.
- One review and confirmation for a basket of individual market orders.
- Per-order outcomes, a durable order journal, status refresh, and duplicate-submission protection across page reloads and concurrent tabs.

## Connection status

**An authorized Robinhood connection has not yet been verified from end to end for this Site. No real orders have been submitted during development.** Public checks verified discovery, dynamic client registration with the Site's exact HTTPS callback, and an authorization request reaching Robinhood's **Log in to link your account** screen. That verifies the flow before sign-in; it does not establish completed consent, a successful callback or token exchange, live balance access, or trading access. The reported Robinhood connection error remains unresolved.

Robinhood's [external-agent onboarding guide](https://robinhood.com/us/en/support/articles/onboarding-an-external-agent/) lists supported platforms and localhost, and directs users of other platforms to contact support. Support for this custom hosted Site remains unconfirmed. The local edition uses a documented localhost connection pattern, but the account owner's completed local sign-in has also not been verified. Automated OAuth, account, and order tests use fixtures and cannot establish provider approval or account eligibility.

The [November 10 code and documentation audit](docs/connection-audit-2026-11-10.md) records the confirmed defects, corrections, provider metadata, and remaining verification gaps. Later evidence from the account owner identifies the hosted failure: Robinhood returned `Mismatching Redirect URI: https://basket-studio-xander.nerdygeneral.chatgpt.site/oauth/callback` after MFA. That is a provider redirect-validation rejection before the callback reaches this app. The app's registration and authorization requests use the same exact callback, but the provider-side registration or approval needed for this hosted callback remains unconfirmed. Opening a new tab or refreshing verification does not repair that rejection. There is no evidence from this error alone that ChatGPT Sites domains are categorically blocked.

The app includes corrections for OAuth discovery, exact issuer and callback validation, stale connection displays, local session recovery, and quote validation. The current transport implements the 2025 MCP protocol family, and Robinhood-side trade approvals are not yet represented as a distinct pending-approval workflow.

Release **2026.11.11.3** includes a [follow-up connection audit](docs/connection-audit-2026-11-11.md) and fixes for valid streaming frames, server pings, authorization status after a failed token renewal, disappearing callback messages, and unnecessary re-sign-in after a temporary MCP setup failure. These corrections do not establish that Robinhood accepts the previously rejected hosted callback. Completed owner sign-in and live account reads remain unverified.

## Use the hosted Site

1. Open <https://basket-studio-xander.nerdygeneral.chatgpt.site> and sign in to the private workspace if requested.
2. Use the clearly labeled demo to explore baskets and charts. To attempt live access, choose **Connect Robinhood**, then **Open Robinhood in a new tab**. The first click prepares the request; the second opens Robinhood directly while keeping Basket Studio open. Your brokerage password is never entered into Basket Studio.
3. After authorization succeeds, select the account whose balance you want to use. An account without trading permission can still be available for balance viewing.
4. Successful reads show **buying power**, **cash-only buying power**, **cash balance**, and **account value**, with the time retrieved. Choose **Refresh** for another current read.
5. Open **My baskets**, create or import an allocation, link it to the selected account, and assign existing shares or prepare a purchase. Trading requires an active account that Robinhood marks as available for this connection, followed by your explicit review confirmation.

Buying power is the broker's available trading amount. Cash-only buying power excludes available margin. Cash balance and total account value are separate informational figures and are not used as substitutes for buying power. Missing values show **Unavailable**. A quote or holdings failure does not hide a successful balance read. Balances are retrieved on account selection and refresh; this app does not claim streaming updates.

The hosted connection is independent of a Robinhood connector authorized in ChatGPT. It requests its own provider consent and does not copy ChatGPT credentials. The Site remains private to its existing owner.

After updating the app, reload the Site and open **Connection**. Choose **Connect Robinhood** for a first connection, or **Sign in again** to restart a pending, expired, or already authorized connection. The restart action is visible in the main connection controls, alongside a separate status refresh. It creates a fresh authorization request and replaces the previous link; continue with the newest Robinhood tab. Old account and balance displays are cleared until you connect and choose an account again. Saved baskets and order history remain available. A previously opened authorization page keeps its old request parameters and cannot pick up a connection fix.

For a clean connection test, open the published Site directly in an ordinary browser tab before connecting. Embedded pages can have additional browser restrictions, and a newly opened tab may inherit its parent's sandbox. The app uses an explicit new-tab link with `noopener noreferrer`; it does not change browser security settings or assume that a new tab fixes provider authorization. After consent, Robinhood returns to Basket Studio in that new tab. The original tab can use **Refresh connection status** to read the completed authorization without creating another request.

## Tracked baskets and ownership

**My baskets** keeps named allocations and their share assignments in your private server record. Browser-only allocation templates remain available under **Local templates**. Importing a browser template or allocation backup creates a saved, initially unlinked allocation; it does not infer holdings, past trades, or tax lots. Select its account before assigning shares or preparing a tracked order. You can keep up to 30 active baskets, with up to 20 target or held securities in each basket.

A tracked basket assigns some of an account's existing shares to an app-level record. It does not create a brokerage subaccount or move securities at Robinhood. The same stock can appear in several baskets, but each basket owns a distinct assigned quantity. For example, if the account holds 10 AAPL shares, assigning four to one basket and three to another leaves three in **Unassigned holdings**. Combined exposure counts the account's 10 shares once.

**Assign existing shares** sets the total quantity for that symbol in the selected basket. Enter zero to release its shares to Unassigned. Assignments support up to eight decimal places and cannot exceed the account's reported shares after other basket assignments. Neither assigning nor releasing shares submits an order. A new assignment starts tracking at its current price; this baseline is not its original purchase price or Robinhood's tax basis. If the current price is missing, the corresponding basis and return remain unavailable.

For orders submitted from a tracked basket, verified cumulative fills update only that basket. Repeated status reads do not count a fill twice; additional partial fills add only the newly filled shares and value. A submitted or queued order is not treated as a fill. Once many fills are on record, the oldest fully filled orders are closed at their final fill so the record never runs out of room; holdings and results are unchanged, a repeated status read of a closed order is ignored, and a closed order that later reports a different fill stops trading until holdings are reconciled. Purchases outside a tracked basket remain Unassigned until you explicitly assign them. Pending tracked sales reserve their remaining requested shares, and ownership changes wait until pending orders are resolved.

Removing a stock from the target mix leaves its assigned shares visible with a zero target weight. Once a basket has tracked holdings or activity, it stays bound to its original account. Archiving requires releasing all its assigned shares first; it does not sell holdings or cancel orders. An archived basket can be restored with its existing identity.

### Match holdings and reconciliation

The app compares assigned quantities with fresh broker holdings. Additional unallocated shares appear in Unassigned. If assigned shares exceed a reported holding, the app shows the discrepancy and blocks new trading until it is reviewed; it does not silently reduce assignments or invent a sale.

Choose **Match holdings** to review the complete replacement allocation for the selected account. **Confirming this action restarts tracking for every active basket in that account at current prices, including baskets whose quantities did not change. Previous basket chart segments and realized totals are replaced by the new baseline.** Archived basket history is retained. The server keeps a bounded audit of the previous quantities and summary metrics, but this is not a reconstruction of missing trades or a permanent tax-lot history. Reconciliation changes app records only.

If a broker fill could not be applied reliably, checking Robinhood Activity and acknowledging the batch is only the first step. Confirmed holdings reconciliation is also required to resolve the accounting difference. A later changed fill report reopens that pause rather than silently disappearing from the records.

## Portfolio and holding performance

Open **Portfolio** to see the selected account's current value, buying power, and open stock/ETF holdings. Each holding can show its share quantity, current market value, average purchase price, unrealized dollar gain or loss, unrealized percentage change against its reported cost basis, and the stock's daily price change when the broker supplies the required fields. Missing prices or cost basis remain unavailable. Open-equity gain/loss excludes closed trades, dividends, fees, options, crypto, and other assets; it is not the account's total investment return.

Select a holding to see its historical stock-price chart. Available windows are **1D, 1W, 1M, 3M, 1Y, and 5Y**, subject to the history Robinhood returns. The chart uses regular-session, split-adjusted price bars. It excludes provider-generated gap-fill bars. The period price change uses the first real bar's opening price and the last real bar's closing price; it is separate from the gain or loss on your own shares and excludes dividends. The daily stock-price change uses the adjusted previous close when supplied. Price observations may be delayed or unavailable, so timestamps are shown.

The whole-account graph shows **recorded account value**, starting with the first successful observation in this app. Existing history is not reconstructed from today's holdings. Deposits, withdrawals, trades, and market movements can all change the recorded value. The first reading is displayed with its timestamp; later successful refreshes add observations. This does not collect data while the app is closed.

Account observations are stored separately for each exact brokerage account, inside the same encrypted server record as the connection. Older observations are compacted to daily samples and retention is bounded. Demo charts use clearly labeled synthetic data and are never substituted for a missing live account or chart.

### Account and basket results

The results panel offers **1W, 1M, 3M, 1Y, and ALL** windows over available observations. Select the whole account or one tracked basket, then choose recorded value or estimated return. Each chart shows its actual observed period. Basket readings from the last 48 hours are kept in full; older ones are reduced to one per day, and the oldest are thinned further if a record approaches its storage limit, so chart history never blocks viewing baskets, releasing shares, or tracked orders. The baseline reading is always kept. A basket chart begins at its tracking baseline and needs at least two observations at different times.

Account return is a **Modified Dietz estimate**, which adjusts the observed value change for the amount and timing of external money added or removed. The connection does not automatically provide a complete deposit, withdrawal, and transfer history. Record completed external cash flows with their actual amount and time, then explicitly confirm coverage for the displayed start and end dates. Changing the period, refreshing, or editing a cash-flow record requires another coverage confirmation. Do not confirm complete coverage if transfers are missing or cannot be valued reliably. Buying or selling a stock within the account is not an external deposit or withdrawal. Recording a cash flow is bookkeeping and does not transfer money.

The estimate requires two valid observations and positive time-weighted invested capital. It is not annualized, a broker-certified return, or a reconstruction of daily historical balances. Until the requirements are met, recorded value remains available and the return estimate explains why it is unavailable.

Basket return uses the basket's recorded assignments, releases, buys, and sale proceeds as flows. It is available only for a segment with complete valued tracking records. The app records fills when their status is retrieved, so a delayed refresh can affect flow timing and the estimate. Basket results exclude dividends, fees, and cash outside those tracking records. Missing assignment prices are not replaced with a guessed cost basis.

The different gain figures have distinct meanings:

| Figure | Meaning |
| --- | --- |
| Open holding gain/loss | Current open stock value compared with the broker's reported average purchase cost, when both are available. |
| Basket open gain/loss | Current value of assigned shares compared with their tracked baseline and recorded purchase cost. |
| Realized while tracked | Proceeds from recorded basket sales less their average tracked basis. Assigning existing shares starts this calculation at the assignment baseline, not their original broker tax basis. |
| Broker-reported realized result | A separate result for the requested period, shown only when Robinhood advertises a compatible read tool and returns a recognizable account-specific result. Missing or unsupported data stays unavailable. Partial trade detail lists are not summed into a purported complete total. |
| Estimated account or basket return | The cash-flow-aware estimate over the displayed observation window. It is separate from open gains and realized trade results. |

Choose **SPY, VTI, QQQ**, or no benchmark. A benchmark is split-adjusted closing-price change excluding dividends, shown over the available overlap. Its price bars can cover fewer timestamps than the account or basket readings. The app does not calculate excess return or claim a comparison with a dividend-reinvested total-return index. These symbols are comparison choices, not recommendations.

Combined stock exposure shows each reported stock position once, its basket assignments, and its weight within the priced stock holdings. Unassigned shares remain part of account exposure. Those weights do not include account cash or other asset classes, and incomplete prices leave the relevant figures unavailable.

## Start on Windows

1. Download **Basket-Studio-Windows.zip** for Windows x64 and extract the entire ZIP into a folder you control.
2. Double-click **start-windows.cmd**. Keep its terminal window open.
3. The app opens at **http://127.0.0.1:4179**. If the browser does not open, visit that address manually.
4. Try the clearly labeled demo first, or choose **Connect Robinhood**.
5. Choose **Open Robinhood in a new tab** and complete sign-in on Robinhood's own page. The app never asks for your Robinhood password.
6. Select the account you intend to use. Only an active account accessible to this connection can submit orders.
7. When finished, choose **Shut down local app** at the bottom of the sidebar or under **Connection**, then **Shut down app**. Wait for the stopped screen. Closing a browser tab by itself does not stop the server.

The Windows download includes the official Node.js runtime in `runtime/`. You do **not** need to install Node.js, run npm, or use administrator access. Node still runs the app's local server internally. The launcher uses the included runtime before looking for an installed Node. Its official version, download source, license, and verified SHA-256 checksums are included in that folder.

The smaller **Basket-Studio.zip** is a cross-platform package without an included runtime. It requires **Node.js 22.13 or newer** from <https://nodejs.org>. On macOS/Linux, run `sh run-local.sh` from the extracted folder. On Windows, use `start-windows.cmd`. The server listens only on your computer's loopback interface. It is not a LAN service.

### Stop the local server

Release **2026.11.11.2** provides three ways to stop the local app:

- **In the app:** choose **Shut down local app**, then confirm. The screen changes to shutting down and checks that the server is no longer reachable before showing completion. This control is available without a Robinhood connection; it is not shown on the hosted Site.
- **On Windows:** double-click **stop-windows.cmd** in the extracted app folder. This works from a separate window even when the original terminal is unresponsive. It verifies the local Basket Studio instance, requests shutdown, and confirms that port 4179 has stopped accepting connections. The stop window waits for a key so you can read the result; that waiting window is not a running server.
- **In the running server window:** type **q** and press **Enter**, or press **Ctrl+C**. On macOS/Linux, a separate terminal can run **sh stop-local.sh**.

Normal shutdown blocks new work and stops any remaining unsent orders in a batch. It lets the current broker request settle, saves the order journal, clears in-memory sign-in data, closes open local connections, and exits. An active request can take up to 35 seconds to finish. If the deadline is reached, the process exits with an error and retains the last durable journal; verify any uncertain trade in Robinhood Activity after restarting. Shutdown does not cancel or reverse orders already submitted to Robinhood.

The previous signal handler only disconnected the broker and called `server.close()`. It did not wait for the journal or close active sockets, so a pending request could keep the process alive after Ctrl+C. The old launcher also paused even after a successful exit. The new launcher closes on a clean stop and leaves an error message visible on failure. These defects explain how the reported symptoms can occur; the exact state of the user's earlier process was not available for inspection.

### Upgrade while the older server is stuck

1. Extract the new **Basket-Studio-Windows.zip** into a **new folder**.
2. Run the new folder's **stop-windows.cmd** before launching the update. For the known older **2026.11.11.1** release, which has no shutdown endpoint, the utility checks the authenticated app status, the port-owning process, the Node executable, the server command, and the app files before force-stopping that single verified process. It checks process identity and port ownership again immediately before stopping it. It never stops all Node processes or asks for administrator access.
3. Wait for **port 4179 is closed**. If the old process cannot be identified safely, the utility refuses to terminate it and displays an error. Relative server commands launched through an unrelated system Node installation cannot always be identified safely.
4. Preserve the old `local/data/order-journal.json` and copy it into the new folder's `local/data/` before starting. Create that directory if necessary. This keeps the recorded local baskets and history. The legacy force-stop preserves existing files but cannot guarantee completion of an in-progress save. Check Robinhood Activity for any order that was being submitted.
5. Double-click the new **start-windows.cmd** and reload the browser. The sidebar should show **Local app · 2026.11.24.1**. Reconnect Robinhood as needed.

Do not copy old `local/web` or `runtime` folders over a new download. Hosted and local data do not automatically sync. These Windows launchers and process-validation logic were reviewed and fixture-tested; native Windows execution was not available in the development environment.

## Robinhood account requirement

Robinhood offers an official Trading MCP at <https://agent.robinhood.com/mcp/trading>. Its [onboarding guide](https://robinhood.com/us/en/support/articles/onboarding-an-external-agent/) says external agents can read account information, but may place trades only in an eligible **Robinhood Agentic/MCP account**. An ordinary primary investing account is not automatically a trading account for this connection. The documented authentication flow prompts users to open the dedicated account, subject to Robinhood's eligibility requirements. The absence of an existing Agentic account does not, by itself, diagnose a generic connection error.

Both editions discover Robinhood's OAuth endpoints and register only if Robinhood advertises dynamic registration. They request the scopes supplied by the protected resource's Bearer challenge, or its published resource metadata when no challenge scope is supplied. Robinhood currently advertises `internal`; both registration and authorization include it. The hosted edition uses its configured HTTPS callback and the local edition uses loopback. Neither invents login endpoints, uses unofficial session cookies, or scrapes Robinhood. If Robinhood rejects authorization or account access, the connection remains unavailable; use the error details and Robinhood support to resolve eligibility.

## Funding and trading a basket

### Buy

Saved allocations can be edited before they are complete, but purchase reviews require target weights totaling 100%. Enter a dollar budget or use a percentage shortcut based on available funds after your reserve. Tracked baskets offer two modes:

- **Buy by target percentages** splits the new purchase using the saved mix, regardless of the basket's current holdings.
- **Bring holdings toward target** directs new money toward deficits against the target values after adding the budget. It does not sell overweight holdings. Current prices are required for every held security, including zero-target holdings, so the current basket value can be verified. The unfilled dollars of buy orders this basket already has open are counted as if they were already held, so repeating a review while earlier orders are still queued does not fund the same gap twice. Any buy review that repeats a symbol with an open buy order shows a warning; new orders add to open ones and never replace them.

For example, a basket holding **$600 / $400** at a **50% / 50%** target directs a new **$200** entirely to the second holding when bringing holdings toward target. Buying that same $200 by target percentages would put $100 into each. These are arithmetic illustrations, not investment recommendations.

Both modes allocate whole cents using deterministic largest remainders. Current weight and difference from target are based on current basket holdings; the difference is shown in percentage points.

For example, a **$1,000** budget with **40% / 35% / 25%** produces **$400 / $350 / $250** of individual buy orders. This is an arithmetic illustration, not an investment recommendation.

Allocations below the normal $1 fractional-order minimum remain unspent; they are not redistributed to other stocks. The broker verifies that each symbol supports the order in the selected account. Prices and final share quantities can change before execution.

Cash-only buying power is the default. A reserve leaves that amount out of the planned purchase, and the app rechecks available funds and the reserve before submission and before each order. If you opt into available margin buying power, the reserve means buying power left unallocated; it does not establish a separate cash balance. Neither setting locks cash at the broker, and other account activity can change what remains available.

### Sell

In **My baskets**, choose the percentage of that basket's **available assigned shares** to sell. The app considers Robinhood's current sellable quantity, other baskets' assignments, and pending tracked sales. A 25% sale uses 25% of the basket's available shares in each held symbol, including a holding removed from the target mix. Target buy weights do not control the sale. Other baskets retain their assigned shares.

Choose **Cash target** to enter an amount and set the share of gross sale proceeds to raise from each holding. For a $1,000 target, a 60% / 40% split aims for $600 from the first holding and $400 from the second. Sale weights total 100% and apply to this sale. The preview shows estimated shares and proceeds by holding. If a holding cannot cover its share, the preview shows the shortfall and keeps the other allocations as entered. The order review refreshes the available shares and prices before you confirm.

**Local templates** retain the older symbol-based sale behavior: they refer to available holdings in the selected brokerage account rather than their own assigned shares. A template sale is blocked if any included symbol has shares assigned to a tracked basket; use My baskets or explicitly release the assignment first.

Order quantities are rounded down to six decimal places even though ownership records retain up to eight. The app does not create short positions. Tiny quantities below the supported minimum are skipped with a warning; use Robinhood directly for special sell-all dust handling. Basket ownership does not choose broker tax lots.

### Review and submit

The app checks account access, current buying power or sellable shares, fractional tradability and a broker review for every child order. It shows the broker's quote disclosures and any pre-trade alerts. You must explicitly confirm the concrete review. Reviews expire after three minutes: an expired review cannot be started. Once the first order of a confirmed batch has been sent, the remaining orders of that same batch are still sent even if the three minutes pass while Robinhood is responding, so a slow connection does not leave a basket half-submitted. Funds, reserve, and sellable shares are still rechecked before each order. Changing saved allocation or ownership records invalidates a tracked review; background value observations do not. The server uses the stored reviewed order details rather than accepting edited order fields from the browser.

Buys use dollar-based **market** orders. Sells use share-based **market** orders. Both request **regular hours**, good for day. This release does not support limit orders, options, short selling, scheduled trading, or automatic rebalance transactions. Market prices are not guaranteed. Selling may realize a taxable gain or loss.

Your single confirmation submits separate orders sequentially. It is not an exchange-level atomic basket: orders may be queued, partially filled, rejected, or filled independently. An accepted order is not a completed fill. Broker-side approval settings can also require action inside Robinhood.

If any child order fails or becomes uncertain, subsequent orders are not sent. Already accepted orders remain subject to their broker status; they are not automatically cancelled. The app does not spend anticipated proceeds from sales on follow-up buys.

## Activity and uncertain outcomes

Refresh a batch to ask Robinhood for the state of each recorded order. Explicitly select the same account before refreshing; the server checks its exact identity. The hosted connection survives page reloads. After restarting the local app, reconnect first.

If the network or app stops during submission, the result may be unknown. **Do not submit the basket again.** Check Robinhood Activity for the actual orders. The app blocks new reviews until you confirm that you checked the uncertain batch. That acknowledgment does not resend, cancel, or mark an order as filled. A separate basket accounting difference continues to block trading until holdings reconciliation is confirmed.

The page stops waiting for a request that gets no answer: after five minutes for a submission, three minutes for a review, and two minutes otherwise. Nothing is retried. After an unanswered submission the app checks Order activity for the recorded batch, as above.

The server records each order reference before dispatch. Duplicate submissions of the same reviewed basket return the existing result. There are no automatic trade retries. Separate new reviews represent new potential orders, so verify the previous batch first.

The local app also refuses to prepare a new review until the page has shown the newest recorded batch. If a batch was recorded but its confirmation never reached the page—for example after a reload or a dropped connection during submission—the app opens **Order activity** with a notice instead of preparing another batch. This is a prompt to check, not proof of what executed; Robinhood Activity remains the authority. The first start after updating from an earlier version shows this notice once if any batch has been recorded.

## Data and privacy

- Hosted **My baskets** records are saved per signed-in Site user, including basket identity, account binding, target mix, assigned quantities, tracked basis, cumulative fills, flows, observations, and a bounded audit. Optimistic revisions reject stale edits from another tab instead of silently overwriting them.
- **Local templates**, demo settings, simulated history, and synthetic tracked-demo records use browser local storage. The hosted and local origins do not share that storage. Importing browser templates into My baskets is an explicit action; it does not automatically migrate live ownership.
- Allocation import/export contains names and target mixes. It does not export or reconstruct assigned holdings, fill records, tax lots, live observations, or OAuth credentials. Treat an allocation export as a template backup, not a full account-tracking backup.
- Hosted OAuth credentials, pending sign-in state, reviewed orders, order history, tracked baskets, recorded account values, and manually entered external cash flows are encrypted with AES-256-GCM in the Site's server-side D1 database. Records are bound to the signed-in Site user. The encryption key is a server runtime secret, separate from source and database. Tokens and live performance data are not written to browser local storage.
- In the local edition, access/refresh tokens and registered client credentials remain in process memory. Closing the local server clears them.
- The local edition stores `version`, `batches`, `performanceHistory`, `basketBook`, and `analyticsState` in `local/data/order-journal.json`. These include exact account bindings, symbols, amounts, order/reference identifiers and outcomes, assigned holdings, tracked basis and results, cumulative fills, audit entries, observed account/basket values, and manually recorded external cash flows. The file contains no access tokens or passwords and is not encrypted by the local app. Preserve it when updating and protect the folder as you would other personal financial records. Unsubmitted reviews are not restored after a local restart; reconnect and prepare a fresh review.
- The hosted app remains private. Demo values are explicitly illustrative and are never substituted for an unavailable live balance.
- Hosted mutations require the signed-in user's CSRF token and the exact Site origin. A per-user database lease serializes connection changes and basket actions, and each order reference is checkpointed before dispatch.
- Disconnect removes the app's stored OAuth credentials and invalidates pending reviews; it retains order history, saved basket ownership, observations, and cash-flow records. It does not cancel broker orders. Use Robinhood's controls if you also want to revoke provider authorization.
- The local server verifies exact loopback Host, same-origin JSON requests and its HttpOnly session cookie; it refuses cross-origin mutation requests.

## Verification

Tests cover exact cent allocation, minimum-sized orders, eight-decimal ownership attribution, six-decimal order rounding, overlapping baskets and Unassigned holdings, pending sale reservations, no overselling, cumulative fill idempotency, tracked basis and realized results, reconciliation resets, optimistic revisions, persistence rollback and restart, underweight funding, cash reserves, external cash-flow coverage, estimated returns, benchmark normalization, and unavailable-data handling. Broker tests also cover account selection, immutable reviews, explicit confirmation, expiration, fresh funds and holdings, duplicate clicks, rejected and ambiguous orders, OAuth PKCE/state, resource scope selection, trusted endpoint restrictions, and no write replay.

For local release **2026.11.11.2**, **280 Node tests and 7 package tests passed**, along with TypeScript checking and both interface builds. The shutdown tests include real server processes, held incomplete HTTP requests, port closure, journal preservation, in-flight order outcomes using fixtures, and refusal of unverified stop targets. Browser QA used the extracted local package through the managed preview bridge: both shutdown controls, cancellation, confirmation, and the completion screen worked; a separate packaged-process check confirmed that the standalone stop helper closes the loopback port and the process exits successfully. Windows-specific process inspection was reviewed and fixture-tested, but native Windows execution was not available.

For connection release **2026.11.11.3**, **293 Node tests and 7 package tests passed**, with no failures or skipped Node cases. TypeScript checking and the local interface build passed; the release workflow also builds the hosted interface before publication. Regression fixtures exercise streaming compatibility, bounded protocol replies, revoked refresh credentials, temporary post-authorization setup failures, callback notices, and unsent versus uncertain orders. Two independent reviews found no blocking issue in the final connection changes. Browser QA of the built local interface with an isolated disconnected-status fixture confirmed that a cancellation message survives the initial status read and a manual refresh, callback query parameters are removed, and dismissing the notice works. [The captured view](docs/qa/connection-message.jpg) shows that fixture, not a live Robinhood callback. No live Robinhood authorization, account, or order request was made in this follow-up audit; native Windows execution remains unverified.

Run from the full source checkout:

```sh
node --experimental-strip-types --test tests/*.test.mjs tests/basket-engine.test.ts
```

Broker execution tests use mocks. Their success does not establish that your account is eligible or that a real order can be executed. Public connection checks established only discovery, registration, and the page before sign-in. No completed owner callback, consent, token exchange, or live account read has been verified. Custom hosted-platform support remains unresolved; localhost support is documented but completed owner authorization remains unverified there too. No account was opened, funded, or traded during development.

## Source and build

The local app source is included under `source/` in the download; the runnable server and built interface are already included at the ZIP root. The Windows x64 portable package also includes Node.js, so it needs no separate runtime installation. The smaller cross-platform package needs an installed Node.js runtime. Developers can use the included source package to rebuild with its pinned dependency lockfile and included PostCSS configuration. The hosted backend and its database migrations live in the Site's source repository.

`scripts/package-local.py` always rebuilds the local interface, checks its referenced assets and compiled stylesheet, and verifies ZIP integrity before replacing the previous download. `PACKAGE-INFO.json` identifies the application version and records source/asset checksums. Runtime data, credentials, and dependency caches are excluded. To prepare the portable Windows edition from a development checkout, run `python scripts/fetch-windows-runtime.py`, then `python scripts/package-local.py --windows-runtime .runtime-cache/node-v24.22.2-win-x64 --windows-output /absolute/path/outside/public/Basket-Studio-Windows.zip`. The runtime download is pinned to the official release checksum. The larger portable archive is kept outside the hosted static assets.

The hosted app uses React/Vinext; the local bundle uses the same React page via Vite, with a dependency-free Node HTTP server and MCP adapter. Shared modules provide allocation arithmetic, tracked basket accounting, and performance calculations. The TypeScript allocation engine runs using Node's type-stripping flag. The source package includes the tracked basket and analytics components, styles, demo fixtures, and tests.

The hosted backend declares the `DB` binding and versioned SQL migrations. Configure `BASKET_SITE_ORIGIN` as the exact HTTPS Site origin and `BASKET_VAULT_KEY` as 32 random bytes encoded in base64, using server runtime secrets. Do not change the key for an existing database without a deliberate migration; existing encrypted connection and order records would become unreadable. Keep the Site's authentication and private audience in place.

## Official references

Checked November 10, 2026:

- [Onboarding an external agent](https://robinhood.com/us/en/support/articles/onboarding-an-external-agent/) — official endpoint, supported platforms and localhost, the support direction for other platforms, and dedicated-account onboarding.
- [Trading with your agent](https://robinhood.com/us/en/support/articles/trading-with-your-agent/) — supported order types and broker approval settings.
- [Fractional shares](https://robinhood.com/us/en/support/articles/fractional-shares/) — normal $1 minimum and fractional-share behavior.

Basket Studio is an independent personal tool and is not affiliated with or endorsed by Robinhood. You select all investments and allocations.
