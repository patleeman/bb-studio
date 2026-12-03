// Types for the fake Fastmail server, so TypeScript tests (src/signals) can use it.
export interface MockFastmail {
  base: string;
  sessionUrl: string;
  user: string;
  token: string;
  writeToken: string;
  password: string;
  puts: { path: string; data: string }[];
  stats: Record<string, number>;
  hooks: { session: Record<string, unknown>; syncHrefs: string[]; conflictPuts: number; failSubmissions: number; delayMs: number; delayMethod: string | null; noContacts: boolean; textFilterOnly: boolean; changesFloor: number; snooze: boolean };
  sent: { id: string; emailId: string; from: string; to: string[]; cc: string[]; subject: string; body: string; messageId: string[]; inReplyTo: string[] | null; references: string[] | null; attachments: string[] }[];
  writes: Record<string, unknown>[];
  email(id: string): Record<string, unknown> | null;
  emailsIn(mailboxId: string): Record<string, unknown>[];
  addEmail(partial: Record<string, unknown>): Record<string, unknown>;
  updateEmail(id: string, patch: Record<string, true | null>): Record<string, unknown>;
  destroyEmail(id: string): void;
  forgetEmailStates(): void;
  expireSync(calId: "personal" | "work"): void;
  addContact(card: { id?: string; name?: { full?: string; components?: { kind: string; value: string }[] }; emails?: Record<string, { address: string; pref?: number }> }): string;
  setEvent(calId: "personal" | "work", file: string, data: string): void;
  deleteEvent(calId: "personal" | "work", file: string): void;
  setFailAuth(value: boolean): void;
  clientCount(): number;
  close(): Promise<void>;
}

export function createEvil(): Promise<{ base: string; hits: { method: string; url: string; auth: boolean }[]; close(): Promise<void> }>;

export function createMock(options?: { token?: string; writeToken?: string; user?: string; password?: string; maxObjectsInGet?: number }): Promise<MockFastmail>;

interface IcsEvent {
  summary?: string; start: number; end: number;
  organizer?: { name: string; address: string };
  attendees?: { name: string; address: string; partstat?: string }[];
  status?: string; sequence?: number; created?: number; location?: string; description?: string; tzid?: string;
  allDay?: boolean;
}
export function ics(options: IcsEvent & {
  uid: string; rrule?: string; exdates?: number[];
  overrides?: (Partial<IcsEvent> & { recurrenceId: number; start: number; end: number })[];
}): string;

export function expandIcs(data: string, from: number, to: number): string | null;
