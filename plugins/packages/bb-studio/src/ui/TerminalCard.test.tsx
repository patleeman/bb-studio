// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  output: vi.fn(),
  create: vi.fn(),
  openTerminal: vi.fn(async () => true),
  workbenchOpen: vi.fn(async () => true),
}));

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useSdk: () => ({
    terminals: {
      get: mocks.get,
      output: mocks.output,
      create: mocks.create,
    },
  }),
  useBbNavigate: () => ({
    experimental_openTerminal: mocks.openTerminal,
    experimental_workbench: () => ({ open: mocks.workbenchOpen }),
  }),
}));

vi.mock("../kit/app/index", () => ({
  CHAT_CARD: "chat-card",
  CHAT_CARD_HEAD: "chat-card-head",
  Icon: () => null,
}));

import { cleanTerminalText, TerminalCard } from "./TerminalCard";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  mocks.get.mockReset();
  mocks.output.mockReset();
  mocks.create.mockReset();
  mocks.openTerminal.mockClear();
  mocks.workbenchOpen.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("TerminalCard", () => {
  it("strips ANSI escapes and keeps the last N lines", () => {
    const raw = "\x1b[32mline 1\x1b[0m\r\nprogress 10%\rline 2\nline 3\n\n";
    expect(cleanTerminalText(raw, 2)).toBe("line 2\nline 3");
  });

  it("renders a live terminal tail and opens the terminal in the workbench", async () => {
    mocks.get.mockResolvedValue({ id: "term_abc1234567", title: "Colab v7", status: "exited", exitCode: 0 });
    mocks.output.mockResolvedValue({
      chunks: [{ seq: 1, dataBase64: btoa("\x1b[36mepoch 3/5 loss=0.41\x1b[0m\n") }],
      status: "exited",
      exitCode: 0,
    });

    await act(async () => {
      root.render(
        <TerminalCard
          attributes={{ id: "term_abc1234567" }}
          source='::terminal{id="term_abc1234567"}'
          openWorkspaceFile={null}
          message={{ threadId: "thr_1" } as never}
        />,
      );
    });

    expect(host.querySelector('[data-testid="terminal-card"]')?.textContent).toContain("Colab v7");
    expect(host.querySelector('[data-testid="terminal-card-output"]')?.textContent).toBe("epoch 3/5 loss=0.41");

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-card-open"]')?.click();
    });
    expect(mocks.workbenchOpen).toHaveBeenCalledWith({ kind: "terminal", terminalId: "term_abc1234567" }, { focus: true });
  });

  it("attaches to a tmux session on click using argv mode", async () => {
    mocks.create.mockResolvedValue({ id: "term_tmux999999", title: "Colab v7_wow", status: "exited", exitCode: 0 });
    mocks.output.mockResolvedValue({
      chunks: [{ seq: 1, dataBase64: btoa("step 100/200\n") }],
      status: "exited",
      exitCode: 0,
    });

    await act(async () => {
      root.render(
        <TerminalCard
          attributes={{ tmux: "colab_v7_wow", title: "Colab v7_wow" }}
          source='::terminal{tmux="colab_v7_wow" title="Colab v7_wow"}'
          openWorkspaceFile={null}
          message={{ threadId: "thr_1" } as never}
        />,
      );
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="terminal-card-attach"]')?.click();
    });

    expect(mocks.create).toHaveBeenCalledWith({
      cols: 120,
      rows: 36,
      scope: { kind: "thread", threadId: "thr_1" },
      title: "Colab v7_wow",
      start: { mode: "argv", argv: ["tmux", "attach", "-r", "-t", "colab_v7_wow"] },
    });
    expect(mocks.workbenchOpen).toHaveBeenCalledWith({ kind: "terminal", terminalId: "term_tmux999999" }, { focus: true });
  });
});
