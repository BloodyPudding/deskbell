import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GUEST, OWNER, decision, lastScreen, setup } from './helpers.ts';

test('безопасный ответ в режиме auto уходит собеседнику от имени владельца', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Здравствуйте! Владелец сейчас занят, я передам.' })] });
  await t.guestSays('привет');
  await t.business.flush();
  const sent = t.sentTo(GUEST);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.payload.text, 'Здравствуйте! Владелец сейчас занят, я передам');
  // business_connection_id — то, что делает ответ «от имени» аккаунта.
  assert.equal(sent[0]?.payload.business_connection_id, 'c1');
  assert.equal(t.sentTo(OWNER).length, 0);
  assert.deepEqual(t.store.history(String(GUEST)).map((m) => m.role), ['them', 'bot']);
  assert.ok(t.calls.some((c) => c.method === 'readBusinessMessage'), 'сообщение отмечено прочитанным');
});

test('режим draft: ничего не уходит собеседнику, владелец получает черновик с кнопками', async () => {
  const t = setup({ overrides: { defaultMode: 'draft' }, answers: [decision({ action: 'reply', reply: 'Здравствуйте!' })] });
  await t.guestSays('привет');
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 0);
  const dm = t.sentTo(OWNER);
  assert.equal(dm.length, 1);
  assert.match(String(dm[0]?.payload.text), /режим черновиков/);
  assert.ok(dm[0]?.payload.reply_markup, 'есть кнопки');
});

test('hold: цена уходит на одобрение, а кнопка «Отправить» отправляет', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Это обсудим лично.', reason: 'вопрос о цене' })] });
  await t.guestSays('сколько стоит?');
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 0);
  assert.match(String(t.sentTo(OWNER)[0]?.payload.text), /вопрос о цене/);

  const id = t.store.pendingDrafts()[0]!.id;
  await t.ownerPresses(`d:send:${id}`);
  assert.equal(t.sentTo(GUEST)[0]?.payload.text, 'Это обсудим лично');
  assert.equal(t.store.getDraft(id)?.status, 'sent');
  // Повторное нажатие ничего не отправляет.
  await t.ownerPresses(`d:send:${id}`);
  assert.equal(t.sentTo(GUEST).length, 1);
});

test('выдуманное число код задерживает, что бы ни решила модель', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Это стоит 5000 рублей.' })] });
  await t.guestSays('сколько стоит?');
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 0);
  assert.match(String(t.sentTo(OWNER)[0]?.payload.text), /5000/);
});

test('число из заметок владельца выдумкой не считается', async () => {
  const t = setup({ facts: '- Консультация стоит 3000 рублей', answers: [decision({ action: 'reply', reply: 'Консультация стоит 3000 рублей.' })] });
  await t.guestSays('сколько стоит консультация?');
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 1);
});

test('urgent: ответа нет, владелец получает тревогу со звуком', async () => {
  const t = setup({ answers: [decision({ action: 'urgent', reason: 'авария' })] });
  await t.guestSays('срочно, у нас потоп');
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 0);
  const alert = t.sentTo(OWNER)[0];
  assert.match(String(alert?.payload.text), /🚨/);
  assert.equal(alert?.payload.disable_notification, false);
});

test('silence: «спасибо» остаётся без ответа', async () => {
  const t = setup({ answers: [decision({ action: 'silence' })] });
  await t.guestSays('спасибо!');
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 0);
  assert.equal(t.sentTo(OWNER).length, 0);
});

test('двойное сообщение склеивается в один запрос к модели', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Слушаю.' })] });
  await t.guestSays('привет');
  await t.guestSays('ты тут?');
  await t.business.flush();
  assert.equal(t.asked.length, 1);
  assert.match(t.asked[0]!.user, /привет\nты тут\?/);
  assert.equal(t.sentTo(GUEST).length, 1);
});

test('владелец написал сам: ответ отменяется и бот молчит в этом чате', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Здравствуйте!' }), decision({ action: 'reply', reply: 'Ещё раз здравствуйте!' })] });
  await t.guestSays('привет');
  await t.ownerWritesInGuestChat('привет, сейчас отвечу сам');
  await t.business.flush();
  assert.equal(t.asked.length, 0);
  assert.equal(t.sentTo(GUEST).length, 0);
  // Пока идёт «затишье», новые сообщения тоже не обрабатываются.
  await t.guestSays('ну как?');
  await t.business.flush();
  assert.equal(t.asked.length, 0);
  // Но в историю они попали.
  assert.deepEqual(t.store.history(String(GUEST)).map((m) => m.text).sort(), ['ну как?', 'привет', 'привет, сейчас отвечу сам']);
});

test('чужой аккаунт, подключивший бота, игнорируется', async () => {
  const t = setup({ connUser: 777, answers: [decision({ action: 'reply', reply: 'привет' })] });
  await t.guestSays('привет');
  await t.business.flush();
  assert.equal(t.asked.length, 0);
  assert.equal(t.sentTo(GUEST).length, 0);
});

test('собственное эхо ответов бота не считается вмешательством владельца', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Здравствуйте!' })] });
  await t.feed({
    business_message: { message_id: 5, date: 1, chat: { id: GUEST, type: 'private' }, from: { id: OWNER, is_bot: false, first_name: 'Владелец' }, business_connection_id: 'c1', text: 'эхо', sender_business_bot: { id: 99, is_bot: true, first_name: 'Deskbell' } },
  });
  assert.equal(t.store.get(`takeover:${GUEST}`), undefined);
});

test('сообщения от других ботов не обрабатываются', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'привет' })] });
  await t.guestSays('привет', { from: { id: 42, is_bot: true, first_name: 'Бот' } });
  await t.business.flush();
  assert.equal(t.asked.length, 0);
});

test('лимит автоответов в час превращает ответ в черновик', async () => {
  const t = setup({ overrides: { maxRepliesPerHour: 1 }, answers: [decision({ action: 'reply', reply: 'Первый.' }), decision({ action: 'reply', reply: 'Второй.' })] });
  await t.guestSays('раз');
  await t.business.flush();
  await t.guestSays('два');
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 1);
  assert.match(String(t.sentTo(OWNER)[0]?.payload.text), /много автоответов/);
});

test('если ни одна модель не ответила, ничего не уходит, владельцу один раз сообщается', async () => {
  const t = setup({ answers: [] });
  await t.guestSays('привет');
  await t.business.flush();
  await t.guestSays('эй');
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 0);
  assert.equal(t.sentTo(OWNER).length, 1);
});

test('relay: просьба передать попадает в /inbox', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Передам.', relay: 'просит перезвонить по договору' })] });
  await t.guestSays('передай, пусть перезвонит по договору');
  await t.business.flush();
  await t.ownerPresses('n:inbox');
  assert.match(lastScreen(t), /Аня: просит перезвонить по договору/);
});

test('вложение вместо текста доходит до модели как пометка', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Посмотрю.', reason: 'голосовое' })] });
  await t.guestSays('', { text: undefined, voice: { file_id: 'v', duration: 3 } });
  await t.business.flush();
  assert.match(t.asked[0]!.user, /\[голосовое сообщение\]/);
});

test('имена людей в запрос к модели не попадают', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Здравствуйте!' })] });
  await t.guestSays('привет');
  await t.business.flush();
  assert.doesNotMatch(t.asked[0]!.user + t.asked[0]!.system, /Аня/);
});

test('чужой в личке бота не управляет и не получает ответа', async () => {
  const t = setup();
  const before = t.calls.length;
  await t.feed({ message: { message_id: 9, date: 1, chat: { id: 999, type: 'private' }, from: { id: 999, is_bot: false, first_name: 'Чужой' }, text: '/start', entities: [{ type: 'bot_command', offset: 0, length: 6 }] } });
  await t.feed({ callback_query: { id: 'q9', chat_instance: 'x', from: { id: 999, is_bot: false, first_name: 'Чужой' }, data: 'n:mode:off', message: { message_id: 7, date: 1, chat: { id: 999, type: 'private' }, text: 'x' } } });
  assert.equal(t.calls.length, before);
  assert.equal(t.store.get('mode'), undefined);
});

test('кнопка «Ему не отвечать» выключает чат', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Хорошо.', reason: 'сомнение' }), decision({ action: 'reply', reply: 'Не должно уйти' })] });
  await t.guestSays('привет');
  await t.business.flush();
  const id = t.store.pendingDrafts()[0]!.id;
  await t.ownerPresses(`d:mute:${id}`);
  await t.guestSays('ещё раз');
  await t.business.flush();
  assert.equal(t.asked.length, 1);
});

test('отредактированный черновик отправляется с новым текстом', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Старый текст.', reason: 'проверка' })] });
  await t.guestSays('привет');
  await t.business.flush();
  const id = t.store.pendingDrafts()[0]!.id;
  await t.ownerPresses(`d:edit:${id}`);
  await t.ownerSays('Новый текст.');
  await t.ownerPresses(`d:send:${id}`);
  assert.equal(t.sentTo(GUEST)[0]?.payload.text, 'Новый текст.');
});

test('второе сообщение в чате, пока готовится ответ на первое, не даёт параллельного ответа', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Первый.' }), decision({ action: 'reply', reply: 'Второй.' })] });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const realAsk = t.deps.ask;
  let active = 0;
  let maxActive = 0;
  t.deps.ask = async (req) => {
    active++;
    maxActive = Math.max(maxActive, active);
    if (active === 1 && t.asked.length === 0) await gate;
    const res = await realAsk(req);
    active--;
    return res;
  };
  await t.guestSays('раз');
  const first = t.business.flush();
  await new Promise((r) => setImmediate(r));
  await t.guestSays('два');
  release();
  await first;
  await t.business.flush();
  assert.equal(maxActive, 1);
  assert.deepEqual(t.sentTo(GUEST).map((c) => c.payload.text), ['Первый', 'Второй']);
});

test('в тихие часы черновик приходит владельцу без звука, тревога о срочном — со звуком', async () => {
  const t = setup({
    overrides: { quietHours: '23:00-08:00', defaultMode: 'draft' },
    now: () => new Date('2026-12-10T22:30:00Z'), // 01:30 по Москве
    answers: [decision({ action: 'reply', reply: 'Принято.' }), decision({ action: 'urgent', reason: 'авария' })],
  });
  await t.guestSays('привет');
  await t.business.flush();
  assert.equal(t.sentTo(OWNER)[0]?.payload.disable_notification, true);
  await t.guestSays('срочно!!');
  await t.business.flush();
  assert.equal(t.sentTo(OWNER)[1]?.payload.disable_notification, false);
});

test('днём черновик приходит со звуком', async () => {
  const t = setup({ overrides: { defaultMode: 'draft' }, answers: [decision({ action: 'reply', reply: 'Принято.' })] });
  await t.guestSays('привет');
  await t.business.flush();
  assert.equal(t.sentTo(OWNER)[0]?.payload.disable_notification, false);
});

// ——— «Печатает…» у собеседника ———

const typingCalls = (t: ReturnType<typeof setup>) => t.calls.filter((c) => c.method === 'sendChatAction');

test('«печатает…» появляется у собеседника, пока модель думает, и уходит от имени аккаунта', async () => {
  const t = setup({ overrides: { naturalTyping: true }, answers: [decision({ action: 'reply', reply: 'Здравствуйте!' })] });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const realAsk = t.deps.ask;
  t.deps.ask = async (req) => {
    await gate;
    return realAsk(req);
  };
  await t.guestSays('привет');
  const done = t.business.flush();
  await new Promise((r) => setImmediate(r));
  assert.equal(typingCalls(t).length, 1, 'индикатор виден, пока ответа ещё нет');
  assert.equal(typingCalls(t)[0]?.payload.chat_id, GUEST);
  assert.equal(typingCalls(t)[0]?.payload.action, 'typing');
  assert.equal(typingCalls(t)[0]?.payload.business_connection_id, 'c1');
  assert.equal(t.sentTo(GUEST).length, 0);
  release();
  await done;
  assert.equal(t.sentTo(GUEST).length, 1);
});

test('в режиме «Черновики» бот не показывает «печатает…»: ничего отправлять он не будет', async () => {
  const t = setup({ overrides: { naturalTyping: true, defaultMode: 'draft' }, answers: [decision({ action: 'reply', reply: 'Здравствуйте!' })] });
  await t.guestSays('привет');
  await t.business.flush();
  assert.equal(typingCalls(t).length, 0);
});

test('NATURAL_TYPING=false отключает «печатает…» совсем', async () => {
  const t = setup({ overrides: { naturalTyping: false }, answers: [decision({ action: 'reply', reply: 'Здравствуйте!' })] });
  await t.guestSays('привет');
  await t.business.flush();
  assert.equal(typingCalls(t).length, 0);
  assert.equal(t.sentTo(GUEST).length, 1);
});

test('если показать «печатает…» не удалось, ответ всё равно уходит', async () => {
  const t = setup({ overrides: { naturalTyping: true }, answers: [decision({ action: 'reply', reply: 'Здравствуйте!' })] });
  t.bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === 'sendChatAction') throw new Error('Bad Request: нельзя');
    return prev(method, payload, signal);
  });
  await t.guestSays('привет');
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 1);
});

test('пока в чате ждёт черновик, новое сообщение не получает автоответа поверх него, а старый черновик заменяется', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Подумаю', reason: 'просит согласия' }), decision({ action: 'reply', reply: 'Привет' })] });
  await t.guestSays('го играть?');
  await t.business.flush();
  const first = t.store.pendingDrafts()[0]!.id;
  await t.guestSays('але');
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 0, 'ничего не ушло собеседнику сверх черновика');
  const pending = t.store.pendingDrafts();
  assert.equal(pending.length, 1);
  assert.notEqual(pending[0]!.id, first);
  assert.equal(t.store.getDraft(first)?.status, 'skipped');
});

test('если владелец ответил в чате сам, ждущий там черновик закрывается', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Подумаю', reason: 'x' })] });
  await t.guestSays('го играть?');
  await t.business.flush();
  assert.equal(t.store.pendingDrafts().length, 1);
  await t.ownerWritesInGuestChat('го');
  assert.equal(t.store.pendingDrafts().length, 0);
});

test('точка в конце сообщения не ставится, многоточие остаётся', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Привет. Я на связи.\n\nСкоро отвечу...' })] });
  await t.guestSays('привет');
  await t.business.flush();
  assert.deepEqual(t.sentTo(GUEST).map((c) => c.payload.text), ['Привет. Я на связи', 'Скоро отвечу...']);
});

test('собеседник сыплет по слову: сразу после ответа бот ждёт тишины дольше, но не бесконечно', async () => {
  const { waitDelay } = await import('../src/business.ts');
  const c = 8_000;
  const f = 30_000;
  assert.equal(waitDelay(c, f, undefined, 0, 0), c, 'бот ещё не отвечал: обычное окно');
  assert.equal(waitDelay(c, f, 1_000, 5_000, 10_000), f, 'только что ответил: длинное окно');
  assert.equal(waitDelay(c, f, 1_000, 5_000, 1_000 + 120_000), c, 'ответ давно: снова обычное окно');
  assert.equal(waitDelay(c, f, 1_000, 5_000, 80_000), 15_000, 'потолок 90 с с первого сообщения пачки укорачивает ожидание');
  assert.equal(waitDelay(c, f, 1_000, 5_000, 200_000 - 100_000), c, 'потолок прошёл: не ниже обычного окна');
});
