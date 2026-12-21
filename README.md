# Agentic Trading Desk

Live cross-market data (US, global, crypto, gold and silver) and an AI trading agent that rebalances a user's Coinbase account inside limits they set. Built on IBM Carbon, dark theme only.

Three pages: `/` (markets, safeguards, plans), `/sign-in`, `/desk`. See [SECURITY.md](SECURITY.md) for the threat-by-threat design.

## Run it

```bash
pnpm install
```

```bash
pnpm dev
```

No configuration is needed in development: it uses an embedded Postgres (`.data/`), paper trading, and rules-only signals.

```bash
pnpm check
```

runs the type check and the test suite.

`TEST_DATABASE_URL=postgres://… pnpm test:pg` runs `tests/postgres` (the agent lease and claim, the desk rebuild, Stripe sync and Coinbase token-refresh locks across server instances, and the audit log's refusal to be changed) against a real Postgres server: it creates a throwaway database (the role must be allowed to create databases), migrates it, and drops it at the end.

## How a trade happens

1. **Market data** — Coinbase (crypto, PAX Gold; real time) and Yahoo Finance (indices, metals futures; may be delayed). If Yahoo fails, gold and silver fall back to Coinbase Derivatives futures. `lib/markets`
2. **Desk** — a rules-based trend and momentum score per asset. When the Vercel AI Gateway is available (on Vercel through the deployment's own credentials, elsewhere with `AI_GATEWAY_API_KEY`), a model may tilt each score by a bounded amount and writes the narrative. `lib/trading/desk.ts`
3. **Allocator** — long-only target weights; cash by default. `lib/trading/allocator.ts`
4. **Risk engine** — approves, shrinks or rejects each order. `lib/trading/risk.ts`
5. **Broker** — paper (simulated fills on real quotes) or Coinbase (limit immediate-or-cancel). `lib/trading/engine.ts`

The agent keeps its own book, so it never puts more than the capital you set to work and never sells an asset it did not buy. Gains above the capital stay as cash.

## Deploy

Set the variables in `.env.example`, run `pnpm db:migrate` against the database as the role that owns it, and give the app a role that does not (see [SECURITY.md](SECURITY.md#running-the-database)). Deploy. `vercel.json` schedules the agent once a day (13:05 UTC), which every Vercel plan allows. The Desk plan's four-hour cadence needs a paid Vercel plan and a tighter schedule.

Before taking real customers:

- **Coinbase approval.** Coinbase currently limits OAuth client creation to approved partners. Live trading for other people's accounts cannot start until Coinbase approves the app.
- **Check the live path on a real account.** With a small balance: place an order through the desk, then confirm that an order left unsettled is found again by Coinbase's order list (which orders it returns by default, and which portfolios an OAuth token sees), that unlinking actually ends the app's access (Coinbase answers a revoke request the same way whether or not it worked, so check its connected-apps settings), and that relinking the same Coinbase account keeps the new link working after the app asks Coinbase to revoke the old one.
- **Licensed market data.** The Yahoo endpoint is unofficial and has no terms for commercial use. Replace it with a licensed feed.
- **Legal review.** Running trades in customers' accounts for a fee raises adviser, commodity and state licensing questions. Take them to a lawyer before launch.
