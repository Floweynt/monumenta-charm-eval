# mtce-server (TypeScript HTTP API)

A small dependency-free Node/TypeScript HTTP server that wraps the `mtce` binary. It lets a bot,
website, or other service call the charm evaluator over HTTP instead of spawning the binary themselves.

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
| `HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` behind a reverse proxy, or a LAN/Tailscale IP like `100.x.x.x`. |
| `PORT` | `8787` | Listen port. |
| `MTCE_BIN` | repo `mtce` / `build/mtce` | Path to the compiled evaluator binary. |
| `MTCE_THREADS` | CPU threads | Default thread count per evaluation. |
| `MTCE_TIMEOUT_MS` | `120000` | Default per-evaluation timeout. |
| `MAX_BODY_BYTES` | `4194304` | Maximum JSON request body size. |
| `MTCE_API_KEY` | unset | If set, all endpoints except `/health` require `Authorization: Bearer <key>`. |

The server queues evaluations one at a time so concurrent requests don't oversubscribe the CPU.

## Endpoints

Base URL is `http://<host>:8787`.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Status, available binary, algorithms, defaults. |
| `GET` | `/` | Service metadata and endpoint list. |
| `GET` | `/algorithms` | Available algorithms and descriptions. |
| `POST` | `/evaluate` | Evaluate one charm set with `fast` or `naive`. |
| `POST` | `/compare` | Run both (or selected) algorithms and compare utilities/timings. |

### `POST /evaluate`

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

Response:

```json
{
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
```

### `POST /compare`

Same body plus optional:

- `algorithms`: array of `"naive"` / `"fast"` (default both)
- `force_naive`: boolean (default `false`)

For datasets with more than 100 active charms, `naive` is skipped automatically in `/compare`
unless `force_naive: true` is passed, because exhaustive evaluation can take hours on large datasets.
The response contains `results` keyed by algorithm, `match`, and `utility_string`.

