import { createMemoryStorage } from "@bb/test-helpers";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  recallMarkdownImageSize,
  rememberMarkdownImageSize,
  resetMarkdownImageSizesForTest,
} from "./markdown-image-sizes";

const localStorage = createMemoryStorage();
const idleCallbacks: Array<() => void> = [];
const pagehideListeners: Array<() => void> = [];

vi.stubGlobal("window", {
  localStorage,
  requestIdleCallback: (callback: () => void) => idleCallbacks.push(callback),
  cancelIdleCallback: () => {},
  addEventListener: (event: string, listener: () => void) => {
    if (event === "pagehide") pagehideListeners.push(listener);
  },
});

beforeEach(() => {
  resetMarkdownImageSizesForTest();
  localStorage.clear();
  idleCallbacks.length = 0;
});

afterEach(() => {
  resetMarkdownImageSizesForTest();
  localStorage.clear();
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("markdown image sizes deferred persistence", () => {
  it("coalesces bursts of writes into a single idle localStorage write", () => {
    const setItem = vi.spyOn(localStorage, "setItem");

    for (let index = 0; index < 20; index += 1) {
      rememberMarkdownImageSize(`https://example.com/${index}.png`, {
        width: 800,
        height: 600,
      });
    }

    expect(setItem).not.toHaveBeenCalled();
    expect(idleCallbacks).toHaveLength(1);

    idleCallbacks.splice(0)[0]?.();

    expect(setItem).toHaveBeenCalledTimes(1);
    resetMarkdownImageSizesForTest();
    expect(recallMarkdownImageSize("https://example.com/19.png")).toEqual({
      width: 800,
      height: 600,
    });
  });

  it("flushes pending writes on pagehide before idle fires", () => {
    rememberMarkdownImageSize("https://example.com/flush.png", {
      width: 640,
      height: 480,
    });
    expect(localStorage.length).toBe(0);

    for (const listener of pagehideListeners) listener();

    resetMarkdownImageSizesForTest();
    expect(recallMarkdownImageSize("https://example.com/flush.png")).toEqual({
      width: 640,
      height: 480,
    });
  });
});
