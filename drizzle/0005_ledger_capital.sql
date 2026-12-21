-- Each book records the capital it is funded with. Existing books start at their agent's policy capital.
ALTER TABLE "ledgers" ADD COLUMN "capital_usd" numeric(38, 18);
--> statement-breakpoint
UPDATE "ledgers" SET "capital_usd" = ("agents"."policy"->>'capitalUsd')::numeric FROM "agents" WHERE "agents"."id" = "ledgers"."agent_id";
--> statement-breakpoint
ALTER TABLE "ledgers" ALTER COLUMN "capital_usd" SET NOT NULL;
