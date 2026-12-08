export type State = "working" | "idle" | "blocked" | "offline" | "unknown";

export interface Presence {
  seat: string;
  state: State;
  since: string; // ISO, UTC
  source: "hook" | "screen" | "none";
  cli?: string;
  pane?: string;
}

export interface SeatRecord {
  seat: string;
  cli: string;
  pane?: string;
  machine?: string;
  pid?: number;
  cwd: string;
  joinedAt: string;
}

export interface Message {
  messageId: string;
  contextId: string;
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
  readAt: string | null;
}

export interface SendRecipientResult {
  seat: string;
  state: State;
  since: string;
  source: "hook" | "screen" | "none";
  receipt: string;
  push: string;
}

export interface PresenceApi {
  register(rec: SeatRecord): void;
  seats(): SeatRecord[];
  presence(seat: string): Promise<Presence>;
  subscribe(seat: string, cb: (p: Presence) => void): () => void;
}
