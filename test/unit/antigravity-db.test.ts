import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AGY_RECORD_SCHEMA_VERSION,
  classifyCheckpoint,
  createAntigravityDbReader,
  decodeGeneration,
  decodeProtobufFields,
  isBufferedTailFlush,
  parseAntigravityDatabase,
  resolveRequestSpeed,
  summarizeAgyTurn,
} from "../../server/antigravity-db";

// --- Minimal protobuf wire encoder for realistic test fixtures -------------

function encodeVarint(value: number | bigint): Uint8Array {
  let n = BigInt(value);
  if (n < 0n) n = BigInt.asUintN(64, n);
  const bytes: number[] = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (n !== 0n);
  return Uint8Array.from(bytes);
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const pbVarint = (field: number, value: number) =>
  concatBytes([encodeVarint((field << 3) | 0), encodeVarint(value)]);
const pbBytes = (field: number, data: Uint8Array) =>
  concatBytes([encodeVarint((field << 3) | 2), encodeVarint(data.length), data]);
const pbString = (field: number, value: string) =>
  pbBytes(field, new TextEncoder().encode(value));
const pbDuration = (field: number, ms: number) => {
  const sec = Math.floor(ms / 1_000);
  const nanos = Math.round((ms - sec * 1_000) * 1_000_000);
  return pbBytes(field, concatBytes([pbVarint(1, sec), pbVarint(2, nanos)]));
};
const pbTimestamp = (field: number, epochMs: number) => pbDuration(field, epochMs);

function encodeUsage(opts: {
  modelEnum?: number;
  input?: number;
  output?: number;
  cacheWrite?: number;
  cacheRead?: number;
  thinking?: number;
  response?: number;
  id?: string;
}): Uint8Array {
  const parts: Uint8Array[] = [];
  if (opts.modelEnum !== undefined) parts.push(pbVarint(1, opts.modelEnum));
  if (opts.input !== undefined) parts.push(pbVarint(2, opts.input));
  if (opts.output !== undefined) parts.push(pbVarint(3, opts.output));
  if (opts.cacheWrite !== undefined) parts.push(pbVarint(4, opts.cacheWrite));
  if (opts.cacheRead !== undefined) parts.push(pbVarint(5, opts.cacheRead));
  if (opts.id !== undefined) parts.push(pbString(7, opts.id));
  if (opts.thinking !== undefined) parts.push(pbVarint(9, opts.thinking));
  if (opts.response !== undefined) parts.push(pbVarint(10, opts.response));
  return concatBytes(parts);
}

function encodeGenMetadata(opts: {
  stepIndices?: number[];
  modelEnum?: number;
  executionModelEnum?: number;
  modelName?: string;
  requestId?: string;
  timestampMs?: number;
  ttftMs?: number;
  streamingMs?: number;
  retries?: number;
  retryEntries?: Array<{ usage?: Parameters<typeof encodeUsage>[0]; error?: string }>;
  error?: string;
  usage?: Parameters<typeof encodeUsage>[0];
  context?: { used: number; max: number };
}): Uint8Array {
  const chatParts: Uint8Array[] = [];
  if (opts.modelEnum !== undefined) chatParts.push(pbVarint(3, opts.modelEnum));
  if (opts.usage) chatParts.push(pbBytes(4, encodeUsage(opts.usage)));
  const startParts: Uint8Array[] = [];
  if (opts.timestampMs !== undefined) startParts.push(pbTimestamp(4, opts.timestampMs));
  if (opts.context) {
    startParts.push(
      pbBytes(10, concatBytes([pbVarint(1, opts.context.used), pbVarint(4, opts.context.max)])),
    );
  }
  if (startParts.length) chatParts.push(pbBytes(9, concatBytes(startParts)));
  if (opts.ttftMs !== undefined) chatParts.push(pbDuration(11, opts.ttftMs));
  if (opts.streamingMs !== undefined) chatParts.push(pbDuration(12, opts.streamingMs));
  if (opts.retries !== undefined) chatParts.push(pbVarint(14, opts.retries));
  for (const retry of opts.retryEntries ?? []) {
    const rParts: Uint8Array[] = [];
    if (retry.usage) rParts.push(pbBytes(2, encodeUsage(retry.usage)));
    if (retry.error) rParts.push(pbString(3, retry.error));
    chatParts.push(pbBytes(17, concatBytes(rParts)));
  }
  if (opts.requestId) {
    chatParts.push(pbBytes(20, concatBytes([pbString(1, "request_id"), pbString(2, opts.requestId)])));
  }
  if (opts.modelName) chatParts.push(pbString(21, opts.modelName));

  const rootParts: Uint8Array[] = [pbBytes(1, concatBytes(chatParts))];
  if (opts.stepIndices?.length) {
    rootParts.push(pbBytes(2, concatBytes(opts.stepIndices.map((idx) => encodeVarint(idx)))));
  }
  if (opts.executionModelEnum !== undefined) {
    rootParts.push(pbBytes(3, pbBytes(60, pbVarint(1, opts.executionModelEnum))));
  }
  if (opts.error) rootParts.push(pbString(5, opts.error));
  return concatBytes(rootParts);
}

function encodeStepMetadata(opts: {
  createdMs?: number;
  completedMs?: number;
  usage?: Parameters<typeof encodeUsage>[0];
  requestId?: string;
}): Uint8Array {
  const parts: Uint8Array[] = [];
  if (opts.createdMs !== undefined) parts.push(pbTimestamp(1, opts.createdMs));
  if (opts.completedMs !== undefined) parts.push(pbTimestamp(8, opts.completedMs));
  if (opts.usage) parts.push(pbBytes(9, encodeUsage(opts.usage)));
  if (opts.requestId) parts.push(pbString(35, opts.requestId));
  return concatBytes(parts);
}

function encodeCheckpointPayload(summary?: string): Uint8Array {
  const cpParts = summary ? [pbString(5, summary)] : [pbString(4, "Short title")];
  return pbBytes(30, concatBytes(cpParts));
}

type SqliteModule = {
  DatabaseSync: new (path: string) => {
    exec(sql: string): void;
    prepare(sql: string): { run(...args: unknown[]): void };
    close(): void;
  };
};

const nodeSqlite = (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.("node:sqlite") as
  | SqliteModule
  | undefined;

let rootDir = "";

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "bp-agy-db-"));
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

describe("antigravity speed & protobuf helpers", () => {
  it("separates TTFT from streaming decode speed and filters buffered tail flushes", () => {
    // 24s TTFT + 6s streaming for 300 tokens => stream TPS = 50.0, whole TPS = 10.0.
    expect(
      resolveRequestSpeed({ outputTokens: 300, ttftMs: 24_000, streamingMs: 6_000 }),
    ).toEqual({
      durationMs: 30_000,
      tpsDurationMs: 6_000,
      tps: 50,
      wholeTps: 10,
      tpsMode: "stream",
      isStreamed: true,
      isBufferedTail: false,
    });

    // Buffered tail flush: 1000 tokens dumped in 200ms after 20s wait => falls back to whole TPS.
    expect(isBufferedTailFlush(1_000, 200, 20_200)).toBe(true);
    expect(
      resolveRequestSpeed({ outputTokens: 1_000, ttftMs: 20_000, streamingMs: 200 }),
    ).toMatchObject({
      tpsMode: "whole",
      isStreamed: false,
      isBufferedTail: true,
      tps: 49.5,
    });

    // Unknown timings never become 0.
    expect(resolveRequestSpeed({ outputTokens: 200 })).toEqual({
      isStreamed: false,
      isBufferedTail: false,
    });
  });

  it("distinguishes real compaction checkpoints from title checkpoints and cleared compactions", () => {
    expect(classifyCheckpoint(encodeCheckpointPayload("Summary of earlier work"))).toEqual({ isCompaction: true });
    expect(classifyCheckpoint(encodeCheckpointPayload(undefined))).toEqual({ isCompaction: false });
    expect(classifyCheckpoint(new Uint8Array(), { status: 5, hasStatus: true, hasPayload: true })).toEqual({
      isCompaction: true,
    });
  });

  it("decodes generation metadata safely and returns null on corrupt bytes", () => {
    const raw = encodeGenMetadata({
      stepIndices: [1, 2],
      modelEnum: 1026,
      executionModelEnum: 1026,
      modelName: "Claude Opus 4.6 (Thinking)",
      requestId: "req-1",
      timestampMs: 1_700_000_000_000,
      ttftMs: 1_500,
      streamingMs: 3_000,
      usage: { input: 1_200, cacheRead: 18_000, cacheWrite: 400, output: 300, thinking: 120, response: 180 },
      context: { used: 42_000, max: 200_000 },
    });
    const decoded = decodeGeneration(raw);
    expect(decoded).toMatchObject({
      stepIndices: [1, 2],
      modelName: "Claude Opus 4.6 (Thinking)",
      role: "execution",
      requestId: "req-1",
      ttftMs: 1_500,
      streamingMs: 3_000,
      context: { usedTokens: 42_000, maxTokens: 200_000 },
      usage: {
        inputTokens: 1_200,
        cacheReadTokens: 18_000,
        cacheWriteTokens: 400,
        outputTokens: 300,
        thinkingTokens: 120,
        responseTokens: 180,
      },
    });
    expect(decodeGeneration(Uint8Array.from([0xff, 0xff, 0xff]))).toBeNull();
    expect(() => decodeProtobufFields(Uint8Array.from([0x0a, 0x99]))).toThrow();
  });
});

describe.skipIf(!nodeSqlite)("antigravity SQLite conversation reader", () => {
  const SESSION = "3f559794-3913-4502-b5b8-5a6ffb165dcb";

  async function createTestDb(sessionId = SESSION) {
    const convDir = join(rootDir, "conversations");
    await mkdir(convDir, { recursive: true });
    const dbPath = join(convDir, `${sessionId}.db`);
    const db = new nodeSqlite!.DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
    `);
    return { db, dbPath };
  }

  it("parses streaming, retries, compaction, multi-model planner/execution, and summarizes per turn without double counting", async () => {
    const { db, dbPath } = await createTestDb();
    const insertGen = db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
    const insertStep = db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)");

    // Turn 1: t = 10_000 .. 45_000
    // Step 1: Planner call (model enum 1537 != execution 1026), 1 retry with retry usage
    insertStep.run(1, 10, 3, encodeStepMetadata({ createdMs: 10_500, completedMs: 20_500 }), null);
    insertGen.run(
      0,
      encodeGenMetadata({
        stepIndices: [1],
        modelEnum: 1537,
        executionModelEnum: 1026,
        requestId: "req-plan-1",
        ttftMs: 6_000,
        streamingMs: 4_000,
        retries: 1,
        retryEntries: [
          {
            usage: { id: "retry-1", input: 500, output: 10 },
            error: "INTERNAL secret_token_should_never_leak",
          },
        ],
        usage: { id: "gen-1", input: 1_000, cacheRead: 9_000, output: 200, thinking: 80, response: 120 },
      }),
    );

    // Step 2: Compaction checkpoint (step_type 23) with its own LLM usage in steps.metadata.9
    insertStep.run(
      2,
      23,
      3,
      encodeStepMetadata({
        createdMs: 22_000,
        completedMs: 25_000,
        usage: { id: "cp-1", modelEnum: 1026, input: 4_000, cacheRead: 16_000, output: 600 },
      }),
      encodeCheckpointPayload("Compacted earlier conversation context"),
    );

    // Step 3: Execution call (model enum 1026 == execution 1026)
    insertStep.run(3, 10, 3, encodeStepMetadata({ createdMs: 26_000, completedMs: 42_000 }), null);
    insertGen.run(
      1,
      encodeGenMetadata({
        stepIndices: [3],
        modelEnum: 1026,
        executionModelEnum: 1026,
        modelName: "Claude Opus 4.6 (Thinking)",
        requestId: "req-exec-1",
        ttftMs: 12_000,
        streamingMs: 4_000,
        usage: { id: "gen-2", input: 2_000, cacheRead: 18_000, cacheWrite: 500, output: 400, thinking: 150, response: 250 },
        context: { used: 35_000, max: 200_000 },
      }),
    );

    // Turn 2: t = 60_000 .. 70_000 (must not leak into Turn 1)
    insertStep.run(4, 10, 3, encodeStepMetadata({ createdMs: 61_000, completedMs: 68_000 }), null);
    insertGen.run(
      2,
      encodeGenMetadata({
        stepIndices: [4],
        modelEnum: 1016,
        modelName: "Gemini 3.1 Pro (High)",
        requestId: "req-turn-2",
        ttftMs: 2_000,
        streamingMs: 5_000,
        usage: { id: "gen-3", input: 800, cacheRead: 2_200, output: 500 },
      }),
    );
    db.close();

    const parsed = parseAntigravityDatabase(dbPath);
    expect(parsed).not.toBeNull();
    expect(parsed!.schemaVersion).toBe(AGY_RECORD_SCHEMA_VERSION);
    expect(parsed!.requests).toHaveLength(4);
    expect(parsed!.latestContext).toEqual({ usedTokens: 35_000, maxTokens: 200_000 });

    // Session totals include gen-1 + retry-1 + cp-1 + gen-2 + gen-3, with zero double counting.
    expect(parsed!.totals).toEqual({
      inputTokens: 1_000 + 500 + 4_000 + 2_000 + 800,
      cachedReadTokens: 9_000 + 16_000 + 18_000 + 2_200,
      cacheWriteTokens: 500,
      outputTokens: 200 + 10 + 600 + 400 + 500,
      thinkingTokens: 80 + 150,
      totalTokens: 8_300 + 45_200 + 500 + 1_710,
    });

    // Turn 1 summary: 2 generation calls + 1 compaction, 1 retry, average TTFT = (6000 + 12000)/2 = 9000ms,
    // stream TPS = (200 + 400) / (4s + 4s) = 75.0 t/s.
    const turn1 = summarizeAgyTurn(parsed!, { startedAt: 10_000, endedAt: 44_000 });
    expect(turn1).not.toBeNull();
    expect(turn1!.model).toBe("Claude Opus 4.6 (Thinking)");
    expect(turn1!.usage).toEqual({
      inputTokens: 1_000 + 4_000 + 2_000,
      cachedInputTokens: 9_000 + 16_000 + 18_000,
      cacheCreationInputTokens: 500,
      outputTokens: 200 + 600 + 400,
      contextWindowUsedTokens: 35_000,
      contextWindowMaxTokens: 200_000,
    });
    expect(turn1!.breakdown).toMatchObject({
      schemaVersion: AGY_RECORD_SCHEMA_VERSION,
      ttftMs: 9_000,
      streamingMs: 8_000,
      outputTps: 75,
      tpsMode: "stream",
      apiTurnCount: 2,
      retryCount: 1,
      compactionCount: 1,
      thinkingTokens: 230,
    });
    expect(turn1!.breakdown.requests).toHaveLength(3);
    expect(turn1!.breakdown.requests![0]).toMatchObject({
      model: "Orchestrator (Neon)",
      role: "planner",
      retries: 1,
      ttftMs: 6_000,
      streamingMs: 4_000,
      tps: 50,
      tpsMode: "stream",
    });
    expect(turn1!.breakdown.requests![1]).toMatchObject({
      kind: "compaction",
      role: "compaction",
      model: "Claude Opus 4.6 (Thinking)",
      inputTokens: 4_000,
      cachedInputTokens: 16_000,
      outputTokens: 600,
    });
    expect(turn1!.breakdown.requests![2]).toMatchObject({
      model: "Claude Opus 4.6 (Thinking)",
      role: "execution",
      ttftMs: 12_000,
      streamingMs: 4_000,
      tps: 100,
      tpsMode: "stream",
    });
    // Privacy: raw error text never appears anywhere in the returned turn summary.
    expect(JSON.stringify(turn1)).not.toContain("secret_token_should_never_leak");

    // Turn 2 summary bounded by afterTimestampMs does not overlap Turn 1.
    const turn2 = summarizeAgyTurn(parsed!, { endedAt: 69_000, afterTimestampMs: 44_000 });
    expect(turn2!.breakdown.apiTurnCount).toBe(1);
    expect(turn2!.breakdown.requests).toHaveLength(1);
    expect(turn2!.model).toBe("Gemini 3.1 Pro (High)");
  });

  it("refreshes cached reads on WAL/DB updates and rejects symlinked or unsafe session IDs", async () => {
    const { db, dbPath } = await createTestDb();
    db.exec("PRAGMA journal_mode=WAL;");
    db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(
      0,
      encodeGenMetadata({
        modelName: "Gemini 3.1 Pro (High)",
        timestampMs: 10_000,
        usage: { id: "g1", input: 100, cacheRead: 400, output: 50 },
      }),
    );

    let clock = 0;
    const reader = createAntigravityDbReader({ dirs: [rootDir], now: () => clock });
    expect(await reader.readSessionTokens(SESSION)).toEqual({ total: 550, cached: 400 });

    // Write another generation while WAL is active; cache stamp includes -wal and refreshes immediately.
    db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(
      1,
      encodeGenMetadata({
        modelName: "Gemini 3.1 Pro (High)",
        timestampMs: 20_000,
        usage: { id: "g2", input: 200, cacheRead: 800, output: 100 },
      }),
    );
    expect(await reader.readSessionTokens(SESSION)).toEqual({ total: 1_650, cached: 1_200 });
    db.close();

    // Unsafe traversal and symlinked DB files are ignored.
    expect(await reader.readSessionTokens("../escape")).toBeNull();
    const linkSession = "symlink-session-1";
    await symlink(dbPath, join(rootDir, "conversations", `${linkSession}.db`));
    expect(await reader.readSessionTokens(linkSession)).toBeNull();

    // Corrupt non-SQLite file degrades cleanly to null.
    const corruptSession = "corrupt-session-1";
    await writeFile(join(rootDir, "conversations", `${corruptSession}.db`), "not a sqlite file");
    expect(await reader.readSessionTokens(corruptSession)).toBeNull();
  });
});
