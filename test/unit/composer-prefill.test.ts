import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";
import {
  canPrefillTerminalCommand,
  isShellCodeLanguage,
  normalizeTerminalCommand,
  prefillTerminalCommand,
  setComposersGetter,
  type RuntimeComposerHandle,
} from "../../client/composer-prefill";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeComposer(overrides: Partial<RuntimeComposerHandle> = {}) {
  const setPrompt = vi.fn();
  const focus = vi.fn().mockResolvedValue(undefined);
  const handle: RuntimeComposerHandle = {
    setPrompt,
    focus,
    ...overrides,
  };
  return { handle, setPrompt, focus };
}

describe("isShellCodeLanguage", () => {
  it.each([
    "sh",
    "bash",
    "zsh",
    "shell",
    "fish",
    "console",
    "terminal",
    "powershell",
    "pwsh",
    "BASH",
    " Zsh ",
    "PowerShell",
  ])("matches shell language %s", (lang) => {
    expect(isShellCodeLanguage(lang)).toBe(true);
  });

  it.each([
    undefined,
    "",
    "   ",
    "ts",
    "typescript",
    "javascript",
    "python",
    "json",
    "plaintext",
    "diff",
    "markdown",
  ])("rejects non-shell language %s", (lang) => {
    expect(isShellCodeLanguage(lang)).toBe(false);
  });
});

describe("prefillTerminalCommand", () => {
  afterEach(() => {
    setComposersGetter(null);
  });

  it("reports unavailable and returns false before a composers getter is registered", () => {
    expect(canPrefillTerminalCommand()).toBe(false);
    expect(prefillTerminalCommand("agent-1", "git status")).toBe(false);
  });

  it("normalizes CRLF and empty edges before prefixing !", () => {
    expect(normalizeTerminalCommand("\r\n  git status  \r\n\r\n")).toBe("git status");
    expect(normalizeTerminalCommand("\n\nif true; then\r\n  echo hi\r\nfi\n\n")).toBe(
      "if true; then\n  echo hi\nfi",
    );
    expect(normalizeTerminalCommand("   \r\n  \n  ")).toBe("");
  });

  it("prefills the matching agent composer and focuses it", () => {
    const agentComposer = makeComposer();
    const focusedComposer = makeComposer();
    const getter = vi.fn((selector) =>
      "agentId" in selector && selector.agentId === "agent-1"
        ? [agentComposer.handle]
        : [focusedComposer.handle],
    );
    setComposersGetter(getter);

    expect(canPrefillTerminalCommand()).toBe(true);
    expect(prefillTerminalCommand("agent-1", "npm test\r\nnpm run build\r\n\r\n")).toBe(true);
    expect(getter).toHaveBeenCalledWith({ agentId: "agent-1" });
    expect(agentComposer.setPrompt).toHaveBeenCalledWith("!npm test\nnpm run build");
    expect(agentComposer.focus).toHaveBeenCalledTimes(1);
    expect(focusedComposer.setPrompt).not.toHaveBeenCalled();
  });

  it("falls back to the focused composer when the agent composer is absent", () => {
    const focusedComposer = makeComposer();
    const getter = vi.fn((selector) =>
      "focused" in selector && selector.focused ? [focusedComposer.handle] : [],
    );
    setComposersGetter(getter);

    expect(prefillTerminalCommand("agent-missing", "ls -la\n")).toBe(true);
    expect(getter).toHaveBeenNthCalledWith(1, { agentId: "agent-missing" });
    expect(getter).toHaveBeenNthCalledWith(2, { focused: true });
    expect(focusedComposer.setPrompt).toHaveBeenCalledWith("!ls -la");
    expect(focusedComposer.focus).toHaveBeenCalledTimes(1);
  });

  it("returns false for blank code or when no composer is available", () => {
    const agentComposer = makeComposer();
    setComposersGetter(() => [agentComposer.handle]);
    expect(prefillTerminalCommand("agent-1", "  \n\r\n  ")).toBe(false);
    expect(agentComposer.setPrompt).not.toHaveBeenCalled();

    setComposersGetter(() => []);
    expect(prefillTerminalCommand("agent-1", "echo hi")).toBe(false);
  });

  it("swallows focus rejections cleanly", async () => {
    const agentComposer = makeComposer({
      focus: vi.fn().mockRejectedValue(new Error("not mounted")),
    });
    setComposersGetter(() => [agentComposer.handle]);

    expect(prefillTerminalCommand("agent-1", "pwd")).toBe(true);
    expect(agentComposer.setPrompt).toHaveBeenCalledWith("!pwd");
    await Promise.resolve();
  });
});

async function loadRenderHarness() {
  vi.resetModules();
  vi.doMock("react-native", () => import("./helpers/rn-mock"));
  vi.doMock("@getpaseo/plugin/client/ui", async () => {
    const rn = await import("./helpers/rn-mock");
    return {
      Icon: (props: Record<string, unknown>) => React.createElement("Icon", props),
      Markdown: (props: Record<string, unknown>) => React.createElement("Markdown", props),
      TextInput: rn.TextInput,
      ScrollView: rn.ScrollView,
      FlatList: rn.ScrollView,
      Modal: rn.View,
      copyText: () => Promise.resolve(true),
      useToast: () => ({ show() {}, error() {}, success() {} }),
    };
  });
  vi.doMock("@getpaseo/plugin/client", () => ({
    useAgent: () => undefined,
    useWorkspace: () => undefined,
    useRpc: () => () => new Promise(() => {}),
    usePaseo: () => ({}),
    useSettings: () => ({ data: undefined, status: "loading" }),
  }));
  await import("./helpers/quiet-renderer");
  const TestRenderer = (await import("react-test-renderer")).default;
  const { act } = await import("react-test-renderer");
  const { buildThemeTokens } = await import("../../client/components/theme-tokens");
  const { SyntaxHighlightBlock } = await import("../../client/components/syntax-highlight");
  const { CodeBlock } = await import("../../client/components/markdown/render/code-block");
  const { buildStyles, variantMetrics } = await import("../../client/components/markdown/render/styles");
  const { updateEnhancerPreferences } = await import("../../client/preferences");
  const composerPrefill = await import("../../client/composer-prefill");

  const tokens = buildThemeTokens({
    surface0: "#0f1115",
    surface1: "#16191f",
    surface2: "#1d2128",
    border: "#2a2f37",
    foreground: "#e6e8eb",
    foregroundMuted: "#9aa1ab",
    accent: "#4f8cff",
    accentForeground: "#ffffff",
    statusSuccess: "#4cb782",
    statusWarning: "#d9a53f",
    statusDanger: "#e5484d",
  });
  const metrics = variantMetrics("document", tokens.typography.content.size, false);
  const styles = buildStyles(tokens, "document", metrics, false, "default");

  return {
    TestRenderer,
    act,
    tokens,
    metrics,
    styles,
    SyntaxHighlightBlock,
    CodeBlock,
    updateEnhancerPreferences,
    composerPrefill,
  };
}

describe("shell code block terminal prefill button", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.doUnmock("react-native");
    vi.doUnmock("@getpaseo/plugin/client/ui");
    vi.doUnmock("@getpaseo/plugin/client");
  });

  it("renders beside Copy on closed shell blocks and shows brief Check feedback on press", async () => {
    vi.useFakeTimers();
    const { TestRenderer, act, tokens, SyntaxHighlightBlock, updateEnhancerPreferences } =
      await loadRenderHarness();
    updateEnhancerPreferences({ language: "en" });

    const onRunInTerminal = vi.fn(() => true);
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    act(() => {
      renderer = TestRenderer.create(
        React.createElement(SyntaxHighlightBlock, {
          code: "git status",
          language: "bash",
          tokens,
          scrollX: true,
          onRunInTerminal,
        }),
      );
    });

    const buttons = renderer!.root.findAll(
      (node) => typeof node.type === "string" && node.props.accessibilityLabel === "Fill ! in composer",
    );
    expect(buttons).toHaveLength(1);
    const button = buttons[0]!;
    expect(button.findByType("Icon" as never).props.name).toBe("Terminal");

    act(() => {
      button.props.onPress();
    });
    expect(onRunInTerminal).toHaveBeenCalledTimes(1);
    expect(button.findByType("Icon" as never).props.name).toBe("Check");

    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(button.findByType("Icon" as never).props.name).toBe("Terminal");

    act(() => renderer!.unmount());
  });

  it("does not show Check feedback when onRunInTerminal returns false", async () => {
    const { TestRenderer, act, tokens, SyntaxHighlightBlock, updateEnhancerPreferences } =
      await loadRenderHarness();
    updateEnhancerPreferences({ language: "en" });

    const onRunInTerminal = vi.fn(() => false);
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    act(() => {
      renderer = TestRenderer.create(
        React.createElement(SyntaxHighlightBlock, {
          code: "   ",
          language: "sh",
          tokens,
          onRunInTerminal,
        }),
      );
    });

    const button = renderer!.root.find(
      (node) => typeof node.type === "string" && node.props.accessibilityLabel === "Fill ! in composer",
    );
    act(() => {
      button.props.onPress();
    });
    expect(onRunInTerminal).toHaveBeenCalledTimes(1);
    expect(button.findByType("Icon" as never).props.name).toBe("Terminal");
    act(() => renderer!.unmount());
  });

  it("localizes accessibilityLabel to Chinese when language is zh", async () => {
    const { TestRenderer, act, tokens, SyntaxHighlightBlock, updateEnhancerPreferences } =
      await loadRenderHarness();
    updateEnhancerPreferences({ language: "zh" });

    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    act(() => {
      renderer = TestRenderer.create(
        React.createElement(SyntaxHighlightBlock, {
          code: "ls",
          language: "zsh",
          tokens,
          onRunInTerminal: () => true,
        }),
      );
    });

    const buttons = renderer!.root.findAll(
      (node) => typeof node.type === "string" && node.props.accessibilityLabel === "填入 ! 终端模式",
    );
    expect(buttons).toHaveLength(1);
    act(() => renderer!.unmount());
  });

  it("hides the button for non-shell languages, open fences, and when callback is omitted", async () => {
    const { TestRenderer, act, tokens, SyntaxHighlightBlock, updateEnhancerPreferences } =
      await loadRenderHarness();
    updateEnhancerPreferences({ language: "en" });

    const cases = [
      { language: "typescript", highlight: true, onRunInTerminal: () => true },
      { language: "plaintext", highlight: true, onRunInTerminal: () => true },
      { language: "bash", highlight: false, onRunInTerminal: () => true },
      { language: "bash", highlight: true, onRunInTerminal: undefined },
    ];

    for (const props of cases) {
      let renderer: ReturnType<typeof TestRenderer.create> | undefined;
      act(() => {
        renderer = TestRenderer.create(
          React.createElement(SyntaxHighlightBlock, {
            code: "echo hi",
            tokens,
            scrollX: true,
            ...props,
          }),
        );
      });
      const buttons = renderer!.root.findAll(
        (node) => typeof node.type === "string" && node.props.accessibilityLabel === "Fill ! in composer",
      );
      expect(buttons).toHaveLength(0);
      act(() => renderer!.unmount());
    }
  });

  it("wires CodeBlock shell fences to prefillTerminalCommand only when closed", async () => {
    const { TestRenderer, act, tokens, metrics, styles, CodeBlock, updateEnhancerPreferences, composerPrefill } =
      await loadRenderHarness();
    updateEnhancerPreferences({ language: "en" });
    const composer = makeComposer();
    composerPrefill.setComposersGetter(() => [composer.handle]);

    const context = {
      styles,
      tokens,
      metrics,
      variant: "document" as const,
      collapseCode: false,
      onRunInTerminal: (code: string) => composerPrefill.prefillTerminalCommand("agent-42", code),
    };

    // Open fence: button stays hidden while streaming
    let openRenderer: ReturnType<typeof TestRenderer.create> | undefined;
    act(() => {
      openRenderer = TestRenderer.create(
        React.createElement(CodeBlock, {
          token: {
            type: "code",
            raw: "```bash\ngit status",
            lang: "bash",
            text: "git status",
          },
          context,
          open: true,
        }),
      );
    });
    expect(
      openRenderer!.root.findAll(
        (node) => typeof node.type === "string" && node.props.accessibilityLabel === "Fill ! in composer",
      ),
    ).toHaveLength(0);
    act(() => openRenderer!.unmount());

    // Closed shell fence: button appears and fills composer with !command
    let closedRenderer: ReturnType<typeof TestRenderer.create> | undefined;
    act(() => {
      closedRenderer = TestRenderer.create(
        React.createElement(CodeBlock, {
          token: {
            type: "code",
            raw: "```powershell\r\nGet-ChildItem\r\n```",
            lang: "powershell",
            text: "Get-ChildItem\r\n",
          },
          context,
          open: false,
        }),
      );
    });
    const button = closedRenderer!.root.find(
      (node) => typeof node.type === "string" && node.props.accessibilityLabel === "Fill ! in composer",
    );
    act(() => {
      button.props.onPress();
    });
    expect(composer.setPrompt).toHaveBeenCalledWith("!Get-ChildItem");
    expect(composer.focus).toHaveBeenCalledTimes(1);
    act(() => closedRenderer!.unmount());
    composerPrefill.setComposersGetter(null);
  });
});
