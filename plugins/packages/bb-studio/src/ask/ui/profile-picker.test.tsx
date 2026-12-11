// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetNewPage, setNewPageBotPicker } from "./new-page";

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useComposer: () => ({ scope: { kind: "new-thread" }, text: "" }),
}));
vi.mock("../../kit/ui/icon", () => ({ Icon: ({ name }: { name: string }) => <i data-icon={name} /> }));
vi.mock("../../kit/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div data-testid="dropdown">{children}</div>,
  DropdownMenuItem: ({ children, onSelect, ...rest }: { children: ReactNode; onSelect?: () => void }) => <button type="button" {...rest} onClick={() => onSelect?.()}>{children}</button>,
  DropdownMenuSeparator: () => <hr />,
}));

import { ProfilePicker } from "./ProfilePicker";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetNewPage();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); resetNewPage(); vi.unstubAllGlobals(); });

it("renders the inline Threads/Bot destination picker with no Instant profile dropdown", () => {
  const pickBot = vi.fn();
  setNewPageBotPicker({
    bots: [
      { id: "bot_a", name: "Alpha", avatar: "⚡", shape: null, color: null },
      { id: "bot_b", name: "Beta", avatar: "★", shape: null, color: null },
    ],
    botId: null,
    pick: pickBot,
  });

  act(() => root.render(<ProfilePicker />));
  expect(host.querySelector('[data-testid="profile-picker"]')).toBeNull();
  const botBtn = host.querySelector<HTMLButtonElement>('[data-testid="new-bot-picker"]')!;
  expect(botBtn.textContent).toContain("Threads");
  expect(botBtn.getAttribute("aria-label")).toBe("Destination: Threads");

  const options = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="new-bot-option"]')];
  expect(options.map((o) => o.dataset.botId)).toEqual(["none", "bot_a", "bot_b"]);

  act(() => options[1]!.click());
  expect(pickBot).toHaveBeenLastCalledWith("bot_a");

  act(() => options[2]!.click());
  expect(pickBot).toHaveBeenLastCalledWith("bot_b");

  act(() => options[0]!.click());
  expect(pickBot).toHaveBeenLastCalledWith(null);
});
