import { useState } from "react";
import { ChevronDown, Plus, RefreshCw, Trash2, Users } from "lucide-react";
import { toast } from "sonner";
import { errorMessage } from "../../kit/format";
import { Popover, PopoverContent, PopoverTrigger } from "../../kit/ui/popover";
import { useCall } from "../../ui/live";
import type { CouncilMemberSpec, CouncilMemberState, CouncilPreset, CouncilProviderOption } from "../contract";

export function MemberSpecEditor({
  members,
  providers,
  onChange,
}: {
  members: CouncilMemberSpec[];
  providers: CouncilProviderOption[];
  onChange: (next: CouncilMemberSpec[]) => void;
}) {
  const update = (index: number, patch: Partial<CouncilMemberSpec>) => {
    onChange(members.map((m, i) => (i === index ? { ...m, ...patch } : m)));
  };
  const remove = (index: number) => {
    if (members.length <= 1) return;
    onChange(members.filter((_, i) => i !== index));
  };
  const add = () => {
    const first = providers[0] ?? { id: "antigravity", name: "Antigravity", models: ["claude-opus-5-5"] };
    onChange([
      ...members,
      {
        name: `Expert ${members.length + 1}`,
        providerId: first.id,
        model: first.models[0] ?? null,
        instructions: "",
      },
    ]);
  };

  return (
    <div className="max-h-72 space-y-2 overflow-y-auto pr-0.5">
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
    const name = presetName.trim() || activePreset?.name || "Custom Council";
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
    <div className="flex flex-wrap items-center justify-between gap-2 px-1 pt-1 text-xs text-muted-foreground">
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="council-members-trigger"
            className="inline-flex max-w-full items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          >
            <Users className="size-3.5 shrink-0" />
            <span className="truncate font-medium text-foreground/90">
              {activePreset ? `${activePreset.name}:` : "Council:"}
            </span>
            <span className="truncate">{summary}</span>
            <ChevronDown className="size-3 shrink-0 opacity-70" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" sideOffset={6} className="w-[460px] max-w-[calc(100vw-2rem)] space-y-3 p-3">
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
      <span className="px-1 text-[11px] opacity-70">
        {members.length} member{members.length === 1 ? "" : "s"} reply in parallel
      </span>
    </div>
  );
}

/**
 * Compact footer bar under NewThreadComposer on an active Council page.
 * Lets you inspect/add/remove members, choose @target routing, or trigger Cross-check.
 */
export function ActiveCouncilMembersBar({
  councilId,
  members,
  providers,
  selectedTargetIds,
  crossChecking,
  onChangeTargets,
  onCrossCheck,
  onRefresh,
}: {
  councilId: string;
  members: CouncilMemberState[];
  providers: CouncilProviderOption[];
  selectedTargetIds: string[];
  crossChecking: boolean;
  onChangeTargets: (ids: string[]) => void;
  onCrossCheck: () => void;
  onRefresh: () => void;
}) {
  const call = useCall();
  const [newName, setNewName] = useState("");
  const [newProvider, setNewProvider] = useState(providers[0]?.id ?? "antigravity");
  const [newModel, setNewModel] = useState(providers[0]?.models[0] ?? "");
  const [newInstructions, setNewInstructions] = useState("");
  const [adding, setAdding] = useState(false);

  const activeModels = providers.find((p) => p.id === newProvider)?.models ?? [];

  const handleAdd = async () => {
    const name = newName.trim();
    if (!name || adding) return;
    setAdding(true);
    try {
      await call("councils.memberAdd", {
        councilId,
        member: {
          name,
          providerId: newProvider,
          model: newModel.trim() || null,
          instructions: newInstructions.trim() || null,
        },
      });
      setNewName("");
      setNewInstructions("");
      onRefresh();
      toast.success(`Added ${name}`);
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't add member.");
    } finally {
      setAdding(false);
    }
  };

  const handleRemove = async (member: CouncilMemberState) => {
    try {
      await call("councils.memberRemove", { councilId, memberId: member.id });
      onChangeTargets(selectedTargetIds.filter((id) => id !== member.id));
      onRefresh();
    } catch (cause) {
      toast.error(errorMessage(cause) || "Couldn't remove member.");
    }
  };

  const toggleTarget = (memberId: string) => {
    if (selectedTargetIds.includes(memberId)) {
      onChangeTargets(selectedTargetIds.filter((id) => id !== memberId));
    } else {
      onChangeTargets([...selectedTargetIds, memberId]);
    }
  };

  const targetSummary =
    selectedTargetIds.length === 0 || selectedTargetIds.length === members.length
      ? "All members"
      : members
          .filter((m) => selectedTargetIds.includes(m.id))
          .map((m) => `@${m.name}`)
          .join(", ");

  return (
    <div className="flex flex-wrap items-center gap-2 px-1 pt-1 text-xs text-muted-foreground">
      {/* Members dropdown (view / add / remove) */}
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="inline-flex max-w-[60%] items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          >
            <Users className="size-3.5 shrink-0" />
            <span className="truncate">
              {members.length} member{members.length === 1 ? "" : "s"} · {members.map((m) => m.name).join(", ")}
            </span>
            <ChevronDown className="size-3 shrink-0 opacity-70" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" sideOffset={6} className="w-[380px] max-w-[calc(100vw-2rem)] space-y-3 p-3">
          <div className="text-xs font-semibold text-foreground">Council members</div>
          <div className="space-y-1">
            {members.map((m) => (
              <div key={m.id} className="flex items-center justify-between gap-2 rounded-md bg-foreground/[0.04] px-2.5 py-1.5 text-xs">
                <div className="min-w-0">
                  <div className="truncate font-medium text-foreground">{m.name}</div>
                  <div className="truncate text-[11px] text-muted-foreground">
                    {m.providerId}
                    {m.model ? ` · ${m.model}` : ""}
                  </div>
                </div>
                {members.length > 1 ? (
                  <button
                    type="button"
                    onClick={() => void handleRemove(m)}
                    aria-label={`Remove ${m.name}`}
                    className="flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-destructive"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                ) : null}
              </div>
            ))}
          </div>

          {members.length < 8 ? (
            <div className="space-y-2 border-t border-border/60 pt-2.5">
              <div className="text-[11px] font-medium text-muted-foreground">Add member</div>
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Name (e.g. Security, Qwen)"
                className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
              />
              <div className="flex gap-1.5">
                <select
                  value={newProvider}
                  onChange={(e) => {
                    const p = providers.find((item) => item.id === e.target.value);
                    setNewProvider(e.target.value);
                    setNewModel(p?.models[0] ?? "");
                  }}
                  className="h-7 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                >
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                {activeModels.length > 0 ? (
                  <select
                    value={newModel}
                    onChange={(e) => setNewModel(e.target.value)}
                    className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                  >
                    <option value="">Provider default</option>
                    {newModel && !activeModels.includes(newModel) ? (
                      <option value={newModel}>{newModel}</option>
                    ) : null}
                    {activeModels.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={newModel}
                    onChange={(e) => setNewModel(e.target.value)}
                    placeholder="Model (default)"
                    className="h-7 flex-1 rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
                  />
                )}
              </div>
              <input
                type="text"
                value={newInstructions}
                onChange={(e) => setNewInstructions(e.target.value)}
                placeholder="Optional perspective…"
                className="h-7 w-full rounded-md border border-border bg-background px-2 text-xs text-foreground outline-none focus:border-ring"
              />
              <button
                type="button"
                disabled={!newName.trim() || adding}
                onClick={() => void handleAdd()}
                className="h-7 w-full rounded-md bg-foreground text-xs font-medium text-background hover:opacity-90 disabled:opacity-40"
              >
                {adding ? "Adding…" : "Add to council"}
              </button>
            </div>
          ) : null}
        </PopoverContent>
      </Popover>

      {/* Routing target dropdown */}
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          >
            <span>To:</span>
            <span className="font-medium text-foreground/90">{targetSummary}</span>
            <ChevronDown className="size-3 opacity-70" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" sideOffset={6} className="w-56 space-y-1 p-1.5">
          <button
            type="button"
            onClick={() => onChangeTargets([])}
            className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs ${
              selectedTargetIds.length === 0 ? "bg-state-active font-medium text-foreground" : "text-foreground hover:bg-state-hover"
            }`}
          >
            <span>All members</span>
            {selectedTargetIds.length === 0 ? <span>✓</span> : null}
          </button>
          <div className="my-1 h-px bg-border/60" />
          {members.map((m) => {
            const active = selectedTargetIds.includes(m.id);
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => toggleTarget(m.id)}
                className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs ${
                  active ? "bg-state-active font-medium text-foreground" : "text-foreground hover:bg-state-hover"
                }`}
              >
                <span className="truncate">@{m.name}</span>
                {active ? <span>✓</span> : null}
              </button>
            );
          })}
          <div className="px-2 pt-1 text-[10px] text-muted-foreground">Or type @Name in your message</div>
        </PopoverContent>
      </Popover>

      {/* Cross-check action on the right */}
      <button
        type="button"
        disabled={crossChecking || members.length < 2}
        onClick={onCrossCheck}
        className="ml-auto inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground disabled:opacity-40"
      >
        <RefreshCw className={`size-3 ${crossChecking ? "animate-spin" : ""}`} />
        <span>Cross-check</span>
      </button>
    </div>
  );
}
