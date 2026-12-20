import { OZON_BET_OFFERS_BY_SKU, OZON_BET_SKUS } from './ozon.mjs';
import { setTimeout as sleep } from 'node:timers/promises';

const API = 'https://api-seller.ozon.ru';
const START = Date.parse('2026-10-25T00:00:00+07:00');
const END = Date.parse('2027-01-01T00:00:00+07:00');
const OFFERS = new Map(Object.entries(OZON_BET_OFFERS_BY_SKU));
const refusals = new Set(['Cancellation', 'FullReturn', 'PartialReturn']);
const active = new Set([
  'ожидает сборки', 'ожидает упаковки', 'ожидает отгрузки', 'готов к отгрузке', 'доставляется',
  'доставлен', 'ожидает в пвз', 'ожидает получения', 'готов к получению', 'у курьера', 'в пути',
  'идёт приёмка', 'идет приемка', 'спорный', 'открыт спор', 'не принят на сортировочном центре',
  'ожидает подтверждения', 'создан', 'в сборке',
]);

function requireData(ok, reason) {
  if (!ok) throw new Error('Ozon order check: ' + reason + '. The last verified total is retained.');
}
function positive(value) {
  return /^\d+$/.test(String(value)) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
}
const rateBackoffMs = [5_000, 15_000, 45_000];
const transientStatuses = new Set([408, 500, 502, 503, 504]);
function retryAfterMs(value) {
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

async function postingPermissions(request, headers, timeLeft) {
  const unavailable = ' Posting list permissions could not be checked.';
  if (timeLeft <= 0) return unavailable;
  try {
    const response = await request(API + '/v1/roles', {method:'POST', headers, body:'{}',
      redirect:'error', signal:AbortSignal.timeout(Math.min(6000, timeLeft))});
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return unavailable;
    }
    const {roles} = await response.json();
    if (!Array.isArray(roles) || !roles.every(role => Array.isArray(role?.methods) &&
      role.methods.every(method => typeof method === 'string'))) return unavailable;
    const methods = new Set(roles.flatMap(role => role.methods));
    return ' Posting list permissions: FBO=' + methods.has('/v3/posting/fbo/list') +
      ', FBS=' + methods.has('/v4/posting/fbs/list') + '.';
  } catch { return unavailable; }
}

function makeClient(env, request, wait, deadline) {
  requireData(env.OZON_CLIENT_ID?.trim() && env.OZON_API_KEY?.trim(), 'missing Seller API credentials');
  const headers = { 'Client-Id': env.OZON_CLIENT_ID, 'Api-Key': env.OZON_API_KEY, 'Content-Type': 'application/json' };
  let rateWaitLeft = 120_000;
  return async (path, body) => {
    // Both are read-only POSTs. A lost response to /create may already have queued a report.
    const readOnly = path === '/v1/report/info' || path === '/v1/returns/list';
    for (let attempt = 0; ; attempt++) {
      const timeLeft = deadline - Date.now();
      requireData(timeLeft > 0, 'order check exceeded its time budget');
      let response;
      try {
        response = await request(API + path, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.min(25_000, timeLeft)),
          headers,
          body: JSON.stringify(body),
        });
      } catch {
        if (!readOnly) throw new Error('Could not reach the Ozon Seller API at ' + path);
      }
      if (readOnly && (!response || transientStatuses.has(response.status))) {
        const delay = Math.max(rateBackoffMs[attempt] ?? 0, retryAfterMs(response?.headers.get('retry-after')) ?? 0);
        await response?.body?.cancel().catch(() => {});
        if (attempt >= rateBackoffMs.length || delay > 120_000 || delay >= deadline - Date.now()) {
          throw new Error(response ? 'Ozon ' + path + ' returned HTTP ' + response.status :
            'Could not reach the Ozon Seller API at ' + path);
        }
        console.warn('Ozon ' + path + ': ' + (response ? 'HTTP ' + response.status : 'network timeout or interruption') +
          '. Retrying the same read in ' + Math.ceil(delay/1000) + ' s.');
        await wait(delay);
        continue;
      }
      if (response.status === 429) {
        const retryAfter = retryAfterMs(response.headers.get('retry-after'));
        const detail = await response.json().catch(() => null);
        // Classify explicit windows without logging Ozon's free-form response.
        const quota = [detail?.code, detail?.message, detail?.error?.code, detail?.error?.message].join(' ');
        const daily = /daily|per[_ -]?day|суточн|за сутки|в сутки/i.test(quota);
        const hourly = /hourly|per[_ -]?hour|часов(?:ой|ая|ого|ую)\s+(?:лимит|квот)|(?:за|в) час(?:\s|$|[.,])/i.test(quota);
        const reason = daily ? 'daily quota' : hourly ? 'hourly quota' : 'rate limit';
        const advice = retryAfter === null ? '' : ', Retry-After ' + Math.ceil(retryAfter / 1000) + ' s';
        const delay = Math.max(rateBackoffMs[attempt] ?? 0, retryAfter ?? 0);
        if (attempt >= rateBackoffMs.length || ((daily || hourly) && retryAfter === null) ||
            delay > rateWaitLeft || delay >= deadline - Date.now()) {
          const permissions = path === '/v1/report/postings/create'
            ? await postingPermissions(request, headers, deadline - Date.now()) : '';
          throw new Error('Ozon ' + path + ' returned HTTP 429 (' + reason + advice + '). The last verified total is retained.' + permissions);
        }
        rateWaitLeft -= delay;
        await wait(delay);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error('Ozon ' + path + ' returned HTTP ' + response.status +
          (response.status === 403 && path === '/v1/returns/list' ? '. The key needs read access to returns.' : '.'));
      }
      try { return await response.json(); } catch { throw new Error('Unreadable Ozon JSON for ' + path); }
    }
  };
}

// The Ozon CSV uses semicolons, quoted fields, doubled quotes and a UTF-8 BOM.
export function readTable(text) {
  const rows = [];
  let row = [], field = '', quoted = false, closed = false;
  function endField() { row.push(field); field = ''; closed = false; }
  function endRow() { endField(); if (row.some(Boolean)) rows.push(row); row = []; }
  for (let i = text.startsWith('\uFEFF') ? 1 : 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') { field += ch; continue; }
      if (text[i+1] === '"') { field += '"'; i++; continue; }
      quoted = false; closed = true; continue;
    }
    if (ch === ';') { endField(); continue; }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i+1] === '\n') i++;
      endRow(); continue;
    }
    requireData(!closed && (ch !== '"' || !field), 'malformed CSV field');
    if (ch === '"') quoted = true; else field += ch;
  }
  requireData(!quoted, 'truncated CSV');
  if (row.length || field || closed) endRow();
  requireData(rows.length > 0, 'missing CSV header');
  const headers = rows.shift();
  const columns = ['Номер заказа','Номер отправления','Принят в обработку','Статус','SKU','Артикул','Количество'];
  const indexes = columns.map(c => headers.indexOf(c));
  requireData(indexes.every((i,n) => i >= 0 && headers.lastIndexOf(columns[n]) === i), 'expected CSV columns missing or repeated');
  return rows.map(fields => {
    requireData(fields.length === headers.length, 'incomplete CSV row');
    return indexes.map(i => fields[i].trim());
  });
}

export async function downloadOrderReport(address, request) {
  let previous;
  const signal = AbortSignal.timeout(30_000);
  for (let hop = 0; hop <= 4; hop++) {
    let url;
    try { url = new URL(address, previous); } catch { throw new Error('Invalid Ozon report address'); }
    const host = url.hostname;
    requireData(url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      /(^|\.)ozone?\.ru$/.test(host), 'unexpected report host ' + host);
    let response;
    try {
      // This is a separate GET. Never send seller credentials, even when following redirects.
      response = await request(url, {redirect:'manual',signal});
    } catch { throw new Error('Could not reach Ozon report host ' + host); }
    if ([301,302,303,307,308].includes(response.status)) {
      address = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      requireData(address && hop < 4, 'incomplete report redirect on ' + host);
      previous = url;
      continue;
    }
    requireData(response.ok, 'report download returned HTTP ' + response.status + ' on ' + host);
    try { return new TextDecoder('utf-8', {fatal:true}).decode(await response.arrayBuffer()); }
    catch { throw new Error('Could not read the complete order report from ' + host); }
  }
}


async function postingReport(schema, start, end, api, request, wait, deadline, canReplace = true) {
  const created = await api('/v1/report/postings/create', {language:'RU', filter:{
    processed_at_from:start, processed_at_to:end, delivery_schema:[schema], sku:OZON_BET_SKUS.map(Number),
  }});
  requireData(typeof created?.result?.code === 'string' && created.result.code.length, 'no report identifier for ' + schema);
  // After the ordinary 35 checks poll the same pending report less often, without recreating it.
  for (let i = 0; i < 42; i++) {
    const delay = i < 35 ? Math.min(i * 3000, 12000) : 20_000;
    requireData(Date.now() + delay < deadline, 'order check exceeded its time budget');
    if (delay) await wait(delay);
    const {result} = await api('/v1/report/info', {code:created.result.code});
    requireData(result?.code === created.result.code, 'unexpected report identifier');
    if (['waiting','processing'].includes(result.status)) continue;
    if (['failed','error'].includes(result.status) && canReplace && Date.now() + 60_000 < deadline) {
      // Only a confirmed failure can be replaced. Keep the other schema and exact date filters.
      console.warn('Ozon ' + schema.toUpperCase() + ' report failed. Requesting one replacement in 30 s.');
      await wait(30_000);
      return postingReport(schema, start, end, api, request, wait, deadline, false);
    }
    if (result.status === 'success' && !result.file && i < 41) continue;
    requireData(result.status === 'success' && typeof result.file === 'string' && result.file, 'incomplete ' + schema + ' report');
    const content = await downloadOrderReport(result.file, request);
    return readTable(content);
  }
  throw new Error('Ozon ' + schema.toUpperCase() + ' order report is still being prepared after 42 checks.');
}

async function readReturns(offer, api) {
  const result = [], seen = new Set();
  let lastId = 0;
  // Filter by campaign order membership later, not return date. A December order
  // may be cancelled in January. Filtering by SKU keeps each history small.
  for (let page=0; page<100; page++) {
    const data = await api('/v1/returns/list', {filter:{offer_id:offer},last_id:lastId,limit:500});
    requireData(Array.isArray(data?.returns) && typeof data.has_next === 'boolean', 'incomplete returns page');
    for (const item of data.returns) {
      requireData(positive(item?.id) && !seen.has(String(item.id)) && item.product?.offer_id === offer, 'invalid or duplicate return record');
      seen.add(String(item.id)); result.push(item);
    }
    if (!data.has_next) return result;
    requireData(data.returns.length > 0, 'returns pagination stalled');
    lastId = data.returns.at(-1).id;
  }
  throw new Error('Incomplete Ozon returns pagination');
}

export function classifyOrders(tables, returns) {
  const lines = new Map(), orders = new Set();
  let units = 0, excluded = 0, afterHandover = 0;
  for (const rows of tables) for (const [order, posting, date, label, sku, offer, quantity] of rows) {
    requireData(order && posting && date && label && positive(sku) && positive(quantity), 'missing order line information');
    if (!OFFERS.has(sku)) continue;
    requireData(OFFERS.get(sku) === offer, 'SKU and article disagree');
    const status = label.toLowerCase();
    const cancelled = status === 'отменён' || status === 'отменен';
    requireData(cancelled || active.has(status), 'unrecognised order status');
    const key = posting + '/' + sku;
    requireData(!lines.has(key), 'duplicate posting and SKU');
    lines.set(key, {order, cancelled, count:Number(quantity), removed:0});
    orders.add(order);
    if (cancelled) excluded += Number(quantity); else units += Number(quantity);
  }
  const replaced = new Set(returns.filter(r => positive(r.source_id)).map(r => String(r.source_id)));
  for (const r of returns) {
    if (replaced.has(String(r.id))) continue;
    const product = r.product, sku = String(product?.sku);
    requireData(OFFERS.has(sku) && OFFERS.get(sku) === product.offer_id && r.order_number && r.posting_number, 'invalid return identity');
    if (!orders.has(r.order_number)) continue;
    if (r.type === 'ClientReturn') continue;
    requireData(refusals.has(r.type), 'return type cannot be classified');
    const line = lines.get(r.posting_number + '/' + sku);
    requireData(line?.order === r.order_number, 'refusal could not be matched to its posting');
    if (line.cancelled) continue;
    requireData(positive(product.quantity), 'invalid refused quantity');
    line.removed += Number(product.quantity);
    requireData(line.removed <= line.count, 'refused quantity exceeds the purchased line');
    afterHandover += Number(product.quantity);
  }
  requireData(Number.isSafeInteger(units) && Number.isSafeInteger(afterHandover), 'order count exceeds range');
  return {ordered:units+excluded, cancelledBefore:excluded, cancelledAfter:afterHandover, total:units-afterHandover};
}

export async function countActiveOrderedUnits({asOf=new Date(), env=process.env, request=globalThis.fetch, wait=sleep, onSummary}={}) {
  requireData(asOf instanceof Date && Number.isFinite(asOf.getTime()), 'invalid check date');
  if (asOf.getTime() < START) return 0;
  // Two sequential reports share the time budget. The workflow serializes runs and allows 18 minutes.
  const deadline = Date.now() + 15 * 60_000;
  const api=makeClient(env,request,wait,deadline), returns=[];
  const from = new Date(START).toISOString(), to = new Date(Math.min(asOf.getTime(),END-1)).toISOString();
  const tables = [];
  for (const schema of ['fbo','fbs']) {
    tables.push(await postingReport(schema,from,to,api,request,wait,deadline));
  }
  for (const offer of OFFERS.values()) returns.push(...await readReturns(offer,api));
  const summary=classifyOrders(tables,returns);
  onSummary?.(summary);
  return summary.total;
}


