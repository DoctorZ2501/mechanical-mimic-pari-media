const ACCRUALS_URL = 'https://api-seller.ozon.ru/v1/finance/accrual/by-day';
const START_DAY = '2026-10-25';
const FINAL_DAY = '2026-12-31';
const MAX_ACCRUAL_PAGES = 64;
const TIMEOUT_MS = 12_000;
const ACCRUAL_TIMEOUT_MS = 25_000;

const novDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Novosibirsk',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

// Keep the report filter and the case-sensitive seller articles in sync.
export const OZON_BET_OFFERS_BY_SKU = Object.freeze({
  '4784060964': 'Sem1',
  '4784624496': 'Sem2',
  '4784803526': 'Sem3',
  '4784878708': 'Sem4',
  '5762513735': 'sem5',
  '6260435730': 'sem6',
  '6637772256': 'sem7',
  '6637770653': 'sem8',
});
export const OZON_BET_SKUS = Object.freeze(Object.keys(OZON_BET_OFFERS_BY_SKU));
const betSkus = new Set(OZON_BET_SKUS);

export function getOzonReportRange(asOf = new Date()) {
  if (!(asOf instanceof Date) || !Number.isFinite(asOf.getTime())) {
    throw new TypeError('Ozon report date must be a valid Date.');
  }
  const { year, month, day } = Object.fromEntries(
    novDateFormatter.formatToParts(asOf).map((part) => [part.type, part.value]),
  );
  const reportDay = `${year}-${month}-${day}`;
  return {
    dateFrom: START_DAY,
    dateTo: reportDay > FINAL_DAY ? FINAL_DAY : reportDay,
  };
}

function isUnitCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function waitForNextPage(milliseconds, signal) {
  if (milliseconds === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, milliseconds);
    function abort() {
      clearTimeout(timer);
      reject(new Error('Ozon request was cancelled.'));
    }
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function makeOzonHeaders(env, report) {
  const clientId = env.OZON_CLIENT_ID?.trim();
  const apiKey = env.OZON_API_KEY?.trim();
  if (!clientId || !apiKey) {
    throw new Error(`Ozon ${report} requires the OZON_CLIENT_ID and OZON_API_KEY server secrets.`);
  }
  return {
    'Content-Type': 'application/json',
    'Client-Id': clientId,
    'Api-Key': apiKey,
  };
}

async function fetchOzonPage(url, payload, headers, options, report) {
  const request = options.fetch ?? globalThis.fetch;
  const timeout = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let response;
  try {
    signal.throwIfAborted();
    response = await request(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'error',
      signal,
    });
  } catch {
    const message = signal.aborted
      ? `Ozon ${report} request timed out or was cancelled.`
      : `Could not reach Ozon ${report}.`;
    throw Object.assign(new Error(message), { retryable: !options.signal?.aborted });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(new Error(`Ozon ${report} returned HTTP ${response.status}.`), {
      retryable: response.status >= 500,
    });
  }
  try {
    return await response.json();
  } catch {
    if (signal.aborted) {
      throw Object.assign(new Error(`Ozon ${report} request timed out or was cancelled.`), {
        retryable: !options.signal?.aborted,
      });
    }
    throw new Error(`Ozon ${report} returned unreadable JSON.`);
  }
}

function isPositiveId(value) {
  if (typeof value === 'string') return /^[1-9]\d*$/.test(value);
  return Number.isSafeInteger(value) && value > 0;
}

function countPostingSales(posting) {
  if (!Array.isArray(posting?.products)) {
    throw new Error('Ozon accruals returned a posting without its products.');
  }
  let sold = 0;
  for (const product of posting.products) {
    if (!isPositiveId(product?.sku)) throw new Error('Ozon accruals returned a product without a valid SKU.');
    if (!betSkus.has(String(product.sku)) || product.commission == null) continue;

    const amount = product.commission?.sale_amount?.amount;
    if (typeof amount !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(amount) || !Number.isFinite(Number(amount))) {
      throw new Error('Ozon accruals returned an invalid sale amount for a bet SKU.');
    }
    if (Number(amount) <= 0) continue;

    if (!Number.isSafeInteger(product.quantity) || product.quantity <= 0) {
      throw new Error('Ozon accruals returned an invalid sale quantity for a bet SKU.');
    }
    sold += product.quantity;
  }
  return sold;
}

async function fetchAccrualPage(payload, headers, options) {
  const requestOptions = { timeoutMs: ACCRUAL_TIMEOUT_MS, ...options };
  try {
    return await fetchOzonPage(ACCRUALS_URL, payload, headers, requestOptions, 'accruals');
  } catch (error) {
    if (!error.retryable || options.signal?.aborted) throw error;
    await waitForNextPage(options.retryDelayMs ?? 1500, options.signal);
    return fetchOzonPage(ACCRUALS_URL, payload, headers, requestOptions, 'accruals');
  }
}

/** Counts gross sales of the six bet SKUs on one Ozon accrual date. */
export async function fetchOzonSalesDay(day, env = process.env, options = {}) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new TypeError('Ozon accrual date must use YYYY-MM-DD.');
  }
  const parsedDay = new Date(`${day}T00:00:00Z`);
  if (!Number.isFinite(parsedDay.valueOf()) || parsedDay.toISOString().slice(0, 10) !== day) {
    throw new TypeError('Ozon accrual date must be a valid calendar day.');
  }

  const headers = makeOzonHeaders(env, 'accruals');
  const seenCursors = new Set();
  const seenAccruals = new Set();
  let cursor = '';
  let sold = 0;
  for (let page = 0; page < MAX_ACCRUAL_PAGES; page += 1) {
    const response = await fetchAccrualPage({ date: day, last_id: cursor }, headers, options);
    if (!Array.isArray(response?.accruals) || typeof response.last_id !== 'string') {
      throw new Error('Ozon accruals returned an incomplete report page.');
    }
    for (const accrual of response.accruals) {
      if (accrual?.date !== day || !isPositiveId(accrual.accrual_id) ||
          typeof accrual.accrued_category !== 'string' || !accrual.accrued_category) {
        throw new Error('Ozon accruals returned an invalid report row.');
      }
      const id = String(accrual.accrual_id);
      if (seenAccruals.has(id)) throw new Error('Ozon accruals returned a duplicate accrual.');
      seenAccruals.add(id);
      if (accrual.accrued_category === 'POSTING') sold += countPostingSales(accrual.posting);
    }
    if (!isUnitCount(sold)) throw new Error('Ozon accruals count exceeds the supported range.');

    cursor = response.last_id;
    if (cursor === '') return sold;
    if (!response.accruals.length || seenCursors.has(cursor)) {
      throw new Error('Ozon accruals pagination did not advance.');
    }
    seenCursors.add(cursor);
  }
  throw new Error('Ozon accruals reached the page limit before finishing the report.');
}
