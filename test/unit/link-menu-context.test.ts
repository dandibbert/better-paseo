import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => import("./helpers/rn-mock"));

const { LINK_MENU_ATTRIBUTE, bindContextMenu, opensLinkMenu } = await import("../../client/web");

interface FakeNode {
  attributes: string[];
  parent: FakeNode | null;
  closest(selector: string): FakeNode | null;
}

/** A DOM node stand-in: `closest` finds the selector on itself or an ancestor. */
function node(attributes: string[], parent: FakeNode | null = null): FakeNode {
  return {
    attributes,
    parent,
    closest(selector) {
      const name = selector.slice(1, -1);
      for (let at: FakeNode | null = this; at; at = at.parent) {
        if (at.attributes.includes(name)) return at;
      }
      return null;
    },
  };
}

function contextMenuEvent(target: unknown) {
  return { target, clientX: 10, clientY: 20, preventDefault: vi.fn() };
}

afterEach(() => {
  delete (globalThis as { __rnMockOS?: string }).__rnMockOS;
});

describe("link menu right clicks", () => {
  it("belong to the link when the click lands on or inside a link with a menu", () => {
    const link = node([LINK_MENU_ATTRIBUTE]);
    expect(opensLinkMenu(link as never)).toBe(true);
    expect(opensLinkMenu(node([], link) as never)).toBe(true);
    expect(opensLinkMenu(node([]) as never)).toBe(false);
    expect(opensLinkMenu(null)).toBe(false);
  });

  it("leave a card's right-click menu shut over a link, and open it elsewhere", () => {
    (globalThis as { __rnMockOS?: string }).__rnMockOS = "web";
    let listener: ((event: unknown) => void) | null = null;
    const element = {
      addEventListener: (_type: string, handle: (event: unknown) => void) => {
        listener = handle;
      },
      removeEventListener: vi.fn(),
    };
    const open = vi.fn();
    bindContextMenu(element, open);

    const overLink = contextMenuEvent(node([], node([LINK_MENU_ATTRIBUTE])));
    listener!(overLink);
    expect(open).not.toHaveBeenCalled();
    expect(overLink.preventDefault).not.toHaveBeenCalled();

    const overText = contextMenuEvent(node([]));
    listener!(overText);
    expect(open).toHaveBeenCalledWith({ x: 10, y: 20 }, overText.target, undefined);
    expect(overText.preventDefault).toHaveBeenCalled();
  });
});
