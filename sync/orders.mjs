import { OZON_BET_SKUS } from './ozon.mjs';

const API = 'https://api-seller.ozon.ru';
const START = Date.parse('2026-10-25T00:00:00+07:00');
const END = Date.parse('2027-01-01T00:00:00+07:00');
const OFFERS = new Map(OZON_BET_SKUS.map((sku, index) => [sku, ['Sem1','Sem2','Sem3','Sem4','sem5','sem6'][index]]));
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
function makeClient(env, request) {
  requireData(env.OZON_CLIENT_ID?.trim() && env.OZON_API_KEY?.trim(), 'missing Seller API credentials');
  return async (path, body) => {
    let response;
    try {
      response = await request(API + path, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25_000),
        headers: { 'Client-Id': env.OZON_CLIENT_ID, 'Api-Key': env.OZON_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch { throw new Error('Could not reach the Ozon Seller API at ' + path); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error('Ozon ' + path + ' returned HTTP ' + response.status +
        (response.status === 403 && path === '/v1/returns/list' ? '. The key needs read access to returns.' : '.'));
    }
    try { return await response.json(); } catch { throw new Error('Unreadable Ozon JSON for ' + path); }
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


async function postingReport(schema, start, end, api, request) {
  const created = await api('/v1/report/postings/create', {language:'RU', filter:{
    processed_at_from:start, processed_at_to:end, delivery_schema:[schema], sku:OZON_BET_SKUS.map(Number),
  }});
  requireData(typeof created?.result?.code === 'string' && created.result.code.length, 'no report identifier for ' + schema);
  for (let i=0; i<35; i++) {
    if (i) await new Promise(resolve => setTimeout(resolve,3000));
    const {result} = await api('/v1/report/info', {code:created.result.code});
    requireData(result?.code === created.result.code, 'unexpected report identifier');
    if (['waiting','processing'].includes(result.status)) continue;
    requireData(result.status === 'success' && typeof result.file === 'string' && result.file, 'incomplete ' + schema + ' report');
    const content = await downloadOrderReport(result.file, request);
    return readTable(content);
  }
  throw new Error('Ozon order report is still being prepared; retry the check.');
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

export async function countActiveOrderedUnits({asOf=new Date(), env=process.env, request=globalThis.fetch, onSummary}={}) {
  requireData(asOf instanceof Date && Number.isFinite(asOf.getTime()), 'invalid check date');
  if (asOf.getTime() < START) return 0;
  const api=makeClient(env,request), returns=[];
  const from = new Date(START).toISOString(), to = new Date(Math.min(asOf.getTime(),END-1)).toISOString();
  const tables = await Promise.all(['fbo','fbs'].map(schema=>postingReport(schema,from,to,api,request)));
  for (const offer of OFFERS.values()) returns.push(...await readReturns(offer,api));
  const summary=classifyOrders(tables,returns);
  onSummary?.(summary);
  return summary.total;
}


