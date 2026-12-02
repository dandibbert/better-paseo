import React, { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { TurnBreakdown, TurnRequestRecord } from "../../shared/turn-usage-rpc";
import { resolveLanguage } from "../i18n/settings-strings";
import { toolbarLabel } from "../i18n/toolbar-strings";
import { useEnhancerPreferences } from "../preferences";
import { TYPE } from "../ui/tokens/typography";
import { unselectable } from "./selection";
import type { ExtendedThemeTokens } from "./theme-tokens";

function valid(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function formatMs(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  return `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)}s`;
}

function formatCompactCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(Math.round(count));
}

function roleLabel(request: TurnRequestRecord, language: ReturnType<typeof useEnhancerPreferences>["language"]): string | null {
  if (request.kind === "compaction" || request.role === "compaction") return toolbarLabel("Compaction", language);
  if (request.kind === "checkpoint" || request.role === "checkpoint") return toolbarLabel("Checkpoint", language);
  if (request.role === "planner") return toolbarLabel("Planner", language);
  if (request.role === "execution") return toolbarLabel("Execution", language);
  return null;
}

function formatTimingLine(request: TurnRequestRecord, lang: "zh" | "en"): string {
  const parts: string[] = [];
  if (valid(request.ttftMs)) {
    parts.push(`${lang === "zh" ? "首字" : "TTFT"} ${formatMs(request.ttftMs)}`);
  }
  if (valid(request.streamingMs)) {
    parts.push(`${lang === "zh" ? "流式" : "Stream"} ${formatMs(request.streamingMs)}`);
  } else if (valid(request.durationMs)) {
    parts.push(`${lang === "zh" ? "耗时" : "Total"} ${formatMs(request.durationMs)}`);
  }
  if (valid(request.tps) && request.tps > 0) {
    const prefix = request.tpsMode === "whole" ? "~" : "";
    parts.push(`${prefix}${request.tps.toFixed(1)} t/s`);
  }
  return parts.join(" · ");
}

function formatTokensLine(request: TurnRequestRecord, lang: "zh" | "en"): string {
  const parts: string[] = [];
  const input = valid(request.inputTokens) ? request.inputTokens : null;
  const cached = valid(request.cachedInputTokens) ? request.cachedInputTokens : null;
  const cacheWrite = valid(request.cacheCreationInputTokens) ? request.cacheCreationInputTokens : null;
  const output = valid(request.outputTokens) ? request.outputTokens : null;
  const thinking = valid(request.thinkingTokens) ? request.thinkingTokens : null;

  if (input !== null) {
    parts.push(`${lang === "zh" ? "输入" : "In"} ${formatCompactCount(input)}`);
  }
  if (cached !== null && cached > 0) {
    const totalIn = (input ?? 0) + cached;
    const hit = totalIn > 0 ? ` (${(Math.floor((cached / totalIn) * 1000) / 10).toFixed(1)}%)` : "";
    parts.push(`${lang === "zh" ? "缓存" : "Cache"} ${formatCompactCount(cached)}${hit}`);
  }
  if (cacheWrite !== null && cacheWrite > 0) {
    parts.push(`${lang === "zh" ? "写缓存" : "Write"} ${formatCompactCount(cacheWrite)}`);
  }
  if (output !== null) {
    parts.push(`${lang === "zh" ? "输出" : "Out"} ${formatCompactCount(output)}`);
  }
  if (thinking !== null && thinking > 0) {
    parts.push(`${lang === "zh" ? "思考" : "Think"} ${formatCompactCount(thinking)}`);
  }
  return parts.join(" · ");
}

export interface TurnRequestBreakdownProps {
  breakdown: TurnBreakdown;
  tokens: ExtendedThemeTokens;
  /** Compact sheet layout uses card styling matching TurnDetailsSheet. */
  sheet?: boolean;
}

/**
 * Collapsible per-request breakdown inside Turn details: shows how many model
 * calls ran in the turn, each call's model, TTFT vs streaming speed, cache
 * hit rate, retries, and compaction steps.
 */
export function TurnRequestBreakdown({ breakdown, tokens, sheet = false }: TurnRequestBreakdownProps) {
  const { language } = useEnhancerPreferences();
  const lang = resolveLanguage(language);
  const [expanded, setExpanded] = useState(false);
  const requests = breakdown.requests ?? [];
  if (requests.length === 0) return null;

  const summaryBits: string[] = [];
  if (breakdown.retryCount && breakdown.retryCount > 0) {
    summaryBits.push(lang === "zh" ? `${breakdown.retryCount} 次重试` : `${breakdown.retryCount} ${breakdown.retryCount === 1 ? "retry" : "retries"}`);
  }
  if (breakdown.compactionCount && breakdown.compactionCount > 0) {
    summaryBits.push(lang === "zh" ? `${breakdown.compactionCount} 次压缩` : `${breakdown.compactionCount} ${breakdown.compactionCount === 1 ? "compaction" : "compactions"}`);
  }
  const summarySuffix = summaryBits.length > 0 ? ` · ${summaryBits.join(" · ")}` : "";
  const headerLabel = `${toolbarLabel("Requests", language)} (${requests.length})${summarySuffix}`;
  const mutedStyle = [styles.text, unselectable, { color: tokens.foregroundMuted, fontFamily: tokens.fontUi }];
  const valueStyle = [styles.text, unselectable, { color: tokens.foreground, fontFamily: tokens.fontUi }];

  return (
    <View
      testID="turn-request-breakdown"
      style={[
        sheet ? styles.sheetContainer : styles.panelContainer,
        sheet
          ? { backgroundColor: tokens.v2.surface1 }
          : { borderTopColor: tokens.v2.borderSubtle },
      ]}
    >
      <Pressable
        testID="turn-request-breakdown-toggle"
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        accessibilityLabel={headerLabel}
        onPress={() => setExpanded((current) => !current)}
        style={sheet ? styles.sheetHeader : styles.panelHeader}
      >
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={14}
          color={tokens.foregroundMuted}
        />
        <Text numberOfLines={1} style={[valueStyle, styles.headerText]}>
          {headerLabel}
        </Text>
      </Pressable>
      {expanded ? (
        <View testID="turn-request-breakdown-list" style={styles.list}>
          {requests.map((request, index) => {
            const role = roleLabel(request, language);
            const timing = formatTimingLine(request, lang);
            const tokenLine = formatTokensLine(request, lang);
            const badges: string[] = [];
            if (role) badges.push(role);
            if (request.retries && request.retries > 0) {
              badges.push(lang === "zh" ? `重试×${request.retries}` : `Retry ×${request.retries}`);
            }
            if (request.status === "error") {
              badges.push(toolbarLabel("Error", language));
            }
            return (
              <View
                key={`req-${index}`}
                testID={`turn-request-item-${index}`}
                style={[
                  styles.item,
                  {
                    backgroundColor: index % 2 === 0 ? tokens.surface0 : tokens.v2.surface1,
                    borderTopColor: tokens.v2.borderSubtle,
                  },
                ]}
              >
                <View style={styles.itemHeader}>
                  <Text numberOfLines={1} style={[valueStyle, styles.itemTitle]}>
                    {`#${index + 1}${request.model ? ` · ${request.model}` : ""}`}
                  </Text>
                  {badges.length > 0 ? (
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.badge,
                        unselectable,
                        {
                          color: request.status === "error" ? tokens.danger : tokens.foregroundMuted,
                          fontFamily: tokens.fontUi,
                        },
                      ]}
                    >
                      {badges.join(" · ")}
                    </Text>
                  ) : null}
                </View>
                {timing ? <Text style={[mutedStyle, styles.metricsLine]}>{timing}</Text> : null}
                {tokenLine ? <Text style={[mutedStyle, styles.metricsLine]}>{tokenLine}</Text> : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panelContainer: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  sheetContainer: {
    borderRadius: 12,
    overflow: "hidden",
  },
  panelHeader: {
    minHeight: 32,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  sheetHeader: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  headerText: {
    flex: 1,
    fontWeight: "500",
  },
  list: {
    flexDirection: "column",
  },
  item: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 6,
    gap: 2,
  },
  itemHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 6,
  },
  itemTitle: {
    flex: 1,
    minWidth: 0,
    fontWeight: "500",
  },
  badge: {
    fontSize: TYPE.button.size - 1,
    lineHeight: TYPE.button.lineHeight,
    flexShrink: 0,
  },
  metricsLine: {
    fontVariant: ["tabular-nums"],
  },
  text: {
    fontSize: TYPE.button.size,
    lineHeight: TYPE.button.lineHeight,
  },
});
