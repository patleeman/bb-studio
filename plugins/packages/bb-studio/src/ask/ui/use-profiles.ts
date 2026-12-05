// Settings › Profiles in the app: read once, and again whenever they change
// (PROFILES_CHANGED_CHANNEL). The New page and the Profiles section share it.
import { useRealtime } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "../../kit/format";
import { useCall } from "../../ui/live";
import { PROFILES_CHANGED_CHANNEL } from "../contract";
import type { ProfileSettings } from "../profiles";

export function useProfiles(): { value: ProfileSettings | null; error: string | null; notice: string | null; save(next: ProfileSettings): Promise<void> } {
  const call = useCall();
  const [value, setValue] = useState<ProfileSettings | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(value);
  latest.current = value;
  const load = useCallback(() => {
    void call("profiles.get", {}).then(({ notice: why, ...next }) => { setValue(next); setNotice(why ?? null); setError(null); }, (cause: unknown) => setError(errorMessage(cause)));
  }, [call]);
  useEffect(load, [load]);
  useRealtime(PROFILES_CHANGED_CHANNEL, load);
  const save = useCallback(async (next: ProfileSettings) => {
    const before = latest.current;
    setValue(next);
    try { setValue(await call("profiles.set", next)); setNotice(null); setError(null); } catch (cause) { setValue(before); setError(errorMessage(cause)); throw cause; }
  }, [call]);
  return { value, error, notice, save };
}
