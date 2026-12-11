// Раскладка меню: частое на главном экране, редкое за «Настройками». Проверяем, что ничего не потерялось и из любого экрана есть путь назад.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buttons, edits, lastDm, lastScreen, setup } from './helpers.ts';

type T = ReturnType<typeof setup>;

const DAILY = ['drafts', 'inbox', 'busy', 'mode', 'digest', 'log'];
const SETTINGS = ['voice', 'quiet', 'yield', 'facts', 'models', 'chats', 'media', 'status'];

const callbacks = (payload: Record<string, unknown>) => buttons(payload).map((b) => b.callback_data);
const pages = (list: string[]) => list.filter((c) => /^n:\w+$/.test(c)).map((c) => c.slice(2));

async function mainButtons(t: T): Promise<string[]> {
  await t.ownerSays('/start');
  return callbacks(lastDm(t));
}

async function open(t: T, page: string): Promise<string[]> {
  const before = edits(t).length;
  await t.ownerPresses(`n:${page}`);
  assert.ok(edits(t).length > before, `экран «${page}» открылся правкой сообщения`);
  return callbacks(edits(t).at(-1)!.payload);
}

test('главный экран: только частое и один вход в настройки', async () => {
  const t = setup();
  const main = pages(await mainButtons(t));
  assert.deepEqual(main, [...DAILY.slice(0, 2), 'busy', 'mode', 'digest', 'log', 'settings']);
  for (const rare of SETTINGS) assert.ok(!main.includes(rare), `«${rare}» редкое, ему не место на главном экране`);
});

test('настройки: все восемь редких разделов на месте, назад в меню', async () => {
  const t = setup();
  const inner = await open(t, 'settings');
  assert.deepEqual(pages(inner).filter((p) => p !== 'main'), SETTINGS);
  assert.equal(inner.at(-1), 'n:main');
});

test('каждый из четырнадцати разделов достижим: частые одним нажатием, редкие двумя', async () => {
  const t = setup();
  const main = pages(await mainButtons(t));
  const viaSettings = pages(await open(t, 'settings'));
  for (const p of DAILY) assert.ok(main.includes(p), `«${p}» с главного экрана`);
  for (const p of SETTINGS) assert.ok(viaSettings.includes(p), `«${p}» через настройки`);
});

test('из любого экрана есть кнопка назад: частые ведут в меню, настройки в настройки', async () => {
  const t = setup();
  for (const page of ['mode', 'busy', 'digest', 'log']) assert.ok((await open(t, page)).includes('n:main'), `«${page}» ведёт назад в меню`);
  for (const page of SETTINGS) {
    const back = await open(t, page);
    assert.ok(back.includes('n:settings'), `«${page}» ведёт назад в настройки`);
    assert.ok(!back.includes('n:main'), `«${page}» не прыгает мимо настроек`);
  }
});

test('«Передать» с содержимым открывается экраном и ведёт назад в меню', async () => {
  const t = setup();
  t.store.addNote('1', 'Аня', 'просит позвонить', 1);
  assert.ok((await open(t, 'inbox')).includes('n:main'));
});

test('в настройках сразу видны текущие значения', async () => {
  const t = setup({ overrides: { quietHours: '23:00-08:00', takeoverHours: 2, models: ['ollama:a', 'ollama:b'] }, facts: '- Работаю с 10 до 19\n- Консультация 3000 рублей' });
  await open(t, 'settings');
  const text = lastScreen(t);
  assert.doesNotMatch(text, /требует внимания/);
  assert.match(text, /Говорю: как секретарь/);
  assert.match(text, /Тихие часы: 23:00-08:00/);
  assert.match(text, /Уступка: 2 ч/);
  assert.match(text, /Заметок о тебе: 2/);
  assert.match(text, /Моделей в цепочке: 2/);
});

test('значок ⚠️ на «Настройках», только когда есть что чинить', async () => {
  const quiet = setup({ overrides: { models: ['ollama:a'] } });
  assert.ok(!buttons((await quiet.ownerSays('/start'), lastDm(quiet))).some((b) => b.text.includes('⚠️')));

  const broken = setup({ overrides: { models: ['ollama:a'] } });
  broken.store.set('backup_error', 'нет места');
  await broken.ownerSays('/start');
  assert.match(buttons(lastDm(broken)).at(-1)!.text, /Настройки ⚠️/);
  const inner = await open(broken, 'settings');
  assert.ok(inner.length > 0);
  assert.ok(buttons(edits(broken).at(-1)!.payload).some((b) => b.text.startsWith('ℹ️ Состояние') && b.text.includes('⚠️')));
  assert.match(lastScreen(broken), /требует внимания/);
});

test('текстовые ответы возвращают в настройки, а не в главное меню', async () => {
  const t = setup();
  await t.ownerPresses('n:facts:add');
  await t.ownerSays('Работаю с 10 до 19');
  const dm = lastDm(t);
  assert.deepEqual(callbacks(dm), ['n:facts', 'n:settings']);
});
