# SecureStream developer commands. Run `make help` for the list.
SHELL := /bin/bash
PY_SERVICES := auth api-gateway
COMPOSE := docker compose
# The local production stack (F13, docker-compose.prod.yml). Its own project, so its volumes are apart from dev.
COMPOSE_PROD := docker compose -f docker-compose.prod.yml
# Python 3.12 interpreter for the virtualenvs (override: make setup PYTHON=python3.12).
PYTHON ?= python3

# Integration tests reach the compose Postgres on the host port.
AUTH_DB_PORT ?= 5432
AUTH_TEST_DB := postgresql+asyncpg://postgres:postgres@localhost:$(AUTH_DB_PORT)/securestream_auth_test
MEDIA_DB_PORT ?= 5433
MEDIA_TEST_DB := postgresql://postgres:postgres@localhost:$(MEDIA_DB_PORT)/mediastream_test

.DEFAULT_GOAL := help
.PHONY: help setup up down reset logs ps test test-unit test-integration e2e lint fmt hooks obs-up obs-check trace scan test-tenancy \
	prod-secrets prod-config-check prod-up prod-down prod-reset prod-ps prod-logs prod-obs-up backup prod-backup restore prod-restore billing-reconcile prod-edge-up openapi demo-seed prod-seed loadtest

help: ## Show this help
	@grep -hE '^[a-zA-Z_-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

setup: ## Create per-service virtualenvs and install Node dependencies
	@for s in $(PY_SERVICES); do \
		echo "==> $$s"; $(PYTHON) -m venv $$s/.venv && $$s/.venv/bin/pip install -q -r $$s/requirements-dev.txt; \
	done
	cd media-service && npm ci --ignore-scripts && npm run generate
	cd video-processor && npm ci --ignore-scripts
	cd frontend && npm ci --ignore-scripts

up: ## Build and start the stack, wait until every service is healthy
	$(COMPOSE) up -d --build --wait --wait-timeout 300
	@$(COMPOSE) ps --format 'table {{.Service}}\t{{.Status}}'

down: ## Stop the stack (keeps data volumes)
	$(COMPOSE) --profile observability down

reset: ## Stop the stack and delete its data volumes
	$(COMPOSE) --profile observability down -v

obs-up: ## Start the stack plus Prometheus (127.0.0.1:9090) and Grafana (127.0.0.1:3000)
	$(COMPOSE) --profile observability up -d --build --wait --wait-timeout 300
	@$(COMPOSE) --profile observability ps --format 'table {{.Service}}\t{{.Status}}'

obs-check: ## Check that Prometheus scrapes every service (needs make obs-up)
	scripts/obs-check.sh

trace: ## Every log line of one request, across services: make trace ID=<request id>
	scripts/trace-request.sh "$(ID)"

logs: ## Follow logs of all services
	$(COMPOSE) logs -f

ps: ## Show service status
	$(COMPOSE) ps

test: test-unit test-integration ## Run all tests (integration needs `make up`)

test-unit: ## Unit tests for every service (no containers needed)
	cd auth && DATABASE_URL=$(AUTH_TEST_DB) \
		.venv/bin/pytest -q -m "not integration"
	cd api-gateway && .venv/bin/pytest -q
	cd media-service && npm test
	cd video-processor && npm test
	cd frontend && npm test

test-integration: ## Integration tests against the compose databases
	$(COMPOSE) exec -T auth-postgres psql -U postgres -tc \
		"SELECT 1 FROM pg_database WHERE datname='securestream_auth_test'" | grep -q 1 || \
		$(COMPOSE) exec -T auth-postgres psql -U postgres -c "CREATE DATABASE securestream_auth_test"
	# The test fixtures apply the Alembic migrations themselves.
	cd auth && DATABASE_URL=$(AUTH_TEST_DB) \
		.venv/bin/pytest -q -m integration
	$(COMPOSE) exec -T media-postgres psql -U postgres -tc \
		"SELECT 1 FROM pg_database WHERE datname='mediastream_test'" | grep -q 1 || \
		$(COMPOSE) exec -T media-postgres psql -U postgres -c "CREATE DATABASE mediastream_test"
	# The vitest global setup applies the Prisma migrations itself.
	cd media-service && DATABASE_URL=$(MEDIA_TEST_DB) npm run test:integration

test-tenancy: ## The cross-tenant matrices only (needs the compose databases; `make test-integration` runs them too)
	cd auth && DATABASE_URL=$(AUTH_TEST_DB) .venv/bin/pytest -q -m integration tests/test_tenancy_integration.py
	cd media-service && DATABASE_URL=$(MEDIA_TEST_DB) npx vitest run --project integration tests/tenancy.int.test.ts

lint: ## Lint and type check every service
	@for s in $(PY_SERVICES); do \
		echo "==> $$s"; (cd $$s && .venv/bin/ruff check . && .venv/bin/ruff format --check . && .venv/bin/mypy app) || exit 1; \
	done
	cd media-service && npm run lint && npm run typecheck
	cd video-processor && npm run typecheck
	cd frontend && npm run lint && npm run typecheck

e2e: ## Browser tests of the whole product against the running stack (needs `make up`)
	cd frontend && npx playwright install chromium && npx playwright test

TRIVY := docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v $(CURDIR):/src:ro -w /src \
	-v trivycache:/root/.cache/trivy \
	aquasec/trivy:0.76.2@sha256:8f6bb947dbc528902e11f2f5be52f7b519f6a39d5d148f41166f2040499768fb
SCAN_IMAGES := securestream-auth securestream-api-gateway securestream-media-service securestream-video-processor securestream-frontend

scan: ## The security workflow's gates locally: lockfiles, Dockerfiles, then the built app images (needs `docker compose build`)
	$(TRIVY) fs --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 \
		--ignorefile .trivyignore.yaml --skip-dirs docs/reference .
	$(TRIVY) config --severity HIGH,CRITICAL --exit-code 1 --skip-dirs docs/reference --skip-dirs "**/node_modules" .
	@for image in $(SCAN_IMAGES); do \
		echo "==> $$image"; \
		$(TRIVY) image --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 \
			--ignorefile .trivyignore.yaml $$image || exit 1; \
	done

prod-secrets: ## Generate the local production stack's secrets into .secrets/prod/ (never overwrites)
	./scripts/prod-secrets.sh

prod-config-check: ## Check docker-compose.prod.yml: same image pins as dev, no dev-only settings
	./scripts/prod-config-check.sh

prod-up: prod-secrets ## Build and start the local production stack (not alongside `make up`: same host ports)
	@if [ -n "$$($(COMPOSE) ps -q 2>/dev/null)" ]; then \
		echo "The dev stack is running; stop it first (make down)."; exit 1; fi
	$(COMPOSE_PROD) up -d --build --wait --wait-timeout 300
	@$(COMPOSE_PROD) ps --format 'table {{.Service}}\t{{.Status}}'

prod-edge-up: prod-secrets ## The production stack behind Caddy with HTTPS (needs APP_HOST API_HOST FILES_HOST ACME_EMAIL FRONTEND_URL API_URL STORAGE_URL, see docs/DEPLOY_NOTES.md)
	@for v in APP_HOST API_HOST FILES_HOST ACME_EMAIL FRONTEND_URL API_URL STORAGE_URL; do \
		if [ -z "$${!v}" ]; then echo "set $$v (docs/DEPLOY_NOTES.md)"; exit 1; fi; done
	@case "$$BIND_HOST" in ""|127.0.0.1) ;; *) echo "BIND_HOST must stay 127.0.0.1 behind Caddy"; exit 1;; esac
	$(COMPOSE_PROD) --profile edge up -d --build --wait --wait-timeout 300

prod-obs-up: prod-up ## The production stack plus Prometheus and Grafana (admin password in .secrets/prod/)
	$(COMPOSE_PROD) --profile observability up -d --wait --wait-timeout 300

prod-down: ## Stop the local production stack (keeps its data volumes)
	$(COMPOSE_PROD) --profile observability --profile demo --profile edge down

prod-reset: ## Stop the production stack and delete its data volumes (the secrets are kept)
	$(COMPOSE_PROD) --profile observability --profile demo --profile edge down --volumes
	@echo "Volumes deleted. The secrets in .secrets/prod/ are kept; delete that folder yourself for new ones."

backup: ## Back up both dev databases into backups/<timestamp>/ (keeps the newest 7)
	./scripts/backup-db.sh

prod-backup: ## Back up both production-stack databases
	COMPOSE="$(COMPOSE_PROD)" ./scripts/backup-db.sh

restore: ## Restore one dump: make restore FILE=backups/<ts>/media.dump TARGET=<scratch db>, or CONFIRM=yes for the live one
	./scripts/restore-db.sh $(FILE) $(if $(TARGET),--target $(TARGET),$(if $(filter yes,$(CONFIRM)),--yes,))

demo-seed: ## Upload sample videos for the two demo companies through the API (needs `make up` and ffmpeg)
	python3 scripts/seed-demo.py

prod-seed: ## Create the two demo companies in the production stack and fill them with sample videos (needs `make prod-up`)
	$(COMPOSE_PROD) --profile demo run --rm auth-demo-bootstrap
	python3 scripts/seed-demo.py

loadtest: ## Latency and throughput of the key endpoints through the gateway (needs `make prod-up prod-seed`; options: ARGS="--duration 30")
	scripts/loadtest.sh $(ARGS)

openapi: ## Regenerate the three OpenAPI documents (a test in each service fails when one is stale)
	# Placeholder settings so the app can be imported; nothing of them reaches the document.
	cd auth && DATABASE_URL=postgresql+asyncpg://u:p@localhost/x JWT_PRIVATE_KEY_PATH=/nonexistent \
		OIDC_REDIRECT_BASE_URL=http://localhost:8000 SECRETS_ACTIVE_KEK=k BILLING_PROVIDER=fake \
		SECRETS_KEKS='{"k":"0123456789abcdef0123456789abcdef"}' \
		PADDLE_WEBHOOK_SECRET=0123456789abcdef0123456789abcdef0123 \
		.venv/bin/python -m app.openapi_export openapi.json
	cd api-gateway && .venv/bin/python -m app.openapi_export openapi.json
	cd media-service && npm run openapi

prod-restore: ## Like restore, for the production stack: make prod-restore FILE=backups/<ts>/auth.dump TARGET=<scratch db> (or CONFIRM=yes)
	COMPOSE="$(COMPOSE_PROD)" ./scripts/restore-db.sh $(FILE) $(if $(TARGET),--target $(TARGET),$(if $(filter yes,$(CONFIRM)),--yes,))

billing-reconcile: ## Compare billing with the provider (dry run; APPLY=1 repairs). Needs `make up`
	$(COMPOSE) exec -T auth python -m app.jobs.reconcile_billing $(if $(APPLY),--apply,)

prod-ps: ## Show the production stack's services
	$(COMPOSE_PROD) ps --format 'table {{.Service}}\t{{.Status}}'

prod-logs: ## Follow the production stack's logs
	$(COMPOSE_PROD) logs -f

fmt: ## Auto-format Python code
	@for s in $(PY_SERVICES); do (cd $$s && .venv/bin/ruff check --fix . && .venv/bin/ruff format .); done

hooks: ## Install the pre-commit hooks (gitleaks, ruff, whitespace)
	pip install --user pre-commit && pre-commit install
