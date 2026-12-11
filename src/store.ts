// Хранилище в SQLite (встроенный node:sqlite): переписка, черновики, заметки «передать владельцу» и мелкие настройки.
import { DatabaseSync, backup } from 'node:sqlite';

export type Role = 'them' | 'bot' | 'owner';

export interface StoredMessage {
  role: Role;
  text: string;
  ts: number;
}

export type DraftStatus = 'pending' | 'sent' | 'skipped' | 'expired';

export interface Draft {
  id: number;
  chatKey: string;
  chatId: number;
  connId: string;
  label: string;
  incoming: string;
  reply: string;
  reason: string;
  status: DraftStatus;
  createdAt: number;
  /** Владелец правил текст (вручную или кнопками «Короче»/«Теплее»). */
  edited: boolean;
  /**
   * Бот ответил бы сам, если бы не режим черновиков: единственная причина задержки — он. По таким черновикам видно, пора ли включать «Авто».
   * 1 — держал общий режим «Черновики», 2 — режим именно этого чата при общем «Авто», 0 — не тот случай.
   */
  autoable: 0 | 1 | 2;
}

/** Новый черновик: признаки правки и «ответил бы сам» задаются при создании только для второго. */
export type NewDraft = Omit<Draft, 'id' | 'status' | 'createdAt' | 'edited' | 'autoable'> & { autoable?: 0 | 1 | 2 };

export interface Note {
  id: number;
  chatKey: string;
  label: string;
  text: string;
  ts: number;
}

export interface BotEvent {
  id: number;
  ts: number;
  chatKey: string;
  label: string;
  /** reply, draft, silence, urgent, fail, takeover */
  kind: string;
  model: string;
  reason: string;
}

export class Store {
  private db: DatabaseSync;

  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_key TEXT NOT NULL,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_chat ON messages (chat_key, ts);
      CREATE TABLE IF NOT EXISTS drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_key TEXT NOT NULL,
        chat_id INTEGER NOT NULL,
        conn_id TEXT NOT NULL,
        label TEXT NOT NULL,
        incoming TEXT NOT NULL,
        reply TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL,
        edited INTEGER NOT NULL DEFAULT 0,
        autoable INTEGER NOT NULL DEFAULT 0,
        auto_closed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_key TEXT NOT NULL,
        label TEXT NOT NULL,
        text TEXT NOT NULL,
        ts INTEGER NOT NULL,
        done INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        chat_key TEXT NOT NULL,
        label TEXT NOT NULL,
        kind TEXT NOT NULL,
        model TEXT NOT NULL,
        reason TEXT NOT NULL
      );
    `);
    // Базы, созданные до учёта одобрений, дополняем недостающими столбцами.
    const cols = (this.db.prepare('PRAGMA table_info(drafts)').all() as unknown as { name: string }[]).map((c) => c.name);
    if (!cols.includes('edited')) this.db.exec('ALTER TABLE drafts ADD COLUMN edited INTEGER NOT NULL DEFAULT 0');
    if (!cols.includes('autoable')) this.db.exec('ALTER TABLE drafts ADD COLUMN autoable INTEGER NOT NULL DEFAULT 0');
    if (!cols.includes('auto_closed')) this.db.exec('ALTER TABLE drafts ADD COLUMN auto_closed INTEGER NOT NULL DEFAULT 0');
  }

  close(): void {
    this.db.close();
  }

  // ——— Переписка ———

  addMessage(chatKey: string, role: Role, text: string, ts: number): void {
    this.db.prepare('INSERT INTO messages (chat_key, role, text, ts) VALUES (?, ?, ?, ?)').run(chatKey, role, text, ts);
  }

  /** Последние сообщения чата, от старых к новым. */
  history(chatKey: string, limit = 12): StoredMessage[] {
    const rows = this.db
      .prepare('SELECT role, text, ts FROM messages WHERE chat_key = ? ORDER BY ts DESC, id DESC LIMIT ?')
      .all(chatKey, limit) as unknown as StoredMessage[];
    return rows.reverse();
  }

  /**
   * Сколько раз бот сам ответил в этом чате с момента since: предохранитель от перепалки. Считаем ответы по журналу,
   * а не строки переписки: один ответ уходит несколькими сообщениями, а черновики, одобренные владельцем, не в счёт.
   */
  countRepliesSince(chatKey: string, since: number): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE chat_key = ? AND kind = 'reply' AND ts >= ?")
      .get(chatKey, since) as { n: number };
    return row.n;
  }

  /** Недавние тексты самого владельца из всех чатов, от свежих к старым. Нужны образцам его манеры. */
  recentOwnerTexts(limit: number, since: number): string[] {
    const rows = this.db.prepare("SELECT text FROM messages WHERE role = 'owner' AND ts >= ? ORDER BY ts DESC, id DESC LIMIT ?").all(since, limit) as unknown as { text: string }[];
    return rows.map((r) => r.text);
  }

  /** Согласованная копия базы в файл: можно делать, пока бот работает. */
  async backupTo(path: string): Promise<void> {
    await backup(this.db, path);
  }

  countsSince(since: number): Record<Role, number> {
    const rows = this.db.prepare('SELECT role, COUNT(*) AS n FROM messages WHERE ts >= ? GROUP BY role').all(since) as unknown as { role: Role; n: number }[];
    const out: Record<Role, number> = { them: 0, bot: 0, owner: 0 };
    for (const r of rows) out[r.role] = r.n;
    return out;
  }

  /** Удаляет всё старше срока хранения. Возвращает, сколько сообщений удалено. */
  prune(olderThan: number): number {
    const res = this.db.prepare('DELETE FROM messages WHERE ts < ?').run(olderThan);
    this.db.prepare("DELETE FROM drafts WHERE created_at < ? AND status != 'pending'").run(olderThan);
    this.db.prepare('DELETE FROM notes WHERE ts < ? AND done = 1').run(olderThan);
    this.db.prepare('DELETE FROM events WHERE ts < ?').run(olderThan);
    // Имена собеседников живут не дольше самой переписки.
    this.db.prepare("DELETE FROM kv WHERE key LIKE 'label:%' AND substr(key, 7) NOT IN (SELECT DISTINCT chat_key FROM messages)").run();
    return Number(res.changes);
  }

  // ——— Черновики ———

  addDraft(d: NewDraft, now: number): number {
    const res = this.db
      .prepare('INSERT INTO drafts (chat_key, chat_id, conn_id, label, incoming, reply, reason, created_at, autoable) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(d.chatKey, d.chatId, d.connId, d.label, d.incoming, d.reply, d.reason, now, d.autoable ?? 0);
    return Number(res.lastInsertRowid);
  }

  getDraft(id: number): Draft | undefined {
    const r = this.db.prepare('SELECT * FROM drafts WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r && toDraft(r);
  }

  pendingDrafts(): Draft[] {
    const rows = this.db.prepare("SELECT * FROM drafts WHERE status = 'pending' ORDER BY id").all() as Record<string, unknown>[];
    return rows.map(toDraft);
  }

  /** Закрывает все ждущие черновики этого чата: они устарели (бот или владелец уже ответили, или есть новее). Возвращает, сколько закрыто. */
  closeDraftsFor(chatKey: string, exceptId?: number): number {
    // Закрытые так «пропущены» не владельцем, а обстоятельствами: в учёте одобрений они не участвуют.
    return Number(this.db.prepare("UPDATE drafts SET status = 'skipped', auto_closed = 1 WHERE chat_key = ? AND status = 'pending' AND id != ?").run(chatKey, exceptId ?? -1).changes);
  }

  /** Чаты, с которых что-то приходило с момента since: от свежих к старым. Ключ чата и сколько сообщений собеседника. */
  chatsSince(since: number): { chatKey: string; last: number; n: number }[] {
    return this.db
      .prepare("SELECT chat_key AS chatKey, MAX(ts) AS last, COUNT(*) AS n FROM messages WHERE role = 'them' AND ts >= ? GROUP BY chat_key ORDER BY last DESC")
      .all(since) as unknown as { chatKey: string; last: number; n: number }[];
  }

  /**
   * Меняет текст ждущего черновика и помечает его как правленный: такой уже не «ушёл как есть».
   * Если черновик уже отправлен или закрыт, ничего не меняет и возвращает false: переписанный текст не должен подменять то, что ушло.
   */
  setDraftReply(id: number, reply: string): boolean {
    return Number(this.db.prepare("UPDATE drafts SET reply = ?, edited = 1 WHERE id = ? AND status = 'pending'").run(reply, id).changes) > 0;
  }

  /** Сколько отправленных за период черновиков владелец правил. */
  editedSentSince(since: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM drafts WHERE status = 'sent' AND edited = 1 AND created_at >= ?").get(since) as { n: number }).n;
  }

  /**
   * Последние решённые владельцем (отправленные или пропущенные им) черновики «ответил бы сам», от свежих к старым.
   * Закрытые автоматически (пришёл новее или владелец написал сам) не считаются.
   * scope 1 — их держал общий режим «Черновики», 2 — режим одного чата. Без chatKey — по всем чатам. Нужны, чтобы увидеть, как давно владелец одобряет их без правок.
   */
  recentAutoable(limit: number, scope: 1 | 2, chatKey?: string): { status: DraftStatus; edited: boolean }[] {
    const rows = this.db
      .prepare(`SELECT status, edited FROM drafts WHERE autoable = ? AND auto_closed = 0 AND status IN ('sent', 'skipped') ${chatKey === undefined ? '' : 'AND chat_key = ?'} ORDER BY id DESC LIMIT ?`)
      .all(...(chatKey === undefined ? [scope, limit] : [scope, chatKey, limit])) as unknown as { status: DraftStatus; edited: number }[];
    return rows.map((r) => ({ status: r.status, edited: r.edited === 1 }));
  }

  setDraftStatus(id: number, status: DraftStatus): void {
    this.db.prepare('UPDATE drafts SET status = ? WHERE id = ?').run(status, id);
  }

  draftsSince(since: number): Record<DraftStatus, number> {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM drafts WHERE created_at >= ? GROUP BY status').all(since) as unknown as { status: DraftStatus; n: number }[];
    const out: Record<DraftStatus, number> = { pending: 0, sent: 0, skipped: 0, expired: 0 };
    for (const r of rows) out[r.status] = r.n;
    return out;
  }

  // ——— Журнал: что бот сделал с каждым сообщением (без текста сообщений) ———

  addEvent(e: Omit<BotEvent, 'id'>): void {
    this.db.prepare('INSERT INTO events (ts, chat_key, label, kind, model, reason) VALUES (?, ?, ?, ?, ?, ?)').run(e.ts, e.chatKey, e.label, e.kind, e.model, e.reason);
  }

  countEvents(kind: string, since: number): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE kind = ? AND ts >= ?').get(kind, since) as { n: number }).n;
  }

  /** Последнее решение, которое принимала настоящая модель: по нему видно, когда цепочка в последний раз отвечала. */
  lastModelEvent(): { ts: number; model: string } | undefined {
    return this.db.prepare("SELECT ts, model FROM events WHERE model != '' ORDER BY ts DESC, id DESC LIMIT 1").get() as { ts: number; model: string } | undefined;
  }

  recentEvents(limit = 15): BotEvent[] {
    return this.db.prepare('SELECT id, ts, chat_key AS chatKey, label, kind, model, reason FROM events ORDER BY ts DESC, id DESC LIMIT ?').all(limit) as unknown as BotEvent[];
  }

  // ——— Заметки «передать владельцу» ———

  addNote(chatKey: string, label: string, text: string, ts: number): void {
    this.db.prepare('INSERT INTO notes (chat_key, label, text, ts) VALUES (?, ?, ?, ?)').run(chatKey, label, text, ts);
  }

  openNotes(): Note[] {
    const rows = this.db.prepare('SELECT id, chat_key AS chatKey, label, text, ts FROM notes WHERE done = 0 ORDER BY ts').all() as unknown as Note[];
    return rows;
  }

  closeNotes(): number {
    return Number(this.db.prepare('UPDATE notes SET done = 1 WHERE done = 0').run().changes);
  }

  // ——— Мелкие настройки ———

  get(key: string): string | undefined {
    const r = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return r?.value;
  }

  set(key: string, value: string): void {
    this.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  del(key: string): void {
    this.db.prepare('DELETE FROM kv WHERE key = ?').run(key);
  }

}

function toDraft(r: Record<string, unknown>): Draft {
  return {
    id: Number(r.id),
    chatKey: String(r.chat_key),
    chatId: Number(r.chat_id),
    connId: String(r.conn_id),
    label: String(r.label),
    incoming: String(r.incoming),
    reply: String(r.reply),
    reason: String(r.reason),
    status: String(r.status) as DraftStatus,
    createdAt: Number(r.created_at),
    edited: Number(r.edited) === 1,
    autoable: (Number(r.autoable) === 1 ? 1 : Number(r.autoable) === 2 ? 2 : 0) as 0 | 1 | 2,
  };
}
