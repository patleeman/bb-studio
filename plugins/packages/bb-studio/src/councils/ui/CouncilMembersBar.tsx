import { useState } from "react";
import { ChevronDown, Plus, Trash2, Users } from "lucide-react";
import { toast } from "sonner";
import { errorMessage } from "../../kit/format";
import { Popover, PopoverContent, PopoverTrigger } from "../../kit/ui/popover";
import { useCall, useLive } from "../../ui/live";
import type { CouncilMemberSpec, CouncilPreset, CouncilProviderOption } from "../contract";

export function MemberSpecEditor({
  members,
  providers,
  onChange,
}: {
  members: CouncilMemberSpec[];
  providers: CouncilProviderOption[];
  onChange: (next: CouncilMemberSpec[]) => void;
}) {
  const botsLive = useLive("bot_spaces", {}, { pollMs: 60_000 });
  const bots = botsLive.data?.bots ?? [];
  const update = (index: number, patch: Partial<CouncilMemberSpec>) => {
    onChange(members.map((m, i) => (i === index ? { ...m, ...patch } : m)));
  };
  const remove = (index: number) => {
    if (members.length <= 1) return;
    onChange(members.filter((_, i) => i !== index));
  };
  const toggleBot = (bot: (typeof bots)[number]) => {
    const existingIndex = members.findIndex((m) => m.botId === bot.id || m.name.toLowerCase() === bot.name.toLowerCase());
    if (existingIndex >= 0) {
      if (members.length <= 1) return;
      onChange(members.filter((_, i) => i !== existingIndex));
      return;
    }
    if (members.length >= 8) return;
    const first = providers[0] ?? { id: "antigravity", name: "Antigravity", models: ["claude-opus-5-5"] };
    onChange([
      ...members,
      {
        botId: bot.id,
        name: bot.name,
        providerId: first.id,
        model: null,
        instructions: null,
      },
    ]);
  };
  const add = () => {
    const first = providers[0] ?? { id: "antigravity", name: "Antigravity", models: ["claude-opus-5-5"] };
    onChange([
      ...members,
      {
        name: `Member ${members.length + 1}`,
        providerId: first.id,
        model: first.models[0] ?? null,
        instructions: "",
      },
    ]);
  };

  return (
    <div className="max-h-72 space-y-2 overflow-y-auto pr-0.5">
      {bots.length > 0 ? (
        <div className="space-y-1">
          <div className="text-[10.5px] font-semibold tracking-wide text-muted-foreground uppercase">
            Invite Bots
          </div>
          <div className="flex flex-wrap gap-1.5">
            {bots.map((bot) => {
              const included = members.some((m) => m.botId === bot.id || m.name.toLowerCase() === bot.name.toLowerCase());
              return (
                <button
                  key={bot.id}
                  type="button"
                  onClick={() => toggleBot(bot)}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                    included
                      ? "border-foreground bg-foreground text-background"
                      : "border-border/70 bg-background/60 text-foreground/85 hover:bg-state-hover"
                  }`}
                >
                  <span>{bot.name}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
      {members.map((member, index) => {
        const providerObj = providers.find((p) => p.id === member.providerId);
        const models = providerObj?.models ?? [];
        return (
          <div key={member.id ?? index} className="space-y-1.5 rounded-lg border border-border/70 bg-background/60 p-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <input
                type="text"
                value={member.name}
                onChange={(e) => update(index, { name: e.target.value })}
                placeholder="Name"
                className="h-7 min-w-[90px] flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
              />
              <select
                value={member.providerId}
                onChange={(e) => {
                  const nextProvider = providers.find((p) => p.id === e.target.value);
                  update(index, { providerId: e.target.value, model: nextProvider?.models[0] ?? null });
                }}
                className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
              >
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
                {!providers.some((p) => p.id === member.providerId) ? (
                  <option value={member.providerId}>{member.providerId}</option>
                ) : null}
              </select>
              {models.length > 0 ? (
                <select
                  value={member.model ?? ""}
                  onChange={(e) => update(index, { model: e.target.value || null })}
                  className="h-7 min-w-[140px] flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                >
                  <option value="">Provider default</option>
                  {member.model && !models.includes(member.model) ? (
                    <option value={member.model}>{member.model}</option>
                  ) : null}
                  {models.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type="text"
                  value={member.model ?? ""}
                  onChange={(e) => update(index, { model: e.target.value || null })}
                  placeholder="Model (default)"
                  className="h-7 min-w-[130px] flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                />
              )}
              {members.length > 1 ? (
                <button
                  type="button"
                  onClick={() => remove(index)}
                  aria-label={`Remove ${member.name}`}
                  className="flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-destructive"
                >
                  <Trash2 className="size-3.5" />
                </button>
              ) : null}
            </div>
            <input
              type="text"
              value={member.instructions ?? ""}
              onChange={(e) => update(index, { instructions: e.target.value || null })}
              placeholder="Optional perspective or focus…"
              className="h-6 w-full rounded-md border border-border/50 bg-background/80 px-2 text-[11px] text-muted-foreground outline-none focus:border-ring focus:text-foreground"
            />
          </div>
        );
      })}
      {members.length < 8 ? (
        <button
          type="button"
          onClick={add}
          className="inline-flex items-center gap-1 rounded-md border border-dashed border-border px-2.5 py-1 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          <Plus className="size-3.5" />
          Add member
        </button>
      ) : null}
    </div>
  );
}

/**
 * Compact footer bar under NewThreadComposer on the New page (in Council mode).
 * Matches BB's native workspace/machine row style.
 */
export function NewCouncilMembersBar({
  presets,
  providers,
  selectedPresetId,
  members,
  onSelectPreset,
  onChangeMembers,
  onRefreshPresets,
}: {
  presets: CouncilPreset[];
  providers: CouncilProviderOption[];
  selectedPresetId: string | null;
  members: CouncilMemberSpec[];
  onSelectPreset: (preset: CouncilPreset) => void;
  onChangeMembers: (next: CouncilMemberSpec[]) => void;
  onRefreshPresets: () => void;
}) {
  const call = useCall();
  const [presetName, setPresetName] = useState("");
  const activePreset = presets.find((p) => p.id === selectedPresetId) ?? null;

  const handleSavePreset = async () => {
    const name = presetName.trim() || activePreset?.name || "Custom Group";
    try {
      const res = await call("councils.presetSave", {
        id: activePreset && activePreset.name === name ? activePreset.id : undefined,
        name,
        members,
      });
      onSelectPreset(res.preset);
      onRefreshPresets();
      toast.success(`Saved preset "${res.preset.name}"`);
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't save preset.");
    }
  };

  const summary = members.length > 0 ? members.map((m) => m.name).join(", ") : "Select members";

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="council-members-trigger"
          className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-full border border-border/70 bg-card/60 px-3 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
        >
          <Users className="size-3.5 shrink-0" />
          <span className="truncate font-medium text-foreground/90">
            {activePreset ? activePreset.name : "Group"}
          </span>
          <span className="truncate opacity-80">· {summary}</span>
          <ChevronDown className="size-3 shrink-0 opacity-70" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="center" sideOffset={8} className="w-[460px] max-w-[calc(100vw-2rem)] space-y-3 p-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {presets.map((preset) => {
            const active = preset.id === selectedPresetId;
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => {
                  onSelectPreset(preset);
                  setPresetName(preset.name);
                }}
                className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                  active
                    ? "bg-foreground text-background"
                    : "bg-foreground/[0.07] text-muted-foreground hover:bg-foreground/[0.12] hover:text-foreground"
                }`}
              >
                {preset.name}
              </button>
            );
          })}
        </div>
        <MemberSpecEditor members={members} providers={providers} onChange={onChangeMembers} />
        <div className="flex items-center gap-2 border-t border-border/60 pt-2">
          <input
            type="text"
            value={presetName}
            onChange={(e) => setPresetName(e.target.value)}
            placeholder="Save as preset name…"
            className="h-7 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
          />
          <button
            type="button"
            onClick={() => void handleSavePreset()}
            className="h-7 rounded-md bg-foreground/[0.1] px-2.5 text-xs font-medium text-foreground hover:bg-foreground/[0.16]"
          >
            Save preset
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
