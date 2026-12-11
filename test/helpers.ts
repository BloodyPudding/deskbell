// Поддельный Telegram и поддельная модель для сквозных тестов: настоящие обработчики, но без сети.
import { config } from '../src/config.ts';
import { backgroundIdle } from '../src/app.ts';
import type { Config, Deps } from '../src/app.ts';
import { createBot } from '../src/bot.ts';
import type { Ask } from '../src/llm.ts';
import { Store } from '../src/store.ts';

export const OWNER = 1;
export const GUEST = 555;
export const NOW = new Date('2026-12-10T11:05:00Z'); // 14:05 по Москве, четверг

export interface Call {
  method: string;
  payload: Record<string, unknown>;
}

export const decision = (d: { action: string; reply?: string; reason?: string; relay?: string }) =>
  JSON.stringify({ action: d.action, reply: d.reply ?? '', reason: d.reason ?? '', relay: d.relay ?? '' });

export function setup(opts: { probe?: Deps['probe']; answers?: string[]; overrides?: Partial<Config>; connUser?: number; facts?: string; now?: () => Date; understand?: Deps['understand']; failSendIf?: (payload: Record<string, unknown>) => boolean } = {}) {
  const store = new Store();
  const calls: Call[] = [];
  const asked: { system: string; user: string; temperature?: number }[] = [];
  const answers = [...(opts.answers ?? [])];
  const ask: Ask = async (req) => {
    asked.push({ system: req.system, user: req.user, temperature: req.temperature });
    const text = answers.shift();
    return text === undefined ? null : { text, model: 'test:model' };
  };
  const cfg: Config = {
    ...config,
    token: '123:test',
    ownerId: OWNER,
    ownerName: '',
    defaultMode: 'auto',
    quietHours: undefined,
    coalesceMs: 60_000, // сами склеиваем через flush()
    naturalTyping: false,
    models: ['test:model'],
    // Значения из настоящего .env разработчика в тесты не попадают.
    mediaModel: opts.understand ? 'test:media' : '',
    mimicStyle: false,
    backupDir: '',
    ...opts.overrides,
  };
  const deps: Deps = {
    config: cfg,
    store,
    ask,
    understand: opts.understand,
    probe: opts.probe ?? (async () => ({ ok: true, ms: 1200 })),
    now: opts.now ?? (() => NOW),
    sleep: async () => {},
    log: () => {},
    facts: () => opts.facts ?? '',
  };
  const { bot, business } = createBot(deps);
  bot.botInfo = { id: 99, is_bot: true, first_name: 'Deskbell', username: 'deskbell_test_bot', can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: true, has_main_web_app: false } as never;

  let msgId = 1000;
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    if (method === 'getBusinessConnection') {
      return { ok: true, result: { id: 'c1', user: { id: opts.connUser ?? OWNER, is_bot: false, first_name: 'Владелец' }, user_chat_id: OWNER, date: 1, is_enabled: true, rights: { can_reply: true, can_read_messages: true } } } as never;
    }
    if (method === 'sendMessage') {
      if (opts.failSendIf?.(payload as Record<string, unknown>)) return { ok: false, error_code: 500, description: 'нет связи' } as never;
      return { ok: true, result: { message_id: ++msgId, date: 1, chat: { id: (payload as { chat_id: number }).chat_id, type: 'private' } } } as never;
    }
    return { ok: true, result: true } as never;
  });

  let updateId = 0;
  // Долгие обработчики работают в фоне: перед проверкой ждём, пока они закончатся.
  const feed = async (update: Record<string, unknown>) => {
    await bot.handleUpdate({ update_id: ++updateId, ...update } as never);
    await backgroundIdle();
  };

  const guestSays = (text: string, extra: Record<string, unknown> = {}) =>
    feed({
      business_message: {
        message_id: ++msgId,
        date: Math.floor(NOW.getTime() / 1000),
        chat: { id: GUEST, type: 'private', first_name: 'Аня' },
        from: { id: GUEST, is_bot: false, first_name: 'Аня' },
        business_connection_id: 'c1',
        text,
        ...extra,
      },
    });

  const ownerWritesInGuestChat = (text: string) =>
    feed({
      business_message: {
        message_id: ++msgId,
        date: Math.floor(NOW.getTime() / 1000),
        chat: { id: GUEST, type: 'private', first_name: 'Аня' },
        from: { id: OWNER, is_bot: false, first_name: 'Владелец' },
        business_connection_id: 'c1',
        text,
      },
    });

  const ownerSays = (text: string) =>
    feed({ message: { message_id: ++msgId, date: 1, chat: { id: OWNER, type: 'private' }, from: { id: OWNER, is_bot: false, first_name: 'Владелец' }, text, ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(/\s/)[0]!.length }] } : {}) } });

  const ownerPresses = (data: string) =>
    feed({ callback_query: { id: 'q1', chat_instance: 'x', from: { id: OWNER, is_bot: false, first_name: 'Владелец' }, data, message: { message_id: 7, date: 1, chat: { id: OWNER, type: 'private' }, text: 'черновик' } } });

  const sentTo = (chatId: number) => calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === chatId);

  return { bot, store, calls, asked, deps, business, feed, guestSays, ownerWritesInGuestChat, ownerSays, ownerPresses, sentTo };
}

export type Kb = { inline_keyboard: { text: string; callback_data: string }[][] };
export const buttons = (payload: Record<string, unknown>) => (payload.reply_markup as Kb).inline_keyboard.flat();
type T = ReturnType<typeof setup>;
export const lastDm = (t: T) => t.sentTo(OWNER).at(-1)!.payload;
export const edits = (t: T) => t.calls.filter((c) => c.method === 'editMessageText');
/** Текст последнего экрана: правка сообщения, а если её не было, последнее новое сообщение. */
export const lastScreen = (t: T) => String((edits(t).at(-1) ?? t.sentTo(OWNER).at(-1))?.payload.text);
