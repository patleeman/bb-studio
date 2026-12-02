// Types for the fake Fastmail server, so TypeScript tests (src/signals) can use it.
export interface MockFastmail {
  base: string;
  sessionUrl: string;
  user: string;
  token: string;
  password: string;
  puts: { path: string; data: string }[];
  stats: Record<string, number>;
  hooks: { session: Record<string, unknown>; syncHrefs: string[]; conflictPuts: number };
  addEmail(partial: Record<string, unknown>): Record<string, unknown>;
  setEvent(calId: "personal" | "work", file: string, data: string): void;
  deleteEvent(calId: "personal" | "work", file: string): void;
  setFailAuth(value: boolean): void;
  clientCount(): number;
  close(): Promise<void>;
}

export function createEvil(): Promise<{ base: string; hits: { method: string; url: string; auth: boolean }[]; close(): Promise<void> }>;

export function createMock(options?: { token?: string; user?: string; password?: string; maxObjectsInGet?: number }): Promise<MockFastmail>;

export function ics(options: {
  uid: string; summary?: string; start: number; end: number;
  organizer?: { name: string; address: string };
  attendees?: { name: string; address: string; partstat?: string }[];
  status?: string; sequence?: number; created?: number; location?: string; description?: string; tzid?: string;
}): string;
