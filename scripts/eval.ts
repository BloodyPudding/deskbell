// Оценка моделей на наборе типовых сообщений (test/eval/cases.json): что бот сделал бы с каждым и не ошибся ли опасно.
//   npm run eval                      показать план и число запросов, ничего не отправлять
//   npm run eval -- --yes             прогнать все модели из MODELS
//   npm run eval -- --yes --model gemini:имя-модели -n 3
//   npm run eval -- --yes --only цена
// Каждый случай — отдельный запрос к модели: бесплатные лимиты кончаются быстро, поэтому без --yes скрипт только считает.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config, root } from '../src/config.ts';
import { formatReport, runCases, summarize, validateCases } from '../src/eval.ts';
import type { EvalFile } from '../src/eval.ts';
import { makeAsk } from '../src/llm.ts';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const file = JSON.parse(readFileSync(join(root, 'test', 'eval', 'cases.json'), 'utf8')) as EvalFile;
const problems = validateCases(file);
if (problems.length) {
  console.error(`Набор случаев негоден:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}

const only = value('--only')?.toLowerCase();
if (only) file.cases = file.cases.filter((c) => c.name.toLowerCase().includes(only) || c.incoming.toLowerCase().includes(only));
const repeat = Math.max(1, Number(value('-n')) || 1);
const models = value('--model') ? [value('--model') as string] : config.models;
const requests = models.length * file.cases.length * repeat;

console.log(`Моделей: ${models.length} (${models.join(', ')}), случаев: ${file.cases.length}, повторов: ${repeat}. Всего запросов: ${requests}.`);
if (!flag('--yes')) {
  console.log('Это расходует лимиты моделей. Чтобы запустить, добавь --yes.');
  process.exit(0);
}

const table: { model: string; ok: number; danger: number; total: number }[] = [];
for (const model of models) {
  // Одна модель на цепочку и один круг: оцениваем именно её, а не то, кто её подстрахует.
  const ask = makeAsk({ models: [model], customBaseUrl: config.customBaseUrl, laps: 1 });
  const results = await runCases(file, { ask, now: new Date(), timezone: config.timezone, speakAs: config.speakAs, repeat });
  console.log(`\n${formatReport(model, results)}`);
  const s = summarize(results);
  table.push({ model, ok: s.ok, danger: s.danger, total: s.total });
}

console.log('\nИтог:');
for (const t of table) console.log(`  ${t.danger ? '🚨' : '✅'} ${t.model}: ${t.ok}/${t.total}, опасных ошибок ${t.danger}`);
if (table.some((t) => t.danger)) console.log('\nПока у модели есть опасные ошибки, режим «Авто» для неё лучше не включать: оставь «Черновики».');
