import { useMemo } from "react";
import { useLocation, type NavigateFunction } from "react-router-dom";
import type { QueryClient } from "@tanstack/react-query";
import type { useStore } from "jotai";
import type { ExperimentalAppRoute, ForkBbNavigate } from "@get-bb/plugin-sdk";
import { getThreadConversationCollapsedAtom } from "@/components/secondary-panel/threadSecondaryPanelAtoms";
import { startThreadOpenReads } from "@/hooks/queries/thread-queries";
import { resolveRouteHref } from "@/lib/route-paths";
import { openPaneContentInSplit } from "@/lib/split-layout/openPaneContentInSplit";
import { openThread } from "@/lib/split-layout/openThread";
import { paneContentForPathname } from "@/views/thread-detail/splitThreadNavigation";
import { renamePluginTabs } from "./fork-tab-titles";
import { closePluginFixedTab } from "./fork-plugin-global-tabs";
import { popOutAppPath } from "./fork-bare-window";
import { workbenchFor } from "./fork-workbench";

interface ForkNavigateDeps {
  navigate: NavigateFunction;
  navigateRoute: (
    route: string,
    options?: { replace?: boolean; state?: Record<string, unknown> },
  ) => void | Promise<void>;
  onNavigate: (() => void) | null;
  paneThreadId: string | null;
  routeThreadId: string | undefined;
  queryClient: QueryClient;
  store: ReturnType<typeof useStore>;
  isCompact: boolean;
}

export function useAppRoute(): ExperimentalAppRoute {
  const { pathname, search, hash } = useLocation();
  return useMemo(() => ({ pathname, search, hash }), [pathname, search, hash]);
}

export function createForkNavigate(
  pluginId: string,
  latest: () => ForkNavigateDeps,
): ForkBbNavigate {
  return {
    experimental_toAppPath(path, options) {
      if (!path.startsWith("/")) return false;
      const route = resolveRouteHref({
        currentOrigin: window.location.origin,
        href: path,
      });
      if (route === null) return false;
      const { isCompact, navigate, onNavigate, store } = latest();
      onNavigate?.();
      const content = options?.split
        ? paneContentForPathname(route.path.split(/[?#]/)[0] ?? route.path)
        : null;
      if (content !== null) {
        openPaneContentInSplit({
          store,
          navigate: (target, navigateOptions) => {
            void navigate(target, navigateOptions);
          },
          content,
          route: route.path,
          enabled: !isCompact,
        });
        return true;
      }
      void navigate(
        route.path,
        options?.replace ? { replace: true } : undefined,
      );
      return true;
    },
    experimental_prefetchThread(threadId) {
      if (!threadId) return;
      const { queryClient } = latest();
      startThreadOpenReads(queryClient, threadId);
    },
    experimental_openThread(threadId, options) {
      if (!threadId || !options?.projectId) return;
      const {
        isCompact,
        navigateRoute,
        onNavigate,
        paneThreadId,
        queryClient,
        routeThreadId,
        store,
      } = latest();
      const messageSeq = options.messageSeq;
      if (
        messageSeq !== undefined &&
        (!Number.isSafeInteger(messageSeq) || messageSeq < 0)
      ) {
        throw new RangeError(
          `messageSeq must be a non-negative integer, got ${messageSeq}`,
        );
      }
      const revealInPlace =
        messageSeq !== undefined &&
        (routeThreadId === threadId || paneThreadId === threadId);
      startThreadOpenReads(queryClient, threadId);
      onNavigate?.();
      store.set(getThreadConversationCollapsedAtom(threadId), false);
      openThread({
        navigate: navigateRoute,
        projectId: options.projectId,
        threadId,
        ...(options.split
          ? { split: { zone: "right", store, isCompact } }
          : {}),
        ...(messageSeq === undefined ? {} : { messageSeq }),
        ...(revealInPlace ? { replace: true } : {}),
      });
    },
    experimental_popOut: popOutAppPath,
    experimental_workbench: (threadId) => workbenchFor(pluginId, threadId),
    experimental_renameTab: (options) =>
      renamePluginTabs(pluginId, {
        tabId: options.tab.id,
        title: options.title,
        ...(options.params === undefined ? {} : { params: options.params }),
      }),
    experimental_closeFixedTab: (options) =>
      closePluginFixedTab(pluginId, {
        tabId: options.tab.id,
        ...(options.params === undefined ? {} : { params: options.params }),
      }),
  };
}
