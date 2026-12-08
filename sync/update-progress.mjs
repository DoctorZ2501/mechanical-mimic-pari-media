import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fetchOzonSalesDay, getOzonReportRange } from './ozon.mjs';

const target = 1300;
const dayMs = 24 * 60 * 60 * 1000;
// Ozon can post late accruals for December 31 during the next three days.
const stopAt = Date.parse('2027-01-04T00:00:00+07:00');

async function saveSnapshot(destination, snapshot) {
  const temporary = join(dirname(destination), `.progress-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(snapshot)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, destination);
  } catch {
    throw new Error('Could not write the Ozon sales snapshot.');
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export async function updateProgress({
  asOf = new Date(),
  env = process.env,
  readDay = day => fetchOzonSalesDay(day, env),
} = {}) {
  const { dateFrom, dateTo } = getOzonReportRange(asOf);
  if (dateTo < dateFrom || asOf.getTime() >= stopAt) return;

  const destination = env.OZON_PROGRESS_FILE;
  if (!destination || !isAbsolute(destination) || basename(destination) !== 'progress.json') {
    throw new Error('OZON_PROGRESS_FILE must be an absolute path ending in progress.json.');
  }

  let sold = 0;
  const end = Date.parse(dateTo);
  for (let timestamp = Date.parse(dateFrom); timestamp <= end; timestamp += dayMs) {
    const date = new Date(timestamp).toISOString().slice(0, 10);
    const daySales = await readDay(date);
    if (!Number.isSafeInteger(daySales) || daySales < 0 || !Number.isSafeInteger(sold + daySales)) {
      throw new Error('The Ozon sales count is outside the supported range.');
    }
    sold += daySales;
  }

  const snapshot = { sold, target, updatedAt: asOf.toISOString() };
  await saveSnapshot(destination, snapshot);
  return snapshot;
}

if (import.meta.main) {
  try {
    await updateProgress();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
