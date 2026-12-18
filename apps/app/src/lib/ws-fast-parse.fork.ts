import {
  ENVIRONMENT_CHANGE_KINDS,
  HOST_CHANGE_KINDS,
  PROJECT_CHANGE_KINDS,
  SYSTEM_CHANGE_KINDS,
  THREAD_CHANGE_KINDS,
  threadEventTypeValues,
  threadStatusChangeMetadataSchema,
  type EnvironmentChangeKind,
  type HostChangeKind,
  type ProjectChangeKind,
  type SystemChangeKind,
  type ThreadChangeKind,
  type ThreadChangeMetadata,
  type ThreadEventType,
  type ThreadTimelineSubscriptionTarget,
} from "@bb/domain";
import type {
  ChangedMessage,
  ReceivedThreadTimelineSignal,
  ThreadTimelineReadResponse,
} from "@bb/server-contract";

type FastParsedRealtimeMessage =
  | { readonly type: "pong" }
  | ReceivedThreadTimelineSignal
  | ChangedMessage;

export type FastParseResult = {
  readonly success: true;
  readonly data: FastParsedRealtimeMessage;
};

const PONG_RESULT: FastParseResult = {
  success: true,
  data: { type: "pong" },
};

const KNOWN_THREAD_CHANGE_KINDS: ReadonlySet<string> = new Set(
  THREAD_CHANGE_KINDS,
);
const KNOWN_PROJECT_CHANGE_KINDS: ReadonlySet<string> = new Set(
  PROJECT_CHANGE_KINDS,
);
const KNOWN_ENVIRONMENT_CHANGE_KINDS: ReadonlySet<string> = new Set(
  ENVIRONMENT_CHANGE_KINDS,
);
const KNOWN_HOST_CHANGE_KINDS: ReadonlySet<string> = new Set(HOST_CHANGE_KINDS);
const KNOWN_SYSTEM_CHANGE_KINDS: ReadonlySet<string> = new Set(
  SYSTEM_CHANGE_KINDS,
);
const KNOWN_THREAD_EVENT_TYPES: ReadonlySet<string> = new Set(
  threadEventTypeValues,
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function filterKnownStrings<T extends string>(
  raw: unknown,
  known: ReadonlySet<string>,
): readonly T[] | null {
  if (!Array.isArray(raw)) return null;
  let allKnown = true;
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (typeof item !== "string") return null;
    if (!known.has(item)) allKnown = false;
  }
  if (allKnown) return raw as T[];
  const filtered: T[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index] as string;
    if (known.has(item)) filtered.push(item as T);
  }
  return filtered;
}

function parseThreadTimelineTarget(
  raw: unknown,
): ThreadTimelineSubscriptionTarget | null {
  if (!isRecord(raw)) return null;
  if (
    raw.kind !== "thread-timeline" ||
    !isNonEmptyString(raw.threadId) ||
    (raw.segmentLimit !== null && !isPositiveInt(raw.segmentLimit)) ||
    typeof raw.deferContent !== "boolean"
  ) {
    return null;
  }
  if (Object.keys(raw).length !== 4) return null;
  return {
    kind: "thread-timeline",
    threadId: raw.threadId,
    segmentLimit: raw.segmentLimit,
    deferContent: raw.deferContent,
  };
}

function isTaggedThreadTimeline(
  value: unknown,
): value is ThreadTimelineReadResponse {
  if (!isRecord(value) || !isNonEmptyString(value.tag)) return false;
  if (Array.isArray(value.rows)) return true;
  return isRecord(value.delta) && isNonEmptyString(value.delta.afterTag);
}

function fastParseThreadTimeline(
  raw: Record<string, unknown>,
): FastParseResult | undefined {
  const target = parseThreadTimelineTarget(raw.target);
  if (target === null) return undefined;
  const timeline = isTaggedThreadTimeline(raw.timeline) ? raw.timeline : null;
  return {
    success: true,
    data: {
      type: "thread-timeline",
      target,
      timeline,
    },
  };
}

function parseThreadChangeMetadata(
  raw: unknown,
): ThreadChangeMetadata | undefined | null {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return null;

  const metadata: ThreadChangeMetadata = {};

  if (raw.timelineSequence !== undefined) {
    if (!isNonNegativeInt(raw.timelineSequence)) return null;
    metadata.timelineSequence = raw.timelineSequence;
  }
  if (raw.backgroundActivityChanged !== undefined) {
    if (typeof raw.backgroundActivityChanged !== "boolean") return null;
    metadata.backgroundActivityChanged = raw.backgroundActivityChanged;
  }
  if (raw.eventTypes !== undefined) {
    const eventTypes = filterKnownStrings<ThreadEventType>(
      raw.eventTypes,
      KNOWN_THREAD_EVENT_TYPES,
    );
    if (eventTypes === null) return null;
    metadata.eventTypes = eventTypes;
  }
  if (raw.hasPendingInteraction !== undefined) {
    if (typeof raw.hasPendingInteraction !== "boolean") return null;
    metadata.hasPendingInteraction = raw.hasPendingInteraction;
  }
  if (raw.projectId !== undefined) {
    if (typeof raw.projectId !== "string") return null;
    metadata.projectId = raw.projectId;
  }
  if (raw.statusChange !== undefined) {
    const parsedStatus = threadStatusChangeMetadataSchema.safeParse(
      raw.statusChange,
    );
    if (parsedStatus.success) {
      metadata.statusChange = parsedStatus.data;
    }
  }

  return metadata;
}

function fastParseChanged(
  raw: Record<string, unknown>,
): FastParseResult | undefined {
  switch (raw.entity) {
    case "thread": {
      if (raw.id !== undefined && typeof raw.id !== "string") return undefined;
      const changes = filterKnownStrings<ThreadChangeKind>(
        raw.changes,
        KNOWN_THREAD_CHANGE_KINDS,
      );
      if (changes === null) return undefined;
      const metadata = parseThreadChangeMetadata(raw.metadata);
      if (metadata === null) return undefined;
      const data: ChangedMessage = {
        type: "changed",
        entity: "thread",
        changes,
        ...(raw.id !== undefined ? { id: raw.id } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
      };
      return { success: true, data };
    }
    case "project": {
      if (raw.id !== undefined && typeof raw.id !== "string") return undefined;
      const changes = filterKnownStrings<ProjectChangeKind>(
        raw.changes,
        KNOWN_PROJECT_CHANGE_KINDS,
      );
      if (changes === null) return undefined;
      return {
        success: true,
        data: {
          type: "changed",
          entity: "project",
          changes,
          ...(raw.id !== undefined ? { id: raw.id } : {}),
        },
      };
    }
    case "environment": {
      if (raw.id !== undefined && typeof raw.id !== "string") return undefined;
      const changes = filterKnownStrings<EnvironmentChangeKind>(
        raw.changes,
        KNOWN_ENVIRONMENT_CHANGE_KINDS,
      );
      if (changes === null) return undefined;
      return {
        success: true,
        data: {
          type: "changed",
          entity: "environment",
          changes,
          ...(raw.id !== undefined ? { id: raw.id } : {}),
        },
      };
    }
    case "host": {
      if (raw.id !== undefined && typeof raw.id !== "string") return undefined;
      const changes = filterKnownStrings<HostChangeKind>(
        raw.changes,
        KNOWN_HOST_CHANGE_KINDS,
      );
      if (changes === null) return undefined;
      return {
        success: true,
        data: {
          type: "changed",
          entity: "host",
          changes,
          ...(raw.id !== undefined ? { id: raw.id } : {}),
        },
      };
    }
    case "system": {
      const changes = filterKnownStrings<SystemChangeKind>(
        raw.changes,
        KNOWN_SYSTEM_CHANGE_KINDS,
      );
      if (changes === null) return undefined;
      return {
        success: true,
        data: {
          type: "changed",
          entity: "system",
          changes,
        },
      };
    }
    case "plugin": {
      if (!isNonEmptyString(raw.pluginId)) return undefined;
      let tags: string[] | null;
      if (raw.tags === null) {
        tags = null;
      } else if (Array.isArray(raw.tags) && raw.tags.length > 0) {
        for (let index = 0; index < raw.tags.length; index += 1) {
          if (!isNonEmptyString(raw.tags[index])) return undefined;
        }
        tags = raw.tags as string[];
      } else {
        return undefined;
      }
      return {
        success: true,
        data: {
          type: "changed",
          entity: "plugin",
          pluginId: raw.pluginId,
          tags,
        },
      };
    }
    default:
      return undefined;
  }
}

export function fastParseRealtimeMessage(
  parsed: object & { type: unknown },
): FastParseResult | undefined {
  switch (parsed.type) {
    case "pong":
      return PONG_RESULT;
    case "thread-timeline":
      return fastParseThreadTimeline(parsed as Record<string, unknown>);
    case "changed":
      return fastParseChanged(parsed as Record<string, unknown>);
    default:
      return undefined;
  }
}
