// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { definePluginApp } from "../../app.js";
import { loadPluginApp } from "../app.js";

describe("experimental_messageMetadata below placement", () => {
  it("accepts above, below, and actionRow placements and rejects invalid ones", async () => {
    const component = () => null;
    const captured = await loadPluginApp(
      definePluginApp((builder) => {
        builder.slots.experimental_messageMetadata({
          id: "default-above",
          component,
        });
        builder.slots.experimental_messageMetadata({
          id: "explicit-above",
          placement: "above",
          component,
        });
        builder.slots.experimental_messageMetadata({
          id: "reactions",
          placement: "below",
          component,
        });
        builder.slots.experimental_messageMetadata({
          id: "inline-stats",
          placement: "actionRow",
          component,
        });
      }),
    );

    expect(
      captured.messageMetadata.map((slot) => ({
        id: slot.id,
        placement: slot.placement,
      })),
    ).toEqual([
      { id: "default-above", placement: "above" },
      { id: "explicit-above", placement: "above" },
      { id: "reactions", placement: "below" },
      { id: "inline-stats", placement: "actionRow" },
    ]);

    await expect(
      loadPluginApp(
        definePluginApp((builder) => {
          builder.slots.experimental_messageMetadata({
            id: "bad-placement",
            placement: "outside" as never,
            component,
          });
        }),
      ),
    ).rejects.toThrow('"placement" must be "above", "below", or "actionRow"');

    await expect(
      loadPluginApp(
        definePluginApp((builder) => {
          builder.slots.experimental_messageMetadata({
            id: "bad-component",
            placement: "below",
            component: undefined as never,
          });
        }),
      ),
    ).rejects.toThrow('"component" must be a React component');

    await expect(
      loadPluginApp(
        definePluginApp((builder) => {
          builder.slots.experimental_messageMetadata({
            id: "dup",
            placement: "below",
            component,
          });
          builder.slots.experimental_messageMetadata({
            id: "dup",
            placement: "below",
            component,
          });
        }),
      ),
    ).rejects.toThrow('slots.experimental_messageMetadata: duplicate id "dup"');
  });
});
