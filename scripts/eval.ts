// Оценка моделей на наборе типовых сообщений (test/eval/cases.json): что бот сделал бы с каждым и не ошибся ли опасно.
//   npm run eval                      показать план и число запросов, ничего не отправлять
//   npm run eval -- --yes             прогнать все модели из MODELS
//   npm run eval -- --yes --model gemini:имя-модели -n 3
//   npm run eval -- --yes --only цена
// Каждый случай — отдельный запрос к модели: бесплатные лимиты кончаются быстро, поэтому без --yes скрипт только считает.
// Код выхода 1, если у какой-то модели есть опасные ошибки или сбои, или если аргументы неверны.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config, root } from '../src/config.ts';
import { filterCases, formatReport, parseEvalArgs, runCases, summarize, validateCases } from '../src/eval.ts';
import type { EvalFile } from '../src/eval.ts';
import { makeAsk } from '../src/llm.ts';

const args = parseEvalArgs(process.argv.slice(2));
if (args.error) {
  console.error(`${args.error}. Использование: npm run eval -- [--yes] [--model провайдер:модель] [--only текст] [-n 1..20]`);
  process.exit(1);
}

const file = JSON.parse(readFileSync(join(root, 'test', 'eval', 'cases.json'), 'utf8')) as EvalFile;
const problems = validateCases(file);
if (problems.length) {
  console.error(`Набор случаев негоден:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}

file.cases = filterCases(file, args.only);
if (!file.cases.length) {
  console.error(`Под фильтр «${args.only}» не подошёл ни один случай.`);
  process.exit(1);
}
const models = args.model ? [args.model] : config.models;
const requests = models.length * file.cases.length * args.repeat;

console.log(`Моделей: ${models.length} (${models.join(', ')}), случаев: ${file.cases.length}, повторов: ${args.repeat}. Всего запросов: ${requests}.`);
if (!args.yes) {
  console.log('Это расходует лимиты моделей. Чтобы запустить, добавь --yes.');
  process.exit(0);
}

const table: { model: string; ok: number; danger: number; fail: number; total: number }[] = [];
for (const model of models) {
  // Одна модель на цепочку и один круг: оцениваем именно её, а не то, кто её подстрахует.
  const ask = makeAsk({ models: [model], customBaseUrl: config.customBaseUrl, laps: 1 });
  const results = await runCases(file, { ask, now: new Date(), timezone: config.timezone, speakAs: config.speakAs, repeat: args.repeat });
  console.log(`\n${formatReport(model, results)}`);
  const s = summarize(results);
  table.push({ model, ok: s.ok, danger: s.danger, fail: s.fail, total: s.total });
}

console.log('\nИтог:');
for (const t of table) {
  // Модель, которая не ответила ни разу, не «чистая»: у неё просто нет оценки.
  const mark = t.danger ? '🚨' : t.fail ? '❌' : '✅';
  console.log(`  ${mark} ${t.model}: ${t.ok}/${t.total}, опасных ошибок ${t.danger}${t.fail ? `, сбоев ${t.fail}` : ''}`);
}
if (table.some((t) => t.danger)) console.log('\nПока у модели есть опасные ошибки, режим «Авто» для неё лучше не включать: оставь «Черновики».');
if (table.some((t) => t.fail)) console.log('\nСбои: модель не ответила (нет ключа, лимит или таймаут). Оценки у неё нет, проверь «Состояние» и ключи.');
if (table.some((t) => t.danger || t.fail)) process.exitCode = 1;
