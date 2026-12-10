import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { countActiveOrderedUnits } from './orders.mjs';

const target = 1300;
const startAt = Date.parse('2026-10-25T00:00:00+07:00');
const scheduledStopAt = Date.parse('2027-02-01T00:00:00+07:00');

async function saveSnapshot(destination, snapshot) {
  const temporary = join(dirname(destination), `.progress-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(snapshot)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, destination);
  } catch {
    throw new Error('Не удалось записать файл сверки заказов Ozon.');
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export async function updateProgress({
  asOf = new Date(),
  env = process.env,
  dryRun = true,
  manual = false,
  readCount = countActiveOrderedUnits,
} = {}) {
  if (!(asOf instanceof Date) || !Number.isFinite(asOf.getTime())) {
    throw new Error('Некорректная дата сверки.');
  }
  if (asOf.getTime() < startAt || (!manual && asOf.getTime() >= scheduledStopAt)) return;

  const destination = env.OZON_PROGRESS_FILE;
  if (!dryRun && (!destination || !isAbsolute(destination) || basename(destination) !== 'progress.json')) {
    throw new Error('OZON_PROGRESS_FILE must be an absolute path ending in progress.json.');
  }

  const sold = await readCount({ asOf, env });
  if (!Number.isSafeInteger(sold) || sold < 0) {
    throw new Error('Ozon вернул некорректное количество заказанных кейкапов.');
  }

  const snapshot = { sold, target, updatedAt: asOf.toISOString() };
  if (!dryRun) await saveSnapshot(destination, snapshot);
  return snapshot;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      'dry-run': { type: 'boolean' }, publish: { type: 'boolean' }, manual: { type: 'boolean' },
    } });
    if (values['dry-run'] && values.publish) {
      throw new Error('Выберите один режим сверки.');
    }
    const dryRun = !values.publish;
    const manual = Boolean(values.manual) || process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
    const snapshot = await updateProgress({ dryRun, manual });
    if (dryRun && snapshot) console.log(`Пробная сверка заказов FBO и FBS завершена. Итог: ${snapshot.sold} из ${snapshot.target}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
