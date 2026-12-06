// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { defaultProfiles } from "../profiles";
import { resetNewPage, setNewPageBotPicker, setNewPagePicker } from "./new-page";

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useComposer: () => ({ scope: { kind: "new-thread" }, text: "" }),
}));
vi.mock("../../kit/ui/icon", () => ({ Icon: ({ name }: { name: string }) => <i data-icon={name} /> }));
vi.mock("../../kit/ui/tooltip", () => ({ Tooltip: ({ children }: { children: ReactNode }) => <>{children}</> }));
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

it("renders the inline bot picker right next to the Instant profile picker and switches bots or plain thread", () => {
  const settings = defaultProfiles();
  const pickProfile = vi.fn();
  const pickBot = vi.fn();
  setNewPagePicker({ profiles: settings.profiles, current: settings.profiles[0]!, pick: pickProfile });
  setNewPageBotPicker({
    bots: [
      { id: "bot_a", name: "Alpha", avatar: "⚡", shape: null, color: null },
      { id: "bot_b", name: "Beta", avatar: "★", shape: null, color: null },
    ],
    botId: "bot_a",
    pick: pickBot,
  });

  act(() => root.render(<ProfilePicker />));
  const profileBtn = host.querySelector<HTMLButtonElement>('[data-testid="profile-picker"]')!;
  const botBtn = host.querySelector<HTMLButtonElement>('[data-testid="new-bot-picker"]')!;
  expect(profileBtn.textContent).toContain("Instant");
  expect(botBtn.textContent).toContain("Alpha");

  const options = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="new-bot-option"]')];
  expect(options.map((o) => o.dataset.botId)).toEqual(["bot_a", "bot_b", "none"]);

  act(() => options[1]!.click());
  expect(pickBot).toHaveBeenLastCalledWith("bot_b");

  act(() => options[2]!.click());
  expect(pickBot).toHaveBeenLastCalledWith(null);

  // When read-only (Instant), the bot picker visibly shows "No bot" matching its aria-label.
  setNewPageBotPicker({
    bots: [{ id: "bot_a", name: "Alpha", avatar: "⚡", shape: null, color: null }],
    botId: "bot_a",
    readOnly: true,
    pick: pickBot,
  });
  act(() => root.render(<ProfilePicker />));
  const neutralBtn = host.querySelector<HTMLButtonElement>('[data-testid="new-bot-picker"]')!;
  expect(neutralBtn.hasAttribute("data-bot-neutral")).toBe(true);
  expect(neutralBtn.textContent?.trim()).toBe("No bot");
  expect(neutralBtn.getAttribute("aria-label")).toBe("Bot: none (Instant)");
});
