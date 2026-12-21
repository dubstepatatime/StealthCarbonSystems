-- Each book records the capital it is funded with. Existing books start at their agent's policy capital.
-- That is right for every book this can meet. A book is funded with more than the policy capital only if a
-- cut stopped at its cash, and the code that did that was never released: it existed only on the unreleased
-- branch that adds this column. No deployment holds a live book yet either (the live path waits for
-- Coinbase's approval), so no book is under-recorded by starting at the policy capital.
ALTER TABLE "ledgers" ADD COLUMN "capital_usd" numeric(38, 18);
--> statement-breakpoint
UPDATE "ledgers" SET "capital_usd" = ("agents"."policy"->>'capitalUsd')::numeric FROM "agents" WHERE "agents"."id" = "ledgers"."agent_id";
--> statement-breakpoint
ALTER TABLE "ledgers" ALTER COLUMN "capital_usd" SET NOT NULL;
