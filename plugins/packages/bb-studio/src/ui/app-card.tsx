import type { PluginAppBuilder, PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import type { ComponentType } from "react";

export const APP_DIRECTIVE = "app";
export const APP_CARD_DIRECTIVES = [APP_DIRECTIVE, "artifact"] as const;

type Card = ComponentType<PluginMessageDirectiveProps>;

export function appCard(renderers: { saved: Card }): Card {
  const { saved: Saved } = renderers;
  function AppCard(props: PluginMessageDirectiveProps) {
    return <Saved {...props} />;
  }
  return AppCard;
}

export function registerAppCards(app: Pick<PluginAppBuilder, "slots">, renderers: { saved: Card }): void {
  const component = appCard(renderers);
  for (const id of APP_CARD_DIRECTIVES) app.slots.messageDirective({ id, component });
}
