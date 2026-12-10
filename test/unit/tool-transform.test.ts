import { describe, expect, it } from "vitest";
import type { ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { transformToolCall, transformToolCallAt } from "../../client/tools/transform";
import { classifyTool, type ToolCallPayload } from "../../client/tools/classify";
import { readUserQuestions } from "../../client/tools/user-questions";

function item(extra: Partial<ToolCallTimelineItem> = {}): ToolCallTimelineItem {
  return {
    type: "tool_call",
    callId: "c1",
    name: "plan_approval",
    status: "completed",
    error: null,
    detail: { type: "plan", text: "# Ship it" },
    ...extra,
  } as ToolCallTimelineItem;
}

function data(input: ToolCallTimelineItem, phase: "streaming" | "complete" = "complete") {
  return transformToolCall({ item: input, phase })?.items[0]?.data as Record<string, unknown> | undefined;
}

describe("tool_call transformer", () => {
  it("keeps structured Codex questions through transformation and classification", () => {
    const questions = [{ id: "scope", header: "Scope", question: "Which platforms?", multiSelect: true,
      options: [{ label: "iOS" }, { label: "Web" }] }];
    const payload = data(item({ name: "request_user_input", detail: { type: "plain_text", text: "Questions and answers" },
      metadata: { questions, answers: { scope: ["iOS", "Web"] }, sessionId: "private-session" },
    })) as unknown as ToolCallPayload;
    expect(readUserQuestions(classifyTool(payload))).toMatchObject({ questions: [{ question: "Which platforms?", answer: "iOS, Web" }] });
    expect(JSON.stringify(payload)).not.toContain("private-session");
  });
  it("carries a plan's verdict, and no other metadata", () => {
    expect(data(item({ metadata: { approved: false, sessionId: "s", big: { x: 1 } } }))).toEqual({
      name: "plan_approval",
      status: "completed",
      detail: { type: "plan", text: "# Ship it" },
      callId: "c1",
      error: null,
      phase: "complete",
      approved: false,
    });
    expect(data(item({ metadata: { approved: true } }))?.approved).toBe(true);
    expect(data(item({ metadata: { approved: "yes" } }))).not.toHaveProperty("approved");
    expect(data(item())).not.toHaveProperty("approved");
  });

  it.each([
    "render_ui",
    " RENDER_UI ",
    "paseo_render_ui",
    "mcp__paseo__render_ui",
    "MCP__PASEO_CUSTOM__RENDER_UI",
    "paseo.render_ui",
    "paseo_custom.render_ui",
  ])("does not take over Paseo GenUI tool %s", (name) => {
    // A completed card, an in-flight skeleton, and a rejected call must all
    // remain native. Returning { items: [] } would delete the GenUI row.
    for (const status of ["running", "completed", "failed", "canceled"] as const) {
      const tool = item({
        name,
        status,
        detail: {
          type: "unknown",
          input: { type: "metric", title: "Sample", data: { value: 42 } },
          output: null,
        },
      });
      const phase = status === "running" ? "streaming" : "complete";
      expect(transformToolCall({ item: tool, phase })).toBeUndefined();
    }
  });

  it.each([
    "mcp__other__render_ui",
    "mcp__paseo__render_ui_preview",
    "paseo.render_ui_extra",
    "render_ui_preview",
    "custom_render_ui",
    "paseo_render_ui_preview",
  ])("still enhances a non-native tool named %s", (name) => {
    const transformed = data(item({
      name,
      detail: { type: "unknown", input: {}, output: null },
    }));
    expect(transformed).toMatchObject({ name, status: "completed", phase: "complete" });
  });

  it("keeps a canceled status as the host reported it", () => {
    expect(data(item({ status: "canceled", metadata: {} }))?.status).toBe("canceled");
  });

  it("claims a message from another agent without the sender the host withholds", () => {
    const message = item({
      callId: "paseo-agent-message:m1",
      name: "agent_message",
      detail: { type: "plain_text", text: "Done: tests pass", icon: "bot" },
    });
    expect(data(message)).toEqual({
      name: "agent_message",
      status: "completed",
      detail: { type: "plain_text", text: "Done: tests pass", icon: "bot" },
      callId: "paseo-agent-message:m1",
      error: null,
      phase: "complete",
    });
  });

  it("does not take over user-origin shell cards or request_terminal_control", () => {
    const userShell = item({
      name: "shell",
      status: "running",
      detail: {
        type: "shell",
        command: "git status",
        origin: "user",
        terminalId: "term-1",
      } as unknown as ToolCallTimelineItem["detail"],
    });
    expect(transformToolCall({ item: userShell, phase: "streaming" })).toBeUndefined();

    const agentShell = data(
      item({
        name: "shell",
        detail: { type: "shell", command: "git status" },
      }),
    );
    expect(agentShell).toMatchObject({ name: "shell", status: "completed" });

    for (const name of [
      "request_terminal_control",
      "paseo_request_terminal_control",
      "mcp__paseo__request_terminal_control",
      "paseo.request_terminal_control",
    ]) {
      const control = item({
        name,
        status: "running",
        detail: { type: "unknown", input: { terminalId: "t1", reason: "Auth" }, output: null },
      });
      expect(transformToolCall({ item: control, phase: "streaming" })).toBeUndefined();
    }

    for (const name of [
      "request_user_command",
      " REQUEST_USER_COMMAND ",
      "paseo_request_user_command",
      "mcp__paseo__request_user_command",
      "mcp__paseo_custom__request_user_command",
      "paseo.request_user_command",
      "paseo_custom.request_user_command",
    ]) {
      for (const status of ["running", "completed", "failed", "canceled"] as const) {
        const commandRequest = item({
          name,
          status,
          detail: { type: "unknown", input: { command: "gh auth login", reason: "Auth" }, output: null },
        });
        const phase = status === "running" ? "streaming" : "complete";
        expect(transformToolCall({ item: commandRequest, phase })).toBeUndefined();
      }
    }

    for (const name of [
      "mcp__other__request_user_command",
      "request_user_command_extra",
      "paseo.request_user_command_preview",
    ]) {
      const transformed = data(
        item({
          name,
          detail: { type: "unknown", input: {}, output: null },
        }),
      );
      expect(transformed).toMatchObject({ name, status: "completed", phase: "complete" });
    }
  });

  it("preserves native GenUI, terminal control, user command, and user shell cards at every timeline level", () => {
    const nativeItems = [
      item({
        name: "render_ui",
        status: "completed",
        detail: { type: "unknown", input: { type: "metric", title: "Sample", data: { value: 42 } }, output: null },
      }),
      item({
        name: "request_terminal_control",
        status: "running",
        detail: { type: "unknown", input: { terminalId: "t1", reason: "Auth" }, output: null },
      }),
      item({
        name: "request_user_command",
        status: "running",
        detail: { type: "unknown", input: { command: "gh auth login", reason: "Auth" }, output: null },
      }),
      item({
        name: "shell",
        status: "running",
        detail: { type: "shell", command: "git status", origin: "user", terminalId: "term-1" } as unknown as ToolCallTimelineItem["detail"],
      }),
    ];

    for (const timelineLevel of ["simple", "standard", "detailed"] as const) {
      for (const tool of nativeItems) {
        expect(
          transformToolCallAt(
            { item: tool, phase: tool.status === "running" ? "streaming" : "complete" },
            { chatEnabled: true, timelineLevel, assistantMarkdown: true },
          ),
        ).toBeUndefined();
      }
    }
  });
});
