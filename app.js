// ===== PDF.JS WORKER CONFIG =====
if (window.pdfjsLib) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
}

// ===== STATE & SETTINGS =====
const SETTINGS_KEY = 'manhwa_translator_settings_v1';
let settings = loadJSON(SETTINGS_KEY, {
  apiKey: '',
  model: 'google/gemini-2.5-flash',
  delay: 0,
  glossary: '',
  preset: 'general'
});

let slices = []; // { id, label, dataUrl, translation, status: 'pending'|'loading'|'done'|'error', error? }
let isRunning = false;
let shouldStop = false;
let showImages = true;
let webtoonMode = true; // Default: Seamless Webtoon Mode (no gaps, floating translation)

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? { ...fallback, ...JSON.parse(raw) } : fallback;
  } catch {
    return fallback;
  }
}

function saveJSON(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
}

function esc(str) {
  return String(str || '').replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ===== DOM ELEMENTS =====
const fileInput = document.getElementById('file-input');
const fileSummary = document.getElementById('file-summary');
const fileSummaryText = document.getElementById('file-summary-text');
const btnClearFiles = document.getElementById('btn-clear-files');
const genrePreset = document.getElementById('genre-preset');
const customGlossary = document.getElementById('custom-glossary');
const btnStart = document.getElementById('btn-start');
const btnStop = document.getElementById('btn-stop');
const progressWrap = document.getElementById('progress-wrap');
const statusText = document.getElementById('status-text');
const progressPct = document.getElementById('progress-pct');
const progressBar = document.getElementById('progress-bar');
const toolbar = document.getElementById('toolbar');
const readerFeed = document.getElementById('reader-feed');

const settingsModal = document.getElementById('settings-modal');
const setApikey = document.getElementById('set-apikey');
const setModel = document.getElementById('set-model');
const setDelay = document.getElementById('set-delay');

// Restore saved UI preferences
genrePreset.value = settings.preset || 'general';
customGlossary.value = settings.glossary || '';
genrePreset.onchange = () => { settings.preset = genrePreset.value; saveJSON(SETTINGS_KEY, settings); };
customGlossary.oninput = () => { settings.glossary = customGlossary.value; saveJSON(SETTINGS_KEY, settings); };

// ===== INJECT FLOATING TRANSLATION DRAWER & MODE TOGGLE =====
function initWebtoonUI() {
  // Add mode toggle button to toolbar
  const toggleImgBtn = document.getElementById('btn-toggle-imgs');
  if (toggleImgBtn && !document.getElementById('btn-toggle-mode')) {
    const modeBtn = document.createElement('button');
    modeBtn.id = 'btn-toggle-mode';
    modeBtn.className = 'bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 px-3 py-1.5 rounded-xl text-xs font-bold text-emerald-300';
    modeBtn.textContent = '📱 وضع متصل (مفعّل)';
    modeBtn.onclick = () => {
      webtoonMode = !webtoonMode;
      modeBtn.textContent = webtoonMode ? '📱 وضع متصل (مفعّل)' : '🗂️ وضع البطاقات';
      renderFeed();
      syncFloatingBtn();
    };
    toggleImgBtn.parentElement.prepend(modeBtn);
  }

  // Floating Translation Button
  if (!document.getElementById('fab-translate')) {
    const fab = document.createElement('button');
    fab.id = 'fab-translate';
    fab.className = 'no-print hidden fixed bottom-5 left-5 z-40 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold px-4 py-3 rounded-2xl shadow-xl shadow-emerald-500/30 text-xs flex items-center gap-2 transition active:scale-95';
    fab.innerHTML = '<span>💬</span><span id="fab-label">الترجمة</span>';
    fab.onclick = openTranslationDrawer;
    document.body.appendChild(fab);
  }

  // Translation Bottom Drawer
  if (!document.getElementById('trans-drawer')) {
    const drawer = document.createElement('div');
    drawer.id = 'trans-drawer';
    drawer.className = 'no-print fixed inset-0 z-50 hidden';
    drawer.innerHTML = `
      <div id="trans-backdrop" class="absolute inset-0 bg-black/65 backdrop-blur-xs"></div>
      <div class="absolute bottom-0 inset-x-0 max-w-3xl mx-auto bg-slate-950 border-t border-slate-800 rounded-t-3xl max-h-[75vh] flex flex-col shadow-2xl">
        <div class="px-4 py-3 border-b border-slate-800 flex items-center justify-between shrink-0">
          <div class="flex items-center gap-2">
            <span class="text-emerald-400 font-extrabold text-sm">💬 ترجمة الفصل</span>
            <span id="drawer-count" class="text-[11px] text-slate-400"></span>
          </div>
          <button id="close-drawer" class="w-8 h-8 rounded-xl bg-slate-900 border border-slate-800 text-slate-300 text-lg flex items-center justify-center">&times;</button>
        </div>
        <div id="drawer-content" class="flex-1 overflow-y-auto p-4 space-y-3 text-sm leading-relaxed"></div>
      </div>
    `;
    document.body.appendChild(drawer);
    document.getElementById('trans-backdrop').onclick = closeTranslationDrawer;
    document.getElementById('close-drawer').onclick = closeTranslationDrawer;
  }
}

function syncFloatingBtn() {
  const fab = document.getElementById('fab-translate');
  if (!fab) return;
  if (webtoonMode && slices.length > 0) {
    fab.classList.remove('hidden');
    const doneCount = slices.filter(s => s.status === 'done').length;
    const lbl = document.getElementById('fab-label');
    if (lbl) lbl.textContent = doneCount ? `الترجمة (${doneCount}/${slices.length})` : 'الترجمة';
  } else {
    fab.classList.add('hidden');
  }
}

function openTranslationDrawer() {
  renderDrawerContent();
  document.getElementById('trans-drawer').classList.remove('hidden');
}

function closeTranslationDrawer() {
  document.getElementById('trans-drawer').classList.add('hidden');
}

function renderDrawerContent() {
  const box = document.getElementById('drawer-content');
  const countEl = document.getElementById('drawer-count');
  if (!box) return;

  const doneCount = slices.filter(s => s.status === 'done').length;
  if (countEl) countEl.textContent = `(${doneCount} / ${slices.length} مترجم)`;

  if (!slices.length) {
    box.innerHTML = '<div class="text-center text-slate-500 py-8 text-xs">لا توجد صفحات بعد.</div>';
    return;
  }

  box.innerHTML = slices.map(s => {
    let content = '<span class="text-slate-500 text-xs">بانتظار الترجمة...</span>';
    if (s.status === 'loading') content = '<span class="text-cyan-300 text-xs animate-pulse">🤖 جاري الترجمة...</span>';
    else if (s.status === 'error') content = `<span class="text-rose-400 text-xs">⚠️ ${esc(s.error)}</span>`;
    else if (s.translation) content = `<div class="whitespace-pre-wrap text-slate-100">${esc(s.translation)}</div>`;

    return `
      <div class="bg-slate-900 border border-slate-800 rounded-2xl p-3 space-y-1.5">
        <div class="flex items-center justify-between gap-2">
          <span class="text-[11px] font-extrabold text-emerald-400">#${s.id + 1} — ${esc(s.label)}</span>
          <button data-retry-id="${s.id}" class="drawer-retry bg-slate-800 hover:bg-slate-700 text-slate-300 px-2 py-0.5 rounded-lg text-[10px] font-bold">🔄 إعادة</button>
        </div>
        ${content}
      </div>
    `;
  }).join('');

  box.querySelectorAll('.drawer-retry').forEach(btn => {
    btn.onclick = async () => {
      const s = slices.find(x => x.id === Number(btn.dataset.retryId));
      if (s) {
        if (!settings.apiKey) return openSettings();
        await translateSingleSlice(s);
        renderDrawerContent();
      }
    };
  });
}

// ===== SETTINGS MODAL =====
function openSettings() {
  setApikey.value = settings.apiKey || '';
  setModel.value = settings.model || 'google/gemini-2.5-flash';
  setDelay.value = String(settings.delay ?? 0);
  settingsModal.classList.remove('hidden');
  settingsModal.classList.add('flex');
}

function closeSettings() {
  settingsModal.classList.add('hidden');
  settingsModal.classList.remove('flex');
}

document.getElementById('btn-settings').onclick = openSettings;
document.getElementById('close-settings').onclick = closeSettings;
document.getElementById('save-settings').onclick = () => {
  settings.apiKey = setApikey.value.trim();
  settings.model = setModel.value.trim() || 'google/gemini-2.5-flash';
  settings.delay = parseInt(setDelay.value, 10) || 0;
  saveJSON(SETTINGS_KEY, settings);
  closeSettings();
};

// ===== NATURAL SORT =====
function naturalSort(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

// ===== IMAGE PROCESSING (NO SLICING FOR REGULAR IMAGES) =====
const MAX_WIDTH = 1050;
const PDF_CHUNK_HEIGHT = 2200; // Internal canvas chunk for massive Safari PDFs (displayed seamlessly with 0 gap)

function processRegularImage(img, baseName) {
  const scale = Math.min(1, MAX_WIDTH / img.width);
  const targetW = Math.round(img.width * scale);
  const targetH = Math.round(img.height * scale);

  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  canvas.getContext('2d').drawImage(img, 0, 0, targetW, targetH);
  return [{ label: baseName, dataUrl: canvas.toDataURL('image/jpeg', 0.85) }];
}

function blobToImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = e => { URL.revokeObjectURL(url); reject(e); };
    img.src = url;
  });
}

// ===== PDF PROCESSING (SEAMLESS ZERO-OVERLAP RENDERING) =====
async function processPDFFile(file) {
  const buf = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  const out = [];

  for (let p = 1; p <= pdf.numPages; p++) {
    statusText.textContent = `📄 جاري تجهيز صفحة PDF رقم ${p} من ${pdf.numPages}...`;
    const page = await pdf.getPage(p);
    const baseVp = page.getViewport({ scale: 1 });
    const scale = Math.min(2.0, MAX_WIDTH / baseVp.width);
    const vp = page.getViewport({ scale });

    const totalW = Math.round(vp.width);
    const totalH = Math.round(vp.height);

    let y = 0;
    let part = 1;
    while (y < totalH) {
      const h = Math.min(PDF_CHUNK_HEIGHT, totalH - y);
      if (h < 80 && out.length > 0) break;

      const canvas = document.createElement('canvas');
      canvas.width = totalW;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, totalW, h);

      ctx.save();
      ctx.translate(0, -y);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      ctx.restore();

      const lbl = pdf.numPages === 1 ? `جزء ${part}` : `صفحة ${p} (${part})`;
      out.push({ label: lbl, dataUrl: canvas.toDataURL('image/jpeg', 0.85) });

      y += h; // Zero overlap so images connect seamlessly!
      part++;
    }
  }
  return out;
}

// ===== ZIP PROCESSING (NO SLICING) =====
async function processZIPFile(file) {
  const zip = await JSZip.loadAsync(file);
  const imgNames = Object.keys(zip.files)
    .filter(n => !zip.files[n].dir && /\.(png|jpe?g|webp)$/i.test(n) && !n.startsWith('__MACOSX'))
    .sort(naturalSort);

  const out = [];
  for (let i = 0; i < imgNames.length; i++) {
    statusText.textContent = `📦 جاري استخراج الصورة ${i + 1} من ${imgNames.length}...`;
    const blob = await zip.files[imgNames[i]].async('blob');
    const img = await blobToImage(blob);
    const cleanName = imgNames[i].split('/').pop();
    out.push(...processRegularImage(img, cleanName));
  }
  return out;
}

// ===== HANDLE FILE UPLOAD =====
fileInput.onchange = async e => {
  const files = Array.from(e.target.files || []);
  if (!files.length) return;

  slices = [];
  readerFeed.innerHTML = '';
  toolbar.classList.add('hidden');
  progressWrap.classList.remove('hidden');
  progressBar.style.width = '15%';
  progressPct.textContent = '...';
  statusText.textContent = '⏳ جاري تجهيز الفصل بالوضع المتصل...';
  btnStart.disabled = true;

  try {
    const sorted = files.sort((a, b) => naturalSort(a.name, b.name));
    const rawItems = [];

    for (let i = 0; i < sorted.length; i++) {
      const f = sorted[i];
      if (/\.pdf$/i.test(f.name) || f.type === 'application/pdf') {
        rawItems.push(...(await processPDFFile(f)));
      } else if (/\.zip$/i.test(f.name) || f.type.includes('zip')) {
        rawItems.push(...(await processZIPFile(f)));
      } else if (f.type.startsWith('image/')) {
        statusText.textContent = `🖼️ جاري تجهيز الصورة ${i + 1} من ${sorted.length}...`;
        const img = await blobToImage(f);
        rawItems.push(...processRegularImage(img, `صفحة ${i + 1}`));
      }
    }

    slices = rawItems.map((item, idx) => ({
      id: idx,
      label: item.label,
      dataUrl: item.dataUrl,
      translation: '',
      status: 'pending',
      error: ''
    }));

    progressWrap.classList.add('hidden');
    if (!slices.length) {
      alert('لم يتم العثور على صور صالحة في الملفات المختارة.');
      return;
    }

    fileSummary.classList.remove('hidden');
    fileSummaryText.textContent = `✅ جاهز بالوضع المتصل (${slices.length} صفحة/جزء بدون فواصل).`;
    btnStart.disabled = false;
    toolbar.classList.remove('hidden');
    renderFeed();
    syncFloatingBtn();
  } catch (err) {
    progressWrap.classList.add('hidden');
    alert(`تعذر قراءة الملف: ${err.message}`);
  }
};

btnClearFiles.onclick = () => {
  if (isRunning) return;
  slices = [];
  fileInput.value = '';
  fileSummary.classList.add('hidden');
  toolbar.classList.add('hidden');
  progressWrap.classList.add('hidden');
  readerFeed.innerHTML = '';
  btnStart.disabled = true;
  syncFloatingBtn();
};

// ===== RENDER READER FEED (WEBTOON MODE vs CARDS MODE) =====
function renderFeed() {
  readerFeed.innerHTML = '';

  if (webtoonMode) {
    readerFeed.className = 'rounded-2xl overflow-hidden bg-black';
    slices.forEach(s => {
      if (!showImages) return;
      const img = document.createElement('img');
      img.src = s.dataUrl;
      img.className = 'w-full h-auto block m-0 p-0 border-0';
      img.loading = 'lazy';
      readerFeed.appendChild(img);
    });
    if (!showImages) {
      readerFeed.className = 'space-y-3';
      readerFeed.innerHTML = '<div class="text-center text-slate-400 text-xs py-6">الصور مخفية — اضغط على زر 💬 الترجمة بالأسفل لقراءة الحوارات.</div>';
    }
    return;
  }

  // Cards Mode
  readerFeed.className = 'space-y-4';
  slices.forEach(s => {
    const card = document.createElement('article');
    card.id = `slice-card-${s.id}`;
    card.className = 'print-card bg-slate-900 border border-slate-800 rounded-2xl overflow-hidden';
    card.innerHTML = buildCardInnerHTML(s);
    readerFeed.appendChild(card);
    bindCardEvents(card, s);
  });
}

function updateCard(s) {
  syncFloatingBtn();
  const drawerOpen = !document.getElementById('trans-drawer')?.classList.contains('hidden');
  if (drawerOpen) renderDrawerContent();

  if (webtoonMode) return;
  const card = document.getElementById(`slice-card-${s.id}`);
  if (!card) return;
  card.innerHTML = buildCardInnerHTML(s);
  bindCardEvents(card, s);
}

function buildCardInnerHTML(s) {
  let badge = '<span class="text-[10px] bg-slate-800 text-slate-400 px-2 py-0.5 rounded-lg">بانتظار الترجمة</span>';
  if (s.status === 'loading') badge = '<span class="text-[10px] bg-cyan-500/20 text-cyan-300 px-2 py-0.5 rounded-lg animate-pulse">🤖 جاري الترجمة...</span>';
  if (s.status === 'done') badge = '<span class="text-[10px] bg-emerald-500/20 text-emerald-300 px-2 py-0.5 rounded-lg">✅ مترجم</span>';
  if (s.status === 'error') badge = '<span class="text-[10px] bg-rose-500/20 text-rose-300 px-2 py-0.5 rounded-lg">⚠️ خطأ</span>';

  let bodyHtml = '<div class="text-xs text-slate-500">لم تُترجم هذه الصفحة بعد.</div>';
  if (s.status === 'loading') {
    bodyHtml = '<div class="text-xs text-cyan-300">جاري قراءة الفقاعات وترجمتها للعربية...</div>';
  } else if (s.status === 'error') {
    bodyHtml = `<div class="text-xs text-rose-300">⚠️ ${esc(s.error)}</div>`;
  } else if (s.translation) {
    bodyHtml = `<div class="print-text text-sm leading-relaxed whitespace-pre-wrap text-slate-100">${esc(s.translation)}</div>`;
  }

  return `
    <div class="no-print px-3.5 py-2 bg-slate-950/70 border-b border-slate-800 flex items-center justify-between gap-2">
      <span class="text-xs font-extrabold text-slate-300">#${s.id + 1} — ${esc(s.label)}</span>
      <div class="flex items-center gap-2">
        ${badge}
        <button class="retry-btn bg-slate-800 hover:bg-slate-700 text-slate-200 px-2 py-1 rounded-lg text-[10px] font-bold">🔄 ترجمة هذه فقط</button>
      </div>
    </div>
    ${showImages ? `<div class="bg-black flex justify-center"><img src="${s.dataUrl}" class="max-w-full h-auto block" loading="lazy" /></div>` : ''}
    <div class="p-4 bg-slate-900/95 border-t border-slate-800">
      ${bodyHtml}
    </div>
  `;
}

function bindCardEvents(card, s) {
  const retryBtn = card.querySelector('.retry-btn');
  if (retryBtn) {
    retryBtn.onclick = async () => {
      if (!settings.apiKey) return openSettings();
      await translateSingleSlice(s);
    };
  }
}

// ===== TRANSLATION SYSTEM PROMPT =====
function buildSystemPrompt() {
  const presets = {
    general: 'استخدم عربية فصحى سلسة وطبيعية تناسب حوارات المانهوا والمانغا.',
    baseball: 'هذا العمل رياضي عن البيسبول (مثل Winning Shot). ترجم مصطلحات البيسبول بدقة طبيعية مفهومة (مثل: الرامي/Pitcher، الملتقط/Catcher، الضارب/Batter، سترايك، هوم ران، الكرة السريعة، الكرة المنحنية، الشوط/Inning).',
    murim: 'هذا العمل من تصنيف الموريم والفنون القتالية. استخدم مصطلحات الموريم الأصيلة (طائفة، طاقة داخلية/تشي، فنون السيف، الزعيم، الطائفة الشيطانية).',
    fantasy: 'هذا العمل فانتازيا/أبراج/نظام. حافظ على وضوح رسائل النظام (System Windows) بين أقواس [ ] وترجم المهارات والمستويات بدقة.',
    school: 'هذا العمل مدرسي/قتال شوارع/نفسي. اجعل الحوارات حادة وطبيعية ومناسبة لنبرة الشخصيات.'
  };

  const presetNote = presets[genrePreset.value] || presets.general;
  const glossaryNote = customGlossary.value.trim()
    ? `\nمعلومات ومصطلحات ثبتها المستخدم (التزم بها تماماً):\n${customGlossary.value.trim()}`
    : '';

  return `أنت مترجم محترف للمانهوا الكورية والمانها الصينية والمانغا اليابانية إلى اللغة العربية.
مهمتك: قراءة كل النصوص داخل الصورة المرفقة بالترتيب الصحيح (من الأعلى للأسفل) وترجمتها إلى العربية بدقة وسلاسة.

القواعد الصارمة:
1. ${presetNote}${glossaryNote}
2. رتب الحوارات حسب تسلسلها في المشهد من الأعلى للأسفل على شكل نقاط واضحة:
   - اكتب كل فقاعة حوار في سطر مستقل (مثلاً: • [حوار] أو • [تفكير] أو • [صندوق سرد] أو • [لافتة/مؤثر صوتي مهم]).
3. لا تضف أي مقدمات أو شروحات جانبية أو اعتذارات (ابدأ بالترجمة فوراً).
4. إذا كانت الصورة عبارة عن مشهد رسم فقط ولا تحتوي على أي نص، اكتب فقط: (مشهد صامت بدون حوار).`;
}

// ===== DUAL API CALL (OPENROUTER & DIRECT GEMINI) =====
async function callVisionAPI(dataUrl, prevContext = '') {
  const apiKey = (settings.apiKey || '').trim();
  if (!apiKey) {
    openSettings();
    throw new Error('يرجى إدخال مفتاح API من الإعدادات أولاً.');
  }

  const rawModel = (settings.model || 'google/gemini-2.5-flash').trim();
  const sysPrompt = buildSystemPrompt();
  const userText = prevContext
    ? `ترجم كل النصوص والفقاعات في هذه الصورة إلى العربية.\n(سياق آخر حوارين من الجزء السابق للحفاظ على الترابط فقط، لا تعِد ترجمتهما:\n${prevContext})`
    : 'ترجم كل النصوص والفقاعات في هذه الصورة إلى العربية بالترتيب من الأعلى للأسفل.';

  // 1) Direct Gemini API
  if (!apiKey.startsWith('sk-or-')) {
    let geminiModel = rawModel.replace(/^models\//i, '').replace(/^google\//i, '').replace(/\s+/g, '-').toLowerCase();
    if (geminiModel.includes('/')) geminiModel = 'gemini-2.5-flash';

    const match = dataUrl.match(/^data:(.*?);base64,(.*)$/);
    if (!match) throw new Error('صيغة الصورة غير صالحة');

    const payload = {
      systemInstruction: { parts: [{ text: sysPrompt }] },
      contents: [{
        role: 'user',
        parts: [
          { text: userText },
          { inlineData: { mimeType: match[1], data: match[2] } }
        ]
      }]
    };

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error?.message || 'خطأ من Gemini API');
    return data?.candidates?.[0]?.content?.parts?.map(p => p.text).join('').trim() || '(مشهد صامت بدون حوار)';
  }

  // 2) OpenRouter API
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model: rawModel,
      messages: [
        { role: 'system', content: sysPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: userText },
            { type: 'image_url', image_url: { url: dataUrl } }
          ]
        }
      ]
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error?.message || 'خطأ من OpenRouter');
  return data?.choices?.[0]?.message?.content?.trim() || '(مشهد صامت بدون حوار)';
}

async function translateSingleSlice(s, prevContext = '') {
  s.status = 'loading';
  s.error = '';
  updateCard(s);
  try {
    s.translation = await callVisionAPI(s.dataUrl, prevContext);
    s.status = 'done';
  } catch (err) {
    s.status = 'error';
    s.error = err.message;
  }
  updateCard(s);
}

// ===== BATCH TRANSLATION LOOP =====
btnStart.onclick = async () => {
  if (isRunning || !slices.length) return;
  if (!settings.apiKey) return openSettings();

  isRunning = true;
  shouldStop = false;
  btnStart.disabled = true;
  btnStop.classList.remove('hidden');
  progressWrap.classList.remove('hidden');

  let lastContext = '';
  const delayMs = (parseInt(settings.delay, 10) || 0) * 1000;

  for (let i = 0; i < slices.length; i++) {
    if (shouldStop) break;
    const s = slices[i];
    if (s.status === 'done') {
      lastContext = s.translation.slice(-220);
      continue;
    }

    const pct = Math.round(((i + 1) / slices.length) * 100);
    statusText.textContent = `🤖 جاري ترجمة الجزء ${i + 1} من ${slices.length}...`;
    progressPct.textContent = `${pct}%`;
    progressBar.style.width = `${pct}%`;

    await translateSingleSlice(s, lastContext);
    if (s.status === 'done' && !s.translation.includes('مشهد صامت')) {
      lastContext = s.translation.slice(-220);
    }

    if (delayMs > 0 && i < slices.length - 1 && !shouldStop) {
      statusText.textContent = `⏳ انتظار ${settings.delay} ثوانٍ لتجنب حد السرعة...`;
      await sleep(delayMs);
    }
  }

  isRunning = false;
  btnStart.disabled = false;
  btnStop.classList.add('hidden');
  statusText.textContent = shouldStop ? '⏹️ تم إيقاف الترجمة (تقدر تكمل من نفس النقطة بالضغط على ابدأ).' : '✅ اكتملت ترجمة الفصل بالكامل! اضغط زر 💬 الترجمة بالأسفل.';
};

btnStop.onclick = () => { shouldStop = true; };

// ===== TOOLBAR ACTIONS (TOGGLE IMAGES + EXPORT TXT / HTML / PDF) =====
document.getElementById('btn-toggle-imgs').onclick = () => {
  showImages = !showImages;
  renderFeed();
};

document.getElementById('btn-export-txt').onclick = () => {
  if (!slices.length) return;
  const txt = slices.map((s, i) => `=== #${i + 1} (${s.label}) ===\n${s.translation || '(غير مترجم)'}\n`).join('\n');
  const blob = new Blob([txt], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `translated-chapter-${new Date().toISOString().slice(0, 10)}.txt`;
  a.click();
};

document.getElementById('btn-export-html').onclick = () => {
  if (!slices.length) return;
  const body = slices.map((s, i) => `
    <div style="background:#0f172a;border:1px solid #1e293b;border-radius:16px;margin-bottom:20px;overflow:hidden;">
      <div style="padding:8px 14px;background:#020617;color:#94a3b8;font-size:12px;font-weight:bold;">#${i + 1} — ${esc(s.label)}</div>
      <img src="${s.dataUrl}" style="width:100%;display:block;" />
      <div style="padding:16px;white-space:pre-wrap;line-height:1.8;font-size:15px;color:#f1f5f9;">${esc(s.translation || '(غير مترجم)')}</div>
    </div>
  `).join('');

  const fullHtml = `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>فصل مترجم</title></head><body style="margin:0;padding:16px;background:#020617;font-family:system-ui,sans-serif;"><div style="max-width:760px;margin:0 auto;">${body}</div></body></html>`;
  const blob = new Blob([fullHtml], { type: 'text/html;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `chapter-offline-${new Date().toISOString().slice(0, 10)}.html`;
  a.click();
};

document.getElementById('btn-print-pdf').onclick = () => window.print();

// Init
initWebtoonUI();
