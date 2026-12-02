import { lstat, realpath } from "node:fs/promises";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SessionTokens } from "../shared/tasks-rpc";
import type { RecordedTurn, TurnBreakdown, TurnRequestRecord } from "../shared/turn-usage-rpc";

/**
 * Read-only parser for Antigravity CLI's local conversation SQLite databases
 * (`<dataDir>/conversations/<sessionId>.db`).
 *
 * The on-disk protobuf format is an undocumented internal format of `agy`.
 * Every read is strictly read-only, bounded, version-tagged, and degrades to
 * `null` on schema drift or concurrent writes without affecting chat.
 *
 * Privacy: only structured numeric metrics and model labels are returned.
 * Never returns account emails, workspace paths, prompts, replies, commands,
 * or raw error messages.
 */
export const AGY_RECORD_SCHEMA_VERSION = 1;

/** Safe conversation ID segment: no separators, no dots, no traversal. */
const AGY_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const DATABASE_CACHE_LIMIT = 64;
const MISS_RETRY_MS = 30_000;
const MAX_ROWS_READ = 2_048;
const MAX_BLOB_BYTES = 128 * 1024;
const MAX_TURN_REQUESTS = 64;
const TURN_START_TOLERANCE_MS = 2_000;
const TURN_END_TOLERANCE_MS = 5_000;
const FALLBACK_WINDOW_MS = 10 * 60_000;
const CHECKPOINT_STEP_TYPE = 23;

/**
 * Fallback labels for Antigravity model enum numbers when string fields
 * (chat_model fields 21 / 19) are omitted in a generation record.
 */
const KNOWN_MODEL_ENUMS: ReadonlyMap<number, string> = new Map([
  [342, "GPT-OSS 120B (Medium)"],
  [1016, "Gemini 3.1 Pro (High)"],
  [1026, "Claude Opus 4.6 (Thinking)"],
  [1035, "Claude Sonnet 4.6 (Thinking)"],
  [1071, "Gemini 3.6 Flash (High)"],
  [1132, "Gemini 3.5 Flash (High)"],
  [1298, "Gemini 3.7 Flash"],
  [1318, "Gemini 3.8 Flash"],
  [1319, "Gemini 3.8 Flash (Medium)"],
  [1320, "Gemini 3.8 Flash"],
  [1401, "Claude Opus 5.5 (Medium)"],
  [1402, "Claude Opus 5.5 (High)"],
  [1417, "Gemini 4 Argon (High)"],
  [1418, "Gemini 4 Argon (Medium)"],
  [1419, "Gemini 4 Argon (Low)"],
  [1427, "Gemini 4 Carbon (High)"],
  [1437, "Gemini 4 Carbon (Medium)"],
  [1525, "Gemini 4 Hydrogen (High)"],
  [1526, "Gemini 4 Hydrogen (Medium)"],
  [1528, "Gemini 4 Hydrogen (XHigh)"],
  [1530, "Gemini 4 Hydrogen (High)"],
  [1532, "Gemini 4 Neon (High)"],
  [1533, "Gemini 4 Neon (Medium)"],
  [1535, "Gemini 4 Neon (XHigh)"],
  [1537, "Orchestrator (Neon)"],
  [1668, "Orchestrator (Argon)"],
  [1669, "Gemini 4 Hydrogen (Orchestrator)"],
]);

// --- Minimal protobuf wire decoder -----------------------------------------

export type ProtoFieldValue = number | Uint8Array;
export type ProtoFields = Map<number, ProtoFieldValue[]>;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

/** Decode raw protobuf wire bytes into field-number -> values. Unknown wire types fail closed. */
export function decodeProtobufFields(bytes: Uint8Array | null | undefined): ProtoFields {
  const result: ProtoFields = new Map();
  if (!bytes || bytes.length === 0) return result;
  let offset = 0;
  const readVarint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < bytes.length; shift += 7n) {
      const byte = bytes[offset++]!;
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error("Invalid protobuf varint");
  };
  while (offset < bytes.length) {
    const key = Number(readVarint());
    const number = key >>> 3;
    const wire = key & 7;
    if (!number) throw new Error("Invalid protobuf field number");
    let value: ProtoFieldValue;
    if (wire === 0) {
      value = Number(BigInt.asIntN(64, readVarint()));
    } else if (wire === 1 || wire === 2 || wire === 5) {
      const length = wire === 2 ? Number(readVarint()) : wire === 1 ? 8 : 4;
      if (!Number.isSafeInteger(length) || length < 0 || offset + length > bytes.length) {
        throw new Error("Truncated protobuf field");
      }
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    let list = result.get(number);
    if (!list) result.set(number, (list = []));
    list.push(value);
  }
  return result;
}

export function protoFirstVarint(map: ProtoFields, field: number): number | undefined {
  const value = map.get(field)?.[0];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function protoNonNegative(map: ProtoFields, field: number): number | undefined {
  const value = protoFirstVarint(map, field);
  return value !== undefined && value >= 0 ? value : undefined;
}

export function protoFirstBytes(map: ProtoFields, field: number): Uint8Array | undefined {
  const value = map.get(field)?.[0];
  return value instanceof Uint8Array ? value : undefined;
}

export function protoNested(map: ProtoFields, field: number): ProtoFields | undefined {
  const raw = protoFirstBytes(map, field);
  if (!raw) return undefined;
  try {
    return decodeProtobufFields(raw);
  } catch {
    return undefined;
  }
}

export function protoRepeatedNested(map: ProtoFields, field: number): ProtoFields[] {
  const entries = map.get(field);
  if (!entries) return [];
  const out: ProtoFields[] = [];
  for (const entry of entries) {
    if (!(entry instanceof Uint8Array)) continue;
    try {
      out.push(decodeProtobufFields(entry));
    } catch {
      // Skip corrupt sub-message.
    }
  }
  return out;
}

export function protoString(map: ProtoFields, field: number): string | undefined {
  const raw = protoFirstBytes(map, field);
  if (!raw || raw.length === 0) return undefined;
  const text = utf8Decoder.decode(raw).trim();
  return text.length > 0 ? text : undefined;
}

/** Decode a `google.protobuf.Timestamp` or `google.protobuf.Duration` message into milliseconds. */
export function protoDurationMs(map: ProtoFields, field: number): number | undefined {
  const nested = protoNested(map, field);
  if (!nested || nested.size === 0) return undefined;
  const seconds = protoFirstVarint(nested, 1) ?? 0;
  const nanos = protoFirstVarint(nested, 2) ?? 0;
  const ms = seconds * 1_000 + nanos / 1_000_000;
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

export function protoTimestampMs(map: ProtoFields, field: number): number | undefined {
  const ms = protoDurationMs(map, field);
  return ms !== undefined && ms > 0 ? Math.floor(ms) : undefined;
}

function decodePackedOrRepeatedVarints(entries: readonly ProtoFieldValue[] | undefined): number[] {
  if (!entries) return [];
  const indices: number[] = [];
  for (const value of entries) {
    if (typeof value === "number") {
      if (Number.isInteger(value) && value >= 0) indices.push(value);
      continue;
    }
    let acc = 0;
    let shift = 0;
    for (const byte of value) {
      acc |= (byte & 0x7f) << shift;
      if ((byte & 0x80) !== 0) {
        shift += 7;
        if (shift > 35) break;
      } else {
        if (Number.isInteger(acc) && acc >= 0) indices.push(acc);
        acc = 0;
        shift = 0;
      }
    }
  }
  return indices;
}

// --- Speed & buffered-tail filtering ---------------------------------------

export interface ResolvedRequestSpeed {
  durationMs?: number;
  tpsDurationMs?: number;
  tps?: number;
  wholeTps?: number;
  tpsMode?: "stream" | "whole";
  isStreamed: boolean;
  isBufferedTail: boolean;
}

/**
 * Buffered providers sometimes hold the full reply during TTFT and flush all
 * tokens in a few milliseconds at the end, inflating stream TPS.
 */
export function isBufferedTailFlush(
  outputTokens: number | undefined,
  streamingMs: number | undefined,
  durationMs: number | undefined,
): boolean {
  return Boolean(
    outputTokens !== undefined &&
    outputTokens >= 500 &&
    durationMs !== undefined &&
    durationMs > 0 &&
    streamingMs !== undefined &&
    streamingMs < 1_500 &&
    streamingMs / durationMs < 0.06,
  );
}

/**
 * Separate TTFT wait from streaming decode speed when genuine streaming
 * timing is available; fall back to whole-request speed otherwise.
 * Missing fields stay `undefined` (never turned into `0`).
 */
export function resolveRequestSpeed(input: {
  outputTokens?: number;
  ttftMs?: number;
  streamingMs?: number;
  durationMs?: number;
}): ResolvedRequestSpeed {
  const out = input.outputTokens !== undefined && Number.isFinite(input.outputTokens) && input.outputTokens > 0
    ? input.outputTokens
    : undefined;
  const ttft = input.ttftMs !== undefined && Number.isFinite(input.ttftMs) && input.ttftMs >= 0
    ? input.ttftMs
    : undefined;
  const stream = input.streamingMs !== undefined && Number.isFinite(input.streamingMs) && input.streamingMs >= 0
    ? input.streamingMs
    : undefined;
  const resolvedDurationMs =
    input.durationMs !== undefined && Number.isFinite(input.durationMs) && input.durationMs > 0
      ? input.durationMs
      : ttft !== undefined && stream !== undefined && ttft + stream > 0
        ? ttft + stream
        : undefined;
  const bufferedTail = isBufferedTailFlush(out, stream, resolvedDurationMs);
  const isStreamed = Boolean(
    stream !== undefined &&
    stream >= 500 &&
    out !== undefined &&
    out >= 20 &&
    !bufferedTail,
  );
  const tpsDurationMs = isStreamed ? stream : resolvedDurationMs;
  const tps = out !== undefined && tpsDurationMs !== undefined && tpsDurationMs > 0
    ? Number(((out * 1_000) / tpsDurationMs).toFixed(1))
    : undefined;
  const wholeTps = out !== undefined && resolvedDurationMs !== undefined && resolvedDurationMs > 0
    ? Number(((out * 1_000) / resolvedDurationMs).toFixed(1))
    : undefined;
  const tpsMode = tps === undefined ? undefined : isStreamed ? "stream" : "whole";
  return {
    ...(resolvedDurationMs !== undefined ? { durationMs: Math.round(resolvedDurationMs) } : {}),
    ...(tpsDurationMs !== undefined ? { tpsDurationMs: Math.round(tpsDurationMs) } : {}),
    ...(tps !== undefined ? { tps } : {}),
    ...(wholeTps !== undefined ? { wholeTps } : {}),
    ...(tpsMode !== undefined ? { tpsMode } : {}),
    isStreamed,
    isBufferedTail: bufferedTail,
  };
}

// --- Decoded record types --------------------------------------------------

export interface DecodedUsage {
  modelEnum?: number;
  identifiers: string[];
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  responseTokens?: number;
}

export interface DecodedGeneration {
  stepIndices: number[];
  modelName?: string;
  modelEnum?: number;
  executionModelEnum?: number;
  role?: "planner" | "execution";
  requestId?: string;
  timestampMs?: number;
  ttftMs?: number;
  streamingMs?: number;
  retries?: number;
  retryUsages: DecodedUsage[];
  hasError: boolean;
  usage?: DecodedUsage;
  context?: { usedTokens: number; maxTokens: number };
}

export interface AgyRequestRecord {
  id: string;
  stepIndex?: number;
  timestampMs?: number;
  endedAtMs?: number;
  model?: string;
  role?: "planner" | "execution" | "compaction" | "checkpoint";
  kind: "generation" | "compaction" | "checkpoint";
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  responseTokens?: number;
  ttftMs?: number;
  streamingMs?: number;
  durationMs?: number;
  tps?: number;
  wholeTps?: number;
  tpsMode?: "stream" | "whole";
  isBufferedTail?: boolean;
  retries?: number;
  status: "success" | "error" | "recorded";
}

export interface AgySessionTotals {
  totalTokens: number;
  inputTokens: number;
  cachedReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  thinkingTokens: number;
}

export interface AgySessionRecord {
  schemaVersion: number;
  requests: AgyRequestRecord[];
  totals: AgySessionTotals;
  latestContext?: { usedTokens: number; maxTokens: number };
}

function decodeModelUsage(usage: ProtoFields | undefined): DecodedUsage | undefined {
  if (!usage || usage.size === 0) return undefined;
  const inputTokens = protoNonNegative(usage, 2);
  const rawOutput = protoNonNegative(usage, 3);
  const cacheWriteTokens = protoNonNegative(usage, 4);
  const cacheReadTokens = protoNonNegative(usage, 5);
  const thinkingTokens = protoNonNegative(usage, 9);
  const responseTokens = protoNonNegative(usage, 10);
  const sumOutput =
    thinkingTokens !== undefined || responseTokens !== undefined
      ? (thinkingTokens ?? 0) + (responseTokens ?? 0)
      : undefined;
  const outputTokens =
    rawOutput !== undefined && sumOutput !== undefined
      ? Math.max(rawOutput, sumOutput)
      : rawOutput ?? sumOutput;
  const modelEnum = protoNonNegative(usage, 1);
  const identifiers: string[] = [];
  for (const field of [11, 12, 7] as const) {
    const id = protoString(usage, field);
    if (id) identifiers.push(`${field}:${id}`);
  }
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    thinkingTokens === undefined &&
    identifiers.length === 0
  ) {
    return undefined;
  }
  return {
    ...(modelEnum ? { modelEnum } : {}),
    identifiers,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    ...(responseTokens !== undefined ? { responseTokens } : {}),
  };
}

/** Decode a single `gen_metadata.data` protobuf row. */
export function decodeGeneration(bytes: Uint8Array): DecodedGeneration | null {
  let root: ProtoFields;
  try {
    root = decodeProtobufFields(bytes);
  } catch {
    return null;
  }
  const chat = protoNested(root, 1);
  if (!chat) return null;
  const stepIndices = decodePackedOrRepeatedVarints(root.get(2));
  const plannerConfig = protoNested(root, 3);
  const planExecute = plannerConfig ? protoNested(plannerConfig, 60) : undefined;
  const executionModelEnum = planExecute ? protoNonNegative(planExecute, 1) : undefined;
  const modelEnum = protoNonNegative(chat, 3);
  const usage = decodeModelUsage(protoNested(chat, 4));
  const start = protoNested(chat, 9);
  const timestampMs = start ? protoTimestampMs(start, 4) : undefined;
  const contextMeta = start ? protoNested(start, 10) : undefined;
  const contextMax = contextMeta ? protoNonNegative(contextMeta, 4) : undefined;
  const contextUsed = contextMeta ? protoNonNegative(contextMeta, 1) : undefined;
  const context =
    contextMax !== undefined && contextMax > 0 && contextUsed !== undefined
      ? { usedTokens: contextUsed, maxTokens: contextMax }
      : undefined;
  const ttftMs = protoDurationMs(chat, 11);
  const streamingMs = protoDurationMs(chat, 12);
  const explicitRetries = protoNonNegative(chat, 14);
  const retryEntries = protoRepeatedNested(chat, 17);
  const retryUsages: DecodedUsage[] = [];
  let retryErrorsCount = 0;
  for (const entry of retryEntries) {
    const retryUsage = decodeModelUsage(protoNested(entry, 2));
    if (retryUsage) retryUsages.push(retryUsage);
    if (protoString(entry, 3)) retryErrorsCount++;
  }
  const retries = Math.max(explicitRetries ?? 0, retryEntries.length, retryErrorsCount);
  const rawModel = (protoString(chat, 21) ?? protoString(chat, 19))?.slice(0, 96);
  const modelName = rawModel || (modelEnum ? KNOWN_MODEL_ENUMS.get(modelEnum) : undefined);
  let requestId: string | undefined;
  for (const kv of protoRepeatedNested(chat, 20)) {
    if (protoString(kv, 1) === "request_id") {
      requestId = protoString(kv, 2);
      break;
    }
  }
  if (!requestId && usage?.identifiers.length) {
    requestId = usage.identifiers[0]!.slice(usage.identifiers[0]!.indexOf(":") + 1);
  }
  const hasError = Boolean(protoString(root, 5));
  const role: "planner" | "execution" | undefined =
    executionModelEnum && modelEnum
      ? modelEnum === executionModelEnum
        ? "execution"
        : "planner"
      : undefined;

  return {
    stepIndices,
    ...(modelName ? { modelName } : {}),
    ...(modelEnum ? { modelEnum } : {}),
    ...(executionModelEnum ? { executionModelEnum } : {}),
    ...(role ? { role } : {}),
    ...(requestId ? { requestId } : {}),
    ...(timestampMs !== undefined ? { timestampMs } : {}),
    ...(ttftMs !== undefined ? { ttftMs: Math.round(ttftMs) } : {}),
    ...(streamingMs !== undefined ? { streamingMs: Math.round(streamingMs) } : {}),
    ...(retries > 0 ? { retries } : {}),
    retryUsages,
    hasError,
    ...(usage ? { usage } : {}),
    ...(context ? { context } : {}),
  };
}

/**
 * Distinguish a real context-compaction checkpoint from a lightweight
 * metadata checkpoint (such as an early-turn title summary).
 */
export function classifyCheckpoint(
  stepPayload: Uint8Array | null | undefined,
  options: { status?: number | null; hasStatus?: boolean; hasPayload?: boolean } = {},
): { isCompaction: boolean } {
  const { status = null, hasStatus = false, hasPayload = true } = options;
  if (!hasPayload) {
    return { isCompaction: !hasStatus || status === 3 || status === 5 };
  }
  if (stepPayload && stepPayload.length > 0) {
    try {
      const payload = decodeProtobufFields(stepPayload);
      const cp = protoNested(payload, 30);
      if (cp && cp.size > 0) {
        return { isCompaction: Boolean(protoString(cp, 5)) };
      }
      // Antigravity clears field 30 and sets status=5 when a newer compaction supersedes an older one.
      if (hasStatus && status === 5) return { isCompaction: true };
      return { isCompaction: false };
    } catch {
      return { isCompaction: false };
    }
  }
  return { isCompaction: Boolean(hasStatus && status === 5) };
}

// --- SQLite read-only reader -----------------------------------------------

type SqlValue = Uint8Array | number | string | null;

interface NativeDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...bindings: SqlValue[]): Record<string, SqlValue> | undefined;
    all(...bindings: SqlValue[]): Record<string, SqlValue>[];
  };
  close(): void;
}

type NodeSqliteModule = {
  DatabaseSync: new (file: string, options: { readOnly: boolean }) => NativeDatabase;
};

function getNodeSqlite(): NodeSqliteModule | null {
  try {
    const mod = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.("node:sqlite");
    if (mod && typeof (mod as NodeSqliteModule).DatabaseSync === "function") {
      return mod as NodeSqliteModule;
    }
  } catch {
    // Older Node builds without node:sqlite degrade gracefully.
  }
  return null;
}

function fileStamp(filePath: string): string {
  try {
    const info = statSync(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return "";
  }
}

function hasAnyTokens(usage: DecodedUsage | undefined): boolean {
  if (!usage) return false;
  return (
    (usage.inputTokens ?? 0) > 0 ||
    (usage.cacheReadTokens ?? 0) > 0 ||
    (usage.cacheWriteTokens ?? 0) > 0 ||
    (usage.outputTokens ?? 0) > 0 ||
    (usage.thinkingTokens ?? 0) > 0
  );
}

function addUsageToTotals(
  totals: AgySessionTotals,
  usage: DecodedUsage | undefined,
  seenIds: Set<string>,
): void {
  if (!usage || !hasAnyTokens(usage)) return;
  if (usage.identifiers.length > 0 && usage.identifiers.some((id) => seenIds.has(id))) return;
  for (const id of usage.identifiers) seenIds.add(id);
  const input = usage.inputTokens ?? 0;
  const cached = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  const thinking = usage.thinkingTokens ?? 0;
  totals.inputTokens += input;
  totals.cachedReadTokens += cached;
  totals.cacheWriteTokens += cacheWrite;
  totals.outputTokens += output;
  totals.thinkingTokens += thinking;
  totals.totalTokens += input + cached + cacheWrite + output;
}

/** Read and parse a single Antigravity conversation `.db` file (read-only). */
export function parseAntigravityDatabase(filePath: string): AgySessionRecord | null {
  const sqlite = getNodeSqlite();
  if (!sqlite) return null;
  let db: NativeDatabase | undefined;
  try {
    db = new sqlite.DatabaseSync(filePath, { readOnly: true });
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=1000;");

    const hasGenMetadata = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gen_metadata'").get(),
    );
    const hasStepsTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get(),
    );

    const decodedGenerations: Array<{ index: number; gen: DecodedGeneration }> = [];
    const coveredSteps = new Set<number>();
    const coveredRequestIds = new Set<string>();
    const totals: AgySessionTotals = {
      totalTokens: 0,
      inputTokens: 0,
      cachedReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
    };
    const seenUsageIds = new Set<string>();
    let latestContext: { usedTokens: number; maxTokens: number } | undefined;

    if (hasGenMetadata) {
      const genRows = db
        .prepare(
          `SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL AND length(data) <= ${MAX_BLOB_BYTES} ORDER BY idx ASC LIMIT ${MAX_ROWS_READ}`,
        )
        .all();
      for (const row of genRows) {
        if (!(row.data instanceof Uint8Array)) continue;
        const decoded = decodeGeneration(row.data);
        if (!decoded) continue;
        const index = typeof row.idx === "number" ? row.idx : decodedGenerations.length;
        decodedGenerations.push({ index, gen: decoded });
        for (const stepIndex of decoded.stepIndices) coveredSteps.add(stepIndex);
        if (decoded.requestId) coveredRequestIds.add(decoded.requestId);
        if (decoded.context) latestContext = decoded.context;
        addUsageToTotals(totals, decoded.usage, seenUsageIds);
        for (const retryUsage of decoded.retryUsages) {
          addUsageToTotals(totals, retryUsage, seenUsageIds);
        }
      }
    }

    interface StepTiming {
      createdMs?: number;
      finishedMs?: number;
      completedMs?: number;
      startedMs?: number;
    }
    const stepTimes = new Map<number, StepTiming>();
    interface UncoveredStepRow {
      idx: number;
      stepType?: number;
      status?: number;
      meta?: ProtoFields;
      timing: StepTiming;
    }
    const uncoveredSteps: UncoveredStepRow[] = [];
    let hasStepType = false;
    let hasStatus = false;
    let hasPayload = false;

    if (hasStepsTable) {
      const cols = db
        .prepare("PRAGMA table_info(steps)")
        .all()
        .map((col) => String(col.name));
      hasStepType = cols.includes("step_type");
      hasStatus = cols.includes("status");
      hasPayload = cols.includes("step_payload");
      const hasMetadata = cols.includes("metadata");

      if (hasMetadata || hasStepType) {
        const selectParts = [
          "idx",
          hasStepType ? "step_type" : "NULL AS step_type",
          hasStatus ? "status" : "NULL AS status",
          hasMetadata
            ? `CASE WHEN length(metadata) <= ${MAX_BLOB_BYTES} THEN metadata ELSE NULL END AS metadata`
            : "NULL AS metadata",
        ];
        const rows = db
          .prepare(`SELECT ${selectParts.join(", ")} FROM steps ORDER BY idx ASC LIMIT ${MAX_ROWS_READ}`)
          .all();
        for (const row of rows) {
          const idx = typeof row.idx === "number" ? row.idx : undefined;
          if (idx === undefined) continue;
          let meta: ProtoFields | undefined;
          const timing: StepTiming = {};
          if (row.metadata instanceof Uint8Array && row.metadata.length > 0) {
            try {
              meta = decodeProtobufFields(row.metadata);
              timing.createdMs = protoTimestampMs(meta, 1);
              timing.finishedMs = protoTimestampMs(meta, 7);
              timing.completedMs = protoTimestampMs(meta, 8);
              timing.startedMs = protoTimestampMs(meta, 32);
            } catch {
              // Ignore malformed step metadata.
            }
          }
          stepTimes.set(idx, timing);
          const stepType = typeof row.step_type === "number" ? row.step_type : undefined;
          const status = typeof row.status === "number" ? row.status : undefined;
          if (!coveredSteps.has(idx) && (stepType === CHECKPOINT_STEP_TYPE || meta !== undefined)) {
            uncoveredSteps.push({ idx, stepType, status, meta, timing });
          }
        }
      }
    }

    const knownExecutionEnum = decodedGenerations.find((entry) => entry.gen.executionModelEnum)?.gen.executionModelEnum;
    const requests: AgyRequestRecord[] = [];
    const genModelsByStep: Array<{ step: number; genIndex: number; modelEnum?: number; modelName: string }> = [];

    for (const { index, gen } of decodedGenerations) {
      if (gen.modelName) {
        const maxStep = gen.stepIndices.length > 0 ? Math.max(...gen.stepIndices) : -1;
        genModelsByStep.push({ step: maxStep, genIndex: index, modelEnum: gen.modelEnum, modelName: gen.modelName });
      }
      if (!gen.modelName && !gen.hasError && !hasAnyTokens(gen.usage)) continue;

      const matchedTimes = gen.stepIndices
        .map((stepIdx) => stepTimes.get(stepIdx))
        .filter((entry): entry is StepTiming => entry !== undefined);
      const createdCandidates = matchedTimes
        .map((entry) => entry.createdMs ?? entry.startedMs)
        .filter((ms): ms is number => ms !== undefined);
      const endedCandidates = matchedTimes
        .map((entry) => entry.completedMs ?? entry.finishedMs)
        .filter((ms): ms is number => ms !== undefined);

      const timestampMs =
        createdCandidates.length > 0 ? Math.min(...createdCandidates) : gen.timestampMs;
      const explicitEndMs = endedCandidates.length > 0 ? Math.max(...endedCandidates) : undefined;
      const stepDurationMs =
        timestampMs !== undefined && explicitEndMs !== undefined && explicitEndMs >= timestampMs
          ? explicitEndMs - timestampMs
          : undefined;

      const speed = resolveRequestSpeed({
        outputTokens: gen.usage?.outputTokens,
        ttftMs: gen.ttftMs,
        streamingMs: gen.streamingMs,
        durationMs: gen.ttftMs !== undefined && gen.streamingMs !== undefined ? undefined : stepDurationMs,
      });

      const endedAtMs =
        explicitEndMs ??
        (timestampMs !== undefined && speed.durationMs !== undefined ? timestampMs + speed.durationMs : timestampMs);

      const firstStep = gen.stepIndices.length > 0 ? Math.min(...gen.stepIndices) : undefined;
      const role =
        gen.role ??
        (knownExecutionEnum && gen.modelEnum
          ? gen.modelEnum === knownExecutionEnum
            ? "execution"
            : "planner"
          : undefined);
      const status: AgyRequestRecord["status"] = gen.hasError
        ? "error"
        : (gen.usage?.outputTokens ?? 0) > 0
          ? "success"
          : "recorded";

      requests.push({
        id: gen.requestId ?? `gen:${index}:${timestampMs ?? 0}`,
        ...(firstStep !== undefined ? { stepIndex: firstStep } : {}),
        ...(timestampMs !== undefined ? { timestampMs } : {}),
        ...(endedAtMs !== undefined ? { endedAtMs } : {}),
        ...(gen.modelName ? { model: gen.modelName } : {}),
        ...(role ? { role } : {}),
        kind: "generation",
        ...(gen.usage?.inputTokens !== undefined ? { inputTokens: gen.usage.inputTokens } : {}),
        ...(gen.usage?.cacheReadTokens !== undefined ? { cacheReadTokens: gen.usage.cacheReadTokens } : {}),
        ...(gen.usage?.cacheWriteTokens !== undefined ? { cacheWriteTokens: gen.usage.cacheWriteTokens } : {}),
        ...(gen.usage?.outputTokens !== undefined ? { outputTokens: gen.usage.outputTokens } : {}),
        ...(gen.usage?.thinkingTokens !== undefined ? { thinkingTokens: gen.usage.thinkingTokens } : {}),
        ...(gen.usage?.responseTokens !== undefined ? { responseTokens: gen.usage.responseTokens } : {}),
        ...(gen.ttftMs !== undefined ? { ttftMs: gen.ttftMs } : {}),
        ...(gen.streamingMs !== undefined ? { streamingMs: gen.streamingMs } : {}),
        ...(speed.durationMs !== undefined ? { durationMs: speed.durationMs } : {}),
        ...(speed.tps !== undefined ? { tps: speed.tps } : {}),
        ...(speed.wholeTps !== undefined ? { wholeTps: speed.wholeTps } : {}),
        ...(speed.tpsMode !== undefined ? { tpsMode: speed.tpsMode } : {}),
        ...(speed.isBufferedTail ? { isBufferedTail: true } : {}),
        ...(gen.retries ? { retries: gen.retries } : {}),
        status,
      });
    }

    const resolvePrecedingModel = (stepIdx: number, modelEnum?: number): string | undefined => {
      let best: { step: number; genIndex: number; modelName: string } | undefined;
      let matching: { step: number; genIndex: number; modelName: string } | undefined;
      const isLater = (
        a: { step: number; genIndex: number },
        b: { step: number; genIndex: number } | undefined,
      ) => !b || a.step > b.step || (a.step === b.step && a.genIndex > b.genIndex);
      for (const item of genModelsByStep) {
        if (item.step < 0 || item.step >= stepIdx) continue;
        if (isLater(item, best)) best = item;
        if (modelEnum && item.modelEnum === modelEnum && isLater(item, matching)) matching = item;
      }
      return matching?.modelName ?? (modelEnum ? KNOWN_MODEL_ENUMS.get(modelEnum) : undefined) ?? best?.modelName;
    };

    const payloadStmt =
      hasStepsTable && hasPayload
        ? db.prepare(`SELECT CASE WHEN length(step_payload) <= ${MAX_BLOB_BYTES} THEN step_payload ELSE NULL END AS step_payload FROM steps WHERE idx = ?`)
        : null;

    for (const step of uncoveredSteps) {
      const meta = step.meta;
      const isCheckpointStep = step.stepType === CHECKPOINT_STEP_TYPE;
      const primaryUsage = meta ? decodeModelUsage(protoNested(meta, 9)) : undefined;
      const fallbackUsage =
        !primaryUsage && meta
          ? decodeModelUsage(protoNested(protoNested(meta, 28) ?? new Map(), 2))
          : undefined;
      const usage = hasAnyTokens(primaryUsage) ? primaryUsage : hasAnyTokens(fallbackUsage) ? fallbackUsage : undefined;

      if (!isCheckpointStep && !usage) continue;

      const requestId =
        (usage?.identifiers[0] ? usage.identifiers[0].slice(usage.identifiers[0].indexOf(":") + 1) : undefined) ??
        (meta ? protoString(meta, 35) : undefined);

      if (requestId && coveredRequestIds.has(requestId)) continue;

      let kind: AgyRequestRecord["kind"] = "generation";
      let role: AgyRequestRecord["role"];
      if (isCheckpointStep) {
        let stepPayload: Uint8Array | null = null;
        if (payloadStmt) {
          try {
            const raw = payloadStmt.get(step.idx)?.step_payload;
            if (raw instanceof Uint8Array) stepPayload = raw;
          } catch {
            // Ignore payload read failures.
          }
        }
        const { isCompaction } = classifyCheckpoint(stepPayload, {
          status: step.status ?? null,
          hasStatus,
          hasPayload,
        });
        kind = isCompaction ? "compaction" : "checkpoint";
        role = kind;
        if (!isCompaction && !usage) continue;
      }

      if (requestId) coveredRequestIds.add(requestId);
      addUsageToTotals(totals, usage, seenUsageIds);

      const startMs = step.timing.createdMs ?? step.timing.startedMs;
      const endMs = step.timing.completedMs ?? step.timing.finishedMs;
      const durationMs =
        startMs !== undefined && endMs !== undefined && endMs >= startMs ? endMs - startMs : undefined;
      const speed = resolveRequestSpeed({
        outputTokens: usage?.outputTokens,
        durationMs,
      });

      const stepModelProto = meta ? protoNested(meta, 24) : undefined;
      const stepModelName =
        (stepModelProto ? protoString(stepModelProto, 12) ?? protoString(stepModelProto, 8) : undefined)?.slice(0, 96) ??
        resolvePrecedingModel(step.idx, usage?.modelEnum);

      requests.push({
        id: requestId ?? `${kind}:${step.idx}:${startMs ?? endMs ?? 0}`,
        stepIndex: step.idx,
        ...(startMs !== undefined ? { timestampMs: startMs } : endMs !== undefined ? { timestampMs: endMs } : {}),
        ...(endMs !== undefined ? { endedAtMs: endMs } : startMs !== undefined ? { endedAtMs: startMs } : {}),
        ...(stepModelName ? { model: stepModelName } : {}),
        ...(role ? { role } : {}),
        kind,
        ...(usage?.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
        ...(usage?.cacheReadTokens !== undefined ? { cacheReadTokens: usage.cacheReadTokens } : {}),
        ...(usage?.cacheWriteTokens !== undefined ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
        ...(usage?.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
        ...(usage?.thinkingTokens !== undefined ? { thinkingTokens: usage.thinkingTokens } : {}),
        ...(usage?.responseTokens !== undefined ? { responseTokens: usage.responseTokens } : {}),
        ...(speed.durationMs !== undefined ? { durationMs: speed.durationMs } : {}),
        ...(speed.tps !== undefined ? { tps: speed.tps } : {}),
        ...(speed.wholeTps !== undefined ? { wholeTps: speed.wholeTps } : {}),
        ...(speed.tpsMode !== undefined ? { tpsMode: speed.tpsMode } : {}),
        status: (usage?.outputTokens ?? 0) > 0 ? "success" : "recorded",
      });
    }

    requests.sort(
      (a, b) =>
        (a.timestampMs ?? 0) - (b.timestampMs ?? 0) ||
        (a.stepIndex ?? 0) - (b.stepIndex ?? 0),
    );

    return {
      schemaVersion: AGY_RECORD_SCHEMA_VERSION,
      requests,
      totals,
      ...(latestContext ? { latestContext } : {}),
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

// --- Turn matching & summarization -----------------------------------------

export interface AgyTurnWindow {
  startedAt?: number;
  endedAt: number;
  /** Exclusive lower bound from the previous recorded turn so adjacent turns never overlap. */
  afterTimestampMs?: number;
}

export interface AgyTurnSummary {
  model?: string;
  usage?: NonNullable<RecordedTurn["usage"]>;
  breakdown: TurnBreakdown;
}

function toPublicRequest(request: AgyRequestRecord): TurnRequestRecord {
  return {
    ...(request.model ? { model: request.model } : {}),
    ...(request.role ? { role: request.role } : {}),
    ...(request.kind !== "generation" ? { kind: request.kind } : {}),
    ...(request.inputTokens !== undefined ? { inputTokens: request.inputTokens } : {}),
    ...(request.cacheReadTokens !== undefined ? { cachedInputTokens: request.cacheReadTokens } : {}),
    ...(request.cacheWriteTokens !== undefined ? { cacheCreationInputTokens: request.cacheWriteTokens } : {}),
    ...(request.outputTokens !== undefined ? { outputTokens: request.outputTokens } : {}),
    ...(request.thinkingTokens !== undefined ? { thinkingTokens: request.thinkingTokens } : {}),
    ...(request.ttftMs !== undefined ? { ttftMs: request.ttftMs } : {}),
    ...(request.streamingMs !== undefined ? { streamingMs: request.streamingMs } : {}),
    ...(request.durationMs !== undefined ? { durationMs: request.durationMs } : {}),
    ...(request.tps !== undefined ? { tps: request.tps } : {}),
    ...(request.tpsMode !== undefined ? { tpsMode: request.tpsMode } : {}),
    ...(request.retries ? { retries: request.retries } : {}),
    status: request.status,
  };
}

/**
 * Filter session requests belonging to one turn window and summarize them into
 * turn-level usage + per-request breakdown. Never invents zeros for missing metrics.
 */
export function summarizeAgyTurn(
  session: AgySessionRecord,
  window: AgyTurnWindow,
): AgyTurnSummary | null {
  if (!session.requests.length) return null;
  const endBound = window.endedAt + TURN_END_TOLERANCE_MS;
  const rawStart =
    window.startedAt !== undefined
      ? window.startedAt - TURN_START_TOLERANCE_MS
      : window.endedAt - FALLBACK_WINDOW_MS;
  const startBound =
    window.afterTimestampMs !== undefined ? Math.max(rawStart, window.afterTimestampMs) : rawStart;

  const matched = session.requests.filter((request) => {
    const anchor = request.timestampMs ?? request.endedAtMs;
    if (anchor === undefined) return false;
    return anchor > startBound && anchor <= endBound;
  });
  if (matched.length === 0) return null;

  const primaryRequests = matched.filter((request) => request.kind === "generation");
  const compactionCount = matched.filter((request) => request.kind === "compaction").length;

  let inputSum = 0;
  let hasInput = false;
  let cacheReadSum = 0;
  let hasCacheRead = false;
  let cacheWriteSum = 0;
  let hasCacheWrite = false;
  let outputSum = 0;
  let hasOutput = false;
  let thinkingSum = 0;
  let retryCount = 0;

  let streamingSum = 0;
  let hasStreaming = false;
  const genuineTtfts: number[] = [];
  const fallbackTtfts: number[] = [];
  let streamOutSum = 0;
  let streamDurSum = 0;
  let wholeOutSum = 0;
  let wholeDurSum = 0;

  for (const request of matched) {
    if (request.inputTokens !== undefined) {
      inputSum += request.inputTokens;
      hasInput = true;
    }
    if (request.cacheReadTokens !== undefined) {
      cacheReadSum += request.cacheReadTokens;
      hasCacheRead = true;
    }
    if (request.cacheWriteTokens !== undefined) {
      cacheWriteSum += request.cacheWriteTokens;
      hasCacheWrite = true;
    }
    if (request.outputTokens !== undefined) {
      outputSum += request.outputTokens;
      hasOutput = true;
    }
    if (request.thinkingTokens !== undefined && request.thinkingTokens > 0) {
      thinkingSum += request.thinkingTokens;
    }
    if (request.retries && request.retries > 0) {
      retryCount += request.retries;
    }

    if (request.kind === "generation") {
      if (request.ttftMs !== undefined) {
        if (request.isBufferedTail) fallbackTtfts.push(request.ttftMs);
        else genuineTtfts.push(request.ttftMs);
      }
      if (request.streamingMs !== undefined) {
        streamingSum += request.streamingMs;
        hasStreaming = true;
      }
      if (request.outputTokens && request.outputTokens > 0) {
        if (request.tpsMode === "stream" && request.streamingMs && request.streamingMs > 0) {
          streamOutSum += request.outputTokens;
          streamDurSum += request.streamingMs;
        } else if (request.durationMs && request.durationMs > 0) {
          wholeOutSum += request.outputTokens;
          wholeDurSum += request.durationMs;
        }
      }
    }
  }

  const ttftPool = genuineTtfts.length > 0 ? genuineTtfts : fallbackTtfts;
  const ttftMs =
    ttftPool.length > 0
      ? Math.round(ttftPool.reduce((sum, value) => sum + value, 0) / ttftPool.length)
      : undefined;

  let outputTps: number | undefined;
  let tpsMode: "stream" | "whole" | undefined;
  if (streamDurSum > 0 && streamOutSum > 0) {
    outputTps = Number(((streamOutSum * 1_000) / streamDurSum).toFixed(1));
    tpsMode = "stream";
  } else if (wholeDurSum > 0 && wholeOutSum > 0) {
    outputTps = Number(((wholeOutSum * 1_000) / wholeDurSum).toFixed(1));
    tpsMode = "whole";
  }

  const usage: NonNullable<RecordedTurn["usage"]> = {
    ...(hasInput ? { inputTokens: inputSum } : {}),
    ...(hasCacheRead ? { cachedInputTokens: cacheReadSum } : {}),
    ...(hasCacheWrite ? { cacheCreationInputTokens: cacheWriteSum } : {}),
    ...(hasOutput ? { outputTokens: outputSum } : {}),
    ...(session.latestContext
      ? {
          contextWindowUsedTokens: session.latestContext.usedTokens,
          contextWindowMaxTokens: session.latestContext.maxTokens,
        }
      : {}),
  };

  const breakdown: TurnBreakdown = {
    schemaVersion: AGY_RECORD_SCHEMA_VERSION,
    ...(ttftMs !== undefined ? { ttftMs } : {}),
    ...(hasStreaming ? { streamingMs: Math.round(streamingSum) } : {}),
    ...(outputTps !== undefined ? { outputTps } : {}),
    ...(tpsMode !== undefined ? { tpsMode } : {}),
    apiTurnCount: primaryRequests.length > 0 ? primaryRequests.length : matched.length,
    ...(retryCount > 0 ? { retryCount } : {}),
    ...(compactionCount > 0 ? { compactionCount } : {}),
    ...(thinkingSum > 0 ? { thinkingTokens: thinkingSum } : {}),
    requests: matched.slice(-MAX_TURN_REQUESTS).map(toPublicRequest),
  };

  const lastModel = [...primaryRequests, ...matched].reverse().find((request) => request.model)?.model;

  return {
    ...(lastModel ? { model: lastModel } : {}),
    ...(Object.keys(usage).length > 0 ? { usage } : {}),
    breakdown,
  };
}

// --- Cached multi-root reader ----------------------------------------------

export interface AntigravityDbReaderOptions {
  dirs?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  now?: () => number;
}

export function resolveAntigravityDataDirs(options: AntigravityDbReaderOptions = {}): string[] {
  const candidates: string[] = [];
  if (options.dirs?.length) {
    for (const dir of options.dirs) {
      if (dir.trim()) candidates.push(resolve(dir.trim()));
    }
  } else {
    const env = options.env ?? process.env;
    const home = options.home ?? homedir();
    const envCliDir = env.ANTIGRAVITY_CLI_DATA_DIR?.trim();
    if (envCliDir) candidates.push(resolve(envCliDir));
    candidates.push(
      join(home, ".gemini", "antigravity-cli"),
      join(home, ".gemini", "antigravity"),
      join(home, ".gemini", "antigravity-ide"),
      join(home, ".config", "antigravity"),
    );
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const dir of candidates) {
    const key = process.platform === "win32" ? dir.toLowerCase() : dir;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(dir);
    }
  }
  return unique;
}

/** Verify `<root>/conversations/<sessionId>.db` is a real regular file without symlink escape. */
async function safeConversationDbPath(root: string, sessionId: string): Promise<string | null> {
  if (!AGY_SESSION_ID.test(sessionId)) return null;
  const resolvedRoot = await realpath(root).catch(() => null);
  if (!resolvedRoot) return null;
  const convDir = join(resolvedRoot, "conversations");
  const convInfo = await lstat(convDir).catch(() => null);
  if (!convInfo || !convInfo.isDirectory()) return null;
  const file = join(convDir, `${sessionId}.db`);
  const fileInfo = await lstat(file).catch(() => null);
  if (!fileInfo || !fileInfo.isFile()) return null;
  const resolvedFile = await realpath(file).catch(() => null);
  return resolvedFile === file ? file : null;
}

export function createAntigravityDbReader(options: AntigravityDbReaderOptions = {}) {
  const now = options.now ?? Date.now;
  const dirs = resolveAntigravityDataDirs(options);
  const found = new Map<string, string>();
  const missed = new Map<string, number>();
  const parsedCache = new Map<string, { stamp: string; record: AgySessionRecord }>();

  async function locateDb(sessionId: string): Promise<string | null> {
    if (!AGY_SESSION_ID.test(sessionId)) return null;
    const known = found.get(sessionId);
    if (known) {
      if (fileStamp(known)) return known;
      found.delete(sessionId);
      parsedCache.delete(known);
    }
    const missedAt = missed.get(sessionId);
    if (missedAt !== undefined && now() - missedAt < MISS_RETRY_MS) return null;
    for (const root of dirs) {
      const path = await safeConversationDbPath(root, sessionId);
      if (path) {
        found.set(sessionId, path);
        missed.delete(sessionId);
        return path;
      }
    }
    missed.set(sessionId, now());
    return null;
  }

  async function readSession(sessionId: string): Promise<AgySessionRecord | null> {
    const path = await locateDb(sessionId);
    if (!path) return null;
    const stamp = `${fileStamp(path)}|${fileStamp(`${path}-wal`)}`;
    if (!stamp || stamp === "|") {
      found.delete(sessionId);
      parsedCache.delete(path);
      return null;
    }
    const cached = parsedCache.get(path);
    if (cached && cached.stamp === stamp) {
      parsedCache.delete(path);
      parsedCache.set(path, cached);
      return cached.record;
    }
    const record = parseAntigravityDatabase(path);
    if (!record) return null;
    parsedCache.delete(path);
    if (parsedCache.size >= DATABASE_CACHE_LIMIT) {
      const oldest = parsedCache.keys().next().value;
      if (oldest !== undefined) parsedCache.delete(oldest);
    }
    parsedCache.set(path, { stamp, record });
    return record;
  }

  return {
    readSession,
    async readSessionTokens(sessionId: string): Promise<SessionTokens | null> {
      const record = await readSession(sessionId);
      if (!record || record.totals.totalTokens <= 0) return null;
      return {
        total: record.totals.totalTokens,
        cached: record.totals.cachedReadTokens,
      };
    },
    async readTurnSummary(sessionId: string, window: AgyTurnWindow): Promise<AgyTurnSummary | null> {
      const record = await readSession(sessionId);
      if (!record) return null;
      return summarizeAgyTurn(record, window);
    },
  };
}

export type AntigravityDbReader = ReturnType<typeof createAntigravityDbReader>;
