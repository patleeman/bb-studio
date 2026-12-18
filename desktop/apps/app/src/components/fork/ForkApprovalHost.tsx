import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@bb/shared-ui/button";
import { Checkbox } from "@bb/shared-ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@bb/shared-ui/dialog";
import { getBbDesktopInfo } from "@/lib/bb-desktop";
import {
  claimPairing,
  HEADLESS_SIGN_IN_PATH,
  listPendingApprovals,
  nextApprovalForBrowser,
  readApproverSession,
  readHeadlessApprover,
  resolveApproval,
  startPairing,
  type PendingApproval,
} from "./fork-approvals";

export const IDLE_POLL_MS = 15_000;
export const ACTIVE_POLL_MS = 3_000;
const CLAIM_POLL_MS = 2_000;

type Pairing = { pairingId: string; secret: string; approvalId: string };

export function ForkApprovalHost() {
  const [pending, setPending] = useState<PendingApproval[]>([]);
  const [approver, setApprover] = useState(false);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [headless, setHeadless] = useState(false);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const sentToDesktop = useRef(new Set<string>());
  const [desktopHandled, setDesktopHandled] = useState<ReadonlySet<string>>(
    new Set(),
  );

  useEffect(() => {
    const pollState: {
      live: boolean;
      inFlight: boolean;
      lastLoadedAt: number;
      timer: ReturnType<typeof setTimeout> | null;
    } = {
      live: true,
      inFlight: false,
      lastLoadedAt: Number.NEGATIVE_INFINITY,
      timer: null,
    };

    const clearTimer = () => {
      if (pollState.timer !== null) {
        clearTimeout(pollState.timer);
        pollState.timer = null;
      }
    };

    const schedule = (hasPending: boolean) => {
      clearTimer();
      if (
        !pollState.live ||
        document.hidden ||
        document.visibilityState !== "visible"
      ) {
        return;
      }
      pollState.timer = setTimeout(
        () => void load(),
        hasPending ? ACTIVE_POLL_MS : IDLE_POLL_MS,
      );
    };

    const load = async () => {
      if (
        !pollState.live ||
        pollState.inFlight ||
        document.hidden ||
        document.visibilityState !== "visible"
      ) {
        return;
      }
      pollState.inFlight = true;
      clearTimer();
      let hasPending = false;
      const approvals = await listPendingApprovals().catch(() => []);
      if (pollState.live) {
        hasPending = approvals.length > 0;
        setPending((previous) =>
          previous.length === 0 && approvals.length === 0
            ? previous
            : previous.length === approvals.length &&
                previous.every(
                  (item, index) => item.id === approvals[index]?.id,
                )
              ? previous
              : approvals,
        );
        const desktopInfo = getBbDesktopInfo();
        const answer = desktopInfo ? desktopInfo.experimental_answerApproval : undefined;
        if (answer !== undefined) {
          for (const approval of approvals) {
            if (sentToDesktop.current.has(approval.id)) continue;
            sentToDesktop.current.add(approval.id);
            setDesktopHandled(new Set(sentToDesktop.current));
            void answer(approval.id).then((result) => {
              if (result === "answered" || !pollState.live) return;
              sentToDesktop.current.delete(approval.id);
              setDesktopHandled(new Set(sentToDesktop.current));
            });
          }
        }
      }
      pollState.inFlight = false;
      pollState.lastLoadedAt = Date.now();
      schedule(hasPending);
    };

    const handleVisibilityChange = () => {
      if (document.hidden || document.visibilityState !== "visible") {
        clearTimer();
        return;
      }
      void load();
    };

    const handleFocus = () => {
      if (document.hidden || document.visibilityState !== "visible") {
        clearTimer();
        return;
      }
      if (Date.now() - pollState.lastLoadedAt < IDLE_POLL_MS) {
        return;
      }
      void load();
    };

    void load();
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", handleFocus);
    return () => {
      pollState.live = false;
      clearTimer();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", handleFocus);
    };
  }, []);

  const current = nextApprovalForBrowser(
    pending,
    desktopHandled,
    pairing?.approvalId ?? null,
  );
  const currentId = current?.id ?? null;

  useEffect(() => {
    if (currentId === null) return;
    setFailed(null);
    setPicked({});
    void readApproverSession().then(setApprover);
    void readHeadlessApprover().then(setHeadless);
  }, [currentId]);
  useEffect(() => {
    if (currentId === null || !headless || approver) return;
    const timer = setInterval(() => {
      void readApproverSession().then(setApprover);
    }, CLAIM_POLL_MS);
    return () => clearInterval(timer);
  }, [currentId, headless, approver]);

  useEffect(() => {
    if (pairing === null) return;
    let live = true;
    const timer = setInterval(() => {
      void claimPairing(pairing.pairingId, pairing.secret).then((paired) => {
        if (!live || !paired) return;
        setPairing(null);
        setApprover(true);
      });
    }, CLAIM_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [pairing]);

  const answer = useCallback(
    async (approved: boolean) => {
      if (current === null) return;
      const ok = await resolveApproval(current.id, {
        approved,
        picked: approved
          ? current.items
              .filter((item) => picked[item.id] !== false)
              .map((item) => item.id)
          : [],
      });
      if (ok) {
        setPending((list) => list.filter((each) => each.id !== current.id));
      } else {
        setFailed("Could not answer. Pair this browser again.");
        setApprover(false);
      }
    },
    [current, picked],
  );

  if (current === null) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => (open ? undefined : void answer(false))}
    >
      <DialogContent data-testid="fork-approval-dialog">
        <DialogHeader>
          <DialogTitle>{current.title}</DialogTitle>
          <DialogDescription>{current.message}</DialogDescription>
        </DialogHeader>
        {current.items.length > 0 ? (
          <ul className="flex flex-col gap-2 text-sm">
            {current.items.map((item) => (
              <li key={item.id}>
                <label className="flex items-center gap-2">
                  <Checkbox
                    checked={picked[item.id] !== false}
                    disabled={!approver}
                    onCheckedChange={(checked) =>
                      setPicked((state) => ({
                        ...state,
                        [item.id]: checked === true,
                      }))
                    }
                  />
                  <span>{item.label}</span>
                </label>
              </li>
            ))}
          </ul>
        ) : null}
        {current.detail ? (
          <p className="text-xs text-muted-foreground">{current.detail}</p>
        ) : null}
        <p className="text-xs text-muted-foreground">
          Asked by the {current.pluginId} plugin.
        </p>
        {approver ? null : (
          <p className="text-sm" data-testid="fork-approval-pairing">
            {headless
              ? "This browser is not signed in."
              : pairing === null
                ? "This browser is not paired."
                : "Waiting for the bb desktop app."}
          </p>
        )}
        {failed ? <p className="text-sm text-destructive">{failed}</p> : null}
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => void answer(false)}
            disabled={!approver}
          >
            Deny
          </Button>
          {approver ? (
            <Button onClick={() => void answer(true)}>
              {current.confirmLabel}
            </Button>
          ) : headless ? (
            <Button
              onClick={() =>
                window.open(HEADLESS_SIGN_IN_PATH, "_blank", "noopener")
              }
            >
              Sign in with passkey
            </Button>
          ) : (
            <Button
              disabled={pairing !== null}
              onClick={() => void startPairing().then(setPairing)}
            >
              Pair this browser
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
