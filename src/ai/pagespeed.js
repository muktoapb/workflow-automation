// Google PageSpeed Insights v5: Lighthouse score and Core Web Vitals.
import { loadConfig } from '../config.js';

export async function pagespeed(url, strategy = 'mobile') {
  const u = new URL('https://www.googleapis.com/pagespeedonline/v5/runPagespeed');
  u.searchParams.set('url', url);
  u.searchParams.set('strategy', strategy);
  u.searchParams.append('category', 'performance');
  const key = loadConfig().psiKey;
  if (key) u.searchParams.set('key', key);
  const res = await fetch(u, { signal: AbortSignal.timeout(120_000) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Without a key every user in the world shares one small daily allowance, which is usually used up.
    if (res.status === 429 && !key) {
      throw new Error('PageSpeed 429: Google\'s shared allowance for requests without a key is used up for today. '
        + 'Speed tests need the user\'s own free PageSpeed API key: MuktoOS → Settings → "Claude & PageSpeed" → PageSpeed API key.');
    }
    throw new Error(`PageSpeed ${res.status}: ${data.error?.message || 'request failed'}`);
  }
  const lh = data.lighthouseResult || {};
  const a = lh.audits || {};
  const val = (id) => a[id]?.displayValue ?? null;
  const opportunities = Object.values(a)
    .filter((x) => x.details?.type === 'opportunity' && x.score !== null && x.score < 0.9)
    .sort((x, y) => (y.details.overallSavingsMs || 0) - (x.details.overallSavingsMs || 0))
    .slice(0, 8)
    .map((x) => ({ id: x.id, title: x.title, savingsMs: Math.round(x.details.overallSavingsMs || 0) }));
  return {
    url, strategy,
    score: lh.categories?.performance?.score != null ? Math.round(lh.categories.performance.score * 100) : null,
    lcp: val('largest-contentful-paint'), cls: val('cumulative-layout-shift'),
    tbt: val('total-blocking-time'), fcp: val('first-contentful-paint'), si: val('speed-index'),
    opportunities,
  };
}
