'use strict';

const { parseKandilliHtml, normalizeAfadEvents, decodeKandilliBodies } = require('./parse');

const KANDILLI_URL = 'http://www.koeri.boun.edu.tr/scripts/lst0.asp';
const AFAD_URL = 'https://deprem.afad.gov.tr/apiv2/event/filter';
const CACHE_DURATION = 2 * 60 * 1000;
const REQUEST_TIMEOUT = 12000;
const USER_AGENT = 'sismolog/1.0 (+https://github.com/cenktekin/sismolog)';

async function fetchWithTimeout(fetchImpl, url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
    try {
        return await fetchImpl(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function fetchKandilli(fetchImpl) {
    const response = await fetchWithTimeout(fetchImpl, KANDILLI_URL, {
        headers: { 'User-Agent': USER_AGENT }
    });
    if (!response.ok) {
        throw new Error(`Kandilli HTTP ${response.status}`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const depremler = parseKandilliHtml(decodeKandilliBodies(buffer));
    if (depremler.length === 0) {
        throw new Error('Kandilli yanıtı ayrıştırılamadı (0 kayıt)');
    }
    return depremler;
}

function buildAfadUrl(hours) {
    const pad = (value) => String(value).padStart(2, '0');
    const format = (date) => {
        const base = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
        return `${base}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
    };
    const end = new Date();
    const start = new Date(end.getTime() - hours * 60 * 60 * 1000);
    return `${AFAD_URL}?start=${format(start)}&end=${format(end)}&limit=500`;
}

async function fetchAfad(fetchImpl) {
    const response = await fetchWithTimeout(fetchImpl, buildAfadUrl(72), {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }
    });
    if (!response.ok) {
        throw new Error(`AFAD HTTP ${response.status}`);
    }
    const depremler = normalizeAfadEvents(await response.json());
    if (depremler.length === 0) {
        throw new Error('AFAD yanıtı boş');
    }
    return depremler;
}

const DEFAULT_SOURCES = [
    { name: 'kandilli', load: fetchKandilli },
    { name: 'afad', load: fetchAfad }
];

function dedupeKey(deprem) {
    const round3 = (value) => {
        const n = Number(value);
        return Number.isFinite(n) ? n.toFixed(3) : String(value);
    };
    return `${deprem.tarih}|${deprem.saat}|${round3(deprem.enlem)}|${round3(deprem.boylam)}`;
}

// Kaynakları birleştirir; ilk listedeki (kandilli) kayıt kazanır.
// Dedupe anahtarı: tarih + saat + enlem(3 hane) + boylam(3 hane).
function mergeSources(lists) {
    const seen = new Set();
    const merged = [];
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const deprem of list) {
            if (!deprem || typeof deprem !== 'object') continue;
            const key = dedupeKey(deprem);
            if (seen.has(key)) continue;
            seen.add(key);
            merged.push(deprem);
        }
    }
    return merged;
}

function createDepremService({ fetchImpl = globalThis.fetch, sources = DEFAULT_SOURCES, now = Date.now } = {}) {
    let cached = null;
    let lastFetchTime = 0;
    let lastSource = null;

    async function refresh() {
        const settled = await Promise.allSettled(
            sources.map(async (source) => ({ source, depremler: await source.load(fetchImpl) }))
        );
        const errors = [];
        const successes = [];
        for (let i = 0; i < settled.length; i += 1) {
            const outcome = settled[i];
            if (outcome.status === 'fulfilled') {
                successes.push(outcome.value);
            } else {
                const message = outcome.reason && outcome.reason.message ? outcome.reason.message : String(outcome.reason);
                errors.push({ source: sources[i].name, message });
                console.error(`[sismolog] ${sources[i].name} kaynağı başarısız: ${message}`);
            }
        }

        if (successes.length === 0) {
            return { depremler: null, source: null, fetchedAt: lastFetchTime, errors };
        }

        const names = successes.map((item) => item.source.name);
        const depremler = successes.length === 1
            ? successes[0].depremler
            : mergeSources(successes.map((item) => item.depremler));
        const source = successes.length === 1 ? names[0] : 'merged';

        cached = depremler;
        lastFetchTime = now();
        lastSource = source;
        return { depremler, source, fetchedAt: lastFetchTime, errors };
    }

    async function getirDepremler() {
        const fresh = cached && (now() - lastFetchTime) < CACHE_DURATION;
        if (fresh) {
            return { depremler: cached, source: 'cache', origin: lastSource, fetchedAt: lastFetchTime, errors: [] };
        }

        const result = await refresh();
        if (result.depremler) return result;

        if (cached) {
            return {
                depremler: cached,
                source: 'stale',
                origin: lastSource,
                fetchedAt: lastFetchTime,
                errors: result.errors
            };
        }

        return { depremler: null, source: null, fetchedAt: 0, errors: result.errors };
    }

    return { getirDepremler, cacheDuration: CACHE_DURATION };
}

module.exports = {
    KANDILLI_URL,
    AFAD_URL,
    CACHE_DURATION,
    buildAfadUrl,
    fetchKandilli,
    fetchAfad,
    dedupeKey,
    mergeSources,
    createDepremService
};
