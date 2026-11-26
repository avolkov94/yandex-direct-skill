import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { resolveHref, reviewHash } from './core.mjs';

function isPrivate(address) {
  if (address === '::1' || address === '0:0:0:0:0:0:0:1') return true;
  if (address.includes(':')) return /^f[cd]/i.test(address) || /^fe[89ab]/i.test(address);
  const parts = address.split('.').map(Number);
  return parts[0] === 10 || parts[0] === 127 || (parts[0] === 169 && parts[1] === 254)
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 192 && parts[1] === 168)
    || parts[0] === 0 || parts[0] >= 224;
}

async function assertSafe(url, allowedHosts, allowPrivate) {
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`Landing: запрещён протокол ${url.protocol}`);
  if (!allowedHosts.includes(url.hostname)) throw new Error(`Landing: хост ${url.hostname} не разрешён проектом`);
  if (url.username || url.password) throw new Error('Landing: URL с логином или паролем запрещён');
  const addresses = isIP(url.hostname) ? [{ address: url.hostname }] : await lookup(url.hostname, { all: true });
  if (!allowPrivate && addresses.some((item) => isPrivate(item.address))) throw new Error(`Landing: ${url.hostname} ведёт на приватный или служебный адрес`);
}

async function requestPath(project, path, options) {
  let url = new URL(resolveHref(project, path, project.landing.trackingParams));
  if (!url.searchParams.has('yclid')) url.searchParams.set('yclid', 'test-click-id');
  const expectedTracking = [...url.searchParams].filter(([key]) => key.startsWith('utm_') || key === 'yclid');
  const redirects = [];
  for (let index = 0; index < 6; index += 1) {
    await assertSafe(url, project.landing.allowedHosts, options.allowPrivate);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 20_000);
    let response;
    try {
      response = await fetch(url, { redirect: 'manual', signal: controller.signal, headers: { 'User-Agent': 'yandex-direct-skill/2 landing-audit' } });
    } finally {
      clearTimeout(timeout);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error(`Landing: HTTP ${response.status} без Location`);
      const next = new URL(location, url);
      redirects.push({ from: url.toString(), to: next.toString(), status: response.status });
      url = next;
      continue;
    }
    const contentLength = Number(response.headers.get('content-length') ?? 0);
    if (contentLength > 2_000_000) throw new Error(`Landing: ответ больше 2 МБ (${contentLength})`);
    const body = (await response.text()).slice(0, 2_000_000);
    return {
      path,
      status: response.status,
      finalUrl: url.toString(),
      redirects,
      contentType: response.headers.get('content-type') ?? '',
      hasTitle: /<title[^>]*>[^<]+<\/title>/i.test(body),
      hasForm: /<form[\s>]/i.test(body),
      hasPhone: /href=["']tel:/i.test(body),
      trackingPreserved: ['utm_source', 'utm_medium', 'yclid'].every((key) => expectedTracking.some(([name]) => name === key)) && expectedTracking.every(([key, value]) => url.searchParams.get(key) === value),
      ok: response.status >= 200 && response.status < 400,
    };
  }
  throw new Error('Landing: больше пяти редиректов');
}

export async function auditLanding(project, options = {}) {
  const pages = [];
  const errors = [];
  const paths = new Set([...project.landing.testPaths, ...project.campaigns.flatMap((campaign) => campaign.groups.flatMap((group) => group.ads.flatMap((ad) => [ad.href, ...ad.sitelinks.map((link) => link.href)])))]);
  for (const path of paths) {
    try {
      const page = await requestPath(project, path, options);
      pages.push(page);
      if (!page.ok) errors.push(`${path}: HTTP ${page.status}`);
      if (!page.trackingPreserved) errors.push(`${path}: UTM/yclid потеряны после редиректов`);
    } catch (error) {
      errors.push(`${path}: ${error.message}`);
    }
  }
  return {
    sourceHash: reviewHash(project),
    checkedAt: new Date().toISOString(),
    pages,
    errors,
    browserChecksRequired: [
      'Открыть рекламную ссылку на мобильной ширине.',
      'Перейти по указанному пользовательскому маршруту между страницами.',
      'Убедиться, что форма, телефон и мессенджеры доступны.',
      'Проверить сохранение UTM/yclid в тестовой заявке и достижение цели Метрики.',
    ],
    ok: errors.length === 0,
  };
}
