# Security

Report a vulnerability privately through GitHub's "Report a vulnerability" on this repository. Please do not open a public issue.

## Design

The site is three pages (`/`, `/sign-in`, `/desk`) and five API routes. Less surface, fewer places to be wrong.

| Risk | Control | Where |
| --- | --- | --- |
| The app moves a user's money out | The Coinbase link requests trade and read scopes only. A grant with any other scope, or one that does not say which scopes it grants, is refused, and Coinbase is asked to revoke it. Unlinking or relinking asks Coinbase to revoke the old grant. Coinbase answers the same way whether or not that worked, so the audit log records the request and tells the owner to check the app's access in their Coinbase settings. | `lib/coinbase/oauth.ts`, `app/api/coinbase/callback/route.ts`, `lib/coinbase/connection.ts` |
| A bad or manipulated model output places a harmful order | The model never produces an order. It can tilt a signal by at most 0.35; a deterministic risk engine sizes, clamps or rejects every order. If the volatility index or every equity index is missing, the regime is held at risk-off and the model may not change it. | `lib/trading/signals.ts`, `lib/trading/risk.ts`, `lib/trading/desk.ts` |
| Runaway trading | Per-order, per-position, exposure, daily-turnover and trade-count limits; price collars; cooldowns; no buy when an asset's 24-hour move is unknown; daily-loss and drawdown circuit breakers (a day is measured from the last recorded equity, and a book its owner resumes after a halt starts over); user pause; operator kill switch (`TRADING_HALTED`). Capital is a ceiling on the money at work: targets and position limits are sized from the lower of the book's equity and the capital setting, so gains above the setting stay as cash and a plan's live limit caps what the agent manages. Lowering capital takes what the book's cash allows and is never refused; raising it adds only what brings the book up to the new capital. No buy is made while a holding has no price. | `lib/trading/risk.ts`, `lib/trading/limits.ts`, `lib/trading/allocator.ts`, `lib/trading/engine.ts`, `lib/trading/controls.ts` |
| Trading the wrong thing | Spot products from a four-item allow-list. The authenticated client can make six fixed Coinbase requests and nothing else. | `lib/coinbase/api.ts` |
| Double orders | Each order is stored under a unique client order id before it is sent; the database rejects a duplicate. One run, approval, capital change or link change at a time per agent. A live order whose outcome is unknown stops the run, and nothing more is sent until it is settled: the next live run or approval asks Coinbase for it by exchange id or client order id, and one Coinbase has no record of after ten minutes is marked as never placed. Coinbase's order id is stored as soon as it is known, even when the fill then cannot be booked, so an order whose Coinbase id is known is never closed as never placed; one whose create request got no answer is looked up by its client order id. A proposal expires within one cadence, never later than twelve hours after the report it came from, and a newer run's proposals replace it. | `lib/trading/engine.ts`, `lib/trading/lease.ts`, `lib/coinbase/api.ts`, `lib/db/schema.ts` |
| Stolen database | Coinbase tokens are sealed with AES-256-GCM under a key held outside the database and bound to their owner; a token that no longer opens (for example after a key change) marks the link as needing renewal. Passwords are hashed by Better Auth. | `lib/security/crypto.ts`, `lib/coinbase/connection.ts` |
| Account takeover | Sign-in limited to five attempts a minute per client address; 12-character minimum passwords; TOTP two-factor (required to turn on live trading and for every live buy); HttpOnly Secure SameSite session cookies; a recent sign-in required to go live or link Coinbase. The sign-in and two-factor forms post, so a form sent before the page's scripts load cannot put a password in the address. Once two-factor is on, the app cannot turn it off, show its secret again or reissue its backup codes: those three Better Auth endpoints are switched off, so a stolen session and password are not enough to remove it. An owner who loses both the authenticator and the saved backup codes needs the operator to reset two-factor in the database. Password change is switched off too, because it would give whoever holds a session and the password a brand-new session; a password cannot be changed from the app yet. The client address comes only from the header Vercel's edge sets; off Vercel no header is trusted, so all clients share one allowance. | `lib/auth/server.ts`, `lib/security/request.ts`, `app/desk/actions.ts` |
| Learning which emails have accounts | The sign-in and create-account forms give the same answer whatever the email. See the known gap below for the sign-up endpoint itself. | `lib/auth/sign-in-messages.ts` |
| One user reaching another's data | Every query filters on the signed-in user's id; every action re-checks the session itself. | `app/desk/actions.ts`, `lib/auth/session.ts` |
| Trading live without informed consent | Live modes need the current risk disclosure acknowledged. When its text changes, the agent stops buying until the owner acknowledges the new version. Like a lapsed or downgraded plan, that stops buying, never selling, so the agent never strands a position; only a broken Coinbase link, a pause, a halt, the kill switch or an earlier live order that is still unsettled stops it selling, and the desk says which. | `lib/trading/disclosure.ts`, `lib/trading/risk.ts`, `lib/trading/engine.ts` |
| OAuth CSRF / code interception | Random single-use state stored hashed and bound to the user, PKCE S256, fixed redirect URI from `APP_URL`. Starting a new link discards the user's earlier unfinished one. | `app/desk/actions.ts`, `app/api/coinbase/callback/route.ts` |
| Cross-site scripting | Strict CSP with a per-request nonce, no inline styles or scripts (including the 404 and error pages), no third-party origins (fonts are self-hosted), React escaping, fixed message codes instead of echoed input or provider error text. | `proxy.ts`, `next.config.mjs` |
| Clickjacking, sniffing, downgrade | `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `nosniff`, HSTS, same-origin opener and resource policies. | `next.config.mjs` |
| Forged or replayed billing events | Stripe signature verified over the raw body. An event counts as handled only once its effect is stored, so a replay is a no-op and a delivery that was cut short is redone on Stripe's retry. Entitlements come only from webhooks. | `lib/billing/stripe.ts` |
| Forged scheduler calls | `/api/cron/tick` requires `CRON_SECRET`, compared in constant time. | `app/api/cron/tick/route.ts` |
| Server-side request forgery, oversized answers | Outbound market-data hosts are a fixed allow-list; no URL is built from request input; a response is cut off once it passes 3 MB. | `lib/markets/http.ts` |
| Tampering with history | `audit_events` rejects UPDATE, DELETE and TRUNCATE through database triggers. That protects the log from the application. It does not protect it from whoever holds the table owner's password, who can disable the triggers, so run the app as a role that does not own the table (below). | `drizzle/0001_audit_append_only.sql` |
| Compromised dependency | pnpm refuses versions newer than seven days and runs no install scripts. | `pnpm-workspace.yaml` |

## Running the database

Use two roles. Run `pnpm db:migrate` as the role that owns the tables, and give the app a second role that owns nothing. In PostgreSQL, after migrating:

```sql
CREATE ROLE sc_app LOGIN PASSWORD '...';
GRANT USAGE ON SCHEMA public TO sc_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO sc_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO sc_app;
REVOKE UPDATE, DELETE, TRUNCATE ON audit_events FROM sc_app;
```

Then set the app's `DATABASE_URL` to `sc_app`. Repeat the grants after a migration that adds a table.

## Known gaps

- Email verification and password reset are not wired up (no mail provider is configured). Until they are, the sign-up endpoint answers differently for an email that already has an account. It is limited to five requests an hour per client address.
- Unsettled live orders are settled at the start of the next live run or approval, not in the background. That settling assumes how Coinbase's order list behaves for orders placed through OAuth (which orders it returns by default, and which portfolios a token sees); check both against a real account before going live.
- A live fill that cannot be booked (for example when Coinbase charges a higher fee than the rate read before the order) stays unsettled with its reason shown on the desk, and the agent sends no new live orders until an operator corrects the book.
- The per-agent lock lasts five minutes and is not checked against its holder when released. That is safe on Vercel, which stops a function within that time; self-hosting without such a limit would need a lock token.
- Two checkout pages opened at the same time can both be paid, which gives one account two subscriptions: a second checkout is turned away only once the first subscription is on record. Billing does nothing until the Stripe keys are set, and the desk offers the paid plans only once a Coinbase client is configured. Before billing goes live, expire the earlier open checkout when a new one starts, and cancel a duplicate subscription when its checkout completes.
- The Coinbase live path and the Stripe webhook are tested against fakes of those services (`tests/trading/live-broker.test.ts`, `tests/coinbase/link.test.ts`, `tests/billing/webhook.test.ts`), never against the real ones. The locks that keep two server instances apart (the agent lease and claim, the desk rebuild lock, the Stripe sync lock and the Coinbase token-refresh lock) and the audit trigger are tested against a real Postgres server by `pnpm test:pg`, which needs one and so is not part of `pnpm check`. The agent status change's row lock is not covered there.
- No independent penetration test has been done.
