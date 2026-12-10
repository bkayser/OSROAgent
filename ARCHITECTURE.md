# OSROAgent Architecture

A retrieval-augmented chat application. Documents in `data/` are embedded into a FAISS index at build time; at request time the backend retrieves relevant chunks and asks Gemini to answer from them.

## Components

```
Browser
   │  /api/*
   ▼
UI container (nginx)  ──── serves the built React app
   │  strips /api, proxies
   ▼
API container (FastAPI) ── FAISS index + scope graph (vector_store/)
   │                    ├── Gemini (google-genai)
   │                    ├── USSF Learning Center public API (license lookup)
   │                    └── Google Sheet (chat log, grades, feedback)
```

| Piece | Location | Notes |
|---|---|---|
| Frontend | `frontend/` | Vite + React 18 + Tailwind + react-router. Built to static files, served by nginx. |
| Backend | `backend/` | FastAPI. Entry point `backend.main:app`; `run.py` starts it with 5 uvicorn workers on `$PORT` (default 8080). |
| Ingestion | `scripts/` | Python scripts run through `Taskfile.yml`. See [README-ingest.md](README-ingest.md). |
| Vector store | `vector_store/` | Generated, gitignored. FAISS index plus `scope_graph.json`. |

## Frontend

- `src/App.jsx` contains the layout, routes, chat view, license lookup flow, and feedback form.
- `src/OrganizationsPage.jsx` and `src/OrganizationsGraph.jsx` render the organization/competition graph (`@xyflow/react`, dagre) from `public/organizations-graph.json`.
- Static pages (`about.md`, `for-assignors.md`, `beta.md`, `organizations.md`) are markdown files in `public/`, fetched at runtime.
- `/:scopeSlug` (e.g. `/bend-fc`) is a chat view scoped to one organization or competition. `src/scopeSlug.js` resolves the slug against `organizations-graph.json`: case-insensitive, hyphens and underscores interchangeable.
- All API calls go to `/api/*`. In development the Vite dev server proxies these to `http://localhost:8080`; in production nginx proxies them to `BACKEND_URL`. Both strip the `/api` prefix.

## Backend

Endpoints (`backend/main.py`):

| Endpoint | Purpose |
|---|---|
| `GET /chat?q=&org=&competition=` | Chat. Used by the frontend. |
| `POST /chat` | Same, with a JSON body. |
| `POST /chat/grade` | Thumbs up/down for a logged answer. |
| `GET /license-status?email=` | USSF license lookup (`license_service.py`). |
| `POST /feedback` | User feedback. |
| `GET /health` | Health check; reports whether the vector store is loaded. |

### Chat request

1. **Rate limit** (`rate_limit.py`): per client IP, 50 per hour and 100 per 24 hours. Counters are in memory and per worker process.
2. **Scope detection**: the question is matched against organization and competition tokens in `vector_store/scope_graph.json`. Matches are expanded through the org↔competition relationships. A scope given in the URL is added to these.
3. **Retrieval** from FAISS using metadata filters:
   - no scope: general documents only;
   - scope found in the question: general documents plus those for the matching organizations/competitions;
   - scope from the URL: two searches, scoped and general, merged so that scoped documents are always present.
4. **Generation**: the retrieved chunks and the question are placed in a prompt (built inline in `chat()`) and sent to Gemini (`gemini-3.8-flash`, API `v1`).
5. **Logging** (`chat_log.py`): question, answer, and sources are appended to a Google Sheet. Logging is best-effort and never fails the request.

The vector store and the heavier libraries are loaded lazily on first use so the container starts quickly.

### Document scope

Each chunk carries a `scope` set at ingestion from where its source file lives:

| Source location | `scope` | Returned when |
|---|---|---|
| `data/orgs/<slug>/` | `org` | that organization is in scope |
| `data/competitions/<slug>/` | `competition` | that competition is in scope |
| elsewhere in `data/` | `general` | always eligible |

## Ingestion

`task ingest` runs `scripts/sync_orgs.py` and then `scripts/ingest.py`.

- `sync_orgs.py` reads the organizations Google Sheet and generates the per-organization markdown, the org and competition indexes, the frontend's organizations page and graph, and `vector_store/scope_graph.json`.
- `ingest.py` loads every `.md`, `.txt`, and `.pdf` under `data/` (skipping names that start with `_`), fetches the URLs listed in any `_urls.txt`, splits the text into chunks, embeds them with FastEmbed (`BAAI/bge-small-en-v1.5`), and writes the FAISS index to `vector_store/`.

## Deployment

- **Local development**: run the backend (`uvicorn backend.main:app --reload --port 8080`) and frontend (`npm run dev` in `frontend/`) separately, or use the VS Code/Cursor launch configurations. `docker compose up` runs both containers, with the UI on http://localhost:8000.
- **Production**: https://oregonref.chat. Two Google Cloud Run services, `osro-agent-api` and `osro-agent-ui`, in project `oregon-referees`, region `us-west1`. Images are built with docker compose and pushed to `gcr.io/oregon-referees`.
- The API service runs a single instance (`min-instances 1`, `max-instances 1`) to stay warm and keep rate limiting consistent.
- The vector store is not baked into the image. It is synced to the Cloud Storage bucket `oregon-referees-osro-vector-store`, which the API service mounts at `/app/vector_store`. Content changes therefore ship with `task ingest` and `task update-vector-store`, without rebuilding images.

Build and deploy steps are run through Task (`task deploy-full` or the individual tasks); see [README.md](README.md).

## Configuration

| Item | Used by |
|---|---|
| `GOOGLE_API_KEY` (or `GEMINI_API_KEY`) | Backend (Gemini) |
| `REFTOWN_USERNAME`, `REFTOWN_PASSWORD` | Ingestion, fetch-pages (reftown.com pages) |
| `backend/oregon-referees*.json` (service-account key, gitignored) | `sync_orgs.py`, chat logging |
| `backend/sheet_id` | Chat logging |
| `BACKEND_URL` | UI container (nginx proxy target) |
