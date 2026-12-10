# OSROAgent — Oregon Soccer Referee Concierge

RAG chat app for Oregon soccer referees. Live at https://oregonref.chat.

- **Backend**: FastAPI (`backend/`), FAISS vector store, FastEmbed (`BAAI/bge-small-en-v1.5`) embeddings, Gemini (`gemini-3.8-flash`) via `google-genai`, with the API version pinned to `v1` in code.
- **Frontend**: Vite + React 18 + Tailwind + react-router (`frontend/`), served by nginx in production.
- **Ingestion**: Python scripts in `scripts/`, driven by [Task](https://taskfile.dev) (`Taskfile.yml`).
- **Deploy**: two Cloud Run services (API + UI) in GCP project `oregon-referees`, `us-west1`.

See also README.md (setup, Task commands), ARCHITECTURE.md (components, request flow), and README-ingest.md (content authoring and ingestion). `backend/license-api.md` documents the public USSF API that `license_service.py` calls.

## Commands

Run everything from the project root. Task loads `.env` automatically. `task ingest` and `task fetch-pages` call bare `python`, so activate the venv first (`source venv/bin/activate`).

| Command | What it does |
|---|---|
| `uvicorn backend.main:app --reload --port 8080` | Backend dev server (must run from root; imports are `backend.*`) |
| `cd frontend && npm run dev` | Frontend dev server on :5173, proxies `/api/*` → `localhost:8080/*` |
| `task sync-orgs` | Regenerate org/competition files from the Google Sheet |
| `task ingest` | `sync-orgs`, then rebuild `vector_store/` from `data/` |
| `task fetch-pages` | Download URLs in `data/_fetch-and-edit.urls` as markdown (override with `-- <urls>` or `-- --file <path>`) |
| `task deploy-full` | ingest → build-push → update-vector-store → deploy, sequentially |
| `task update-vector-store` | rsync `vector_store/` to GCS (with delete) |
| `task build-push` | Build and push both images to `gcr.io/oregon-referees` (`TAG=...` optional) |
| `task deploy` | Deploy API and UI to Cloud Run |
| `docker compose up` | Local containers; UI on http://localhost:8000 |
| `python -m pytest backend/test_license.py` | Only tests in the repo. pytest is not in `requirements.txt`; install it first |

VS Code launch configs (`.vscode/launch.json`) cover backend, frontend, ingest, and a "Full Stack" compound.

`build-push`, `update-vector-store`, `deploy`, and `deploy-full` touch production. Do not run them without being asked.

## Environment and secrets

- `.env` (gitignored): `GOOGLE_API_KEY` (or `GEMINI_API_KEY`), `REFTOWN_USERNAME`, `REFTOWN_PASSWORD`.
- `backend/oregon-referees*.json` (gitignored): Google service-account key used by `sync_orgs.py` and `backend/chat_log.py`. It lives in `backend/` so the Docker build copies it into the API image.
- `backend/sheet_id`: ID of the Google Sheet used for chat/feedback logging.
- `K_SERVICE` set (Cloud Run) ⇒ log rows are tagged `prod`, otherwise `dev`.

## Request flow

Browser → `/api/*` → (Vite proxy in dev, nginx in prod; both strip `/api`) → FastAPI.

Endpoints in `backend/main.py`:

- `GET /chat?q=&org=&competition=` — what the frontend actually uses. `POST /chat` exists but GET was added to avoid 405s on Cloud Run.
- `POST /chat/grade` — thumbs up/down, keyed by `log_id`.
- `GET /license-status?email=` — USSF license lookup via the public USSF Learning Center API (`backend/license_service.py`, reference data in `backend/license_data.json`).
- `POST /feedback`
- `GET /health`

Chat pipeline:

1. Per-IP rate limit (`backend/rate_limit.py`): 50/hour, 100/24h, in-memory. `run.py` starts 5 uvicorn workers, each with its own counter, so effective limits are 5×. Cloud Run is pinned to `max-instances 1` partly for this reason.
2. Scope detection (`_detect_and_expand`): match org/competition tokens from `vector_store/scope_graph.json` against the question, then expand through `org_to_comps` / `comp_to_orgs`.
3. Retrieval with FAISS metadata filters:
   - No scope detected → `scope == "general"` only.
   - Scope detected in the question text → general OR matching org/competition, k=7.
   - Scope from the URL (`/:scopeSlug`) → two-phase: 8 scoped + 2 general, deduped, capped at 7, so scoped docs are guaranteed in context.
4. Prompt assembled inline in `chat()` and sent to Gemini. The prompt lives in code, not a template file.
5. Best-effort logging to the Google Sheet (`backend/chat_log.py`); logging failures never fail the request.

The vector store, genai, and langchain are imported lazily inside handlers to keep Cloud Run startup fast. Keep heavy imports out of module scope in `backend/main.py`.

## Data and ingestion

`scripts/ingest.py` walks **all of `data/` recursively** for `.md`, `.txt`, and `.pdf`. Any file whose name starts with `_` is skipped as content. Chunks are 1200 chars with 250 overlap.

Metadata is derived from the path, and retrieval depends on it:

| Location | `scope` | Extra metadata |
|---|---|---|
| `data/orgs/<slug>/...` | `org` | `org=<slug>` |
| `data/competitions/<slug>/...` | `competition` | `competition=<slug>` |
| anywhere else under `data/` | `general` | — |

So where a file is placed decides who sees it: a document dropped in `data/` root is returned for every question, while one under `data/orgs/NCSC/` only appears when NCSC is in scope.

Every `_urls.txt` found anywhere under `data/` is fetched live at ingest time. Its URLs inherit the org/competition scope of the directory it sits in. `reftown.com` URLs need the RefTown credentials; ingest exits if they are missing.

Markdown frontmatter `title:` and `source:` are lifted into metadata and stripped from the embedded text. `title` is what the UI shows as a source.

### Generated files — do not hand-edit

`scripts/sync_orgs.py` reads the organizations Google Sheet (plus its `Competitions` tab) and overwrites:

- `data/orgs/<slug>/<slug>.md`
- `data/org_index.md`, `data/competition_index.md`
- `frontend/public/organizations.md` (from the template `data/_organizations.md`)
- `frontend/public/organizations-graph.json`
- `vector_store/scope_graph.json`

Change the sheet or the generator, not the output. Other files in an org or competition directory (PDFs, extra `.md`, `_urls.txt`) are hand-maintained and are not touched by sync.

`vector_store/` is gitignored and is the deployment artifact: in production the API reads it from the GCS bucket `oregon-referees-osro-vector-store` mounted at `/app/vector_store`. Content-only changes ship with `task ingest` + `task update-vector-store`; no image rebuild needed.

## Frontend

- `src/App.jsx` (~1000 lines) holds the layout, routes, chat view, license flow, and feedback form. `OrganizationsPage.jsx` / `OrganizationsGraph.jsx` render the org graph with `@xyflow/react` + dagre.
- Static pages (`about`, `for-assignors`, `beta`) are markdown files in `frontend/public/` fetched at runtime.
- `/:scopeSlug` is a catch-all scoped chat route (e.g. `/bend-fc`). Slugs resolve through `src/scopeSlug.js` against `organizations-graph.json`; matching is case-insensitive with `-` and `_` interchangeable. The backend does the same in `_resolve_slug_to_canonical`. Keep the two in sync, and declare any new top-level route before `/:scopeSlug`.
- License lookup is triggered client-side by keyword match on the question (`App.jsx`), not by the backend.

## Gotchas

- In `Taskfile.yml`, `deps` run in parallel. Steps that must be ordered go under `cmds` as `- task: name` (as `deploy-full` does).
- `scripts/fetch_pages.py` writes to `data/text/` when no output path is given. That directory is general scope; move the file if it belongs to an org or competition.
- `scripts/deploy-cloudrun.sh` deploys the API without the GCS volume flags; its own comments say the mount is attached separately via `gcloud run services update`.
- `npm run lint` has no ESLint config file in `frontend/`, so it will not work as-is.
- CORS in `backend/main.py` only lists localhost origins. Production works because nginx proxies same-origin.
- `backend/main.py` has a static-file SPA fallback that only activates if a `static/` directory exists at the project root. The current Dockerfile does not create it; the UI is always served by the nginx container.
