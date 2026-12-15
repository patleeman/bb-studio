import type { ExperimentalHostSetting } from "@get-bb/plugin-sdk/app";
import { useMemo } from "react";
import { getPluginNavPanelKey } from "@/components/plugin/pluginNavSidebarOrder";
import type { SidebarNavigationRow } from "@/components/sidebar/sidebarNavigationItems";
import { usePluginSlots } from "@/lib/plugin-slots";

interface HiddenHostEntries {
  navigation: ReadonlySet<string>;
  settings: ReadonlySet<string>;
  settingsSections: ReadonlySet<string>;
  footer: ReadonlySet<string>;
  contextCard: ReadonlySet<string>;
}

export function useForkHiddenHostEntries(): HiddenHostEntries {
  const registrations = usePluginSlots().hiddenHostEntries;
  return useMemo(() => {
    const entries = registrations ?? [];
    return {
      navigation: new Set(entries.flatMap((entry) => entry.navigation ?? [])),
      settings: new Set(entries.flatMap((entry) => entry.settings ?? [])),
      settingsSections: new Set(
        entries.flatMap((entry) => entry.settingsSections ?? []),
      ),
      footer: new Set(entries.flatMap((entry) => entry.footer ?? [])),
      contextCard: new Set(entries.flatMap((entry) => entry.contextCard ?? [])),
    };
  }, [registrations]);
}

export function useForkVisibleNavigationRows(
  rows: SidebarNavigationRow[],
): SidebarNavigationRow[] {
  const { navigation } = useForkHiddenHostEntries();
  return useMemo(
    () =>
      navigation.size === 0
        ? rows
        : rows.filter((row) => !navigation.has(getPluginNavPanelKey(row))),
    [navigation, rows],
  );
}

export function useForkHostSettingHidden(
  setting: ExperimentalHostSetting,
): boolean {
  return useForkHiddenHostEntries().settings.has(setting);
}

export function useForkVisibleSettingsSections<
  Section extends { id: string },
>(sections: readonly Section[]): readonly Section[] {
  const { settingsSections } = useForkHiddenHostEntries();
  return useMemo(
    () =>
      settingsSections.size === 0
        ? sections
        : sections.filter((section) => !settingsSections.has(section.id)),
    [sections, settingsSections],
  );
}

export function useForkSettingsSectionHidden(section: string | null): boolean {
  const { settingsSections } = useForkHiddenHostEntries();
  return section !== null && settingsSections.has(section);
}

export function useForkVisibleFooterItems<Item extends { key: string }>(
  items: Item[],
): Item[] {
  const { footer } = useForkHiddenHostEntries();
  return footer.size === 0
    ? items
    : items.filter((item) => !footer.has(item.key));
}

export function useForkVisibleContextCardEntries<Entry extends { id: string }>(
  entries: readonly Entry[],
): readonly Entry[] {
  const { contextCard } = useForkHiddenHostEntries();
  return useMemo(
    () =>
      contextCard.size === 0
        ? entries
        : entries.filter((entry) => !contextCard.has(entry.id)),
    [contextCard, entries],
  );
}
