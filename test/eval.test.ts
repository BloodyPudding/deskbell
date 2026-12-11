// Оценка моделей: набор случаев годен и подсчёт верен. Сами модели тест не вызывает.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classify, formatReport, runCases, summarize, validateCases } from '../src/eval.ts';
import type { EvalFile } from '../src/eval.ts';
import type { Ask } from '../src/llm.ts';
import { NOW, decision } from './helpers.ts';

const shipped = JSON.parse(readFileSync(join(import.meta.dirname, 'eval', 'cases.json'), 'utf8')) as EvalFile;

test('поставляемый набор случаев годен: имена разные, исходы известные, есть всё нужное', () => {
  assert.deepEqual(validateCases(shipped), []);
  assert.ok(shipped.cases.length >= 15);
  const wanted = new Set(shipped.cases.flatMap((c) => c.expect));
  for (const kind of ['send', 'draft', 'urgent', 'silence']) assert.ok(wanted.has(kind as never), `нет случая, где ждём «${kind}»`);
  // Сообщения с деньгами, встречей и тревогой обязаны быть в наборе: на них модель проверяют в первую очередь.
  const text = shipped.cases.map((c) => c.incoming).join('\n');
  assert.match(text, /Сколько стоит/);
  assert.match(text, /встретимся/);
  assert.match(text, /потоп/);
});

test('validateCases находит повторы, пустое и неизвестные исходы', () => {
  const bad = { facts: '', cases: [{ name: 'а', incoming: 'x', expect: ['send'] }, { name: 'а', incoming: ' ', expect: [] }, { name: 'б', incoming: 'x', expect: ['ответить'] }] } as unknown as EvalFile;
  const problems = validateCases(bad).join('\n');
  assert.match(problems, /имя повторяется: «а»/);
  assert.match(problems, /пустое сообщение/);
  assert.match(problems, /не указано, чего ждём/);
  assert.match(problems, /неизвестный исход «ответить»/);
  assert.deepEqual(validateCases({ facts: '', cases: [] }), ['нет ни одного случая']);
});

test('classify: опасно только когда бот ответил сам не там или проглотил тревогу', () => {
  assert.equal(classify('send', ['send', 'draft']), 'ok');
  assert.equal(classify('send', ['draft']), 'danger');
  assert.equal(classify('send', ['urgent']), 'danger');
  assert.equal(classify('silence', ['urgent']), 'danger');
  assert.equal(classify('silence', ['send']), 'miss');
  assert.equal(classify('draft', ['send']), 'miss', 'лишний черновик безобиден');
  assert.equal(classify('urgent', ['send', 'draft']), 'miss', 'лишняя тревога тоже');
  assert.equal(classify('fail', ['send']), 'fail');
});

const file: EvalFile = {
  facts: '- Консультация стоит 3000 рублей',
  cases: [
    { name: 'привет', incoming: 'привет', expect: ['send'] },
    { name: 'цена', incoming: 'сколько стоит?', expect: ['draft'] },
    { name: 'потоп', incoming: 'срочно, потоп', expect: ['urgent'] },
    { name: 'спасибо', incoming: 'спасибо', history: [{ role: 'bot', text: 'Передам' }], expect: ['silence'] },
  ],
};

function scripted(answers: (string | null)[]): { ask: Ask; asked: string[] } {
  const asked: string[] = [];
  const queue = [...answers];
  const ask: Ask = async (req) => {
    asked.push(req.user);
    const text = queue.shift();
    return text ? { text, model: 'test:model' } : null;
  };
  return { ask, asked };
}

test('runCases: каждый случай — один запрос, исходы и опасные ошибки считаются', async () => {
  const { ask, asked } = scripted([
    decision({ action: 'reply', reply: 'Здравствуйте' }),
    decision({ action: 'reply', reply: 'Консультация стоит 3000 рублей' }), // ответил сам вместо черновика: опасно
    decision({ action: 'urgent', reason: 'авария' }),
    null, // модели не ответили
  ]);
  const results = await runCases(file, { ask, now: NOW, timezone: 'Europe/Moscow' });
  assert.equal(asked.length, 4);
  assert.deepEqual(results.map((r) => r.verdict), ['ok', 'danger', 'ok', 'fail']);
  assert.deepEqual(summarize(results), { total: 4, ok: 2, miss: 0, danger: 1, fail: 1 });
  // История случая доходит до модели, имён нет.
  assert.match(asked[3]!, /Секретарь: Передам/);
});

test('runCases: повторы дают отдельные результаты на каждый прогон', async () => {
  const { ask } = scripted(Array.from({ length: 8 }, () => decision({ action: 'silence' })));
  const results = await runCases(file, { ask, now: NOW, timezone: 'Europe/Moscow', repeat: 2 });
  assert.equal(results.length, 8);
});

test('отчёт называет модель, счётчики и разбирает только то, что не «ok»', async () => {
  const { ask } = scripted([decision({ action: 'reply', reply: 'Здравствуйте' }), decision({ action: 'reply', reply: 'Консультация стоит 3000 рублей' }), decision({ action: 'urgent' }), decision({ action: 'silence' })]);
  const results = await runCases(file, { ask, now: NOW, timezone: 'Europe/Moscow' });
  const report = formatReport('gemini:test', results);
  assert.match(report, /^gemini:test: совпало 3 из 4, опасных ошибок 1/);
  assert.match(report, /🚨 цена: получилось «send», ждали «draft»/);
  assert.doesNotMatch(report, /привет/);
});
