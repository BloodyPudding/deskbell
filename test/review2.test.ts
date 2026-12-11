// Находки второго ревью: гонка «Короче» и «Отправить», область подсказки про авто, недоставленная подсказка,
// возврат из отмены, слежение за связью и аргументы eval.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { filterCases, parseEvalArgs } from '../src/eval.ts';
import type { EvalFile } from '../src/eval.ts';
import { makeHealth, startWatchdog } from '../src/health.ts';
import { GUEST, NOW, OWNER, buttons, decision, lastScreen, setup } from './helpers.ts';

type T = ReturnType<typeof setup>;
const reply = (text = 'Принято') => decision({ action: 'reply', reply: text });
const suggestions = (t: T) => t.sentTo(OWNER).filter((c) => String(c.payload.text).startsWith('💡'));
const tick = () => new Promise<void>((r) => setImmediate(r));

async function approveOne(t: T) {
  await t.guestSays('привет');
  await t.business.flush();
  await t.ownerPresses(`d:send:${t.store.pendingDrafts().at(-1)!.id}`);
}

// ——— «Короче» ———

test('«Короче» помечает черновик правленным', async () => {
  const t = setup({ overrides: { defaultMode: 'draft' }, answers: [reply('Принято, передам'), 'Принято'] });
  await t.guestSays('привет');
  await t.business.flush();
  const id = t.store.pendingDrafts()[0]!.id;
  assert.equal(t.store.getDraft(id)!.edited, false);
  await t.ownerPresses(`d:short:${id}`);
  assert.equal(t.store.getDraft(id)!.reply, 'Принято');
  assert.equal(t.store.getDraft(id)!.edited, true);
});

test('«Короче», пока нажали «Отправить»: уходит то, что видел владелец, и переписанное ничего не подменяет', async () => {
  const t = setup({ overrides: { defaultMode: 'draft' }, answers: [reply('Принято, передам'), 'Принято'] });
  await t.guestSays('привет');
  await t.business.flush();
  const id = t.store.pendingDrafts()[0]!.id;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const real = t.deps.ask;
  t.deps.ask = async (req) => {
    await gate;
    return real(req);
  };
  const shortP = t.ownerPresses(`d:short:${id}`);
  await tick();
  const sendP = t.ownerPresses(`d:send:${id}`);
  while (t.store.getDraft(id)!.status === 'pending') await tick();
  release();
  await Promise.all([shortP, sendP]);

  assert.equal(t.sentTo(GUEST).at(-1)?.payload.text, 'Принято, передам');
  const d = t.store.getDraft(id)!;
  assert.equal(d.status, 'sent');
  assert.equal(d.reply, 'Принято, передам', 'текст не перезаписан после отправки');
  assert.equal(d.edited, false, 'отправлено как есть');
  assert.match(String(t.sentTo(OWNER).at(-1)?.payload.text), /Не вышло: с этим черновиком уже что-то сделали/);
});

// ——— Подсказка про авто ———

test('общая подсказка не считает черновики из чата, у которого свой режим «Черновики»', async () => {
  const t = setup({ overrides: { defaultMode: 'draft' }, answers: Array.from({ length: 22 }, () => reply()) });
  await t.ownerPresses(`c:draft:${GUEST}`);
  for (let i = 0; i < 10; i++) await approveOne(t);
  assert.equal(suggestions(t).length, 0, 'включение «Авто» этому чату не помогло бы');
  // Когда у чата нет своего ограничения, его черновики держит только общий режим: они считаются.
  await t.ownerPresses(`c:inherit:${GUEST}`);
  for (let i = 0; i < 10; i++) await approveOne(t);
  assert.equal(suggestions(t).length, 1);
  assert.deepEqual(buttons(suggestions(t)[0]!.payload).map((b) => b.callback_data), ['n:mode:auto']);
});

test('ответ придержан только потому, что в чате ждёт другой черновик: это не «режим черновиков» и не «ответил бы сам»', async () => {
  const t = setup({ overrides: { defaultMode: 'auto' }, answers: [decision({ action: 'hold', reply: 'Обсудим лично', reason: 'цена' }), reply()] });
  await t.guestSays('сколько стоит?');
  await t.business.flush();
  await t.guestSays('а точно?');
  await t.business.flush();
  const d = t.store.pendingDrafts().at(-1)!;
  assert.equal(d.autoable, 0);
  assert.match(d.reason, /уже ждёт другой черновик/);
  assert.doesNotMatch(d.reason, /режим черновиков/);
});

test('подсказка, которую не удалось доставить, не считается «уже предложенной»', async () => {
  let failing = true;
  const t = setup({ overrides: { defaultMode: 'draft' }, answers: Array.from({ length: 12 }, () => reply()), failSendIf: (p) => failing && String(p.text).startsWith('💡') });
  for (let i = 0; i < 10; i++) await approveOne(t);
  assert.equal(suggestions(t).length, 1, 'попытка была');
  assert.equal(t.store.get('suggest:global'), undefined, 'но метки нет');
  failing = false;
  await approveOne(t);
  assert.equal(suggestions(t).length, 2, 'следующая попытка прошла');
  assert.ok(t.store.get('suggest:global'));
});

// ——— Отмена ввода ———

test('«Отмена» возвращает туда, откуда пришёл вопрос', async () => {
  const t = setup();
  await t.ownerPresses('n:facts:add');
  await t.ownerPresses('x:cancel');
  assert.match(lastScreen(t), /Настройки: то, что меняется редко/, 'из заметок — в настройки');
  await t.ownerPresses('n:busy:set');
  await t.ownerPresses('x:cancel');
  assert.match(lastScreen(t), /^Режим:/, 'из статуса — в главное меню');
  await t.ownerPresses(`c:note:${GUEST}`);
  await t.ownerPresses('x:cancel');
  assert.match(lastScreen(t), /^Чат: /, 'из заметки о человеке — в панель чата');
  assert.equal(t.store.get('await'), undefined);
});

// ——— Связь с Telegram ———

test('слежение за связью: пропажу замечает, возвращение пишет в журнал и сообщает владельцу', async () => {
  const t = setup();
  let now = NOW.getTime();
  t.deps.now = () => new Date(now);
  t.deps.health = makeHealth(now);
  mock.timers.enable({ apis: ['setInterval'] });
  const timer = startWatchdog(t.bot, t.deps);
  try {
    now += 5 * 60_000;
    mock.timers.tick(30_000);
    assert.equal(t.deps.health.outageSince, NOW.getTime(), 'пропажа отмечена с последнего удачного опроса');
    assert.equal(t.sentTo(OWNER).length, 0, 'пока связи нет, писать некуда');

    t.deps.health.lastPoll = now; // опрос снова прошёл
    now += 10_000;
    mock.timers.tick(30_000);
    await tick();
    await tick();
    assert.equal(t.deps.health.outageSince, undefined);
    assert.equal(t.store.recentEvents(1)[0]?.kind, 'network');
    assert.match(String(t.sentTo(OWNER).at(-1)?.payload.text), /Связь с Telegram пропадала с .* примерно на 5 мин/);
  } finally {
    clearInterval(timer);
    mock.timers.reset();
  }
});

test('без состояния здоровья слежения нет', () => {
  const t = setup();
  assert.equal(startWatchdog(t.bot, t.deps), undefined);
});

// ——— Аргументы eval ———

test('parseEvalArgs: значения обязательны и не могут быть флагами, лишнее отклоняется', () => {
  assert.deepEqual(parseEvalArgs([]), { yes: false, repeat: 1 });
  assert.deepEqual(parseEvalArgs(['--yes', '--model', 'gemini:x', '--only', 'цена', '-n', '3']), { yes: true, model: 'gemini:x', only: 'цена', repeat: 3 });
  assert.match(parseEvalArgs(['--model']).error ?? '', /нет значения/);
  assert.match(parseEvalArgs(['--only', '--yes']).error ?? '', /нет значения/);
  assert.match(parseEvalArgs(['-n', 'много']).error ?? '', /целое число/);
  assert.match(parseEvalArgs(['-n', '99']).error ?? '', /целое число/);
  assert.match(parseEvalArgs(['--да']).error ?? '', /неизвестный аргумент/);
});

test('filterCases: по названию или тексту без учёта регистра, пустой результат виден', () => {
  const file: EvalFile = {
    facts: '',
    cases: [
      { name: 'Цена из заметок', incoming: 'Сколько стоит?', expect: ['draft'] },
      { name: 'потоп', incoming: 'Срочно, ЦЕНТР затопило', expect: ['urgent'] },
    ],
  };
  assert.equal(filterCases(file, undefined).length, 2);
  assert.deepEqual(filterCases(file, 'цена').map((c) => c.name), ['Цена из заметок']);
  assert.deepEqual(filterCases(file, 'стоит').map((c) => c.name), ['Цена из заметок']);
  assert.equal(filterCases(file, 'нет такого').length, 0);
});
