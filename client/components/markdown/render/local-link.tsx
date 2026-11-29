import React, { useContext, type ReactNode } from "react";
import { Platform } from "react-native";
import { ProseSpan } from "../../../ui/prose-text";
import { InteractiveLinkSpan } from "./interactive-link";
import { resolveLocalLink } from "./local-path";
import { PathContext } from "../../../ui/path-text";
import { useCopy } from "../../../ui/use-copy";
import { useInputCapabilities } from "../../../ui/use-input-capabilities";
import type { RenderContext } from "./context";
import { dashKey, ensureLinkHoverStyle, linkHoverProps, linkLabelProps } from "./link-hover";
import { useFilePreview } from "../../../details/file-preview";

/**
 * A link in the prose that points at a file. A text file opens in the
 * details panel (`details/file-preview.tsx`), on a phone as well. Anything
 * else behaves as a path does everywhere else (plan §3.9): a pointer opens or
 * reveals the path on the host, and touch copies the absolute path, because
 * opening would show a window on the daemon's machine rather than the phone
 * in hand.
 */
export function LocalLink({
  path,
  href,
  sourceType,
  context,
  children,
}: {
  path: string;
  /** Original Markdown href, without premature percent-decoding. */
  href?: string;
  sourceType?: "inline-code";
  context: RenderContext;
  children: ReactNode;
}) {
  const pathContext = useContext(PathContext);
  const capabilities = useInputCapabilities();
  const { copy } = useCopy();
  const absolutePath = resolveLocalLink(path, pathContext.cwd);
  const reveal = context.onRevealPath ?? pathContext.reveal;
  const preview = useFilePreview(context);
  const copies = (capabilities.touch && !capabilities.hover) || !reveal;
  const openNative = context.onOpenFileLink;
  const web = Platform.OS === "web";
  if (web) ensureLinkHoverStyle(context.tokens.link);
  const source = sourceType === "inline-code"
    ? { href: href ?? path, text: path, sourceType } as const
    : { href: href ?? path };
  const onPress = () => {
    if (openNative) {
      openNative(source, "preferred");
    } else if (preview?.(absolutePath)) {
      return;
    } else if (copies) {
      void copy(absolutePath, { feedback: "toast", label: "Copy path" });
    } else {
      reveal?.(absolutePath);
    }
  };
  // `onPress` on a Text, as for a web link: a View mid sentence would break
  // the line box.
  return (
    <InteractiveLinkSpan
      selectable
      context={context}
      source={source}
      accessibilityRole="link"
      accessibilityLabel={absolutePath}
      accessibilityHint={openNative ? "Opens the file in Paseo" : copies ? "Copies the path" : "Opens or reveals the path"}
      onPress={onPress}
      {...(web ? { dataSet: { ...linkHoverProps.dataSet, bcdash: dashKey(context.tokens.link) } } : null)}
      style={context.styles.link}
    >
      {labelled(children, web)}
    </InteractiveLinkSpan>
  );
}

/** On web, a link's label in its own span, which carries the hover dashes (`link-hover.ts`). */
export function labelled(children: ReactNode, web: boolean): ReactNode {
  return web ? <ProseSpan key="label" {...linkLabelProps}>{children}</ProseSpan> : children;
}
