// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useIsBrowserDimmingModalOpen } from "../../hooks/useBrowserDimmingModal";

afterEach(cleanup);
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "./context-menu.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./dropdown-menu.js";

function DimmingProbe() {
  return (
    <div data-testid="dimming-state">
      {useIsBrowserDimmingModalOpen() ? "dimmed" : "clear"}
    </div>
  );
}

describe("menu browser dimming", () => {
  it("hides native browser views while a ContextMenu is open", () => {
    render(
      <>
        <DimmingProbe />
        <ContextMenu>
          <ContextMenuTrigger>Tab</ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem>Close</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </>,
    );

    expect(screen.getByTestId("dimming-state").textContent).toBe("clear");
    fireEvent.contextMenu(screen.getByText("Tab"));
    expect(screen.getByText("Close")).toBeTruthy();
    expect(screen.getByTestId("dimming-state").textContent).toBe("dimmed");
  });

  it("hides native browser views while a DropdownMenu is open", () => {
    render(
      <>
        <DimmingProbe />
        <DropdownMenu open>
          <DropdownMenuTrigger>More</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>New tab</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </>,
    );

    expect(screen.getByText("New tab")).toBeTruthy();
    expect(screen.getByTestId("dimming-state").textContent).toBe("dimmed");
  });
});
