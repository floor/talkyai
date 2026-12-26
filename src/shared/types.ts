export type State = "working" | "idle" | "blocked" | "offline" | "unknown";
export type MessageKind = "message" | "notice";
export type WakeMode = "listener" | "hold" | "none";
export type SeatVia = "join" | "seat" | "derived";

export interface Presence {
  seat: string;
  state: State;
  since: string; // ISO, UTC
  source: "hook" | "none" | "link";
  cli?: string;
  away?: string | null;
}

export interface SeatRecord {
  seat: string;
  cli: string;
  cliVersion?: string;
  model?: string;
  machine?: string;
  pid?: number;
  cwd: string;
  joinedAt: string;
  lastSeen?: string;
  epoch?: number;
  groups?: string[];
  hooksSeen?: string[];
  wake?: WakeMode;
  away?: string | null;
  via?: SeatVia;
  session?: string;
  startedAt?: string;
}

export interface Message {
  messageId: string;
  seq?: number;
  contextId: string;
  kind?: MessageKind;
  from: string;
  to: string;
  text: string;
  sentAt: string;
  replyTo: string | null;
}

export interface ReceiptRecord {
  messageId: string;
  seat: string;
  seq: number;
  sentAt: string;
  deliveredAt: string | null;
  notifiedAt: string | null;
  notifiedLastAt?: string | null;
  notifiedCount?: number;
  readAt: string | null;
  hubId: string;
}

export interface SendRecipientResult {
  seat: string;
  state: State;
  since: string;
  source: "hook" | "none" | "link";
  away?: string | null;
  receipt: string;
  push: string;
}

export interface PresenceApi {
  register(rec: SeatRecord): void;
  seats(): SeatRecord[];
  presence(seat: string): Promise<Presence>;
}
