import { Database } from "bun:sqlite";
import { ensureDir, getPaths } from "./config.ts";
import type { Message, ReceiptRecord } from "./types.ts";

export class HubDb {
  private db: Database;

  constructor(dbPath = getPaths().db) {
    ensureDir(getPaths().home);
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL UNIQUE,
        context_id TEXT NOT NULL,
        from_seat TEXT NOT NULL,
        to_target TEXT NOT NULL,
        text TEXT NOT NULL,
        sent_at TEXT NOT NULL,
        reply_to TEXT
      );

      CREATE TABLE IF NOT EXISTS receipts (
        message_id TEXT NOT NULL,
        seat TEXT NOT NULL,
        seq INTEGER NOT NULL,
        sent_at TEXT NOT NULL,
        delivered_at TEXT,
        notified_at TEXT,
        read_at TEXT,
        PRIMARY KEY (message_id, seat)
      );

      CREATE INDEX IF NOT EXISTS idx_receipts_seat_read ON receipts(seat, read_at, seq);
    `);
  }

  insertMessage(msg: Message): number {
    const stmt = this.db.prepare(
      `INSERT INTO messages (message_id, context_id, from_seat, to_target, text, sent_at, reply_to)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const info = stmt.run(
      msg.messageId,
      msg.contextId,
      msg.from,
      msg.to,
      msg.text,
      msg.sentAt,
      msg.replyTo,
    );
    return Number(info.lastInsertRowid);
  }

  upsertReceiptSent(messageId: string, seat: string, seq: number, sentAt: string): void {
    this.db
      .prepare(
        `INSERT INTO receipts (message_id, seat, seq, sent_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(message_id, seat) DO NOTHING`,
      )
      .run(messageId, seat, seq, sentAt);
  }

  markDelivered(messageId: string, seat: string, deliveredAt: string): void {
    this.db
      .prepare(
        `UPDATE receipts SET delivered_at = COALESCE(delivered_at, ?)
         WHERE message_id = ? AND seat = ?`,
      )
      .run(deliveredAt, messageId, seat);
  }

  markNotified(messageId: string, seat: string, notifiedAt: string): void {
    this.db
      .prepare(
        `UPDATE receipts SET notified_at = COALESCE(notified_at, ?)
         WHERE message_id = ? AND seat = ?`,
      )
      .run(notifiedAt, messageId, seat);
  }

  markNotifiedAllUnread(seat: string, notifiedAt: string): void {
    this.db
      .prepare(
        `UPDATE receipts SET notified_at = COALESCE(notified_at, ?)
         WHERE seat = ? AND read_at IS NULL`,
      )
      .run(notifiedAt, seat);
  }

  markRead(messageId: string, seat: string, readAt: string): void {
    this.db
      .prepare(
        `UPDATE receipts SET read_at = COALESCE(read_at, ?)
         WHERE message_id = ? AND seat = ?`,
      )
      .run(readAt, messageId, seat);
  }

  getUnreadForSeat(seat: string): Array<Message & { seq: number }> {
    const rows = this.db
      .prepare(
        `SELECT m.seq, m.message_id, m.context_id, m.from_seat, m.to_target, m.text, m.sent_at, m.reply_to
         FROM receipts r
         JOIN messages m ON m.message_id = r.message_id
         WHERE r.seat = ? AND r.read_at IS NULL
         ORDER BY m.seq ASC`,
      )
      .all(seat) as Array<{
      seq: number;
      message_id: string;
      context_id: string;
      from_seat: string;
      to_target: string;
      text: string;
      sent_at: string;
      reply_to: string | null;
    }>;

    return rows.map((r) => ({
      seq: r.seq,
      messageId: r.message_id,
      contextId: r.context_id,
      from: r.from_seat,
      to: r.to_target,
      text: r.text,
      sentAt: r.sent_at,
      replyTo: r.reply_to,
    }));
  }

  countUnreadForSeat(seat: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM receipts WHERE seat = ? AND read_at IS NULL`)
      .get(seat) as { cnt: number } | null;
    return row?.cnt ?? 0;
  }

  getReceipts(messageId: string): ReceiptRecord[] {
    const rows = this.db
      .prepare(
        `SELECT message_id, seat, seq, sent_at, delivered_at, notified_at, read_at
         FROM receipts
         WHERE message_id = ?
         ORDER BY seat ASC`,
      )
      .all(messageId) as Array<{
      message_id: string;
      seat: string;
      seq: number;
      sent_at: string;
      delivered_at: string | null;
      notified_at: string | null;
      read_at: string | null;
    }>;

    return rows.map((r) => ({
      messageId: r.message_id,
      seat: r.seat,
      seq: r.seq,
      sentAt: r.sent_at,
      deliveredAt: r.delivered_at,
      notifiedAt: r.notified_at,
      readAt: r.read_at,
    }));
  }

  close(): void {
    this.db.close();
  }
}
