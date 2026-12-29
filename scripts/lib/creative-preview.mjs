import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { readJson, reviewHash } from './core.mjs';

const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

export function creativePreview(project, assetFile) {
  const assets = assetFile ? readJson(assetFile) : {};
  const images = new Map();
  function picture(hash) {
    if (!Object.hasOwn(assets, hash)) return 'Изображение ' + escape(hash) + ' · файл отсутствует';
    if (!images.has(hash)) {
      const data = readFileSync(resolve(dirname(assetFile), assets[hash]));
      let mime;
      if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') mime = 'png';
      if (data.subarray(0, 3).toString('hex') === 'ffd8ff') mime = 'jpeg';
      if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') mime = 'webp';
      if (!mime) throw Error('Для ' + hash + ' нужен PNG, JPEG или WebP');
      images.set(hash, 'data:image/' + mime + ';base64,' + data.toString('base64'));
    }
    return '<img alt="Изображение ' + escape(hash) + '" src="' + images.get(hash) + '">';
  }
  const cards = [];
  for (const campaign of project.campaigns) for (const group of campaign.groups) group.ads.forEach((ad, index) => {
    const key = JSON.stringify([campaign.key, group.key, index + 1]);
    function item(field, html) {
      return '<div class="item"><button type="button" class="element" aria-expanded="false">' + html +
        '</button><label hidden>Замечание к ' + escape(field) + '<textarea data-key="' + escape(key) +
        '" data-field="' + escape(field) + '"></textarea></label></div>';
    }
    let body = item('href', escape(new URL(ad.href, project.landing.baseUrl).href));
    if (ad.displayUrlPath) body += item('displayUrlPath', escape(ad.displayUrlPath));
    for (const name of ['titles', 'texts', 'callouts']) body += ad[name].map((s, i) => item(name + '[' + i + ']', escape(s))).join('');
    for (const [i, link] of ad.sitelinks.entries()) for (const name of ['title','description','href']) {
      if (link[name]) body += item('sitelinks[' + i + '].' + name, escape(link[name]));
    }
    for (const hash of ad.imageHashes ?? []) body += item('image:' + hash, picture(hash));
    const options = values => values.map((value, i) => '<option value="' + i + '">' + escape(value) + '</option>').join('');
    const sample = '<aside><small>Реклама · ' + escape(new URL(ad.href, project.landing.baseUrl).hostname) +
      '</small><h3>' + escape(ad.titles[0]) + '</h3><p>' + escape(ad.texts[0]) + '</p><small>' +
      ad.callouts.map(escape).join(' · ') + '</small><div class="links">' + ad.sitelinks.map(link => escape(link.title)).join('　') +
      '</div></aside><label>Заголовок <select data-part="h3">' + options(ad.titles) + '</select></label> ' +
      '<label>Текст <select data-part="p">' + options(ad.texts) + '</select></label>';
    cards.push('<article><h2>' + escape(campaign.name) + ' / ' + escape(group.name) + ' · №' + (index + 1) + '</h2>' + sample + '<h3>Элементы для замечаний</h3>' + body + '</article>');
  });
  return `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Согласование объявлений</title><style>
*{box-sizing:border-box}body{font:16px/1.45 system-ui;color:#19232c;background:#f3f5f6;margin:0;padding:16px}main{max-width:920px;margin:auto}section{max-width:800px}section.mobile{max-width:375px}article{background:white;border:1px solid #cdd5dc;border-radius:12px;padding:18px;margin:14px 0}h2{font-size:16px}button,textarea{font:inherit}button{cursor:pointer;padding:6px 10px}.element{background:transparent;border:0;text-align:left;overflow-wrap:anywhere;max-width:100%}.element:hover,.element:focus-visible{background:#edf4fc}.item:has([data-field^="titles"]) .element{font-size:1.2em;color:#174e94;font-weight:600}textarea{display:block;width:100%;margin-bottom:8px}img{max-width:100%;max-height:240px}aside{border:1px solid #dfe4ea;border-radius:8px;padding:12px;margin:12px 0}aside h3,.links{color:#174e94}select{max-width:100%}nav{display:flex;flex-wrap:wrap;gap:8px}
</style><main><h1>Согласование объявлений</h1><p>Все варианты одного объявления собраны в карточке. Нажмите на элемент, чтобы оставить замечание. Сохраните замечания перед закрытием файла.</p>
<nav><button id="desktop" aria-pressed="true">Компьютер</button><button id="mobile" aria-pressed="false">Телефон</button><button id="download">Скачать замечания</button></nav>
<section>${cards.join('')}</section><output role="status"></output></main><script>
const section=document.querySelector('section');
for (const mode of ['desktop','mobile']) document.getElementById(mode).onclick=()=>{
 section.classList.toggle('mobile',mode==='mobile');
 for(const id of ['desktop','mobile'])document.getElementById(id).setAttribute('aria-pressed',String(id===mode));
};
section.onchange=e=>{const select=e.target.closest('select');if(select)select.closest('article').querySelector('aside '+select.dataset.part).textContent=select.selectedOptions[0].textContent;};
section.onclick=e=>{const b=e.target.closest('.element');if(!b)return;const label=b.nextElementSibling;
 label.hidden=!label.hidden;b.setAttribute('aria-expanded',String(!label.hidden));if(!label.hidden)label.querySelector('textarea').focus();};
document.getElementById('download').onclick=()=>{
 const notes=Array.from(document.querySelectorAll('textarea')).filter(t=>t.value.trim()).map(t=>({
 ad:JSON.parse(t.dataset.key),field:t.dataset.field,original:t.parentElement.previousElementSibling.innerText.trim(),comment:t.value.trim()}));
 const status=document.querySelector('output');if(!notes.length){status.textContent='Замечаний пока нет';return;}
 const url=URL.createObjectURL(new Blob([JSON.stringify({reviewHash:'${reviewHash(project)}',notes},null,2)],{type:'application/json'}));
 const a=document.createElement('a');a.href=url;a.download='creative-comments.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);
 status.textContent='Замечаний в файле: '+notes.length;
};</script></html>`;
}
