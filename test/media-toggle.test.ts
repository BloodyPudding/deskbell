// Разбор голосовых и фото включается кнопкой в настройках: сам берёт Gemini из цепочки, MEDIA_MODEL из .env главнее.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getMediaModel, mediaEnabled } from '../src/app.ts';
import { GUEST, OWNER, buttons, decision, edits, lastScreen, setup } from './helpers.ts';

const voice = { text: undefined, voice: { file_id: 'v', duration: 3 } };
const toggleButton = (t: ReturnType<typeof setup>) => buttons(edits(t).at(-1)!.payload).find((b) => b.callback_data === 'n:media:toggle');

test('по умолчанию разбор выключен, даже если Gemini в цепочке есть', () => {
  const t = setup({ understand: async () => 'текст', overrides: { mediaModel: '', models: ['gemini:flash'] } });
  assert.equal(getMediaModel(t.deps), undefined);
  assert.equal(mediaEnabled(t.deps), false);
});

test('включённый кнопкой разбор берёт первую Gemini из цепочки, а не другие модели', () => {
  const t = setup({ understand: async () => 'текст', overrides: { mediaModel: '', models: ['openrouter:text-only:free', 'gemini:flash', 'gemini:pro'] } });
  t.store.set('media', 'on');
  assert.equal(getMediaModel(t.deps), 'gemini:flash');
  assert.equal(mediaEnabled(t.deps), true);
});

test('включено, но Gemini в цепочке нет: разбирать нечем', () => {
  const t = setup({ understand: async () => 'текст', overrides: { mediaModel: '', models: ['openrouter:text-only:free'] } });
  t.store.set('media', 'on');
  assert.equal(getMediaModel(t.deps), undefined);
  assert.equal(mediaEnabled(t.deps), false);
});

test('MEDIA_MODEL из .env главнее кнопки и работает без неё', () => {
  const t = setup({ understand: async () => 'текст', overrides: { mediaModel: 'openai:gpt-test', models: ['gemini:flash'] } });
  assert.equal(getMediaModel(t.deps), 'openai:gpt-test');
  t.store.set('media', 'off');
  assert.equal(getMediaModel(t.deps), 'openai:gpt-test');
});

test('экран «Голосовые и фото»: кнопка включает и выключает, показывает выбранную модель', async () => {
  const t = setup({ understand: async () => 'текст', overrides: { mediaModel: '', models: ['openrouter:x:free', 'gemini:flash'] } });
  await t.ownerPresses('n:media');
  assert.match(lastScreen(t), /Сейчас: выключено/);
  assert.match(lastScreen(t), /уходит провайдеру/);
  assert.equal(toggleButton(t)?.text, '🎙 Включить');
  await t.ownerPresses('n:media:toggle');
  assert.match(lastScreen(t), /Сейчас: включено, разбирает gemini:flash/);
  assert.equal(toggleButton(t)?.text, '🔇 Выключить');
  await t.ownerPresses('n:media:toggle');
  assert.match(lastScreen(t), /Сейчас: выключено/);
});

test('экран объясняет, если Gemini в цепочке нет', async () => {
  const t = setup({ understand: async () => 'текст', overrides: { mediaModel: '', models: ['openrouter:x:free'] } });
  t.store.set('media', 'on');
  await t.ownerPresses('n:media');
  assert.match(lastScreen(t), /в цепочке нет модели Gemini/);
});

test('экран при заданном MEDIA_MODEL: переключателя нет, показано, откуда модель', async () => {
  const t = setup({ understand: async () => 'текст', overrides: { mediaModel: 'gemini:from-env' } });
  await t.ownerPresses('n:media');
  assert.match(lastScreen(t), /через MEDIA_MODEL в .env: gemini:from-env/);
  assert.equal(toggleButton(t), undefined);
  await t.ownerPresses('n:media:toggle');
  assert.equal(t.store.get('media'), undefined, 'кнопка при заданном MEDIA_MODEL ничего не меняет');
});

test('в настройках видно, разбираются ли вложения, и есть кнопка', async () => {
  const t = setup({ understand: async () => 'текст', overrides: { mediaModel: '', models: ['gemini:flash'] } });
  await t.ownerPresses('n:settings');
  assert.match(lastScreen(t), /Голосовые и фото: не разбираю/);
  assert.ok(buttons(edits(t).at(-1)!.payload).some((b) => b.callback_data === 'n:media'));
  t.store.set('media', 'on');
  await t.ownerPresses('n:settings');
  assert.match(lastScreen(t), /Голосовые и фото: разбираю/);
});

test('сквозной путь: выключено — пометка и подсказка, включили кнопкой — расшифровка, ответ только черновиком', async () => {
  const t = setup({
    understand: async () => 'перезвони мне завтра',
    overrides: { mediaModel: '', models: ['gemini:flash'] },
    answers: [decision({ action: 'reply', reply: 'Передам' }), decision({ action: 'reply', reply: 'Передам' })],
  });
  await t.guestSays('', voice);
  await t.business.flush();
  assert.match(t.asked[0]!.user, /\[голосовое сообщение\]/);
  assert.match(String(t.sentTo(OWNER)[0]?.payload.text), /разбор выключен.*Голосовые и фото/);

  await t.ownerPresses('n:media:toggle');
  await t.guestSays('', voice);
  await t.business.flush();
  assert.match(t.asked[1]!.user, /расшифровка: «перезвони мне завтра»/);
  assert.equal(t.sentTo(GUEST).length, 0, 'по расшифровке сам не отвечает');
});
