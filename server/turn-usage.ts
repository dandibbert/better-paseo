import { projectlessAgent, requireTaskRead } from "./tasks/access";
import { sessionHomes } from "./session-home";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PaseoAgentTimelineHandle } from "./paseo-types";
import type { PluginServerContext, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { z } from "zod";
import { pluginDataDir } from "./plugin-data";
import { sessionSpendRpc } from "../shared/session-spend-rpc";
import { sessionSpend } from "./session-spend";
import { withWorkspaceApi, workspaceApi } from "./tasks/provider-subagents";
import { canAutoReadTimeline } from "../shared/auto-read-timeline";
import { antigravityQuota, isClaudeErrorReply } from "../shared/error-reply";
import { createAntigravityDbReader, summarizeAgyTurn, type AntigravityDbReader } from "./antigravity-db";
import { lastTurnsRpc, recordedTurnSchema, turnUsageRpc, turnUsageSchema, type LastTurn, type RecordedTurn, type SessionTurnModel } from "../shared/turn-usage-rpc";
import { createSessionModelReader, type SessionModelReader } from "./session-turn-models";
/** A file-name safe agent ID; anything else is neither read nor written. */
const AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
/** The turns kept per agent; the oldest go first. */
const TURNS_KEPT = 500;

const ledgerSchema = z.array(recordedTurnSchema);

function isAntigravityProvider(provider: string | undefined): boolean {
  return provider === "antigravity" || provider === "antigravity-t3";
}

function readAgentSessionId(snapshot: unknown): string | undefined {
  const sessionId = (snapshot as { persistence?: { sessionId?: unknown } | null } | undefined)?.persistence?.sessionId;
  return typeof sessionId === "string" && sessionId.trim().length > 0 ? sessionId.trim() : undefined;
}

export function turnUsageDir(): string {
  return join(pluginDataDir(), "turn-usage");
}

/** One JSON file per agent. Writes to an agent run one at a time. */
export function createTurnUsageLedger(dir: string) {
  const queues = new Map<string, Promise<unknown>>();

  async function load(agentId: string): Promise<RecordedTurn[]> {
    try {
      return ledgerSchema.parse(JSON.parse(await readFile(join(dir, `${agentId}.json`), "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  function queued<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    const run = (queues.get(agentId) ?? Promise.resolve()).catch(() => {}).then(task);
    queues.set(agentId, run);
    void run.finally(() => { if (queues.get(agentId) === run) queues.delete(agentId); }).catch(() => {});
    return run;
  }

  return {
    read(agentId: string): Promise<RecordedTurn[]> {
      if (!AGENT_ID_PATTERN.test(agentId)) return Promise.resolve([]);
      return queued(agentId, () => load(agentId)).catch(() => []);
    },
    record(agentId: string, turn: RecordedTurn): Promise<void> {
      if (!AGENT_ID_PATTERN.test(agentId)) return Promise.resolve();
      return queued(agentId, async () => {
        const turns = await load(agentId);
        // A completion without usage leaves the agent's previous figure in
        // place. The same figure again is that stale reading, not this turn's.
        // Turns backed by a scoped per-turn breakdown already reflect only this turn.
        let entry = turn;
        if (turn.usage && !turn.breakdown) {
          const counted = turns.findLast((recorded) => recorded.usage);
          if (counted && JSON.stringify(counted.usage) === JSON.stringify(turn.usage)) {
            const { usage: _stale, ...timing } = turn;
            entry = timing;
          }
        }
        // Keep every known end, including one without usage, so it supersedes the previous turn.
        turns.push(entry);
        await mkdir(dir, { recursive: true });
        const path = join(dir, `${agentId}.json`);
        const temp = `${path}.${process.pid}.tmp`;
        await writeFile(temp, JSON.stringify(turns.slice(-TURNS_KEPT)));
        await rename(temp, path);
      });
    },
  };
}

interface TurnItem {
  type: string;
  text?: unknown;
}

/** Why a turn stopped short, or undefined when it finished its work. */
export function turnError(provider: string, outcome: PluginTurnOutcome, timeline: readonly TurnItem[]): string | undefined {
  if (outcome.kind === "failed") return outcome.error?.message?.trim() || undefined;
  if (outcome.kind !== "completed" || (provider !== "claude" && provider !== "antigravity")) return undefined;
  const last = timeline.at(-1);
  if (last?.type !== "assistant_message" || typeof last.text !== "string") return undefined;
  const text = last.text.trim();
  const failed = provider === "claude" ? isClaudeErrorReply(text) : antigravityQuota(text) !== undefined;
  return failed ? text : undefined;
}

/** The host may omit hook timeline items; match the tail to the recorded turn. */
async function readTurnTail(timeline: PaseoAgentTimelineHandle, turnId: string): Promise<TurnItem[]> {
  const page = await timeline.refetch({ direction: "tail", projection: "projected", limit: 1 });
  const last = page.entries.at(-1);
  return !page.error && last?.turnId === turnId ? [last.item] : [];
}

/** Turn starts kept in memory until their end; more than this means ends were missed. */
const STARTS_KEPT = 1_000;

interface TurnStartSnapshot {
  at: number;
  model?: string;
  thinkingOptionId?: string | null;
  ready?: Promise<void>;
}

function readModelConfig(snapshot: {
  model?: string | null;
  thinkingOptionId?: string | null;
  effectiveThinkingOptionId?: string | null;
} | null | undefined): { model?: string; thinkingOptionId?: string | null } {
  if (!snapshot) return {};
  const model = typeof snapshot.model === "string" && snapshot.model.trim() ? snapshot.model.trim() : undefined;
  const rawThinking = snapshot.effectiveThinkingOptionId !== undefined
    ? snapshot.effectiveThinkingOptionId
    : snapshot.thinkingOptionId;
  const thinkingOptionId = rawThinking === undefined
    ? undefined
    : (typeof rawThinking === "string" && rawThinking.trim() ? rawThinking.trim() : null);
  return {
    ...(model !== undefined ? { model } : {}),
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
  };
}

/**
 * Records each turn's start and end as the daemon announces them, the usage and
 * active model/thinking level of each turn, and answers `turns.usage`.
 */
export function registerTurnUsageServer(
  server: PluginServerContext,
  ledger = createTurnUsageLedger(turnUsageDir()),
  now = () => Date.now(),
  sessionModels: SessionModelReader = createSessionModelReader(sessionHomes(server)),
  agyReader: AntigravityDbReader = createAntigravityDbReader({ now }),
): void {
  const starts = new Map<string, TurnStartSnapshot>();
  /** Last recorded end per agent, used to bound Antigravity SQLite windows when a start was missed. */
  const lastEnded = new Map<string, number>();
  /** Each agent's turn end still being recorded, so `turns.last` and `turns.usage` wait for it. */
  const ending = new Map<string, Promise<void>>();
  const key = (agentId: string, turnId: string) => `${agentId}\n${turnId}`;

  server.addHook("agent.turn.before", async ({ agent, turnId }, context) => {
    if (!turnId) return;
    const entry: TurnStartSnapshot = { at: now() };
    const paseo = context?.paseo;
    if (paseo) {
      entry.ready = (async () => {
        try {
          const refreshed = await withWorkspaceApi(paseo, (api) => api.agents.ref(agent.id).refresh());
          const config = readModelConfig(refreshed?.agent);
          if (config.model !== undefined) entry.model = config.model;
          if (config.thinkingOptionId !== undefined) entry.thinkingOptionId = config.thinkingOptionId;
        } catch {
          // A failed start snapshot falls back to the end snapshot.
        }
      })();
    }
    starts.set(key(agent.id, turnId), entry);
    if (starts.size > STARTS_KEPT) starts.delete(starts.keys().next().value!);
  });

  server.addHook("agent.turn.after", async (event, context) => {
    const { agent, turnId, outcome } = event;
    // Paseo 0.14 and 0.15 send the turn's items; 0.16 sends none.
    const timeline = (event as { timeline?: readonly TurnItem[] }).timeline;
    const paseo = context?.paseo;
    if (!turnId) return;
    const endedAt = now();
    const startEntry = starts.get(key(agent.id, turnId));
    starts.delete(key(agent.id, turnId));
    const previousEnd = lastEnded.get(agent.id);
    if (previousEnd === undefined || endedAt > previousEnd) lastEnded.set(agent.id, endedAt);
    const done = (async () => {
      if (startEntry?.ready) await startEntry.ready;
      const startedAt = startEntry?.at;
      let items: readonly TurnItem[] = timeline ?? [];
      if ((agent.provider === "claude" || agent.provider === "antigravity") && outcome.kind === "completed" && items.length === 0) {
        try {
          if (paseo) items = await readTurnTail((await workspaceApi(paseo)).agents.ref(agent.id).timeline, turnId);
        } catch {
          // A failed timeline read costs error detection, never the turn record.
        }
      }
      const error = turnError(agent.provider, outcome, items);
      let usage: RecordedTurn["usage"];
      let model = startEntry?.model;
      let thinkingOptionId = startEntry?.thinkingOptionId;
      let breakdown: RecordedTurn["breakdown"];
      const isAgy = isAntigravityProvider(agent.provider);
      if (outcome.kind === "completed" || model === undefined || (isAgy && outcome.kind === "failed")) {
        try {
          const snapshot = paseo ? (await withWorkspaceApi(paseo, (api) => api.agents.ref(agent.id).refresh()))?.agent : undefined;
          if (outcome.kind === "completed") {
            const parsed = turnUsageSchema.safeParse(snapshot?.lastUsage);
            if (parsed.success && Object.keys(parsed.data).length) usage = parsed.data;
          }
          const endConfig = readModelConfig(snapshot);
          if (model === undefined && endConfig.model !== undefined) model = endConfig.model;
          if (thinkingOptionId === undefined && endConfig.thinkingOptionId !== undefined) {
            thinkingOptionId = endConfig.thinkingOptionId;
          }
          if (isAgy && (outcome.kind === "completed" || outcome.kind === "failed")) {
            const sessionId = readAgentSessionId(snapshot);
            if (sessionId) {
              const summary = await agyReader.readTurnSummary(sessionId, {
                startedAt: startedAt !== undefined && startedAt <= endedAt ? startedAt : undefined,
                endedAt,
                afterTimestampMs: previousEnd !== undefined && previousEnd < endedAt ? previousEnd : undefined,
              });
              if (summary) {
                breakdown = summary.breakdown;
                if (!model && summary.model) model = summary.model;
                if (!usage && outcome.kind === "completed" && summary.usage) usage = summary.usage;
              }
            }
          }
        } catch {
          // A missed reading costs one turn's figures, never its timing.
        }
      }
      const record: RecordedTurn = {
        turnId,
        ...(startedAt !== undefined && startedAt <= endedAt ? { startedAt } : {}),
        endedAt,
        ...(usage ? { usage } : {}),
        ...(breakdown ? { breakdown } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
        ...(error !== undefined ? { error } : {}),
      };
      try { await ledger.record(agent.id, record); }
      catch { /* A full disk costs the record, never the turn. */ }
    })();
    ending.set(agent.id, done);
    void done.finally(() => { if (ending.get(agent.id) === done) ending.delete(agent.id); });
    return done;
  });

  server.handle(turnUsageRpc, async ({ agentId, since }, context) => {
    const scoped = requireTaskRead(context);
    const { paseo } = context;
    const current = scoped ? await paseo.agents.ref(agentId).refresh() : null;
    await ending.get(agentId);
    const allTurns = await ledger.read(agentId);
    const filtered = allTurns.filter((turn) => since === undefined || turn.endedAt >= since);
    let turns = filtered;
    let recovered: SessionTurnModel[] | undefined;
    try {
      const refreshed = scoped
        ? current ?? (await projectlessAgent(paseo, agentId)).source
        : await withWorkspaceApi(paseo, (api) => api.agents.ref(agentId).refresh());
      const snapshot = refreshed?.agent;
      if (snapshot) {
        if (filtered.some((turn) => !turn.breakdown) && isAntigravityProvider(snapshot.provider)) {
          try {
            const sessionId = readAgentSessionId(snapshot);
            if (sessionId) {
              const session = await agyReader.readSession(sessionId);
              if (session) {
                let previousEnd: number | undefined;
                const enriched = new Map<string, RecordedTurn>();
                for (const turn of allTurns) {
                  if (!turn.breakdown) {
                    const summary = summarizeAgyTurn(session, {
                      startedAt: turn.startedAt,
                      endedAt: turn.endedAt,
                      afterTimestampMs: previousEnd !== undefined && previousEnd < turn.endedAt ? previousEnd : undefined,
                    });
                    if (summary) {
                      enriched.set(turn.turnId, {
                        ...turn,
                        ...(turn.model ? {} : summary.model ? { model: summary.model } : {}),
                        ...(turn.usage ? {} : summary.usage ? { usage: summary.usage } : {}),
                        breakdown: summary.breakdown,
                      });
                    }
                  }
                  previousEnd = turn.endedAt;
                }
                turns = filtered.map((turn) => enriched.get(turn.turnId) ?? turn);
              }
            }
          } catch {
            // Backfill is best-effort; never fail turns.usage.
          }
        }
        try {
          const read = await sessionModels.read(snapshot, since);
          if (read.length) recovered = read;
        } catch {
          // Session file recovery is best-effort; ledger turns still return.
        }
      }
    } catch {
      // Agent refresh is best-effort; ledger turns still return.
    }
    return recovered ? { turns, sessionModels: recovered } : { turns };
  });

  server.handle(sessionSpendRpc, async ({ agentId }, context) => {
    const scoped = requireTaskRead(context);
    const { paseo } = context;
    // A scoped caller may only read an agent it can see; the refresh is that check.
    const current = scoped ? await paseo.agents.ref(agentId).refresh() : null;
    await ending.get(agentId);
    const turns = await ledger.read(agentId);
    let provider: string | undefined = current?.agent.provider;
    if (!scoped) {
      try { provider = (await withWorkspaceApi(paseo, (api) => api.agents.ref(agentId).refresh()))?.agent.provider; } catch { /* Offline agent: use unambiguous models. */ }
    }
    return sessionSpend(turns, provider);
  });
  server.handle(lastTurnsRpc, async ({ agentIds }, context) => {
    const scoped = requireTaskRead(context);
    const { paseo } = context;
    const turns = await Promise.all([...new Set(agentIds)].map(async (agentId): Promise<LastTurn | null> => {
      await ending.get(agentId);
      const turns = await ledger.read(agentId);
      const current = scoped && turns.length ? await paseo.agents.ref(agentId).refresh() : null;
      // Hook reads for an older turn can finish after the newest turn is written.
      let last: RecordedTurn | undefined;
      let lastCosted: RecordedTurn | undefined;
      for (const turn of turns) {
        if (!last || turn.endedAt >= last.endedAt) last = turn;
        if (turn.usage?.totalCostUsd !== undefined && (!lastCosted || turn.endedAt >= lastCosted.endedAt)) lastCosted = turn;
      }
      let error = last?.error;
      // Older ACP turns may end on a quota reply after billable work or with no usage at all.
      const zeroUsage = last?.usage?.inputTokens === 0 && last.usage.outputTokens === 0;
      if (last && !error && (zeroUsage || last.turnId.startsWith("acp:"))) {
        try {
          const extra = scoped && !current ? await projectlessAgent(paseo, agentId) : null;
          const api = scoped ? extra?.api ?? paseo : await workspaceApi(paseo);
          const source = api.agents.ref(agentId);
          const snapshot = scoped ? current ?? extra?.source : await source.refresh();
          const provider = snapshot?.agent.provider;
          if (snapshot && (provider === "antigravity" || (provider === "claude" && zeroUsage)) && canAutoReadTimeline(snapshot.agent)) {
            error = turnError(provider, { kind: "completed" }, await readTurnTail(source.timeline, last.turnId));
          }
        } catch {
          // The recorded timing remains available if the timeline cannot be read.
        }
      }
      const { inputTokens, cachedInputTokens, outputTokens } = last?.usage ?? {};
      const tokens = inputTokens !== undefined || cachedInputTokens !== undefined || outputTokens !== undefined
        ? { inputTokens, cachedInputTokens, outputTokens } : undefined;
      const cost = lastCosted?.usage?.totalCostUsd;
      return last
        ? {
            agentId,
            ...(last.startedAt !== undefined ? { startedAt: last.startedAt } : {}),
            endedAt: last.endedAt,
            ...(tokens && !error ? { tokens } : {}),
            ...(error !== undefined ? { error } : {}),
            ...(cost !== undefined ? { totalCostUsd: cost } : {}),
          }
        : null;
    }));
    return { turns: turns.filter((turn): turn is LastTurn => turn !== null) };
  });
}
