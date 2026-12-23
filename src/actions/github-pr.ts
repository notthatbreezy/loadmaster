import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { JsonObject } from "../definition/types.js";
import { sleepUntil, WaitAbortedError } from "../scheduling/schedule.js";

export interface PullRequestTarget {
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly canonicalUrl: string;
}

const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const ENTERPRISE_CLOUD_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com$/i;
const SLUG_RE = /^[A-Za-z0-9._-]+$/;
const HEAD_SHA_RE = /^[0-9a-f]{7,64}$/i;

export const DEFAULT_ALLOWED_GH_HOSTS: readonly string[] = ["github.com"];

export function resolveAllowedGitHubHosts(explicit?: readonly string[]): readonly string[] {
  const rawList =
    explicit ??
    (process.env.LOADMASTER_ALLOWED_GH_HOSTS !== undefined
      ? process.env.LOADMASTER_ALLOWED_GH_HOSTS.split(",").map((h) => h.trim()).filter(Boolean)
      : DEFAULT_ALLOWED_GH_HOSTS);
  const normalized: string[] = [];
  for (const h of rawList) {
    const lower = h.toLowerCase();
    if (!HOST_RE.test(lower)) throw new Error(`Invalid hostname in LOADMASTER_ALLOWED_GH_HOSTS: "${h}".`);
    if (!normalized.includes(lower)) {
      normalized.push(lower);
    }
  }
  return normalized;
}

/**
 * Parse and validate a canonical HTTPS GitHub or GitHub Enterprise PR URL.
 * Rejects non-HTTPS schemes, disallowed hostnames, shell metacharacters, or malformed paths.
 */
export function parsePullRequestUrl(
  rawUrl: string,
  allowedHosts?: readonly string[],
): { ok: true; target: PullRequestTarget } | { ok: false; error: string } {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: `Invalid PR URL: "${rawUrl}".` };
  }

  if (url.protocol !== "https:") {
    return { ok: false, error: `PR URL must use https://, got "${url.protocol}".` };
  }
  if (url.username || url.password || url.port) {
    return { ok: false, error: "PR URL must not contain credentials or a nonstandard port." };
  }
  const hostname = url.hostname.toLowerCase();
  if (!HOST_RE.test(hostname)) {
    return { ok: false, error: `Invalid GitHub hostname "${url.hostname}".` };
  }
  let allowed: readonly string[];
  try {
    allowed = resolveAllowedGitHubHosts(allowedHosts);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const usesDefaults = allowedHosts === undefined && process.env.LOADMASTER_ALLOWED_GH_HOSTS === undefined;
  if (!allowed.includes(hostname) && !(usesDefaults && ENTERPRISE_CLOUD_HOST_RE.test(hostname))) {
    return {
      ok: false,
      error: `GitHub hostname "${hostname}" is not in allowed hosts [${allowed.join(", ")}${usesDefaults ? ", <tenant>.ghe.com" : ""}]. Custom exact-host policy can be set with LOADMASTER_ALLOWED_GH_HOSTS.`,
    };
  }

  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 4 || parts[2] !== "pull") {
    return {
      ok: false,
      error: `Expected PR URL path "/<owner>/<repo>/pull/<number>", got "${url.pathname}".`,
    };
  }

  const owner = parts[0]!;
  const repo = parts[1]!;
  const prNum = Number(parts[3]);
  if (!SLUG_RE.test(owner) || !SLUG_RE.test(repo) || !/^\d+$/.test(parts[3]!) || !Number.isSafeInteger(prNum) || prNum < 1) {
    return { ok: false, error: `Invalid owner, repo, or PR number in "${rawUrl}".` };
  }

  return {
    ok: true,
    target: {
      host: hostname,
      owner,
      repo,
      prNumber: prNum,
      canonicalUrl: `https://${hostname}/${owner}/${repo}/pull/${prNum}`,
    },
  };
}

export interface ReviewThreadItem {
  readonly id: string;
  readonly isResolved: boolean;
}

export interface GitHubApiClient {
  getJson<T = unknown>(host: string, endpoint: string, signal?: AbortSignal): Promise<T>;
  getPaginatedArray<T = Record<string, unknown>>(
    host: string,
    endpoint: string,
    signal?: AbortSignal,
  ): Promise<T[]>;
  getReviewThreads?(
    host: string,
    owner: string,
    repo: string,
    prNumber: number,
    signal?: AbortSignal,
  ): Promise<ReviewThreadItem[]>;
}

const REVIEW_THREADS_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $endCursor) {
        nodes { id isResolved }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`.trim();

/**
 * Default read-only GitHub/GHE client using `gh api --hostname <host>` via
 * argument-array `execFile` (zero shell interpolation, no token printing).
 */
export class GhCliApiClient implements GitHubApiClient {
  private readonly execGh: (args: readonly string[], signal?: AbortSignal) => Promise<string>;

  constructor(execGh: (args: readonly string[], signal?: AbortSignal) => Promise<string> = runGh) {
    this.execGh = execGh;
  }

  async getJson<T = unknown>(host: string, endpoint: string, signal?: AbortSignal): Promise<T> {
    const stdout = await this.execGh(["api", "--hostname", host, "-X", "GET", endpoint], signal);
    return JSON.parse(stdout) as T;
  }

  async getPaginatedArray<T = Record<string, unknown>>(
    host: string,
    endpoint: string,
    signal?: AbortSignal,
  ): Promise<T[]> {
    const sep = endpoint.includes("?") ? "&" : "?";
    const stdout = await this.execGh(
      ["api", "--hostname", host, "-X", "GET", "--paginate", "--slurp", `${endpoint}${sep}per_page=100`],
      signal,
    );
    const parsed = JSON.parse(stdout) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error(`Expected paginated JSON array from "${endpoint}", got ${typeof parsed}.`);
    }
    // `--slurp` wraps each page array inside an outer array.
    const flat: T[] = [];
    for (const page of parsed) {
      if (Array.isArray(page)) {
        for (const item of page) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            throw new Error(`Malformed non-object item in paginated response from "${endpoint}".`);
          }
          flat.push(item as T);
        }
      } else if (page && typeof page === "object") {
        flat.push(page as T);
      } else {
        throw new Error(`Malformed page element in paginated response from "${endpoint}".`);
      }
    }
    return flat;
  }

  async getReviewThreads(
    host: string,
    owner: string,
    repo: string,
    prNumber: number,
    signal?: AbortSignal,
  ): Promise<ReviewThreadItem[]> {
    const MAX_PAGES = 200;
    const threads: ReviewThreadItem[] = [];
    let cursor: string | null = null;
    const seenCursors = new Set<string>();

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const args = [
        "api",
        "graphql",
        "--hostname",
        host,
        "-f",
        `query=${REVIEW_THREADS_QUERY}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${repo}`,
        "-F",
        `number=${prNumber}`,
      ];
      if (cursor) {
        args.push("-f", `endCursor=${cursor}`);
      }
      const stdout = await this.execGh(args, signal);
      const parsed: unknown = JSON.parse(stdout);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("GraphQL reviewThreads response must be a JSON object.");
      }
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.errors) && obj.errors.length > 0) {
        const messages = obj.errors
          .map((e) =>
            e && typeof e === "object" && typeof (e as Record<string, unknown>).message === "string"
              ? String((e as Record<string, unknown>).message)
              : JSON.stringify(e),
          )
          .join("; ");
        throw new Error(`GraphQL reviewThreads query returned errors: ${messages}`);
      }

      const data = obj.data as Record<string, unknown> | undefined;
      const repository = data?.repository as Record<string, unknown> | undefined;
      const pullRequest = repository?.pullRequest as Record<string, unknown> | undefined;
      const conn = pullRequest?.reviewThreads as Record<string, unknown> | undefined;
      if (!conn || typeof conn !== "object" || Array.isArray(conn) || !Array.isArray(conn.nodes)) {
        throw new Error(
          `GraphQL reviewThreads response missing data.repository.pullRequest.reviewThreads.nodes for ${owner}/${repo}#${prNumber}.`,
        );
      }

      for (const node of conn.nodes) {
        if (
          !node ||
          typeof node !== "object" ||
          Array.isArray(node) ||
          typeof (node as Record<string, unknown>).id !== "string" ||
          typeof (node as Record<string, unknown>).isResolved !== "boolean"
        ) {
          throw new Error(
            `GraphQL reviewThreads returned malformed node for ${owner}/${repo}#${prNumber}.`,
          );
        }
        const typed = node as { id: string; isResolved: boolean };
        threads.push({ id: typed.id, isResolved: typed.isResolved });
      }

      const rawPageInfo = conn.pageInfo;
      if (
        !rawPageInfo ||
        typeof rawPageInfo !== "object" ||
        Array.isArray(rawPageInfo) ||
        typeof (rawPageInfo as Record<string, unknown>).hasNextPage !== "boolean"
      ) {
        throw new Error(
          `GraphQL reviewThreads response missing boolean pageInfo.hasNextPage for ${owner}/${repo}#${prNumber}.`,
        );
      }
      const pageInfo = rawPageInfo as { hasNextPage: boolean; endCursor?: unknown };
      if (pageInfo.hasNextPage) {
        if (typeof pageInfo.endCursor !== "string" || pageInfo.endCursor.length === 0) {
          throw new Error(
            `GraphQL reviewThreads pagination reported hasNextPage=true without a non-empty endCursor for ${owner}/${repo}#${prNumber}.`,
          );
        }
        if (pageInfo.endCursor === cursor || seenCursors.has(pageInfo.endCursor)) {
          throw new Error(
            `GraphQL reviewThreads pagination cursor did not advance ("${pageInfo.endCursor}") for ${owner}/${repo}#${prNumber}.`,
          );
        }
        seenCursors.add(pageInfo.endCursor);
        cursor = pageInfo.endCursor;
      } else {
        return threads;
      }
    }

    throw new Error(
      `GraphQL reviewThreads pagination exceeded ${MAX_PAGES} pages while hasNextPage remained true for ${owner}/${repo}#${prNumber}.`,
    );
  }
}

function runGh(args: readonly string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "gh",
      [...args],
      {
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        signal,
      },
      (error, stdout, stderr) => {
        if (error) {
          if (
            signal?.aborted ||
            error.name === "AbortError" ||
            (error as { code?: unknown }).code === "ABORT_ERR"
          ) {
            reject(new WaitAbortedError("gh api cancelled by signal."));
            return;
          }
          const detail = stderr?.trim() || error.message;
          reject(new Error(`gh api failed: ${detail.slice(0, 400)}`));
          return;
        }
        resolve(stdout);
      },
    );
    void child;
  });
}

type ReadErrorClassification =
  | { readonly retryable: true; readonly kind: "transient_transport" | "transient_server" }
  | {
      readonly retryable: true;
      readonly kind: "rate_limited";
      readonly secondary: boolean;
      readonly retryAfterMs?: number;
    }
  | { readonly retryable: false; readonly kind: "aborted" | "non_retryable" };

export interface PollReadRetryOptions {
  readonly now?: () => number;
  readonly random?: () => number;
  readonly sleep?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
}

const POLL_MAX_ATTEMPTS = 4;
const POLL_BASE_DELAY_MS = 1_000;
const POLL_MAX_DELAY_MS = 15_000;
const POLL_RATE_LIMIT_BASE_DELAY_MS = 15_000;
const POLL_SECONDARY_RATE_LIMIT_DELAY_MS = 60_000;
const POLL_MAX_RATE_LIMIT_WAIT_MS = 65_000;
const POLL_JITTER_RATIO = 0.2;

const CERT_VALIDATION_RE =
  /x509:|tls: failed to verify certificate|certificate signed by unknown authority|certificate has expired|self[- ]signed certificate|unable to verify the first certificate|hostname_mismatch|err_tls_cert_altname_invalid|unable_to_verify_leaf_signature|depth_zero_self_signed_cert/i;

const MALFORMED_PAYLOAD_RE =
  /malformed (?:pr response|non-object item|page element)|expected paginated json array|graphql reviewthreads (?:response|returned malformed|pagination)|unexpected token|unexpected end of json/i;

const CLIENT_INPUT_ERROR_RE =
  /\b(?:http\s*(?:400|404|422)|400 bad request|404 not found|422 unprocessable)\b|invalid pr url|pr url must/i;

const RATE_LIMIT_RE =
  /\b(?:http\s*429|429 too many requests)\b|secondary rate limit|api rate limit exceeded|rate limit exceeded|rate_limited|abuse detection|retry-after:/i;

const SECONDARY_RATE_LIMIT_RE = /secondary rate limit|abuse detection/i;

const AUTH_OR_PERMISSION_RE =
  /\b(?:http\s*(?:401|403)|401 unauthorized|403 forbidden)\b|bad credentials|requires authentication|resource not accessible|gh auth login|not logged into|\bsaml\b|\bsso\b/i;

const TRANSIENT_SERVER_RE =
  /\b(?:http\s*50[0234]|500 internal server error|502 bad gateway|503 service unavailable|504 gateway timeout)\b|bad gateway|service unavailable|gateway timeout|something went wrong while executing your query/i;

const TRANSIENT_TRANSPORT_RE =
  /tls handshake timeout|i\/o timeout|context deadline exceeded|client\.timeout exceeded|connection reset|econnreset|connection refused|econnrefused|etimedout|timed out|eai_again|temporary failure in name resolution|broken pipe|\bepipe\b|socket hang up|unexpected eof|:\s*eof\b|http2:\s*(?:client connection lost|server sent goaway)|dial tcp|read tcp|write tcp/i;

function parseRateLimitDelayMs(message: string, nowMs: number): number | undefined {
  const retryAfterMatch = /retry-after:\s*([^\r\n;]+)/i.exec(message);
  if (retryAfterMatch) {
    const rawValue = retryAfterMatch[1]!.trim();
    if (/^\d+$/.test(rawValue)) {
      return Number(rawValue) * 1_000;
    }
    const parsedDateMs = Date.parse(rawValue);
    if (Number.isFinite(parsedDateMs)) {
      return Math.max(0, parsedDateMs - nowMs);
    }
  }
  const waitSecondsMatch = /wait\s+(\d+)\s*(?:s|sec|seconds?)\b/i.exec(message);
  if (waitSecondsMatch) {
    const seconds = Number(waitSecondsMatch[1]);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1_000;
    }
  }
  const resetEpochMatch = /x-ratelimit-reset:\s*(\d{9,11})/i.exec(message);
  if (resetEpochMatch) {
    const resetSec = Number(resetEpochMatch[1]);
    if (Number.isFinite(resetSec)) {
      return Math.max(0, resetSec * 1_000 - nowMs);
    }
  }
  return undefined;
}

function classifyGitHubReadError(
  err: unknown,
  signal: AbortSignal | undefined,
  nowMs: number,
): ReadErrorClassification {
  const message = err instanceof Error ? err.message : String(err);

  if (
    signal?.aborted ||
    err instanceof WaitAbortedError ||
    (err instanceof Error &&
      (err.name === "AbortError" || (err as { code?: unknown }).code === "ABORT_ERR")) ||
    /\b(?:operation was aborted|wait cancelled)\b/i.test(message)
  ) {
    return { retryable: false, kind: "aborted" };
  }

  // Certificate verification failures must fail fast even though they mention TLS.
  if (CERT_VALIDATION_RE.test(message)) {
    return { retryable: false, kind: "non_retryable" };
  }

  if (err instanceof SyntaxError || MALFORMED_PAYLOAD_RE.test(message)) {
    return { retryable: false, kind: "non_retryable" };
  }

  if (CLIENT_INPUT_ERROR_RE.test(message)) {
    return { retryable: false, kind: "non_retryable" };
  }

  // Check rate limits before HTTP 403 auth errors because GitHub uses 403 for rate limits.
  if (RATE_LIMIT_RE.test(message)) {
    const retryAfterMs = parseRateLimitDelayMs(message, nowMs);
    return {
      retryable: true,
      kind: "rate_limited",
      secondary: SECONDARY_RATE_LIMIT_RE.test(message),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  if (AUTH_OR_PERMISSION_RE.test(message)) {
    return { retryable: false, kind: "non_retryable" };
  }

  if (TRANSIENT_SERVER_RE.test(message)) {
    return { retryable: true, kind: "transient_server" };
  }

  if (TRANSIENT_TRANSPORT_RE.test(message)) {
    return { retryable: true, kind: "transient_transport" };
  }

  return { retryable: false, kind: "non_retryable" };
}

function planRetryDelay(
  classification: Extract<ReadErrorClassification, { retryable: true }>,
  attemptNumber: number,
  nowMs: number,
  random: () => number,
): { readonly retry: true; readonly delayMs: number } | { readonly retry: false; readonly reason: string } {
  const jitterFraction = POLL_JITTER_RATIO * Math.max(0, Math.min(1, random()));

  if (classification.kind === "rate_limited") {
    if (classification.retryAfterMs !== undefined) {
      if (classification.retryAfterMs > POLL_MAX_RATE_LIMIT_WAIT_MS) {
        const waitSec = Math.ceil(classification.retryAfterMs / 1_000);
        const retryAtIso = new Date(nowMs + classification.retryAfterMs).toISOString();
        return {
          retry: false,
          reason: `server requested retry after ${waitSec}s (${retryAtIso}), exceeding the ${Math.floor(POLL_MAX_RATE_LIMIT_WAIT_MS / 1_000)}s in-poll wait budget`,
        };
      }
      // Never retry earlier than the server-indicated lower bound.
      const lowerBoundMs = Math.max(classification.retryAfterMs, POLL_BASE_DELAY_MS);
      const jitter = Math.floor(lowerBoundMs * jitterFraction);
      return {
        retry: true,
        delayMs: Math.max(lowerBoundMs, Math.min(lowerBoundMs + jitter, POLL_MAX_RATE_LIMIT_WAIT_MS)),
      };
    }

    if (classification.secondary) {
      // GitHub's secondary rate-limit guidance requires waiting at least 1 minute before retrying.
      if (attemptNumber > 1) {
        return {
          retry: false,
          reason: "secondary rate limit persisted after 60s wait",
        };
      }
      const jitter = Math.floor(POLL_SECONDARY_RATE_LIMIT_DELAY_MS * jitterFraction);
      return {
        retry: true,
        delayMs: Math.min(POLL_SECONDARY_RATE_LIMIT_DELAY_MS + jitter, POLL_MAX_RATE_LIMIT_WAIT_MS),
      };
    }

    const base = POLL_RATE_LIMIT_BASE_DELAY_MS * 2 ** Math.max(0, attemptNumber - 1);
    if (base > POLL_MAX_RATE_LIMIT_WAIT_MS) {
      return {
        retry: false,
        reason: "rate limit backoff exceeded in-poll wait budget",
      };
    }
    const jitter = Math.floor(base * jitterFraction);
    return {
      retry: true,
      delayMs: Math.min(base + jitter, POLL_MAX_RATE_LIMIT_WAIT_MS),
    };
  }

  const base = Math.min(POLL_BASE_DELAY_MS * 2 ** Math.max(0, attemptNumber - 1), POLL_MAX_DELAY_MS);
  const jitter = Math.floor(base * jitterFraction);
  return {
    retry: true,
    delayMs: Math.min(base + jitter, POLL_MAX_DELAY_MS),
  };
}

async function defaultPollRetrySleep(
  delayMs: number,
  signal: AbortSignal | undefined,
  now: () => number,
): Promise<void> {
  if (signal?.aborted) {
    throw new WaitAbortedError("GitHub poll retry cancelled.");
  }
  if (delayMs <= 0) {
    return;
  }
  await sleepUntil(now() + delayMs, { signal, now });
}

async function withTransientReadRetry<T>(
  operation: string,
  fn: (attemptSignal?: AbortSignal) => Promise<T>,
  signal: AbortSignal | undefined,
  options?: PollReadRetryOptions,
): Promise<T> {
  const now = options?.now ?? (() => Date.now());
  const random = options?.random ?? Math.random;
  const sleep =
    options?.sleep ?? ((delayMs: number, s?: AbortSignal) => defaultPollRetrySleep(delayMs, s, now));

  for (let attempt = 1; attempt <= POLL_MAX_ATTEMPTS; attempt += 1) {
    if (signal?.aborted) {
      throw new WaitAbortedError(`GitHub PR poll read "${operation}" cancelled.`);
    }
    try {
      return await fn(signal);
    } catch (err) {
      const nowMs = now();
      const classification = classifyGitHubReadError(err, signal, nowMs);
      if (!classification.retryable) {
        if (classification.kind === "aborted") {
          throw err instanceof WaitAbortedError
            ? err
            : new WaitAbortedError(`GitHub PR poll read "${operation}" cancelled.`);
        }
        throw err;
      }

      const detail = err instanceof Error ? err.message : String(err);
      if (attempt >= POLL_MAX_ATTEMPTS) {
        throw new Error(
          `GitHub PR poll read "${operation}" failed after ${attempt} attempts (${classification.kind}): ${detail}`,
        );
      }

      const plan = planRetryDelay(classification, attempt, nowMs, random);
      if (!plan.retry) {
        throw new Error(
          `GitHub PR poll read "${operation}" aborted retry on attempt ${attempt} (${classification.kind}; ${plan.reason}): ${detail}`,
        );
      }

      await sleep(plan.delayMs, signal);
    }
  }

  /* istanbul ignore next -- loop always returns or throws */
  throw new Error(`GitHub PR poll read "${operation}" exhausted retries.`);
}

export interface DiscussionItem {
  readonly id?: number | string;
  readonly updated_at?: string;
  readonly submitted_at?: string;
  readonly body?: string | null;
  readonly state?: string;
  readonly user?: { readonly login?: string } | null;
  readonly path?: string;
  readonly in_reply_to_id?: number;
}

/**
 * Compute a deterministic fingerprint over all PR discussion items (issue comments,
 * inline review comments, and reviews) including IDs, timestamps, states, and body hashes.
 * Detects edits, state changes, and deletions even when comment count stays constant.
 */
export function computeDiscussionFingerprint(params: {
  readonly issueComments: readonly DiscussionItem[];
  readonly reviewComments: readonly DiscussionItem[];
  readonly reviews: readonly DiscussionItem[];
  readonly reviewThreads?: readonly ReviewThreadItem[];
}): string {
  const entries: string[] = [];

  const pushItems = (prefix: string, items: readonly DiscussionItem[]) => {
    for (const item of items) {
      const id = String(item.id ?? "");
      const ts = item.updated_at ?? item.submitted_at ?? "";
      const state = item.state ?? "";
      const bodyHash = createHash("sha256")
        .update(String(item.body ?? ""), "utf8")
        .digest("hex")
        .slice(0, 12);
      entries.push(`${prefix}:${id}:${ts}:${state}:${bodyHash}`);
    }
  };

  pushItems("ic", params.issueComments);
  pushItems("rc", params.reviewComments);
  pushItems("rv", params.reviews);
  for (const thread of params.reviewThreads ?? []) {
    entries.push(`rt:${thread.id}:${thread.isResolved ? "1" : "0"}`);
  }
  entries.sort();

  return createHash("sha256").update(entries.join("\n"), "utf8").digest("hex").slice(0, 20);
}

export interface PullRequestHeadInfo {
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly canonicalUrl: string;
  readonly headSha: string;
  readonly title: string;
  readonly state: string;
  readonly merged: boolean;
}

export async function fetchPullRequestHead(
  prUrl: string,
  client: GitHubApiClient,
  signal?: AbortSignal,
  allowedHosts?: readonly string[],
): Promise<PullRequestHeadInfo> {
  const parsedUrl = parsePullRequestUrl(prUrl, allowedHosts);
  if (!parsedUrl.ok) {
    throw new Error(parsedUrl.error);
  }
  const { host, owner, repo, prNumber, canonicalUrl } = parsedUrl.target;

  const pr = await client.getJson<{
    state?: string;
    merged?: boolean;
    title?: string;
    head?: { sha?: string };
  }>(host, `repos/${owner}/${repo}/pulls/${prNumber}`, signal);

  if (!pr || typeof pr !== "object" || typeof pr.head?.sha !== "string" || !HEAD_SHA_RE.test(pr.head.sha)) {
    throw new Error(
      `Malformed PR response from ${host} for ${owner}/${repo}#${prNumber}: missing or invalid hex head.sha.`,
    );
  }

  return {
    host,
    owner,
    repo,
    prNumber,
    canonicalUrl,
    headSha: pr.head.sha,
    title: String(pr.title ?? `PR #${prNumber}`),
    state: String(pr.state ?? "open").toLowerCase(),
    merged: Boolean(pr.merged),
  };
}

export interface PollPullRequestResult {
  readonly outcome: "unchanged" | "updated" | "closed";
  readonly output: JsonObject;
}

export type PrCiState = "passing" | "failing" | "pending" | "none" | "unknown";
export type PrConflictState = "clean" | "conflicting" | "unknown";
export type PrReadinessState = "ready" | "not_ready" | "unknown";

export interface PullRequestSignalSnapshot {
  readonly canonicalUrl: string;
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly prTitle: string;
  readonly prState: string;
  readonly merged: boolean;
  readonly draft: boolean | null;
  readonly mergeable: boolean | null;
  readonly mergeableState: string | null;
  readonly headSha: string;
  readonly discussionFingerprint: string;
  readonly totalComments: number;
  readonly totalReviews: number;
  readonly totalReviewThreads: number;
  readonly unresolvedReviewThreads: number;
  readonly ciState: PrCiState;
  readonly ciFingerprint: string;
  readonly conflictState: PrConflictState;
  readonly readinessState: PrReadinessState;
}

const FAILING_CHECK_CONCLUSIONS = new Set<string>([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
  "stale",
]);

const NOT_READY_MERGEABLE_STATES = new Set<string>([
  "dirty",
  "blocked",
  "behind",
  "unstable",
  "draft",
]);

export function deriveConflictState(
  mergeable: boolean | null,
  mergeableState: string | null,
): PrConflictState {
  if (mergeable === false || mergeableState === "dirty") {
    return "conflicting";
  }
  if (mergeable === true && mergeableState !== "dirty") {
    return "clean";
  }
  return "unknown";
}

/**
 * Derive merge readiness strictly from positively-known signals.
 * Invariant: unknown or missing GitHub data MUST NEVER claim `"ready"`.
 */
export function deriveReadinessState(params: {
  readonly open: boolean;
  readonly draft: boolean | null;
  readonly conflictState: PrConflictState;
  readonly mergeableState: string | null;
  readonly ciEnabled: boolean;
  readonly ciState: PrCiState;
  readonly unresolvedReviewThreads: number;
}): PrReadinessState {
  if (!params.open) return "not_ready";
  // Definite blockers take precedence over unknown fields.
  if (params.draft === true) return "not_ready";
  if (params.conflictState === "conflicting") return "not_ready";
  if (params.mergeableState !== null && NOT_READY_MERGEABLE_STATES.has(params.mergeableState)) {
    return "not_ready";
  }
  if (params.unresolvedReviewThreads > 0) return "not_ready";
  if (params.ciEnabled && (params.ciState === "failing" || params.ciState === "pending")) {
    return "not_ready";
  }

  // Every required readiness signal must be positively known to claim "ready".
  if (params.draft !== false) return "unknown";
  if (params.conflictState !== "clean") return "unknown";
  if (params.mergeableState !== "clean") return "unknown";
  if (params.ciEnabled && params.ciState !== "passing" && params.ciState !== "none") {
    return "unknown";
  }

  return "ready";
}

export async function fetchCommitCiStatus(
  host: string,
  owner: string,
  repo: string,
  headSha: string,
  client: GitHubApiClient,
  signal?: AbortSignal,
): Promise<{ readonly ciState: PrCiState; readonly ciFingerprint: string }> {
  try {
    const [checkRunsResp, statusResp] = await Promise.all([
      client.getJson<{
        total_count?: unknown;
        check_runs?: unknown;
      }>(host, `repos/${owner}/${repo}/commits/${headSha}/check-runs?per_page=100`, signal),
      client.getJson<{
        state?: unknown;
        total_count?: unknown;
        statuses?: unknown;
      }>(host, `repos/${owner}/${repo}/commits/${headSha}/status`, signal),
    ]);

    const checkRuns = Array.isArray(checkRunsResp?.check_runs) ? checkRunsResp.check_runs : null;
    const classicStatuses = Array.isArray(statusResp?.statuses) ? statusResp.statuses : null;
    if (!checkRuns && !classicStatuses) {
      return { ciState: "unknown", ciFingerprint: "unknown" };
    }

    let hasFailing = false;
    let hasPending = false;
    let totalChecks = 0;
    const fpEntries: string[] = [];

    for (const run of checkRuns ?? []) {
      if (!run || typeof run !== "object" || Array.isArray(run)) continue;
      const r = run as Record<string, unknown>;
      const name = typeof r.name === "string" ? r.name : String(r.id ?? "");
      const status = typeof r.status === "string" ? r.status.toLowerCase() : "unknown";
      const conclusion =
        typeof r.conclusion === "string" ? r.conclusion.toLowerCase() : "";
      totalChecks += 1;
      if (status !== "completed") {
        hasPending = true;
      } else if (FAILING_CHECK_CONCLUSIONS.has(conclusion)) {
        hasFailing = true;
      }
      fpEntries.push(`cr:${name}:${status}:${conclusion}`);
    }

    const classicTotal =
      typeof statusResp?.total_count === "number"
        ? statusResp.total_count
        : (classicStatuses?.length ?? 0);
    const classicState =
      typeof statusResp?.state === "string" ? statusResp.state.toLowerCase() : "";
    if (classicTotal > 0) {
      totalChecks += classicTotal;
      if (classicState === "failure" || classicState === "error") {
        hasFailing = true;
      } else if (classicState === "pending") {
        hasPending = true;
      }
      for (const st of classicStatuses ?? []) {
        if (!st || typeof st !== "object" || Array.isArray(st)) continue;
        const s = st as Record<string, unknown>;
        const ctx = typeof s.context === "string" ? s.context : "";
        const state = typeof s.state === "string" ? s.state.toLowerCase() : "";
        fpEntries.push(`st:${ctx}:${state}`);
      }
    }

    let ciState: PrCiState;
    if (hasFailing) {
      ciState = "failing";
    } else if (hasPending) {
      ciState = "pending";
    } else if (totalChecks > 0) {
      ciState = "passing";
    } else {
      ciState = "none";
    }

    fpEntries.sort();
    const hash = createHash("sha256")
      .update(`${ciState}\n${fpEntries.join("\n")}`, "utf8")
      .digest("hex")
      .slice(0, 16);
    return { ciState, ciFingerprint: `${ciState}:${hash}` };
  } catch {
    return { ciState: "unknown", ciFingerprint: "unknown" };
  }
}

export async function fetchPullRequestSignalSnapshot(
  params: {
    readonly prUrl: string;
    readonly includeCi: boolean;
    readonly includeReadiness: boolean;
    readonly allowedHosts?: readonly string[];
  },
  client: GitHubApiClient,
  signal?: AbortSignal,
): Promise<PullRequestSignalSnapshot> {
  const parsedUrl = parsePullRequestUrl(params.prUrl, params.allowedHosts);
  if (!parsedUrl.ok) {
    throw new Error(parsedUrl.error);
  }
  const { host, owner, repo, prNumber, canonicalUrl } = parsedUrl.target;

  const pr = await client.getJson<{
    state?: string;
    merged?: boolean;
    draft?: boolean;
    mergeable?: boolean | null;
    mergeable_state?: string;
    title?: string;
    head?: { sha?: string };
  }>(host, `repos/${owner}/${repo}/pulls/${prNumber}`, signal);

  if (!pr || typeof pr !== "object" || typeof pr.head?.sha !== "string" || !HEAD_SHA_RE.test(pr.head.sha)) {
    throw new Error(
      `Malformed PR response from ${host} for ${owner}/${repo}#${prNumber}: missing or invalid hex head.sha.`,
    );
  }

  const prState = String(pr.state ?? "open").toLowerCase();
  const merged = Boolean(pr.merged);
  const open = !merged && prState === "open";
  const headSha = pr.head.sha;
  const prTitle = String(pr.title ?? `PR #${prNumber}`);
  const draft = typeof pr.draft === "boolean" ? pr.draft : null;
  const mergeable = typeof pr.mergeable === "boolean" ? pr.mergeable : null;
  const mergeableState =
    typeof pr.mergeable_state === "string" && pr.mergeable_state.trim().length > 0
      ? pr.mergeable_state.trim().toLowerCase()
      : null;

  const needCi = open && (params.includeCi || params.includeReadiness);
  const [issueComments, reviewComments, reviews, reviewThreads, ciResult] = await Promise.all([
    client.getPaginatedArray<DiscussionItem>(host, `repos/${owner}/${repo}/issues/${prNumber}/comments`, signal),
    client.getPaginatedArray<DiscussionItem>(host, `repos/${owner}/${repo}/pulls/${prNumber}/comments`, signal),
    client.getPaginatedArray<DiscussionItem>(host, `repos/${owner}/${repo}/pulls/${prNumber}/reviews`, signal),
    client.getReviewThreads
      ? client.getReviewThreads(host, owner, repo, prNumber, signal)
      : Promise.resolve<ReviewThreadItem[]>([]),
    needCi
      ? fetchCommitCiStatus(host, owner, repo, headSha, client, signal)
      : Promise.resolve<{ ciState: PrCiState; ciFingerprint: string }>({
          ciState: "unknown",
          ciFingerprint: "unknown",
        }),
  ]);

  const discussionFingerprint = computeDiscussionFingerprint({
    issueComments,
    reviewComments,
    reviews,
    reviewThreads,
  });

  const unresolvedReviewThreads = reviewThreads.filter((t) => !t.isResolved).length;
  const conflictState = deriveConflictState(mergeable, mergeableState);
  const readinessState = deriveReadinessState({
    open,
    draft,
    conflictState,
    mergeableState,
    ciEnabled: needCi,
    ciState: ciResult.ciState,
    unresolvedReviewThreads,
  });

  return {
    canonicalUrl,
    host,
    owner,
    repo,
    prNumber,
    prTitle,
    prState,
    merged,
    draft,
    mergeable,
    mergeableState,
    headSha,
    discussionFingerprint,
    totalComments: issueComments.length + reviewComments.length,
    totalReviews: reviews.length,
    totalReviewThreads: reviewThreads.length,
    unresolvedReviewThreads,
    ciState: ciResult.ciState,
    ciFingerprint: ciResult.ciFingerprint,
    conflictState,
    readinessState,
  };
}

export async function pollPullRequest(
  params: {
    readonly prUrl: string;
    readonly cursorHeadSha: string;
    readonly cursorFingerprint: string;
    readonly allowedHosts?: readonly string[];
  },
  client: GitHubApiClient,
  signal?: AbortSignal,
  retryOptions?: PollReadRetryOptions,
): Promise<PollPullRequestResult> {
  const parsedUrl = parsePullRequestUrl(params.prUrl, params.allowedHosts);
  if (!parsedUrl.ok) {
    throw new Error(parsedUrl.error);
  }
  const { host, owner, repo, prNumber, canonicalUrl } = parsedUrl.target;

  const pr = await withTransientReadRetry(
    `pulls/${prNumber}`,
    (attemptSignal) =>
      client.getJson<{
        state?: string;
        merged?: boolean;
        title?: string;
        head?: { sha?: string };
        base?: { ref?: string };
        comments?: number;
        review_comments?: number;
      }>(host, `repos/${owner}/${repo}/pulls/${prNumber}`, attemptSignal),
    signal,
    retryOptions,
  );

  if (!pr || typeof pr !== "object" || typeof pr.head?.sha !== "string" || !HEAD_SHA_RE.test(pr.head.sha)) {
    throw new Error(
      `Malformed PR response from ${host} for ${owner}/${repo}#${prNumber}: missing or invalid hex head.sha.`,
    );
  }

  const prState = String(pr.state ?? "open").toLowerCase();
  const merged = Boolean(pr.merged);
  const headSha = pr.head.sha;
  const prTitle = String(pr.title ?? `PR #${prNumber}`);

  // Link a child AbortController to the caller's signal so if one concurrent discussion read fails
  // terminally, sibling retry backoffs stop immediately instead of leaving dangling timers.
  const discussionAbort = new AbortController();
  const onParentAbort = () => discussionAbort.abort();
  if (signal?.aborted) {
    discussionAbort.abort();
  } else {
    signal?.addEventListener("abort", onParentAbort, { once: true });
  }

  let firstNonAbortError: unknown;
  const runDiscussionRead = <T>(operation: string, fn: (attemptSignal?: AbortSignal) => Promise<T>): Promise<T> =>
    withTransientReadRetry(operation, fn, discussionAbort.signal, retryOptions).catch((err) => {
      if (!signal?.aborted && !(err instanceof WaitAbortedError) && firstNonAbortError === undefined) {
        firstNonAbortError = err;
      }
      if (!discussionAbort.signal.aborted) {
        discussionAbort.abort();
      }
      throw err;
    });

  let issueComments: DiscussionItem[];
  let reviewComments: DiscussionItem[];
  let reviews: DiscussionItem[];
  let reviewThreads: ReviewThreadItem[];
  try {
    [issueComments, reviewComments, reviews, reviewThreads] = await Promise.all([
      runDiscussionRead(`issues/${prNumber}/comments`, (attemptSignal) =>
        client.getPaginatedArray<DiscussionItem>(
          host,
          `repos/${owner}/${repo}/issues/${prNumber}/comments`,
          attemptSignal,
        ),
      ),
      runDiscussionRead(`pulls/${prNumber}/comments`, (attemptSignal) =>
        client.getPaginatedArray<DiscussionItem>(
          host,
          `repos/${owner}/${repo}/pulls/${prNumber}/comments`,
          attemptSignal,
        ),
      ),
      runDiscussionRead(`pulls/${prNumber}/reviews`, (attemptSignal) =>
        client.getPaginatedArray<DiscussionItem>(
          host,
          `repos/${owner}/${repo}/pulls/${prNumber}/reviews`,
          attemptSignal,
        ),
      ),
      client.getReviewThreads
        ? runDiscussionRead(`pulls/${prNumber}/reviewThreads`, (attemptSignal) =>
            client.getReviewThreads!(host, owner, repo, prNumber, attemptSignal),
          )
        : Promise.resolve<ReviewThreadItem[]>([]),
    ]);
  } catch (err) {
    if (!signal?.aborted && firstNonAbortError !== undefined) {
      throw firstNonAbortError;
    }
    throw err;
  } finally {
    signal?.removeEventListener("abort", onParentAbort);
  }

  const discussionFingerprint = computeDiscussionFingerprint({
    issueComments,
    reviewComments,
    reviews,
    reviewThreads,
  });

  const totalComments = issueComments.length + reviewComments.length;
  const totalReviews = reviews.length;
  const resolvedThreads = reviewThreads.filter((t) => t.isResolved).length;

  const basePayload: JsonObject = {
    prUrl: canonicalUrl,
    host,
    owner,
    repo,
    prNumber,
    prTitle,
    prState,
    merged,
    previousHeadSha: params.cursorHeadSha,
    headSha,
    previousDiscussionFingerprint: params.cursorFingerprint,
    discussionFingerprint,
    totalComments,
    totalReviews,
    totalReviewThreads: reviewThreads.length,
    resolvedReviewThreads: resolvedThreads,
  };

  if (merged || prState === "closed") {
    return {
      outcome: "closed",
      output: {
        ...basePayload,
        closeReason: merged ? "merged" : "closed",
      },
    };
  }

  // First-poll baseline capture when caller passed "baseline" or empty cursor.
  const trimmedCursorSha = params.cursorHeadSha.trim();
  const effectiveCursorSha =
    trimmedCursorSha === "" || trimmedCursorSha === "baseline" ? headSha : trimmedCursorSha;
  const effectiveCursorFp =
    params.cursorFingerprint === "baseline" || params.cursorFingerprint.trim() === ""
      ? discussionFingerprint
      : params.cursorFingerprint;

  const shaChanged = headSha !== effectiveCursorSha;
  const discussionChanged = discussionFingerprint !== effectiveCursorFp;

  if (shaChanged || discussionChanged) {
    const reasons: string[] = [];
    if (shaChanged) {
      reasons.push(`new head commit ${headSha.slice(0, 7)} (was ${effectiveCursorSha.slice(0, 7)})`);
    }
    if (discussionChanged) {
      reasons.push(`discussion updated (${totalComments} comments, ${totalReviews} reviews)`);
    }
    return {
      outcome: "updated",
      output: {
        ...basePayload,
        deltaSummary: reasons.join("; "),
      },
    };
  }

  return {
    outcome: "unchanged",
    output: {
      headSha,
      discussionFingerprint,
      prTitle,
      totalComments,
      totalReviews,
    },
  };
}
