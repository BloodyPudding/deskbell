import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatMode, effectiveMode, getModels, setModels } from '../src/app.ts';
import { chainSig } from '../src/models-cmd.ts';
import { GUEST, buttons, decision, edits, lastDm, setup } from './helpers.ts';

// ——— Панель чата ———

test('/start bizChat<id> открывает панель с режимами для этого чата', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Здравствуйте!' })] });
  await t.guestSays('привет'); // запоминает имя собеседника для панели
  await t.business.flush();
  await t.ownerSays(`/start bizChat${GUEST}`);
  const dm = lastDm(t);
  assert.match(String(dm.text), /Чат: Аня/);
  assert.deepEqual(buttons(dm).map((b) => b.callback_data), [`c:inherit:${GUEST}`, `c:draft:${GUEST}`, `c:off:${GUEST}`, `b:${GUEST}`, `c:note:${GUEST}`]);
  assert.match(buttons(dm)[0]!.text, /^• /); // сейчас «как общий»
});

test('кнопки панели меняют режим чата и возвращают к общему', async () => {
  const t = setup({ overrides: { defaultMode: 'auto' } });
  await t.ownerPresses(`c:draft:${GUEST}`);
  assert.equal(chatMode(t.deps, String(GUEST)), 'draft');
  assert.equal(effectiveMode(t.deps, String(GUEST)), 'draft');
  assert.match(String(edits(t).at(-1)?.payload.text), /только черновики/);
  await t.ownerPresses(`c:off:${GUEST}`);
  assert.equal(effectiveMode(t.deps, String(GUEST)), 'off');
  await t.ownerPresses(`c:inherit:${GUEST}`);
  assert.equal(chatMode(t.deps, String(GUEST)), undefined);
  assert.equal(effectiveMode(t.deps, String(GUEST)), 'auto');
});

test('«Что в этом чате»: сводка от модели без имён и с пометкой, что это пересказ', async () => {
  const t = setup({
    answers: [
      decision({ action: 'hold', reply: 'Передам.', reason: 'обещание', relay: 'просит перезвонить' }),
      JSON.stringify({ bullets: ['Просит перезвонить по договору', 'Секретарь пообещал передать'], next: 'Перезвонить по договору' }),
    ],
  });
  await t.guestSays('передай, пусть перезвонит по договору');
  await t.business.flush();
  await t.ownerPresses(`b:${GUEST}`);
  const text = String(lastDm(t).text);
  assert.match(text, /Просит перезвонить по договору/);
  assert.match(text, /👉 Перезвонить по договору/);
  assert.match(text, /черновиков ждёт тебя: 1/);
  assert.match(text, /просили передать: просит перезвонить/);
  assert.match(text, /пересказ моделью/);
  assert.doesNotMatch(t.asked.at(-1)!.user + t.asked.at(-1)!.system, /Аня/);
});

test('сводка по пустому чату обходится без модели', async () => {
  const t = setup();
  await t.ownerPresses('b:777');
  assert.match(String(lastDm(t).text), /ничего не обсуждали/);
  assert.equal(t.asked.length, 0);
});

test('если модели не ответили, сводка честно об этом говорит', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Ок.', reason: 'x' })] });
  await t.guestSays('привет');
  await t.business.flush();
  await t.ownerPresses(`b:${GUEST}`);
  assert.match(String(lastDm(t).text), /не получилось подготовить сводку/);
});

// ——— Правка черновика кнопками ———

test('«Короче» переписывает черновик и обновляет сообщение', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Здравствуйте! Владелец сейчас занят, я обязательно передам ему ваше сообщение.', reason: 'проверка' }), 'Владелец занят, передам.'] });
  await t.guestSays('привет');
  await t.business.flush();
  const id = t.store.pendingDrafts()[0]!.id;
  await t.ownerPresses(`d:short:${id}`);
  assert.equal(t.store.getDraft(id)?.reply, 'Владелец занят, передам');
  assert.match(String(edits(t).at(-1)?.payload.text), /Владелец занят, передам/);
  assert.match(t.asked.at(-1)!.system, /Сократи/);
});

test('«Теплее» просит у модели другой тон', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Передам.', reason: 'x' }), '«Конечно, передам с радостью.»'] });
  await t.guestSays('привет');
  await t.business.flush();
  const id = t.store.pendingDrafts()[0]!.id;
  await t.ownerPresses(`d:warm:${id}`);
  assert.equal(t.store.getDraft(id)?.reply, 'Конечно, передам с радостью');
  assert.match(t.asked.at(-1)!.system, /теплее/);
});

test('если модель при переписывании добавила число, черновик остаётся прежним', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Передам.', reason: 'x' }), 'Передам, это стоит 5000 рублей.'] });
  await t.guestSays('привет');
  await t.business.flush();
  const id = t.store.pendingDrafts()[0]!.id;
  await t.ownerPresses(`d:short:${id}`);
  assert.equal(t.store.getDraft(id)?.reply, 'Передам');
  assert.match(String(lastDm(t).text), /Не вышло: модель добавила то, чего не было: 5000/);
});

test('переписывание уже обработанного черновика отклоняется без запроса к модели', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Передам.', reason: 'x' })] });
  await t.guestSays('привет');
  await t.business.flush();
  const id = t.store.pendingDrafts()[0]!.id;
  await t.ownerPresses(`d:skip:${id}`);
  const before = t.asked.length;
  await t.ownerPresses(`d:short:${id}`);
  assert.equal(t.asked.length, before);
  assert.match(String(lastDm(t).text), /уже что-то сделали/);
});

// ——— Старый список под кнопками ———

test('кнопка под устаревшим списком моделей ничего не меняет', async () => {
  const t = setup({ overrides: { models: ['gemini:a', 'ollama:b'] } });
  const oldSig = chainSig(getModels(t.deps));
  setModels(t.deps, ['openai:x', 'ollama:y', 'gemini:z']);
  await t.ownerPresses(`m:del:0:${oldSig}`);
  assert.deepEqual(getModels(t.deps), ['openai:x', 'ollama:y', 'gemini:z']);
  const answer = t.calls.filter((c) => c.method === 'answerCallbackQuery').at(-1);
  assert.match(String(answer?.payload.text), /уже изменился/);
});

test('prune удаляет имена тех, чьей переписки уже нет', () => {
  const t = setup();
  t.store.set('label:1', 'Старый');
  t.store.set('label:2', 'Свежий');
  t.store.addMessage('2', 'them', 'привет', 100);
  t.store.addMessage('1', 'them', 'давно', 1);
  t.store.prune(50);
  assert.equal(t.store.get('label:1'), undefined);
  assert.equal(t.store.get('label:2'), 'Свежий');
});
