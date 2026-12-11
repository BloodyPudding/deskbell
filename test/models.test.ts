import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getModels } from '../src/app.ts';
import { makeAsk } from '../src/llm.ts';
import { chainSig } from '../src/models-cmd.ts';
import { OWNER, buttons, edits, lastDm, lastScreen, setup } from './helpers.ts';

const sigOf = (t: ReturnType<typeof setup>) => chainSig(getModels(t.deps));

test('экран «Модели» показывает цепочку из .env и кнопки', async () => {
  const t = setup({ overrides: { models: ['gemini:a', 'ollama:b'] } });
  await t.ownerPresses('n:models');
  const text = lastScreen(t);
  assert.match(text, /из \.env/);
  assert.match(text, /1\. gemini:a\n2\. ollama:b/);
  const sig = sigOf(t);
  const data = buttons(edits(t).at(-1)!.payload).map((b) => b.callback_data);
  assert.deepEqual(data, [`m:down:0:${sig}`, `m:del:0:${sig}`, `m:up:1:${sig}`, `m:del:1:${sig}`, `m:add:0:${sig}`, `m:test:0:${sig}`, 'n:settings']);
});

test('кнопки переставляют и убирают модели, а сообщение обновляется', async () => {
  const t = setup({ overrides: { models: ['gemini:a', 'ollama:b', 'openai:c'] } });
  const chain = () => getModels(t.deps);
  await t.ownerPresses(`m:up:2:${sigOf(t)}`);
  assert.deepEqual(chain(), ['gemini:a', 'openai:c', 'ollama:b']);
  await t.ownerPresses(`m:down:0:${sigOf(t)}`);
  assert.deepEqual(chain(), ['openai:c', 'gemini:a', 'ollama:b']);
  await t.ownerPresses(`m:del:1:${sigOf(t)}`);
  assert.deepEqual(chain(), ['openai:c', 'ollama:b']);
  assert.match(lastScreen(t), /из настроек бота/);
  assert.match(lastScreen(t), /1\. openai:c\n2\. ollama:b/);
  assert.ok(buttons(edits(t).at(-1)!.payload).some((b) => b.callback_data.startsWith('m:reset')), 'после правки есть «Сбросить»');
});

test('«Добавить»: бот просит имя, потом добавляет в конец', async () => {
  const t = setup({ overrides: { models: ['gemini:a'] } });
  await t.ownerPresses(`m:add:0:${sigOf(t)}`);
  assert.match(lastScreen(t), /провайдер:модель/);
  await t.ownerSays('ollama:b');
  assert.deepEqual(getModels(t.deps), ['gemini:a', 'ollama:b']);
  assert.match(String(lastDm(t).text), /Добавил: ollama:b/);
});

test('«Добавить» принимает несколько моделей через запятую', async () => {
  const t = setup({ overrides: { models: ['gemini:a'] } });
  await t.ownerPresses(`m:add:0:${sigOf(t)}`);
  await t.ownerSays('ollama:b, openrouter:c:free');
  assert.deepEqual(getModels(t.deps), ['gemini:a', 'ollama:b', 'openrouter:c:free']);
});

test('мусор, неизвестный провайдер и дубли не добавляются', async () => {
  const t = setup({ overrides: { models: ['gemini:a'] } });
  for (const [input, expected] of [['просто-имя', /провайдер:модель/], ['nosuch:model', /провайдера «nosuch» нет/], ['gemini:a', /уже в цепочке/], ['ollama:ok, плохо', /провайдер:модель/]] as const) {
    await t.ownerPresses(`m:add:0:${sigOf(t)}`);
    await t.ownerSays(input);
    assert.match(String(lastDm(t).text), expected);
  }
  assert.deepEqual(getModels(t.deps), ['gemini:a']);
});

test('«Отмена» и любое нажатие в меню отменяют ожидание ввода', async () => {
  const t = setup({ overrides: { models: ['gemini:a'] } });
  await t.ownerPresses(`m:add:0:${sigOf(t)}`);
  await t.ownerPresses('x:cancel');
  await t.ownerSays('ollama:b');
  assert.deepEqual(getModels(t.deps), ['gemini:a']);
  await t.ownerPresses(`m:add:0:${sigOf(t)}`);
  await t.ownerPresses('n:main');
  await t.ownerSays('ollama:b');
  assert.deepEqual(getModels(t.deps), ['gemini:a']);
});

test('единственную модель удалить нельзя', async () => {
  const t = setup({ overrides: { models: ['gemini:a'] } });
  await t.ownerPresses('n:models');
  assert.ok(!buttons(edits(t).at(-1)!.payload).some((b) => b.callback_data.startsWith('m:del')), 'кнопки удаления нет');
  await t.ownerPresses(`m:del:0:${sigOf(t)}`);
  assert.deepEqual(getModels(t.deps), ['gemini:a']);
});

test('«Сбросить» возвращает цепочку из .env', async () => {
  const t = setup({ overrides: { models: ['gemini:a', 'ollama:b'] } });
  await t.ownerPresses(`m:del:0:${sigOf(t)}`);
  assert.deepEqual(getModels(t.deps), ['ollama:b']);
  await t.ownerPresses(`m:reset:0:${sigOf(t)}`);
  assert.deepEqual(getModels(t.deps), ['gemini:a', 'ollama:b']);
  assert.match(lastScreen(t), /из \.env/);
});

test('«Проверить» пробует каждую модель и показывает причину сбоя', async () => {
  const t = setup({
    overrides: { models: ['gemini:a', 'ollama:b'] },
    probe: async (id) => (id === 'gemini:a' ? { ok: true, ms: 1500 } : { ok: false, ms: 30, error: 'HTTP 429: квота' }),
  });
  await t.ownerPresses(`m:test:0:${sigOf(t)}`);
  const text = String(lastDm(t).text);
  assert.match(text, /✅ 1\. gemini:a: ответила за 1\.5 с/);
  assert.match(text, /❌ 2\. ollama:b: HTTP 429: квота/);
});

test('битое значение в базе не ломает бота: берётся цепочка из .env', () => {
  const t = setup({ overrides: { models: ['gemini:a'] } });
  t.store.set('models', '{не json');
  assert.deepEqual(getModels(t.deps), ['gemini:a']);
  t.store.set('models', JSON.stringify(['nosuch:x']));
  assert.deepEqual(getModels(t.deps), ['gemini:a']);
});

test('чужой не может нажимать кнопки моделей', async () => {
  const t = setup({ overrides: { models: ['gemini:a', 'ollama:b'] } });
  await t.feed({ callback_query: { id: 'q9', chat_instance: 'x', from: { id: 999, is_bot: false, first_name: 'Чужой' }, data: `m:del:0:${sigOf(t)}`, message: { message_id: 7, date: 1, chat: { id: 999, type: 'private' }, text: 'x' } } });
  assert.deepEqual(getModels(t.deps), ['gemini:a', 'ollama:b']);
  assert.equal(t.sentTo(OWNER).length, 0);
});

test('makeAsk берёт цепочку заново на каждый запрос', async () => {
  let chain = ['ollama:a'];
  const seen: string[] = [];
  const ask = makeAsk({
    models: () => chain,
    keys: {},
    sleep: async () => {},
    fetchFn: (async (_url: string, init: RequestInit) => {
      seen.push((JSON.parse(String(init.body)) as { model: string }).model);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ок' } }] }), { status: 200 });
    }) as typeof fetch,
  });
  await ask({ system: 's', user: 'u' });
  chain = ['ollama:b'];
  await ask({ system: 's', user: 'u' });
  assert.deepEqual(seen, ['a', 'b']);
});

test('долгая проверка моделей не блокирует бота: другие кнопки отвечают, пока она идёт', async () => {
  const t = setup({ overrides: { models: ['gemini:a'] } });
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  t.deps.probe = async () => {
    await gate;
    return { ok: true, ms: 1 };
  };
  const press = (data: string) => t.bot.handleUpdate({ update_id: Math.floor(Math.random() * 1e9), callback_query: { id: 'q', chat_instance: 'x', from: { id: OWNER, is_bot: false, first_name: 'В' }, data, message: { message_id: 7, date: 1, chat: { id: OWNER, type: 'private' }, text: 'x' } } } as never);

  await press(`m:test:0:${sigOf(t)}`); // возвращается сразу, проверка осталась в фоне
  await press('n:status'); // пока проверка висит, это нажатие обрабатывается
  assert.ok(edits(t).some((c) => /Состояние/.test(String(c.payload.text))), 'экран состояния показан, хотя проверка ещё идёт');
  assert.ok(!t.sentTo(OWNER).some((c) => /ответила за/.test(String(c.payload.text))), 'результата проверки ещё нет');

  release();
  await (await import('../src/app.ts')).backgroundIdle();
  assert.match(String(lastDm(t).text), /✅ 1\. gemini:a/);
});
