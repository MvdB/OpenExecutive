# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# Open Executive — Claude Code Context

## Project Overview

Open Executive is a multi-agent AI system acting as a virtual corporate executive. Python backend (FastAPI) + Next.js frontend. The "Executive" is a single coherent persona backed by specialist sub-agents. The internal agent architecture is NEVER exposed to the user.

## Repository Layout

```
packages/core/openexecutive/   Python: all agent logic, API, CLI, knowledge, evals
packages/ui/                   Next.js web UI (App Router)
evals/run_evals.py             Standalone eval runner (judges in evals/judges/)
fixtures/companies/            Demo company fixtures (profiles, docs, rosters)
docker/                        Dockerfiles + docker-compose.yml
scripts/                       Operator scripts (Fly secrets, Google OAuth mint)
docs/                          architecture.md, deployment.md, auth.md, ...
fly.{api,ui}[.qa].toml         Fly.io app configs (dev + qa environments)
```

Note: built-in knowledge and eval scenarios live **inside the Python package**, not at the repo root:
- Knowledge corpus: `packages/core/openexecutive/knowledge/builtin/<domain>/*.md`
- Eval scenarios: `packages/core/openexecutive/evals/_scenarios/*.yaml`

## Key Commands

```bash
make install      # uv sync + npm install
make dev          # FastAPI (8000) + Next.js (3000)
make stop         # kill both ports
make test         # pytest tests/ -v
make lint         # ruff check + mypy
make docker       # docker compose up --build
make discord      # run the Discord bot standalone against the local DB
make seed-knowledge
```

### Python

```bash
cd packages/core && uv sync && source .venv/bin/activate

# Unit tests (no API calls) — this is what CI runs
env -u BACKEND_SHARED_SECRET uv run pytest tests/unit/ -v --tb=short

# A single test file / single test
uv run pytest tests/unit/test_cache_manager_persona.py -v
uv run pytest tests/unit/test_authority_gate.py::test_auto_execute_returns_execute -v

# Integration tests (needs ANTHROPIC_API_KEY + live-ish deps)
uv run pytest tests/integration/ -v

uv run ruff check openexecutive/
uv run mypy openexecutive/ --ignore-missing-imports
```

> **Local gotcha:** if `BACKEND_SHARED_SECRET` is set in your shell (e.g. for the
> `openexec-api` skill), full-app `TestClient` tests return `401` instead of their
> expected status. Prefix with `env -u BACKEND_SHARED_SECRET` to match CI.

> **UI lint:** `packages/ui` has no working ESLint setup — `npm run lint` opens an
> interactive prompt. The real gate is `npx tsc --noEmit` + `npm run build`, which
> is what CI runs.

`make eval` targets `evals/scenarios/`, which no longer exists — scenarios moved into the
package. Run evals through the `/evals` API routes or point the runner at
`packages/core/openexecutive/evals/_scenarios/` (also overridable via `EVAL_SCENARIOS_PATH`).

## Architecture — How the Agent System Works

1. User message arrives at `Executive` (orchestrator in `orchestrator/executive.py`, ~1.5k lines — the hub).
2. Executive uses tool use to call `consult_specialist`; multiple specialists run in parallel for cross-domain questions (fan-out capped by `MAX_PARALLEL_SPECIALISTS`, `0` = roster size).
3. Each specialist (`agents/base.py` → `BaseAgent.analyze()`):
   - System prompt from `prompts/domain_prompts.py`
   - RAG chunks from ChromaDB (built-in knowledge + `company_docs` collection) via `knowledge/retriever.py`
   - Returns analysis to the Executive
4. Executive synthesizes one coherent response.

Beyond chat, the same specialists are driven by **workflows**, the **scheduler**, **committee review**, and the **integrations** (Slack / Email / Telegram / Google Chat / Discord).

### Provider abstraction — do not call the SDK directly

**All model calls go through `openexecutive.providers.get_provider(model)`** →
`.messages_create(...)` / `.messages_stream(...)`. Never construct
`anthropic.AsyncAnthropic()` in new code.

`providers/registry.py` is the single source of truth for model slugs, OpenRouter
mappings, and per-model `FeatureSpec`. `providers/feature_gate.py` strips
Anthropic-only fields (`cache_control`, `thinking`, server-side web search) before
a request reaches a non-Claude backend, so a caller can't 400 a local/OpenRouter model.
Three backends: Anthropic direct, OpenRouter, and any OpenAI-compatible local server.

Canonical model names used everywhere (config defaults, agent class attrs, override
rows) are the **Anthropic-direct slugs**: `claude-opus-4-7`, `claude-sonnet-4-6`,
`claude-haiku-4-5-20251001`.

### Runtime agent overrides (Council UI)

`agents/overrides.py` stores per-agent prompt / model / deep-reasoning overrides in
SQLite (append-only history). `BaseAgent.effective_*()` reads them **per call**, so a
new override takes effect without a restart. Class attributes are defaults, not truth —
when reasoning about which model an agent actually uses, check the override path.

### Prompt caching — critical

The system is designed around Anthropic prompt caching. Breaking caching = ~10x cost increase.

**Never put dynamic content in a block that carries `cache_control`.**

Two layers, both budgeted against the API's 4-breakpoint limit:

- **Tools** (`orchestrator/executive.py`): client-side tools are `sorted()` by name for
  cache stability and only the *last* one carries `cache_control` (1h TTL). Anthropic
  server-side tools (e.g. web search) use `type` instead of `input_schema` and **cannot**
  take `cache_control`.
- **System blocks** (`prompts/cache_manager.py::build_system_blocks`), max 2:
  1. persona (`prompts/executive_persona.py`) + addenda + `KNOWLEDGE_INDEX_SUMMARY` — 1h TTL
  2. company profile + org/department block — 5m TTL, omitted when empty

Addenda appended to the persona (identity, timezone, web-search, MCP) are read from
settings and are **process-stable** — that's what makes them cache-safe. Anything that
varies per request must not go here.

RAG context, episodic memory, and speaker context go in the **user turn**, not the system prompt.

### Persistence — one SQLite file, many stores

Every store (`memory/episodic.py`, `departments/store.py`, `people/store.py`,
`talent/store.py`, `alerts/store.py`, `audit/logger.py`, `monitoring/store.py`,
`fixtures/store.py`, `staff_onboarding/store.py`, caches …) writes to the **same**
database file, resolved from `EPISODIC_DB_PATH` (default `./episodic_memory.db`;
`/data/…` on Fly).

The convention each store follows — match it in new stores:

```python
DB_PATH = Path(os.environ.get("EPISODIC_DB_PATH", "./episodic_memory.db"))

def _resolve_db_path(db_path: Path | None) -> Path:
    # read module-level DB_PATH dynamically so tests can monkeypatch it;
    # a default argument would capture the value at def time
    return db_path if db_path is not None else DB_PATH
```

ChromaDB is separate (`VECTOR_STORE_PATH`, default `./chroma_db`).

### Process model — one instance only

`api/main.py`'s FastAPI `lifespan` owns the background work: MCP gateway, email poller,
scheduler (`scheduler/runner.py`), workflow resumer, and the embedded Discord bot.

`scheduler/runner.py` claims due actions with `UPDATE … RETURNING`. **The API must run as
a single instance** — `max_machines_running = 1` in `fly.api*.toml`. Horizontally scaling
without first gating the scheduler double-fires every scheduled action.

### Workflows

`workflows/` — `Workflow` ABC (`workflows/base.py`) whose `run()` yields `WorkflowEvent`s
(`step_start` / `step_done` / `result` / `artifact` / `done` / `error`) so the UI streams
progress and ends on a Markdown artifact. Concrete workflows register in
`WORKFLOW_REGISTRY` (`workflows/__init__.py`); HTTP layer is `api/routes/workflows.py`.
`workflows/dynamic*.py` supports user-authored workflows stored in SQLite;
`workflows/wait_for_human.py` + `resumer.py` implement suspend/resume across restarts.

### Departments, people, authority

`departments/` models the org (charters, cadence, goals) and `departments/authority.py`
gates every department-scoped proactive action to `execute` / `propose` / `escalate`
based on the department's `authority_level` and the approver's `AuthorityScope`.
`people/` is the roster — channel IDs on a Person row are what grant Telegram/Discord
access. `orchestrator/committee.py` runs multi-reviewer critique of a draft response.

### UI ↔ API

The browser never talks to FastAPI directly. `packages/ui/src/middleware.ts` (NextAuth v5)
gates every page and API route, and `src/app/api/backend/[...path]/route.ts` proxies to the
backend, adding the `x-api-key: $BACKEND_SHARED_SECRET` header. Both the shared secret and
the Google-signin allow-list must be set for the deployed app to work — see `docs/auth.md`.

## Adding a New Specialist Agent

1. `packages/core/openexecutive/agents/your_agent.py`:
   ```python
   from openexecutive.agents.base import BaseAgent

   class YourAgent(BaseAgent):
       name = "your_agent"
       domain = "your_domain"
       model = "claude-sonnet-4-6"

       def get_system_prompt(self) -> str:
           from openexecutive.prompts.domain_prompts import YOUR_AGENT_PROMPT
           return YOUR_AGENT_PROMPT
   ```
2. Add `YOUR_AGENT_PROMPT` to `prompts/domain_prompts.py`.
3. Register in `orchestrator/router.py`: `SPECIALIST_REGISTRY` **and** `SPECIALIST_DESCRIPTIONS`
   (the tool enum is derived from `sorted(SPECIALIST_REGISTRY)`, so it updates itself).
4. Add the domain alias in `knowledge/retriever.py::DOMAIN_ALIASES` — without it the
   specialist retrieves nothing.
5. Knowledge docs under `knowledge/builtin/your_domain/`.
6. At least 2 scenarios in `openexecutive/evals/_scenarios/your_domain_00{1,2}.yaml`.
7. If it introduces a new pattern (new tool, routing path, memory contract), update
   `architecture/architecture-facts.yaml`. Pure additions to `SPECIALIST_REGISTRY` are
   auto-reflected in the `agents` section without YAML edits.

## Company Data

Company-specific data lives in `packages/core/company/` — **gitignored**. Never commit it.
`.env` is gitignored too (`.env.example` is the tracked template).

- `company/profile.yaml` — structured profile (populated by the onboarding wizard)
- `company/docs/` — uploaded documents, indexed into ChromaDB

## Configuration

`config.py` (`pydantic-settings`, env-var aliases, `.env` discovered by walking up from
the package). Required: **`EXEC_EMAIL_ADDRESS`** (no default — the Executive's own
Workspace identity). `ANTHROPIC_API_KEY` is required *only* when serving Claude models
directly; a model validator accepts an OpenRouter or local-model backend instead. See
`.env.example` and the README table for the rest.

## Code Style

- Python 3.11+, `ruff` (`E,F,I,UP,B,SIM`, line-length 100), `mypy` (non-strict), `pytest` (`asyncio_mode = "auto"`)
- Pydantic v2 — `model_config = ConfigDict(...)`, never `class Config`
- All model calls via `get_provider(model)`; all agent `analyze()` calls are async
- No dynamic content in cached system prompt blocks
- Local imports inside functions are used deliberately to break import cycles between
  orchestrator / workflows / stores — follow the surrounding pattern rather than hoisting

## Architecture & Guide Docs

Two documentation pages are served from **static, hand-authored JSON** — nothing on either
serving path calls an LLM:

- `/architecture` → `architecture/prebuilt/<section_id>.json`, one per entry in `architecture/sections.py::SECTIONS`
- `/guide` → `guide/prebuilt/<id>.json`, one per entry in `guide/sections.py::GUIDE_SECTIONS` (plain-language feature overview)

Each JSON has `section_id`, `title`, `markdown`, `mermaid` (string or `null`), `generated_at`.
The Markdown must **not** repeat the section heading (the UI renders the title).
Validate edits with `python -m json.tool`. Section IDs must match the corresponding const in
`packages/ui/src/app/{architecture,guide}/page.tsx`.

`architecture/architecture-facts.yaml` is the curated source-of-truth reference for the *why*
(integrations, scheduler behavior, departments/people, caching layout, invariants, committee
review, authority gates). It is no longer fed to a runtime generator — read it when
re-authoring a section.

The most common failure mode is **new behavior added under an existing topic** — e.g. adding
Discord to integrations, or changing the response shape of an endpoint described under
`today`. Nothing forces an update, so the page silently goes stale. Treat any change that
alters what a section already describes as a required content update — same bar as a new topic.

When your PR materially changes a documented topic, re-author the affected
`prebuilt/<id>.json` **in the same PR** and update the `architecture-facts.yaml` notes:

- New integration channel OR changed integration behavior → `integrations`
- New workflow primitive (e.g. `wait_for_human`) OR a `WORKFLOW_REGISTRY` entry with a new pattern → `workflows`
- Cache layout change (block count, TTLs, what's cached) → `caching`
- New invariant or guardrail → the affected section (often `overview` / `agents`)
- New routing pattern (e.g. committee review) OR changed specialist routing → `agents`, `lifecycle`
- Schema change to a documented table → `schemas`
- Endpoint added, removed, renamed, or response-shape changed → `api` (and any section naming it)
- New top-level module under `packages/core/openexecutive/` → add a `SectionSpec` in
  `architecture/sections.py`, a matching entry in `packages/ui/src/app/architecture/page.tsx`
  (IDs must match), AND a new `prebuilt/<id>.json`

## Deployment

Branch-driven, two environments, deployed by `.github/workflows/deploy.yml` (dev, on `main`)
and `deploy-qa.yml` (qa, on `qa`). Both use `dorny/paths-filter` to deploy only the changed app.

- **API** — `openexec-api-dev` / `openexec-api-qa`, persistent volume at `/data`: https://openexec-api-dev.fly.dev
  - `GET /architecture/sections`, `GET /architecture/sections/{id}`
  - `flyctl ssh console -a openexec-api-dev` for SQLite / log inspection
- **UI** — `openexec-ui-dev` / `openexec-ui-qa` (stateless): https://openexec-ui-dev.fly.dev
- Optional `openexec-honcho-dev` (per-person memory), deployed independently

## PR Requirements

- No stubs — working code only
- Tests for new behavior
- Eval scenarios for new agents or prompt changes
- `ruff check` and `mypy` must pass; `npx tsc --noEmit` + `npm run build` for UI changes
- Architecture/guide docs updated per the section above
- Descriptive PR description explaining the change and rationale

## Workflow

- For any task that writes, modifies, refactors, fixes, or plans code changes in this repo,
  invoke the `anvil` skill before editing. This applies to bug fixes, new features, refactors,
  and config changes — including small edits.
- Research-only tasks (read, search, explain, summarize) do not require Anvil.
