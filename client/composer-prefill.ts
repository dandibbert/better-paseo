/**
 * Prefills Paseo's chat composer in `!` terminal mode from a shell code block.
 *
 * Paseo 0.20.3+ exposes `composers(selector)` on `PluginClientContext`. Because
 * Better Paseo compiles against `@getpaseo/plugin@0.16.0`, the runtime getter
 * is captured with a type guard during plugin initialization and kept optional
 * so older hosts keep working without the button.
 */

export interface RuntimeComposerHandle {
  setPrompt(text: string): void;
  focus(): Promise<void>;
}

export type RuntimeComposerSelector = { agentId: string } | { focused: true };

export type RuntimeComposersGetter = (
  selector: RuntimeComposerSelector,
) => readonly RuntimeComposerHandle[];

const SHELL_CODE_LANGUAGES = new Set([
  "sh",
  "bash",
  "zsh",
  "shell",
  "fish",
  "console",
  "terminal",
  "powershell",
  "pwsh",
]);

let composersGetter: RuntimeComposersGetter | null = null;

/** Stores (or clears) the runtime `composers` getter captured from `PluginClientContext`. */
export function setComposersGetter(getter: RuntimeComposersGetter | null): void {
  composersGetter = typeof getter === "function" ? getter : null;
}

/** True when the connected Paseo host exposes runtime composer lookup. */
export function canPrefillTerminalCommand(): boolean {
  return composersGetter !== null;
}

/** True when a fenced code block's language tag represents a shell or terminal command. */
export function isShellCodeLanguage(lang: string | undefined): boolean {
  if (!lang) return false;
  return SHELL_CODE_LANGUAGES.has(lang.trim().toLowerCase());
}

/** Normalizes line endings and strips empty leading/trailing lines and edge whitespace. */
export function normalizeTerminalCommand(rawCode: string): string {
  return rawCode.replace(/\r\n?/g, "\n").trim();
}

/**
 * Fills the agent's composer (falling back to the focused composer) with
 * `!<command>` and focuses it. Returns true when a non-empty command reached
 * a composer handle.
 */
export function prefillTerminalCommand(agentId: string, rawCode: string): boolean {
  const composers = composersGetter;
  if (!composers) return false;

  const normalized = normalizeTerminalCommand(rawCode);
  if (!normalized) return false;

  const byAgent = agentId ? composers({ agentId }) : [];
  const composer = byAgent[0] ?? composers({ focused: true })[0];
  if (!composer || typeof composer.setPrompt !== "function") return false;

  composer.setPrompt(`!${normalized}`);
  if (typeof composer.focus === "function") {
    void Promise.resolve(composer.focus()).catch(() => undefined);
  }
  return true;
}
