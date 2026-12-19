.PHONY: gate-quick check lint typecheck test-unit test-integration gate up up-selfhosted down logs db-init db-migrate db-deploy db-generate

check:
	node scripts/check_consistency.mjs

lint:
	pnpm run lint

typecheck:
	pnpm run typecheck

test-unit:
	pnpm run test:unit

test-integration:
	pnpm run test:integration

gate-quick: check lint typecheck test-unit

gate: gate-quick test-integration

db-init:
	pnpm run db:init

db-migrate:
	pnpm run db:migrate

db-deploy:
	pnpm run db:deploy

db-generate:
	pnpm run db:generate

up:
	docker compose up -d postgres

up-selfhosted:
	docker compose --profile selfhosted up -d

down:
	docker compose down

logs:
	docker compose logs -f
