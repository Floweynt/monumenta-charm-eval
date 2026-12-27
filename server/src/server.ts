import http from "node:http";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "1.0.0";
const HOST = process.env.HOST ?? "0.0.0.0";
const PORT = parseEnvInt("PORT", 8787, 1, 65535);
const DEFAULT_THREADS = parseEnvInt("MTCE_THREADS", availableParallelism(), 1, 256);
const DEFAULT_TIMEOUT_MS = parseEnvInt("MTCE_TIMEOUT_MS", 120000, 1000, 24 * 60 * 60 * 1000);
const MAX_BODY_BYTES = parseEnvInt("MAX_BODY_BYTES", 4 * 1024 * 1024, 1024, 64 * 1024 * 1024);
const JOB_RETENTION_MS = parseEnvInt("JOB_RETENTION_MS", 60 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000);
const MAX_JOBS = parseEnvInt("MAX_JOBS", 500, 10, 10000);
const MAX_QUEUED_JOBS = parseEnvInt("MAX_QUEUED_JOBS", 100, 1, 10000);
const API_KEY = process.env.MTCE_API_KEY ?? "";
const NAIVE_ACTIVE_CHARM_LIMIT = 100;

const ALLOWED_ALGORITHMS = ["naive", "fast"] as const;
type Algorithm = (typeof ALLOWED_ALGORITHMS)[number];

const serverDir = dirname(fileURLToPath(import.meta.url)); // server/src
const repoRoot = resolve(serverDir, "..", "..");

function parseEnvInt(name: string, fallback: number, min: number, max: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}`);
    }
    return value;
}

function resolveBinary(): string {
    const exe = process.platform === "win32" ? "mtce.exe" : "mtce";
    const candidates = [
        process.env.MTCE_BIN,
        join(repoRoot, exe),
        join(repoRoot, "build", exe),
        join(process.cwd(), exe),
    ].filter((value): value is string => typeof value === "string" && value.length > 0);
    for (const candidate of candidates) {
        const absolute = resolve(candidate);
        if (existsSync(absolute)) return absolute;
    }
    return resolve(process.env.MTCE_BIN ?? join(repoRoot, exe));
}

const MTCE_BIN = resolveBinary();

class ApiError extends Error {
    status: number;

    constructor(status: number, message: string) {
        super(message);
        this.name = "ApiError";
        this.status = status;
    }
}

interface EvalRequest {
    charmPower: number;
    weights: Record<string, string>;
    charms: string[];
    algorithm: Algorithm;
    algorithms: Algorithm[];
    threads: number;
    timeoutMs: number;
    forceNaive: boolean;
}

interface MtceResult {
    utility: string;
    charms: number[];
    stats: string;
    elapsedMs: number;
}

interface CharmEntry {
    name: string;
    charmPower: number;
}

type JobType = "evaluate" | "compare";
type JobStatus = "queued" | "running" | "succeeded" | "failed";

interface JobRecord {
    id: string;
    type: JobType;
    status: JobStatus;
    request: EvalRequest;
    createdAt: number;
    startedAt?: number;
    finishedAt?: number;
    result?: Record<string, unknown>;
    error?: string;
}

const jobs = new Map<string, JobRecord>();

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAlgorithmList(value: unknown): Algorithm[] {
    if (value === undefined) return [...ALLOWED_ALGORITHMS];
    if (!Array.isArray(value) || value.length === 0) {
        throw new ApiError(400, "algorithms must be a non-empty array");
    }
    const result: Algorithm[] = [];
    for (const item of value) {
        if (typeof item !== "string" || !(ALLOWED_ALGORITHMS as readonly string[]).includes(item)) {
            throw new ApiError(400, "algorithms entries must be naive or fast");
        }
        const algorithm = item as Algorithm;
        if (!result.includes(algorithm)) result.push(algorithm);
    }
    return result;
}

function parseRequest(body: unknown, compareMode: boolean): EvalRequest {
    if (!isObject(body)) throw new ApiError(400, "request body must be a JSON object");

    const cpRaw = body.charm_power ?? body.cp ?? 15;
    if (typeof cpRaw !== "number" || !Number.isInteger(cpRaw) || cpRaw < 0 || cpRaw > 15) {
        throw new ApiError(400, "charm_power must be an integer between 0 and 15");
    }

    if (!isObject(body.weights)) {
        throw new ApiError(400, "weights must be an object of effect_name -> integer weight");
    }
    const weights: Record<string, string> = {};
    for (const [name, rawValue] of Object.entries(body.weights)) {
        if (!/^[A-Za-z0-9_]+$/.test(name)) {
            throw new ApiError(400, `invalid effect name: ${name}`);
        }
        let text: string;
        if (typeof rawValue === "number" && Number.isInteger(rawValue)) {
            text = String(rawValue);
        } else if (typeof rawValue === "string" && /^-?\d+$/.test(rawValue.trim())) {
            text = rawValue.trim();
        } else {
            throw new ApiError(400, `weight for ${name} must be an integer`);
        }
        const value = Number(text);
        if (!Number.isSafeInteger(value) || value < -2147483648 || value > 2147483647) {
            throw new ApiError(400, `weight for ${name} is out of int32 range`);
        }
        weights[name] = text;
    }

    let charms: string[];
    if (typeof body.charms === "string") {
        charms = body.charms.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    } else if (Array.isArray(body.charms)) {
        charms = [];
        for (const item of body.charms) {
            if (typeof item !== "string") throw new ApiError(400, "charms entries must be strings");
            const line = item.trim();
            if (line) charms.push(line);
        }
    } else {
        throw new ApiError(400, "charms must be an array of charm data lines or a newline-separated string");
    }

    const threadsRaw = body.threads ?? DEFAULT_THREADS;
    if (typeof threadsRaw !== "number" || !Number.isInteger(threadsRaw) || threadsRaw < 1 || threadsRaw > 256) {
        throw new ApiError(400, "threads must be an integer between 1 and 256");
    }

    const timeoutRaw = body.timeout_ms ?? DEFAULT_TIMEOUT_MS;
    if (typeof timeoutRaw !== "number" || !Number.isInteger(timeoutRaw) || timeoutRaw < 1000 || timeoutRaw > 24 * 60 * 60 * 1000) {
        throw new ApiError(400, "timeout_ms must be an integer between 1000 and 86400000");
    }

    let algorithm: Algorithm = "fast";
    let algorithms: Algorithm[] = [...ALLOWED_ALGORITHMS];
    if (compareMode) {
        algorithms = parseAlgorithmList(body.algorithms);
    } else if (body.algorithm !== undefined) {
        if (typeof body.algorithm !== "string" || !(ALLOWED_ALGORITHMS as readonly string[]).includes(body.algorithm)) {
            throw new ApiError(400, "algorithm must be naive or fast");
        }
        algorithm = body.algorithm as Algorithm;
    }

    const forceNaive = body.force_naive === true;

    return {
        charmPower: cpRaw,
        weights,
        charms,
        algorithm,
        algorithms,
        threads: threadsRaw,
        timeoutMs: timeoutRaw,
        forceNaive,
    };
}

function countActiveCharms(request: EvalRequest): number {
    const activeEffects = new Set(
        Object.entries(request.weights)
            .filter(([, value]) => value !== "0")
            .map(([name]) => name)
    );
    let count = 0;
    for (const line of request.charms) {
        const parts = line.split(";");
        if (parts.length !== 5 && parts.length !== 6) continue;
        const cp = Number(parts[2]);
        if (!Number.isFinite(cp) || cp > request.charmPower) continue;
        const effects = parts[3].split(":");
        const contributes = (values: string[]): boolean =>
            effects.some((effect, index) => activeEffects.has(effect) && Number(values[index]) !== 0);
        if (contributes(parts[4].split(":"))) count++;
        if (parts.length === 6 && contributes(parts[5].split(":"))) count++;
    }
    return count;
}

function charmEntries(lines: string[]): CharmEntry[] {
    const entries: CharmEntry[] = [];
    for (const line of lines) {
        const parts = line.split(";");
        if (parts.length !== 5 && parts.length !== 6) {
            entries.push({ name: `#${entries.length}`, charmPower: 0 });
            continue;
        }
        const name = parts[1];
        const charmPower = Number(parts[2]) || 0;
        entries.push({ name, charmPower });
        if (parts.length === 6) entries.push({ name: `${name} (u)`, charmPower });
    }
    return entries;
}

function stripAnsi(text: string): string {
    return text.replace(/\x1b\[[0-9;]*m/g, "");
}

async function runMtce(request: EvalRequest, algorithm: Algorithm): Promise<MtceResult> {
    const started = performance.now();
    const tempDir = await mkdtemp(join(tmpdir(), "mtce-api-"));
    const inputFile = join(tempDir, "charms.txt");
    await writeFile(inputFile, request.charms.join("\n"), "utf8");

    try {
        const args = [
            "--bot-mode",
            "--in", inputFile,
            "--algo", algorithm,
            "--config-charm-power", String(request.charmPower),
        ];
        for (const [name, value] of Object.entries(request.weights)) {
            args.push(`--weight-${name}`, value);
        }
        args.push(algorithm === "fast" ? "--fast-threads" : "--naive-threads", String(request.threads));

        const output = await new Promise<{ stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
            let stdout = "";
            let stderr = "";
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const child = spawn(MTCE_BIN, args, {
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"],
            });
            const finish = (fn: () => void) => {
                if (settled) return;
                settled = true;
                if (timer !== undefined) clearTimeout(timer);
                fn();
            };
            timer = setTimeout(() => {
                child.kill();
                finish(() => rejectPromise(new ApiError(504, `evaluation timed out after ${request.timeoutMs} ms`)));
            }, request.timeoutMs);

            child.stdout.on("data", (chunk: Buffer) => {
                stdout += chunk.toString("utf8");
            });
            child.stderr.on("data", (chunk: Buffer) => {
                stderr += chunk.toString("utf8");
            });
            child.on("error", (error) => {
                finish(() => rejectPromise(new ApiError(500, `could not start evaluator ${MTCE_BIN}: ${error.message}`)));
            });
            child.on("close", (code) => {
                finish(() => {
                    if (code !== 0) {
                        rejectPromise(new ApiError(400, (stderr || stdout || `evaluator exited with code ${code}`).trim()));
                        return;
                    }
                    resolvePromise({ stdout, stderr });
                });
            });
        });

        const parts = output.stdout.trim().split(/\r?\n\r?\n/);
        if (parts.length !== 2) {
            throw new ApiError(500, "illegal output from charm evaluator");
        }
        const headerLines = parts[0].split(/\r?\n/);
        const utility = headerLines[0]?.trim() ?? "";
        if (!/^-?\d+$/.test(utility)) {
            throw new ApiError(500, "illegal utility value from charm evaluator");
        }
        const charms = headerLines.slice(1).map((line) => Number(line.trim())).filter((value) => Number.isInteger(value) && value >= 0);
        const stats = parts[1].replace(/\r\n/g, "\n");
        return {
            utility,
            charms,
            stats,
            elapsedMs: performance.now() - started,
        };
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
}

function resultJson(algorithm: Algorithm, request: EvalRequest, result: MtceResult): Record<string, unknown> {
    const entries = charmEntries(request.charms);
    const names = result.charms.map((index) => entries[index]?.name ?? `#${index}`);
    const usedCp = result.charms.reduce((sum, index) => sum + (entries[index]?.charmPower ?? 0), 0);
    const utilityNumber = Number(result.utility);
    return {
        ok: true,
        algorithm,
        utility: Number.isSafeInteger(utilityNumber) ? utilityNumber : result.utility,
        utility_string: result.utility,
        charm_power_used: usedCp,
        charms: result.charms,
        charm_names: names,
        elapsed_ms: result.elapsedMs,
        stats: result.stats,
        stats_ansi: result.stats,
        stats_plain: stripAnsi(result.stats),
    };
}

async function executeCompare(request: EvalRequest): Promise<Record<string, unknown>> {
    const activeCharms = countActiveCharms(request);
    const results: Record<string, unknown> = {};
    let anyResult = false;
    let allEqual = true;
    let firstUtility: string | null = null;

    for (const algorithm of request.algorithms) {
        if (algorithm === "naive" && !request.forceNaive && activeCharms > NAIVE_ACTIVE_CHARM_LIMIT) {
            results[algorithm] = {
                algorithm,
                skipped: true,
                reason: `dataset has ${activeCharms} active charms (limit ${NAIVE_ACTIVE_CHARM_LIMIT} for automatic naive runs); pass force_naive=true to run anyway`,
            };
            continue;
        }
        const result = await runMtce(request, algorithm);
        results[algorithm] = resultJson(algorithm, request, result);
        if (firstUtility === null) {
            firstUtility = result.utility;
        } else if (firstUtility !== result.utility) {
            allEqual = false;
        }
        anyResult = true;
    }

    return {
        active_charms: activeCharms,
        results,
        match: anyResult && allEqual,
        ...(firstUtility === null ? {} : { utility_string: firstUtility }),
    };
}

let queueTail: Promise<void> = Promise.resolve();
function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queueTail.then(task, task);
    queueTail = run.then(() => undefined, () => undefined);
    return run;
}

function cleanupJobs(): void {
    const cutoff = Date.now() - JOB_RETENTION_MS;
    for (const [id, job] of jobs) {
        if ((job.status === "succeeded" || job.status === "failed") && (job.finishedAt ?? job.createdAt) < cutoff) {
            jobs.delete(id);
        }
    }
}

function queuedCount(): number {
    let count = 0;
    for (const job of jobs.values()) {
        if (job.status === "queued") count++;
    }
    return count;
}

function publicPrefix(req: http.IncomingMessage): string {
    const raw = req.headers["x-forwarded-prefix"];
    if (typeof raw !== "string" || !raw.startsWith("/")) return "";
    return raw.replace(/\/+$/, "");
}

function jobStatusJson(job: JobRecord, prefix = ""): Record<string, unknown> {
    const response: Record<string, unknown> = {
        ok: true,
        job_id: job.id,
        type: job.type,
        status: job.status,
        created_at: new Date(job.createdAt).toISOString(),
        status_url: `${prefix}/jobs/${job.id}`,
    };
    if (job.startedAt !== undefined) response.started_at = new Date(job.startedAt).toISOString();
    if (job.finishedAt !== undefined) response.finished_at = new Date(job.finishedAt).toISOString();
    if (job.type === "evaluate") {
        response.algorithm = job.request.algorithm;
    } else {
        response.algorithms = job.request.algorithms;
    }
    if (job.status === "queued") {
        let position = 0;
        for (const other of jobs.values()) {
            if (other.status === "queued" && other.createdAt <= job.createdAt) position++;
        }
        response.queue_position = position;
    }
    if (job.status === "succeeded") response.result_url = `${prefix}/jobs/${job.id}/result`;
    if (job.error !== undefined) response.error = job.error;
    return response;
}

function createJob(type: JobType, request: EvalRequest): JobRecord {
    cleanupJobs();
    if (queuedCount() >= MAX_QUEUED_JOBS) {
        throw new ApiError(429, "job queue is full; try again later");
    }
    if (jobs.size >= MAX_JOBS) {
        throw new ApiError(429, "job store is full; try again later");
    }

    const job: JobRecord = {
        id: randomBytes(16).toString("hex"),
        type,
        status: "queued",
        request,
        createdAt: Date.now(),
    };
    jobs.set(job.id, job);

    enqueue(async () => {
        job.status = "running";
        job.startedAt = Date.now();
        try {
            if (job.type === "evaluate") {
                const result = await runMtce(request, request.algorithm);
                job.result = resultJson(request.algorithm, request, result);
            } else {
                job.result = await executeCompare(request);
            }
            job.status = "succeeded";
        } catch (error) {
            job.status = "failed";
            job.error = error instanceof Error ? error.message : "internal error";
        } finally {
            job.finishedAt = Date.now();
            cleanupJobs();
        }
    });

    return job;
}

function healthJson(): Record<string, unknown> {
    cleanupJobs();
    return {
        ok: true,
        status: "ok",
        service: "mtce-server",
        version: VERSION,
        api_style: "async-jobs",
        algorithms: [...ALLOWED_ALGORITHMS],
        default_algorithm: "fast",
        binary: {
            path: MTCE_BIN,
            available: existsSync(MTCE_BIN),
        },
        threads_default: DEFAULT_THREADS,
        timeout_ms_default: DEFAULT_TIMEOUT_MS,
        auth_required: API_KEY.length > 0,
        queue: {
            running: [...jobs.values()].filter((job) => job.status === "running").length,
            queued: queuedCount(),
            max_queued: MAX_QUEUED_JOBS,
            jobs_retained: jobs.size,
        },
    };
}

function rootJson(): Record<string, unknown> {
    return {
        ok: true,
        service: "mtce-server",
        version: VERSION,
        api_style: "async-jobs",
        endpoints: [
            { method: "GET", path: "/health" },
            { method: "GET", path: "/" },
            { method: "GET", path: "/algorithms" },
            { method: "POST", path: "/jobs/evaluate" },
            { method: "POST", path: "/jobs/compare" },
            { method: "GET", path: "/jobs/:id" },
            { method: "GET", path: "/jobs/:id/result" },
        ],
    };
}

function algorithmsJson(): Record<string, unknown> {
    return {
        ok: true,
        default: "fast",
        algorithms: [
            { name: "naive", description: "Original exhaustive evaluator over all valid charm combinations." },
            { name: "fast", description: "Exact branch-and-bound evaluator with dominance pruning and sparse incremental scoring." },
        ],
    };
}

function sendJson(
    res: http.ServerResponse,
    status: number,
    body: Record<string, unknown> | unknown[],
    extraHeaders: Record<string, string> = {}
): void {
    const text = JSON.stringify(body);
    res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(text),
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "content-type, authorization",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        ...extraHeaders,
    });
    res.end(text);
}

async function readBody(req: http.IncomingMessage): Promise<string> {
    return await new Promise<string>((resolvePromise, rejectPromise) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let rejected = false;
        req.on("data", (chunk: Buffer) => {
            if (rejected) return;
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                rejected = true;
                rejectPromise(new ApiError(413, `request body exceeds ${MAX_BODY_BYTES} bytes`));
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            if (!rejected) resolvePromise(Buffer.concat(chunks).toString("utf8"));
        });
        req.on("error", (error) => {
            if (!rejected) rejectPromise(error);
        });
    });
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
    const rawBody = await readBody(req);
    try {
        return JSON.parse(rawBody);
    } catch {
        throw new ApiError(400, "request body is not valid JSON");
    }
}

const server = http.createServer(async (req, res) => {
    const started = performance.now();
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const path = url.pathname;
    const prefix = publicPrefix(req);
    let status = 500;

    try {
        if (method === "OPTIONS") {
            status = 204;
            res.writeHead(status, {
                "access-control-allow-origin": "*",
                "access-control-allow-headers": "content-type, authorization",
                "access-control-allow-methods": "GET, POST, OPTIONS",
            });
            res.end();
            return;
        }

        if (API_KEY.length > 0 && path !== "/health" && req.headers.authorization !== `Bearer ${API_KEY}`) {
            throw new ApiError(401, "missing or invalid bearer token");
        }

        if (method === "GET" && path === "/health") {
            status = 200;
            sendJson(res, status, healthJson());
            return;
        }
        if (method === "GET" && path === "/") {
            status = 200;
            sendJson(res, status, rootJson());
            return;
        }
        if (method === "GET" && path === "/algorithms") {
            status = 200;
            sendJson(res, status, algorithmsJson());
            return;
        }

        if (path === "/evaluate" || path === "/compare") {
            throw new ApiError(
                410,
                "synchronous evaluation endpoints are disabled; create a job with POST /jobs/evaluate or POST /jobs/compare and poll GET /jobs/:id"
            );
        }

        if (path === "/jobs/evaluate" || path === "/jobs/compare") {
            if (method !== "POST") throw new ApiError(405, `${path} requires POST`);
            const compareMode = path === "/jobs/compare";
            const body = await readJsonBody(req);
            const request = parseRequest(body, compareMode);
            const job = createJob(compareMode ? "compare" : "evaluate", request);
            status = 202;
            sendJson(res, status, jobStatusJson(job, prefix), {
                location: `${prefix}/jobs/${job.id}`,
                "retry-after": "1",
            });
            return;
        }

        const jobMatch = /^\/jobs\/([0-9a-f]+)(\/result)?$/.exec(path);
        if (jobMatch) {
            if (method !== "GET") throw new ApiError(405, "job lookup requires GET");
            cleanupJobs();
            const job = jobs.get(jobMatch[1]);
            if (!job) throw new ApiError(404, "job not found");
            if (jobMatch[2] === undefined) {
                status = 200;
                sendJson(res, status, jobStatusJson(job, prefix));
                return;
            }
            if (job.status === "queued" || job.status === "running") {
                status = 202;
                sendJson(res, status, jobStatusJson(job, prefix), { "retry-after": "1" });
                return;
            }
            if (job.status === "failed") {
                status = 200;
                sendJson(res, status, {
                    ok: false,
                    job_id: job.id,
                    status: job.status,
                    error: job.error ?? "job failed",
                });
                return;
            }
            status = 200;
            sendJson(res, status, {
                ok: true,
                job_id: job.id,
                status: job.status,
                result: job.result,
            });
            return;
        }

        throw new ApiError(404, "not found");
    } catch (error) {
        const apiError = error instanceof ApiError ? error : new ApiError(500, error instanceof Error ? error.message : "internal error");
        status = apiError.status;
        if (!res.headersSent) {
            sendJson(res, status, { ok: false, error: apiError.message });
        }
    } finally {
        const elapsed = (performance.now() - started).toFixed(1);
        console.error(`${method} ${path} -> ${status} (${elapsed} ms)`);
    }
});

server.listen(PORT, HOST, () => {
    console.log(`mtce-server v${VERSION} listening on http://${HOST}:${PORT}`);
    console.log(`evaluator binary: ${MTCE_BIN}${existsSync(MTCE_BIN) ? "" : " (NOT FOUND - build mtce first or set MTCE_BIN)"}`);
    console.log("API style: async jobs (POST /jobs/evaluate | /jobs/compare, poll GET /jobs/:id)");
    if (API_KEY.length > 0) console.log("API key auth enabled for all endpoints except /health");
});
