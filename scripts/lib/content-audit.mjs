const campaignFields = ['budget', 'strategy', 'goals', 'schedule', 'status', 'regions', 'placements', 'autoRecommendations'];
const adFields = ['href', 'titles', 'texts', 'sitelinks', 'callouts', 'imageHashes'];
const filled = value => typeof value === 'string' && value.trim().length > 0;
const strings = value => Array.isArray(value) && value.every(filled);

function readable(name, value) {
  if (value == null || value === 'unknown') return false;
  if (name === 'sitelinks') return Array.isArray(value) && value.every(link =>
    link && filled(link.title) && filled(link.href) && typeof link.description === 'string');
  if (['titles', 'texts', 'callouts', 'imageHashes'].includes(name)) {
    return strings(value) && (!['titles', 'texts'].includes(name) || value.length > 0);
  }
  if (name === 'regions') return Array.isArray(value) && value.length > 0 && value.every(id => Number.isSafeInteger(id) && id > 0);
  if (name === 'href') {
    try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
  }
  return typeof value !== 'string' || filled(value);
}

// The independent inventory also exposes objects missing from the export.
export function snapshotCoverage(snapshot, inventory) {
  if (!filled(snapshot.accountLogin) || !filled(snapshot.evidence) || !Number.isFinite(Date.parse(snapshot.capturedAt)) ||
      !snapshot.entities || Array.isArray(snapshot.entities) || typeof snapshot.entities !== 'object') throw Error('Нужны entities, accountLogin, capturedAt и evidence снимка');
  if (inventory.accountLogin !== snapshot.accountLogin || !filled(inventory.evidence) ||
      !Array.isArray(inventory.entities) || !inventory.entities.length ||
      inventory.entities.some(key => !/^(campaign|group|ad|keyword):[1-9]\d*$/.test(key)) ||
      new Set(inventory.entities).size !== inventory.entities.length) throw Error('Проверьте аккаунт и перечень объектов inventory');
  const gaps = [];
  const coverage = {};
  for (const key of new Set([...inventory.entities, ...Object.keys(snapshot.entities)])) {
    const entity = snapshot.entities[key];
    if (!entity) { gaps.push({ key, reason: 'нет объекта в снимке' }); continue; }
    if (key !== entity.type + ':' + entity.id || !entity.fields || Array.isArray(entity.fields) || typeof entity.fields !== 'object') throw Error('Неверный объект ' + key);
    if (!inventory.entities.includes(key)) gaps.push({ key, reason: 'вне заявленного перечня' });
    if (entity.type !== 'campaign' && !snapshot.entities['campaign:' + entity.campaignId]) gaps.push({ key, reason: 'нет родительской кампании' });
    const extra = inventory.fields?.[entity.type] ?? [];
    if (!strings(extra)) throw Error('inventory.fields: нужен массив имён');
    const required = new Set([...(entity.type === 'ad' ? adFields : entity.type === 'campaign' ? campaignFields : []), ...extra]);
    coverage[key] = Object.keys(entity.fields).filter(name => readable(name, entity.fields[name]));
    if (!coverage[key].length) gaps.push({ key, reason: 'нет прочитанных полей' });
    for (const field of required) if (!coverage[key].includes(field)) gaps.push({ key, field, reason: 'поле отсутствует или не раскрыто' });
  }
  return { ...snapshot, coverage: { inventoryEvidence: inventory.evidence, fieldsRead: coverage, gaps, completeWithinInventory: !gaps.length } };
}

function pageKey(href) {
  const url = new URL(href);
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) if (/^(utm_|yclid$)/i.test(key)) url.searchParams.delete(key);
  return url.href;
}

function elements(fields) {
  const result = [];
  for (const name of ['titles', 'texts', 'callouts']) if (strings(fields[name])) {
    fields[name].forEach((value, i) => result.push([name + '[' + i + ']', value, fields.href]));
  }
  if (Array.isArray(fields.sitelinks)) fields.sitelinks.forEach((link, i) => {
    for (const name of ['title', 'description']) if (filled(link?.[name])) result.push(['sitelinks[' + i + '].' + name, link[name], link.href]);
  });
  return result;
}

export function offerAudit(snapshot, facts) {
  if (!snapshot.coverage?.gaps || facts.accountLogin !== snapshot.accountLogin || !Array.isArray(facts.pages)) throw Error('Нужны результат snapshot-coverage и региональные факты того же аккаунта');
  const pages = new Map();
  for (const page of facts.pages) {
    const key = JSON.stringify([pageKey(page.url), page.regionId]);
    if (pages.has(key) || !Number.isSafeInteger(page.regionId) || !filled(page.evidence) || !Number.isFinite(Date.parse(page.checkedAt))) throw Error('Неоднозначный или неподтверждённый факт: ' + key);
    if (page.availablePricesRub !== undefined && (!Array.isArray(page.availablePricesRub) || !page.availablePricesRub.every(n => Number.isFinite(n) && n >= 0))) throw Error('Неверные цены');
    if (page.promoEnds !== undefined && !strings(page.promoEnds)) throw Error('Неверные сроки');
    pages.set(key, page);
  }
  const findings = [];
  for (const entity of Object.values(snapshot.entities)) {
    if (entity.type !== 'ad') continue;
    const fields = entity.fields;
    const regions = fields.regions ?? snapshot.entities['campaign:' + entity.campaignId]?.fields.regions;
    for (const regionId of readable('regions', regions) ? regions : [null]) {
      function check(field, claim, href, evaluate) {
        let page;
        try { page = pages.get(JSON.stringify([pageKey(new URL(href, fields.href).href), regionId])); } catch {}
        const [status, actual] = page ? evaluate(page) : ['unverified', 'нет регионального подтверждения'];
        findings.push({ campaignId: entity.campaignId, adId: entity.id, regionId, field, claim, href, status, actual, evidence: page?.evidence, checkedAt: page?.checkedAt });
      }
      function scan(field, value, href) {
        for (const match of value.matchAll(/(от\s+)?(\d+(?:[ \u00a0\u202f]\d{3})*(?:[.,]\d{1,2})?)\s*(?:₽|руб(?:лей|ля|ль|\.)?|р\.)(?![\p{L}])/giu)) {
          const price = Number(match[2].replace(/\s/g, '').replace(',', '.'));
          check(field, match[0], href, page => {
            const prices = page.availablePricesRub;
            if (!prices) return ['unverified', 'цены не проверены'];
            const ok = match[1] ? prices.length && Math.min(...prices) === price : prices.includes(price);
            return [ok ? 'match' : 'mismatch', prices];
          });
        }
        for (const match of value.matchAll(/до\s+(\d{1,2}\.\d{1,2}(?:\.\d{4})?)(?!\d)/giu)) {
          check(field, match[0], href, page => page.promoEnds ? [page.promoEnds.includes(match[1]) ? 'match' : 'mismatch', page.promoEnds] : ['unverified', 'срок не проверен']);
        }
      }
      for (const [field, value, href] of elements(fields)) scan(field, value, href);
      if (strings(fields.imageHashes)) for (const hash of fields.imageHashes) {
        const field = 'image:' + hash;
        check(field, hash, fields.href, page => {
          const review = Object.hasOwn(page.images ?? {}, hash) ? page.images[hash] : null;
          if (!review || !filled(review.observedProduct) || !filled(page.product) || typeof review.caption !== 'string') return ['unverified', 'требуется осмотр изображения и надписей'];
          scan(field, review.caption, fields.href);
          return [page.product === review.observedProduct ? 'match' : 'mismatch', { expected: page.product, observed: review.observedProduct }];
        });
      }
    }
  }
  return { accountLogin: snapshot.accountLogin, capturedAt: snapshot.capturedAt, snapshotGaps: snapshot.coverage.gaps, findings };
}
