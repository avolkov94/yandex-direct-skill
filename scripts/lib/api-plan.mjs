import { buildManifest, hashObject, resolveHref, validateProject } from './core.mjs';

const MICRO = 1_000_000;

function money(value) {
  return Math.round(value * MICRO);
}

function strategySide(strategy, side) {
  if (strategy.type === 'maximum_conversions') {
    if (strategy.targetCPA) {
      return {
        BiddingStrategyType: 'AVERAGE_CPA',
        AverageCpa: {
          AverageCpa: money(strategy.targetCPA),
          GoalId: strategy.goalId,
          WeeklySpendLimit: money(strategy.weeklyBudget),
        },
      };
    }
    return {
      BiddingStrategyType: 'WB_MAXIMUM_CONVERSION_RATE',
      WbMaximumConversionRate: { WeeklySpendLimit: money(strategy.weeklyBudget), GoalId: strategy.goalId },
    };
  }
  if (strategy.type === 'maximum_clicks') {
    return { BiddingStrategyType: 'WB_MAXIMUM_CLICKS', WbMaximumClicks: { WeeklySpendLimit: money(strategy.weeklyBudget) } };
  }
  if (strategy.type === 'manual') {
    return side === 'search'
      ? { BiddingStrategyType: 'HIGHEST_POSITION', HighestPosition: { WeeklySpendLimit: money(strategy.weeklyBudget) } }
      : { BiddingStrategyType: 'NETWORK_DEFAULT' };
  }
  if (strategy.type === 'max_profit') {
    return { BiddingStrategyType: 'MAX_PROFIT', MaxProfit: { WeeklySpendLimit: money(strategy.weeklyBudget) } };
  }
  throw new Error(`Неизвестная стратегия ${strategy.type}`);
}

function biddingStrategy(campaign) {
  const searchOff = { BiddingStrategyType: 'SERVING_OFF' };
  const networkOff = { BiddingStrategyType: 'SERVING_OFF' };
  const search = strategySide(campaign.strategy, 'search');
  search.PlacementTypes = {
    SearchResults: ['search', 'both'].includes(campaign.placements) ? 'YES' : 'NO',
    ProductGallery: 'NO',
    DynamicPlaces: ['search', 'both'].includes(campaign.placements) ? 'YES' : 'NO',
    Maps: 'NO',
    SearchOrganizationList: 'NO',
  };
  const network = strategySide(campaign.strategy, 'network');
  return {
    Search: campaign.placements === 'network' ? searchOff : search,
    Network: campaign.placements === 'search' ? networkOff : network,
  };
}

function operation(key, service, method, params, produces = []) {
  return { key, service, method, params, produces };
}

function autotargetingSettings(value) {
  const enabled = new Set(value.categories);
  const brands = new Set(value.brandOptions);
  return {
    Categories: {
      Exact: enabled.has('EXACT') ? 'YES' : 'NO',
      Narrow: enabled.has('NARROW') ? 'YES' : 'NO',
      Alternative: enabled.has('ALTERNATIVE') ? 'YES' : 'NO',
      Accessory: enabled.has('ACCESSORY') ? 'YES' : 'NO',
      Broader: enabled.has('BROADER') ? 'YES' : 'NO',
    },
    BrandOptions: {
      WithoutBrands: brands.has('WITHOUT_BRANDS') ? 'YES' : 'NO',
      WithAdvertiserBrand: brands.has('ADVERTISER') ? 'YES' : 'NO',
      WithCompetitorsBrand: brands.has('COMPETITORS') ? 'YES' : 'NO',
    },
  };
}

export function buildApiPlan(project) {
  const validation = validateProject(project);
  if (!validation.ok) throw new Error(`API-план запрещён: ${validation.errors.join('; ')}`);
  const operations = [];
  for (const campaign of project.campaigns) {
    const campaignRef = `$campaign:${campaign.key}`;
    operations.push(operation(`campaign:${campaign.key}`, 'campaigns', 'add', {
      Campaigns: [{
        Name: campaign.name,
        StartDate: project.release.startDate,
        TimeZone: project.release.timeZone,
        NegativeKeywords: campaign.negativeKeywords.length ? { Items: campaign.negativeKeywords } : undefined,
        UnifiedCampaign: {
          BiddingStrategy: biddingStrategy(campaign),
          Settings: [
            { Option: 'ADD_METRICA_TAG', Value: 'YES' },
            { Option: 'ALTERNATIVE_TEXTS_ENABLED', Value: 'NO' },
          ],
          CounterIds: { Items: project.measurement.counterIds },
          AttributionModel: project.measurement.attribution,
          TrackingParams: project.landing.trackingParams.replace(/^\?/, ''),
        },
      }],
    }, [campaignRef]));

    for (const group of campaign.groups) {
      const groupRef = `$group:${group.key}`;
      operations.push(operation(`group:${group.key}`, 'adgroups', 'add', {
        AdGroups: [{
          Name: group.name,
          CampaignId: campaignRef,
          RegionIds: campaign.regionIds,
          NegativeKeywords: group.negativeKeywords.length ? { Items: group.negativeKeywords } : undefined,
          UnifiedAdGroup: { OfferRetargeting: 'NO' },
        }],
      }, [groupRef]));
      for (const [keywordIndex, keyword] of group.keywords.entries()) {
        operations.push(operation(`keyword:${group.key}:${keywordIndex}`, 'keywords', 'add', {
          Keywords: [{ Keyword: keyword, AdGroupId: groupRef }],
        }, [`$keyword:${group.key}:${keywordIndex}`]));
      }
      if (group.autotargeting.enabled) {
        operations.push(operation(`autotargeting:${group.key}`, 'keywords', 'add', {
          Keywords: [{
            Keyword: '---autotargeting',
            AdGroupId: groupRef,
            AutotargetingSearchBidIsAuto: 'YES',
            AutotargetingSettings: autotargetingSettings(group.autotargeting),
          }],
        }, [`$autotargeting:${group.key}`]));
      }
      for (const [adIndex, ad] of group.ads.entries()) {
        let sitelinkRef;
        let calloutRefs = [];
        if (ad.sitelinks.length) {
          sitelinkRef = `$sitelinks:${group.key}:${adIndex}`;
          operations.push(operation(`sitelinks:${group.key}:${adIndex}`, 'sitelinks', 'add', {
            SitelinkSets: [{ Sitelinks: ad.sitelinks.map((item) => ({
              Title: item.title,
              Description: item.description,
              Href: resolveHref(project, item.href, project.landing.trackingParams),
            })) }],
          }, [sitelinkRef]));
        }
        for (const [calloutIndex, callout] of ad.callouts.entries()) {
          const ref = `$callout:${group.key}:${adIndex}:${calloutIndex}`;
          calloutRefs.push(ref);
          operations.push(operation(`callout:${group.key}:${adIndex}:${calloutIndex}`, 'adextensions', 'add', {
            AdExtensions: [{ Callout: { CalloutText: callout } }],
          }, [ref]));
        }
        const responsive = {
          Titles: ad.titles,
          Texts: ad.texts,
          Href: resolveHref(project, ad.href, project.landing.trackingParams),
          DisplayUrlPath: ad.displayUrlPath,
          AdImageHashes: ad.imageHashes?.length ? ad.imageHashes : undefined,
          VideoExtensionIds: ad.videoExtensionIds?.length ? ad.videoExtensionIds : undefined,
          BusinessId: ad.businessId,
          SitelinkSetId: sitelinkRef,
          AdExtensionIds: calloutRefs.length ? calloutRefs : undefined,
        };
        operations.push(operation(`ad:${group.key}:${adIndex}`, 'ads', 'add', {
          Ads: [{ AdGroupId: groupRef, ResponsiveAd: responsive }],
        }, [`$ad:${group.key}:${adIndex}`]));
      }
    }
  }
  const clean = JSON.parse(JSON.stringify(operations));
  const manifest = buildManifest(project, 'api', []);
  const plan = {
    schemaVersion: 2,
    sourceHash: manifest.sourceHash,
    projectKey: project.project.key,
    targetAccountLogin: project.release.targetAccountLogin,
    environment: 'sandbox',
    releaseState: 'built_unverified',
    operations: clean,
    manualChecksBeforeProductionRelease: [
      'Автоприменение рекомендаций выключено в интерфейсе Директа: API v501 не предоставляет этот параметр.',
      'Кампания остаётся без Ads.moderate и Campaigns.resume до отдельного approve-spend.',
    ],
  };
  return { ...plan, planHash: apiPlanHash(plan) };
}

export function apiPlanHash(plan) {
  const { planHash, ...content } = plan;
  return hashObject(content);
}

export const API_COLLECTIONS = { campaigns: 'Campaigns', adgroups: 'AdGroups', keywords: 'Keywords', ads: 'Ads', sitelinks: 'SitelinkSets', adextensions: 'AdExtensions' };

export function validateApiPlan(plan) {
  if (!plan || plan.schemaVersion !== 2 || plan.environment !== 'sandbox' || !plan.targetAccountLogin?.trim() || !/^[a-f0-9]{64}$/.test(plan.sourceHash ?? '') || !Array.isArray(plan.operations) || !plan.operations.length) throw new Error('API-план: некорректный контракт');
  if (plan.planHash !== apiPlanHash(plan)) throw new Error('API-план: hash содержимого не совпадает; пересоберите и согласуйте план');
  const keys = new Set();
  const refs = new Set();
  const inspectRefs = (value) => {
    if (typeof value === 'string' && value.startsWith('$') && !refs.has(value)) throw new Error(`API-план: неизвестная ссылка ${value}`);
    if (value && typeof value === 'object') Object.values(value).forEach(inspectRefs);
  };
  for (const op of plan.operations) {
    const collection = API_COLLECTIONS[op.service];
    if (!collection || op.method !== 'add') throw new Error(`API-план: запрещён метод ${op.service}.${op.method}`);
    if (!op.key || keys.has(op.key)) throw new Error('API-план: отсутствует или повторяется ключ операции');
    keys.add(op.key);
    if (!op.params || Object.keys(op.params).length !== 1 || !Array.isArray(op.params[collection]) || op.params[collection].length !== 1 || !Array.isArray(op.produces) || op.produces.length !== 1) throw new Error('API-план: одна операция должна создавать ровно один объект');
    const item = op.params[collection][0];
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('API-план: объект создания отсутствует');
    inspectRefs(op.params);
    for (const ref of op.produces) {
      if (typeof ref !== 'string' || !ref.startsWith('$') || refs.has(ref)) throw new Error('API-план: некорректная produces');
      refs.add(ref);
    }
  }
}
