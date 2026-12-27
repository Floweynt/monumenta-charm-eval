# mtce-server (TypeScript HTTP API)

A small Node/TypeScript HTTP server that wraps the `mtce` binary. It exposes an **asynchronous,
job-based API** so long evaluations never block an HTTP request or reverse proxy connection.

## Run

1. Build the evaluator binary at the repo root (or in `build/`), or set `MTCE_BIN` to its path.
2. Install the server's dev tooling:

```sh
cd server
npm install
```

3. Start it:

```sh
npm start
```

By default it listens on `0.0.0.0:8787` and calls `./mtce` (or `./mtce.exe` on Windows).

### Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` behind a reverse proxy, or a LAN/Tailscale IP. |
| `PORT` | `8787` | Listen port. |
| `MTCE_BIN` | repo `mtce` / `build/mtce` | Path to the compiled evaluator binary. |
| `MTCE_THREADS` | CPU threads | Default thread count per evaluation. |
| `MTCE_TIMEOUT_MS` | `120000` | Default per-evaluation timeout. |
| `MAX_BODY_BYTES` | `4194304` | Maximum JSON request body size. |
| `JOB_RETENTION_MS` | `3600000` | How long completed/failed jobs stay retrievable. |
| `MAX_JOBS` | `500` | Maximum retained jobs. |
| `MAX_QUEUED_JOBS` | `100` | Maximum queued jobs before `429`. |
| `MTCE_API_KEY` | unset | If set, all endpoints except `/health` require `Authorization: Bearer <key>`. |

Evaluations are processed serially in the background; job endpoints return immediately.

## API flow

1. Create a job with `POST /jobs/evaluate` or `POST /jobs/compare` → `202 Accepted` with `job_id`, `Location: /jobs/<id>`.
2. Poll `GET /jobs/<id>` until `status` is `succeeded` or `failed`.
3. Fetch the result with `GET /jobs/<id>/result` (returns `202` while queued/running).
4. Completed/failed jobs are retained in memory for `JOB_RETENTION_MS`.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Status, binary availability, algorithms, queue stats, defaults. |
| `GET` | `/` | Service metadata and endpoint list. |
| `GET` | `/algorithms` | Available algorithms and descriptions. |
| `POST` | `/jobs/evaluate` | Create an async evaluation job. |
| `POST` | `/jobs/compare` | Create an async comparison job. |
| `GET` | `/jobs/:id` | Poll job status/queue position. |
| `GET` | `/jobs/:id/result` | Fetch job result once completed. |

Legacy synchronous `/evaluate` and `/compare` endpoints are intentionally disabled and return `410`
with a pointer to the job endpoints.

When running behind a reverse proxy under a path prefix (for example `/charm-eval/`), the proxy
should set `X-Forwarded-Prefix: /charm-eval`; the server then returns prefixed `status_url`,
`result_url`, and `Location` values.

### `POST /jobs/evaluate`

Request body:

```json
{
  "charm_power": 15,
  "weights": {
    "toughness_max_health": 100,
    "sidearm_damage": 100
  },
  "charms": [
    "4;Cluttered Vessel of Bowmanship;3;sidearm_damage;29.00"
  ],
  "algorithm": "fast",
  "threads": 8,
  "timeout_ms": 120000
}
```

- `charms` can be an array of charm data lines or a single newline-separated string.
- `weights` values can be JSON integers or integer strings.
- `algorithm` defaults to `fast`; the other choice is `naive`.

Response (`202 Accepted`):

```json
{
  "ok": true,
  "job_id": "0123456789abcdef0123456789abcdef",
  "type": "evaluate",
  "status": "queued",
  "created_at": "2026-12-27T12:00:00.000Z",
  "status_url": "/jobs/0123456789abcdef0123456789abcdef",
  "queue_position": 1
}
```

Polling `GET /jobs/:id` returns `queued`, `running`, `succeeded`, or `failed`, plus timestamps,
queue position, and a `result_url` when succeeded.

`GET /jobs/:id/result` when succeeded:

```json
{
  "ok": true,
  "job_id": "0123456789abcdef0123456789abcdef",
  "status": "succeeded",
  "result": {
    "ok": true,
    "algorithm": "fast",
    "utility": 51504150360,
    "utility_string": "51504150360",
    "charm_power_used": 15,
    "charms": [0, 32, 34],
    "charm_names": ["Cluttered Vessel of Bowmanship", "..."],
    "elapsed_ms": 1.23,
    "stats": "...ANSI-colored stat lines...",
    "stats_ansi": "...ANSI-colored stat lines...",
    "stats_plain": "...plain stat lines..."
  }
}
```

### `POST /jobs/compare`

Same body plus optional:

- `algorithms`: array of `"naive"` / `"fast"` (default both)
- `force_naive`: boolean (default `false`)

For datasets with more than 100 active charms, `naive` is skipped automatically unless
`force_naive: true` is passed, because exhaustive evaluation can take hours on large datasets.

