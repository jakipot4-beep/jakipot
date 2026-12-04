/**
 * ============================================================================
 * JAKIPOT CENTRAL CURRENCY SYSTEM  —  currency.js
 * ============================================================================
 * Standalone ES module. Import from any Jakipot page:
 *
 *   import {
 *     convertAmount,
 *     formatAmount,
 *     getCurrency,
 *     setCurrency,
 *     refreshRates,
 *     getSupportedCurrencies
 *   } from './currency.js';
 *
 * Admin continues to price in ZMW. Internally we convert ZMW → USD → user
 * currency. The ZMW amount is never altered — only the *display* value is
 * converted.
 *
 * No API keys are stored in this file. It calls keyless public endpoints
 * (open.er-api.com as primary, Frankfurter as automatic fallback).
 * ============================================================================
 */

/* --------------------------------------------------------------------------
 * CONFIGURATION  (central place — edit here, not in HTML pages)
 * ------------------------------------------------------------------------ */

const CONFIG = {
  /** Primary keyless API (daily rates, 160+ currencies, includes ZMW). */
  PRIMARY_API: 'https://open.er-api.com/v6/latest/USD',

  /** Secondary keyless API (ECB-sourced, daily, includes ZMW). */
  SECONDARY_API: 'https://api.frankfurter.dev/v2/rates?base=USD',

  /** How long a cached rate set is considered fresh (12 hours). */
  CACHE_TTL_MS: 12 * 60 * 60 * 1000,

  /** How long cached rates may be used after expiry before forcing a network
   *  call (stale-while-revalidate window). 3 days. */
  STALE_TTL_MS: 3 * 24 * 60 * 60 * 1000,

  /** localStorage keys. */
  LS_RATES: 'jakipot_fx_rates',
  LS_CURRENCY: 'jakipot_currency',
  LS_COUNTRY: 'jakipot_country',

  /**
   * Configurable fallback rates.
   * These are ONLY used when no network rate and no cached rate exist.
   * They are NOT hardcoded exchange rates for normal operation.
   * Adjust the numbers here if you want a different safety net.
   */
  FALLBACK_RATES_USD_BASE: {
    USD: 1,
    ZMW: 21.05,      // 1 USD ≈ 21.05 ZMW  (safety fallback only)
    NGN: 1450.0,     // 1 USD ≈ 1450 NGN
    GHS: 14.8,       // 1 USD ≈ 14.8 GHS
    ZAR: 18.2,
    KES: 129.0,
    EUR: 0.92,
    GBP: 0.79,
    INR: 83.2,
    CNY: 7.24
  }
};

/* --------------------------------------------------------------------------
 * CURRENCY METADATA  (symbols, decimals, locale hints)
 * ------------------------------------------------------------------------ */

const CURRENCY_META = {
  ZMW: { symbol: 'K',   decimals: 2, locale: 'en-ZM', name: 'Zambian Kwacha' },
  USD: { symbol: '$',   decimals: 2, locale: 'en-US', name: 'US Dollar' },
  NGN: { symbol: '₦',   decimals: 2, locale: 'en-NG', name: 'Nigerian Naira' },
  GHS: { symbol: '₵',   decimals: 2, locale: 'en-GH', name: 'Ghanaian Cedi' },
  ZAR: { symbol: 'R',   decimals: 2, locale: 'en-ZA', name: 'South African Rand' },
  KES: { symbol: 'KSh', decimals: 2, locale: 'en-KE', name: 'Kenyan Shilling' },
  EUR: { symbol: '€',   decimals: 2, locale: 'de-DE', name: 'Euro' },
  GBP: { symbol: '£',   decimals: 2, locale: 'en-GB', name: 'British Pound' },
  INR: { symbol: '₹',   decimals: 2, locale: 'en-IN', name: 'Indian Rupee' },
  CNY: { symbol: '¥',   decimals: 2, locale: 'zh-CN', name: 'Chinese Yuan' },
  JPY: { symbol: '¥',   decimals: 0, locale: 'ja-JP', name: 'Japanese Yen' },
  CAD: { symbol: 'C$',  decimals: 2, locale: 'en-CA', name: 'Canadian Dollar' },
  AUD: { symbol: 'A$',  decimals: 2, locale: 'en-AU', name: 'Australian Dollar' },
  CHF: { symbol: 'Fr',  decimals: 2, locale: 'de-CH', name: 'Swiss Franc' },
  AED: { symbol: 'د.إ', decimals: 2, locale: 'ar-AE', name: 'UAE Dirham' },
  SAR: { symbol: '﷼',   decimals: 2, locale: 'ar-SA', name: 'Saudi Riyal' }
};

/** Countries → default currency (used for auto-detection). */
const COUNTRY_TO_CURRENCY = {
  ZM: 'ZMW', US: 'USD', NG: 'NGN', GH: 'GHS', ZA: 'ZAR', KE: 'KES',
  GB: 'GBP', DE: 'EUR', FR: 'EUR', IT: 'EUR', ES: 'EUR', NL: 'EUR',
  IN: 'INR', CN: 'CNY', JP: 'JPY', CA: 'CAD', AU: 'AUD', CH: 'CHF',
  AE: 'AED', SA: 'SAR'
};

/* --------------------------------------------------------------------------
 * INTERNAL STATE
 * ------------------------------------------------------------------------ */

/** In-memory rate cache: { base:'USD', rates:{...}, fetchedAt:number } */
let _rateCache = null;

/** In-flight promise so we don't fire duplicate network calls. */
let _inflightFetch = null;

/* --------------------------------------------------------------------------
 * LOW-LEVEL STORAGE HELPERS
 * ------------------------------------------------------------------------ */

function _safeLocalStorageGet(key) {
  try { return localStorage.getItem(key); } catch (_) { return null; }
}

function _safeLocalStorageSet(key, value) {
  try { localStorage.setItem(key, value); } catch (_) { /* quota / private mode */ }
}

function _readStoredRates() {
  const raw = _safeLocalStorageGet(CONFIG.LS_RATES);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || !parsed.rates || !parsed.fetchedAt) return null;
    return parsed;
  } catch (_) { return null; }
}

function _writeStoredRates(cacheObj) {
  _safeLocalStorageSet(CONFIG.LS_RATES, JSON.stringify(cacheObj));
}

/* --------------------------------------------------------------------------
 * RATE FETCHING  (with caching + fallbacks)
 * ------------------------------------------------------------------------ */

/**
 * Normalise whatever the API returned into our internal shape:
 *   { base:'USD', rates:{ USD:1, ZMW:21, NGN:1450, ... }, fetchedAt:ms }
 */
function _normalisePrimaryResponse(json) {
  if (!json || json.result !== 'success' || !json.rates) {
    throw new Error('Primary API returned an unexpected payload.');
  }
  const rates = { USD: 1, ...json.rates };
  return {
    base: 'USD',
    rates,
    fetchedAt: Date.now(),
    source: 'open.er-api.com'
  };
}

function _normaliseSecondaryResponse(json) {
  // Frankfurter v2 returns { base:'USD', rates:{...} } or an array of pairs.
  let rates = null;
  if (Array.isArray(json)) {
    rates = {};
    for (const row of json) {
      if (row && row.quote && row.rate != null) {
        rates[row.quote] = row.rate;
      }
    }
  } else if (json && typeof json === 'object' && json.rates) {
    rates = { ...json.rates };
  }
  if (!rates || typeof rates !== 'object') {
    throw new Error('Secondary API returned an unexpected payload.');
  }
  rates.USD = 1;
  return {
    base: 'USD',
    rates,
    fetchedAt: Date.now(),
    source: 'frankfurter.dev'
  };
}

async function _fetchPrimary() {
  const res = await fetch(CONFIG.PRIMARY_API, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Primary API HTTP ${res.status}`);
  const json = await res.json();
  return _normalisePrimaryResponse(json);
}

async function _fetchSecondary() {
  const res = await fetch(CONFIG.SECONDARY_API, { cache: 'no-store' });
  if (!res.ok) throw new Error(`Secondary API HTTP ${res.status}`);
  const json = await res.json();
  return _normaliseSecondaryResponse(json);
}

/**
 * Try primary → secondary → cached → fallback.
 * Never throws to callers; always resolves with a usable rate map.
 */
async function _fetchRatesWithFallback() {
  try {
    const primary = await _fetchPrimary();
    _rateCache = primary;
    _writeStoredRates(primary);
    return primary;
  } catch (err) {
    console.warn('[currency.js] Primary rate API failed:', err.message);
  }

  try {
    const secondary = await _fetchSecondary();
    _rateCache = secondary;
    _writeStoredRates(secondary);
    return secondary;
  } catch (err) {
    console.warn('[currency.js] Secondary rate API failed:', err.message);
  }

  const stored = _readStoredRates();
  if (stored) {
    const age = Date.now() - stored.fetchedAt;
    if (age <= CONFIG.STALE_TTL_MS) {
      console.warn('[currency.js] Using cached rates (age %d ms).', age);
      _rateCache = stored;
      return stored;
    }
    console.warn('[currency.js] Cached rates are too old (%d ms).', age);
  }

  console.warn('[currency.js] Falling back to configured static rates.');
  const fallback = {
    base: 'USD',
    rates: { ...CONFIG.FALLBACK_RATES_USD_BASE },
    fetchedAt: Date.now(),
    source: 'fallback'
  };
  _rateCache = fallback;
  return fallback;
}

/* --------------------------------------------------------------------------
 * PUBLIC RATE ACCESS
 * ------------------------------------------------------------------------ */

/**
 * Return a usable rate map (USD-based). Uses the fresh in-memory cache if
 * available, otherwise reads localStorage, otherwise fetches.
 *
 * @param {boolean} [forceRefresh=false] – bypass caches and hit the network.
 * @returns {Promise<{base:string, rates:Object, fetchedAt:number, source:string}>}
 */
export async function refreshRates(forceRefresh = false) {
  if (!forceRefresh) {
    if (_rateCache) {
      const age = Date.now() - _rateCache.fetchedAt;
      if (age < CONFIG.CACHE_TTL_MS) return _rateCache;
    }
    const stored = _readStoredRates();
    if (stored) {
      const age = Date.now() - stored.fetchedAt;
      if (age < CONFIG.CACHE_TTL_MS) {
        _rateCache = stored;
        return stored;
      }
    }
  }

  if (_inflightFetch) return _inflightFetch;

  _inflightFetch = _fetchRatesWithFallback()
    .then((cache) => {
      _inflightFetch = null;
      return cache;
    })
    .catch((err) => {
      _inflightFetch = null;
      // _fetchRatesWithFallback never rejects, but guard anyway.
      console.error('[currency.js] Unexpected rate fetch failure:', err);
      return {
        base: 'USD',
        rates: { ...CONFIG.FALLBACK_RATES_USD_BASE },
        fetchedAt: Date.now(),
        source: 'fallback-emergency'
      };
    });

  return _inflightFetch;
}

/* --------------------------------------------------------------------------
 * CURRENCY SELECTION
 * ------------------------------------------------------------------------ */

/**
 * Get the user's currently selected currency code (e.g. 'USD', 'ZMW').
 * Falls back to auto-detection, then USD.
 */
export function getCurrency() {
  const saved = _safeLocalStorageGet(CONFIG.LS_CURRENCY);
  if (saved && /^[A-Z]{3}$/.test(saved)) return saved;

  const detected = detectUserCurrency();
  if (detected) {
    _safeLocalStorageSet(CONFIG.LS_CURRENCY, detected);
    return detected;
  }
  return 'USD';
}

/**
 * Set the user's display currency and persist it for all Jakipot pages.
 * @param {string} code – ISO 4217 code, e.g. 'NGN'.
 */
export function setCurrency(code) {
  if (!code || !/^[A-Z]{3}$/.test(String(code).toUpperCase())) {
    throw new Error(`Invalid currency code: ${code}`);
  }
  const upper = String(code).toUpperCase();
  _safeLocalStorageSet(CONFIG.LS_CURRENCY, upper);
  return upper;
}

/**
 * Try to infer the user's country/currency without any paid API.
 * Priority: saved country → browser language → timezone → default USD.
 */
export function detectUserCurrency() {
  const savedCountry = _safeLocalStorageGet(CONFIG.LS_COUNTRY);
  if (savedCountry && COUNTRY_TO_CURRENCY[savedCountry]) {
    return COUNTRY_TO_CURRENCY[savedCountry];
  }

  // 1) Language hint: e.g. "en-ZM" → ZM
  try {
    const lang = (navigator.language || navigator.userLanguage || '').toUpperCase();
    const parts = lang.split('-');
    if (parts.length >= 2) {
      const region = parts[parts.length - 1];
      if (COUNTRY_TO_CURRENCY[region]) {
        _safeLocalStorageSet(CONFIG.LS_COUNTRY, region);
        return COUNTRY_TO_CURRENCY[region];
      }
    }
  } catch (_) { /* ignore */ }

  // 2) Timezone hint (best-effort, no external dependency)
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    const tzToCurrency = {
      'Africa/Lusaka': 'ZMW',
      'America/New_York': 'USD',
      'America/Chicago': 'USD',
      'America/Denver': 'USD',
      'America/Los_Angeles': 'USD',
      'Africa/Lagos': 'NGN',
      'Africa/Accra': 'GHS',
      'Africa/Johannesburg': 'ZAR',
      'Africa/Nairobi': 'KES',
      'Europe/London': 'GBP',
      'Europe/Berlin': 'EUR',
      'Europe/Paris': 'EUR',
      'Asia/Kolkata': 'INR',
      'Asia/Shanghai': 'CNY',
      'Asia/Tokyo': 'JPY'
    };
    if (tzToCurrency[tz]) return tzToCurrency[tz];
  } catch (_) { /* ignore */ }

  return 'USD';
}

/**
 * List all currency codes that this module knows how to format.
 * @returns {string[]}
 */
export function getSupportedCurrencies() {
  return Object.keys(CURRENCY_META);
}

/* --------------------------------------------------------------------------
 * CONVERSION  (ZMW → USD → target)
 * ------------------------------------------------------------------------ */

/**
 * Convert an amount from one currency to another.
 *
 * IMPORTANT: The admin's ZMW price is never mutated. This function only
 * computes a *display* value.
 *
 * @param {number} amount – numeric amount (e.g. 100 for K100).
 * @param {string} fromCode – source currency, default 'ZMW'.
 * @param {string} toCode – target currency; defaults to getCurrency().
 * @param {Object} [rates] – optional pre-fetched rate map (USD-based).
 * @returns {Promise<number>} converted amount, rounded to a sensible precision.
 */
export async function convertAmount(
  amount,
  fromCode = 'ZMW',
  toCode = getCurrency(),
  rates = null
) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return 0;

  const from = String(fromCode || 'ZMW').toUpperCase();
  const to   = String(toCode   || 'USD').toUpperCase();

  const rateMap = rates || (await refreshRates());
  const usdRates = rateMap.rates;

  // Step 1: source → USD
  let usd;
  if (from === 'USD') {
    usd = value;
  } else {
    const fromRate = usdRates[from]; // units of `from` per 1 USD
    if (!fromRate || fromRate <= 0) {
      console.warn(`[currency.js] Missing rate for ${from}; returning 0.`);
      return 0;
    }
    usd = value / fromRate;
  }

  // Step 2: USD → target
  if (to === 'USD') return _roundForCurrency(usd, 'USD');

  const toRate = usdRates[to]; // units of `to` per 1 USD
  if (!toRate || toRate <= 0) {
    console.warn(`[currency.js] Missing rate for ${to}; returning 0.`);
    return 0;
  }

  return _roundForCurrency(usd * toRate, to);
}

/**
 * Convenience: convert a ZMW admin amount directly to the user's display
 * currency.
 *
 * @param {number} zmwAmount
 * @param {string} [toCode] – defaults to getCurrency()
 * @returns {Promise<number>}
 */
export async function convertFromZMW(zmwAmount, toCode = getCurrency()) {
  return convertAmount(zmwAmount, 'ZMW', toCode);
}

/* --------------------------------------------------------------------------
 * FORMATTING
 * ------------------------------------------------------------------------ */

function _roundForCurrency(value, code) {
  const meta = CURRENCY_META[code] || { decimals: 2 };
  const factor = Math.pow(10, meta.decimals);
  return Math.round(value * factor) / factor;
}

/**
 * Format a numeric amount as a currency string.
 *
 * @param {number} amount
 * @param {string} [code] – defaults to getCurrency()
 * @param {Object} [opts]
 * @param {boolean} [opts.withSymbol=true]
 * @param {boolean} [opts.withCode=false] – append " USD" etc.
 * @returns {string} e.g. "K100.00" or "$4.75"
 */
export function formatAmount(amount, code = getCurrency(), opts = {}) {
  const { withSymbol = true, withCode = false } = opts;
  const upper = String(code || 'USD').toUpperCase();
  const meta = CURRENCY_META[upper] || { symbol: upper, decimals: 2, locale: 'en-US' };

  const numeric = Number(amount);
  const safe = Number.isFinite(numeric) ? numeric : 0;

  // Use Intl.NumberFormat for grouping / decimal separators where supported.
  let formatted;
  try {
    formatted = new Intl.NumberFormat(meta.locale, {
      minimumFractionDigits: meta.decimals,
      maximumFractionDigits: meta.decimals,
      useGrouping: true
    }).format(safe);
  } catch (_) {
    formatted = safe.toFixed(meta.decimals);
  }

  if (withSymbol) {
    formatted = meta.symbol + formatted;
  }
  if (withCode) {
    formatted = `${formatted} ${upper}`;
  }
  return formatted;
}

/**
 * Format a ZMW admin price for display in the user's currency.
 * This is the helper most pages should use.
 *
 * @param {number} zmwAmount – the raw admin price (e.g. 100).
 * @param {string} [toCode] – defaults to getCurrency()
 * @param {Object} [opts] – passed to formatAmount.
 * @returns {Promise<string>}
 */
export async function formatZMWPrice(
  zmwAmount,
  toCode = getCurrency(),
  opts = {}
) {
  const converted = await convertFromZMW(zmwAmount, toCode);
  return formatAmount(converted, toCode, opts);
}

/* --------------------------------------------------------------------------
 * EXPORTED META (for UI that wants symbols / decimals)
 * ------------------------------------------------------------------------ */

/**
 * Get metadata for a currency (symbol, decimals, name, locale).
 * @param {string} code
 * @returns {{symbol:string, decimals:number, locale:string, name:string}}
 */
export function getCurrencyMeta(code) {
  const upper = String(code || 'USD').toUpperCase();
  return CURRENCY_META[upper] || {
    symbol: upper,
    decimals: 2,
    locale: 'en-US',
    name: upper
  };
}

/**
 * Get the full rate map (USD-based) currently in use.
 * Useful for building a currency selector UI.
 * @returns {Promise<Object>} e.g. { USD:1, ZMW:21.05, ... }
 */
export async function getRates() {
  const cache = await refreshRates();
  return { ...cache.rates };
}

/* --------------------------------------------------------------------------
 * AUTO-WARM  (optional convenience)
 * ------------------------------------------------------------------------ */

/**
 * Call once at app startup if you want rates pre-loaded (non-blocking).
 * Example: import { warmupCurrency } from './currency.js';
 *          warmupCurrency();
 */
export function warmupCurrency() {
  // Fire-and-forget; errors are already handled internally.
  refreshRates().catch(() => {});
}

/* --------------------------------------------------------------------------
 * DEFAULT EXPORT (tree-shaking friendly)
 * ------------------------------------------------------------------------ */

export default {
  convertAmount,
  convertFromZMW,
  formatAmount,
  formatZMWPrice,
  getCurrency,
  setCurrency,
  getCurrencyMeta,
  getSupportedCurrencies,
  getRates,
  refreshRates,
  detectUserCurrency,
  warmupCurrency
};