/* global chrome */
/**
 * Anonymous usage statistics (background only).
 *
 * Sends a handful of event names with enumerated values to ChongLuaDao's own
 * self-hosted Umami, first-party through chongluadao.vn. Never a URL, a page,
 * or anything about the person: the only identifier is a random UUID created
 * for statistics alone. Same events and fields as the v2 extension, tagged
 * ext: 'v1', so the two can be told apart in one dashboard.
 *
 * Events are queued in chrome.storage.local and sent together on the next
 * flush; a failed send stays queued for the next attempt. The user can turn it off in the popup.
 */
const ENDPOINT = 'https://chongluadao.vn/_a/api/send';
const WEBSITE_ID = '97eba880-de1c-40db-ba64-18413945d8e0';
const UNINSTALL_PAGE = 'https://chongluadao.vn/extension/uninstalled';
const HOSTNAME = 'extension.chongluadao.vn';
const EXT = 'v1';

const ID_KEY = 'cld_telemetry_id';
const QUEUE_KEY = 'cld_telemetry_queue';
const ACTIVE_DAY_KEY = 'cld_telemetry_active_day';
export const ENABLED_KEY = 'cld_telemetry_enabled';

const MAX_QUEUE = 500;
const MAX_AGE_S = 7 * 24 * 3600;
const BATCH_SIZE = 50;
const FLUSH_DELAY_MS = 5000;

export const TRACKABLE = [
  'active', 'install', 'update', 'popup_open',
  'warning_shown', 'warning_went_back', 'warning_proceeded',
];

const get = (key) => new Promise((resolve) => chrome.storage.local.get(key, (r) => resolve(r[key])));
const set = (items) => new Promise((resolve) => chrome.storage.local.set(items, resolve));

const nowS = () => Math.floor(Date.now() / 1000);
const version = () => chrome.runtime.getManifest().version;

const vietnamDay = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());

const uuid = () => crypto.randomUUID();

const enabled = async () => (await get(ENABLED_KEY)) !== false;

const telemetryId = async () => {
  const stored = await get(ID_KEY);
  if (typeof stored === 'string') return stored;
  const id = uuid();
  await set({ [ID_KEY]: id });
  return id;
};

// Queue read-modify-writes run one at a time: events arrive concurrently.
let chain = Promise.resolve();
const withQueue = (fn) => {
  const run = chain.then(async () => {
    const queue = (await get(QUEUE_KEY)) || [];
    const [next, result] = await fn(queue);
    await set({ [QUEUE_KEY]: next });
    return result;
  });
  chain = run.catch(() => undefined);
  return run;
};

const prune = (queue) => queue.filter((e) => nowS() - e.ts < MAX_AGE_S).slice(-MAX_QUEUE);

let flushTimer = null;
const scheduleFlush = () => {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush();
  }, FLUSH_DELAY_MS);
};

export const track = async (name, data = {}) => {
  try {
    if (!TRACKABLE.includes(name) || !(await enabled())) return;
    await withQueue(async (queue) => [prune([...queue, { k: uuid(), name, data: { ...data, ext: EXT, version: version() }, ts: nowS() }]), undefined]);
    scheduleFlush();
  } catch (e) {
    console.warn('telemetry track failed', e);
  }
};

// 'sent' | 'drop' (never acceptable: 400/413/422) | 'retry' (offline, 404, 429, 5xx)
const send = async (body) => {
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    if (res.ok) return 'sent';
    return [400, 413, 422].includes(res.status) ? 'drop' : 'retry';
  } catch (e) {
    return 'retry';
  }
};

let flushing = false;
/** Oldest first, one event per request; stops at the first failure, keeping the rest. */
export const flush = async () => {
  if (flushing) return;
  flushing = true;
  try {
    if (!(await enabled())) return;
    const id = await telemetryId();
    const language = chrome.i18n.getUILanguage();
    for (;;) {
      const batch = await withQueue(async (queue) => {
        const live = prune(queue);
        return [live, live.slice(0, BATCH_SIZE)];
      });
      if (!batch.length) return;

      const done = new Set();
      let stalled = false;
      for (const e of batch) {
        const outcome = await send({
          type: 'event',
          payload: {
            website: WEBSITE_ID, hostname: HOSTNAME, url: `/${e.name}`,
            name: e.name, data: e.data, language, id, timestamp: e.ts,
          },
        });
        if (outcome === 'retry') { stalled = true; break; }
        done.add(e.k);
      }
      if (done.size) await withQueue(async (queue) => [queue.filter((e) => !done.has(e.k)), undefined]);
      if (stalled) return;
    }
  } catch (e) {
    console.warn('telemetry flush failed', e);
  } finally {
    flushing = false;
  }
};

/** One 'active' per install per Vietnamese calendar day. */
export const ensureDailyActive = async () => {
  try {
    if (!(await enabled())) return;
    const today = vietnamDay();
    if ((await get(ACTIVE_DAY_KEY)) === today) return;
    await set({ [ACTIVE_DAY_KEY]: today });
    await track('active');
  } catch (e) {
    console.warn('telemetry daily ping failed', e);
  }
};

export const refreshUninstallUrl = async () => {
  const url = (await enabled())
    ? `${UNINSTALL_PAGE}?v=${encodeURIComponent(version())}&ext=${EXT}`
    : UNINSTALL_PAGE;
  try {
    chrome.runtime.setUninstallURL(url);
  } catch (e) {
    console.warn('setUninstallURL failed', e);
  }
};

export const trackInstalled = (details) => {
  if (details.reason === 'install') track('install');
  else if (details.reason === 'update' && details.previousVersion !== version()) {
    track('update', { previous: details.previousVersion || '' });
  }
};

export const setTelemetryEnabled = async (on) => {
  await set({ [ENABLED_KEY]: on });
  if (!on) await withQueue(async () => [[], undefined]);
  if (!on) await set({ [ACTIVE_DAY_KEY]: null });
  await refreshUninstallUrl();
  if (on) await ensureDailyActive();
};

/** Every service-worker start; tab activity calls ensureDailyActive again. */
export const setupTelemetry = () => {
  refreshUninstallUrl();
  ensureDailyActive().then(flush);
};
