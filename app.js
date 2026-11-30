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
  preset: 'general',
  fontSize: 13
});

let slices = []; // { id, label, dataUrl, bubbles: [{box, ar, style}], fallbackText, status, error }
let isRunning = false;
let shouldStop = false;
let showOverlays = true;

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

genrePreset.value = settings.preset || 'general';
customGlossary.value = settings.glossary || '';
genrePreset.onchange = () => { settings.preset = genrePreset.value; saveJSON(SETTINGS_KEY, settings); };
customGlossary.oninput = () => { settings.glossary = customGlossary.value; saveJSON(SETTINGS_KEY, settings); };

// ===== INJECT OVERLAY CONTROLS (FONT SIZE & TOGGLE) =====
function initOverlayControls() {
  const toggleBtn = document.getElementById('btn-toggle-imgs');
  if (toggleBtn) {
    toggleBtn.textContent = '👁️ إخفاء/إظهار الترجمة';
    toggleBtn.onclick = () => {
      showOverlays = !showOverlays;
      toggleBtn.textContent = showOverlays ? '👁️ إخفاء الترجمة' : '👁️ إظهار الترجمة';
      document.querySelectorAll('.ar-overlay-layer').forEach(el => {
        el.style.display = showOverlays ? 'block' : 'none';
      });
    };

    if (!document.getElementById('btn-font-minus')) {
      const wrap = document.createElement('div');
      wrap.className = 'flex items-center gap-1';
      wrap.innerHTML = `
        <button id="btn-font-minus" class="bg-slate-800 hover:bg-slate-700 border border-slate-700 px-2.5 py-1.5 rounded-xl text-xs font-bold text-slate-200">A-</button>
        <button id="btn-font-plus" class="bg-slate-800 hover:bg-slate-700 border border-slate-700 px-2.5 py-1.5 rounded-xl text-xs font-bold text-slate-200">A+</button>
      `;
      toggleBtn.parentElement.appendChild(wrap);

      document.getElementById('btn-font-minus').onclick = () => {
        settings.fontSize = Math.max(9, (settings.fontSize || 13) - 1);
        saveJSON(SETTINGS_KEY, settings);
        applyFontSize();
      };
      document.getElementById('btn-font-plus').onclick = () => {
        settings.fontSize = Math.min(22, (settings.fontSize || 13) + 1);
        saveJSON(SETTINGS_KEY, settings);
        applyFontSize();
      };
    }
  }
}

function applyFontSize() {
  const sz = `${settings.fontSize || 13}px`;
  document.querySelectorAll('.ar-bubble-box').forEach(el => {
    el.style.fontSize = sz;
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

// ===== IMAGE & PDF PROCESSING (SEAMLESS) =====
const MAX_WIDTH = 1050;
const PDF_CHUNK_HEIGHT = 2000;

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

      y += h;
      part++;
    }
  }
  return out;
}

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
  statusText.textContent = '⏳ جاري تجهيز صفحات الفصل...';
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
      bubbles: [],
      fallbackText: '',
      status: 'pending',
      error: ''
    }));

    progressWrap.classList.add('hidden');
    if (!slices.length) {
      alert('لم يتم العثور على صور صالحة في الملفات المختارة.');
      return;
    }

    fileSummary.classList.remove('hidden');
    fileSummaryText.textContent = `✅ جاهز للترجمة المباشرة فوق الفقاعات (${slices.length} صفحة/جزء).`;
    btnStart.disabled = false;
    toolbar.classList.remove('hidden');
    renderFeed();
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
};

// ===== RENDER SEAMLESS FEED WITH DIRECT BUBBLE OVERLAYS =====
function renderFeed() {
  readerFeed.innerHTML = '';
  readerFeed.className = 'rounded-2xl overflow-hidden bg-black shadow-2xl';
  slices.forEach(s => {
    const wrap = document.createElement('div');
    wrap.id = `slice-wrap-${s.id}`;
    wrap.className = 'relative w-full m-0 p-0 bg-black';
    wrap.innerHTML = buildSliceHTML(s);
    readerFeed.appendChild(wrap);
    bindSliceEvents(wrap, s);
  });
}

function updateSliceDOM(s) {
  const wrap = document.getElementById(`slice-wrap-${s.id}`);
  if (!wrap) return;
  wrap.innerHTML = buildSliceHTML(s);
  bindSliceEvents(wrap, s);
}

function buildBubblesHTML(bubbles) {
  if (!Array.isArray(bubbles) || !bubbles.length) return '';
  const fontSize = settings.fontSize || 13;

  return bubbles.map(b => {
    const box = b.box_2d || b.box;
    if (!Array.isArray(box) || box.length !== 4 || !b.ar) return '';
    const [ymin, xmin, ymax, xmax] = box.map(Number);
    const top = Math.max(0, Math.min(98, ymin / 10));
    const left = Math.max(0, Math.min(95, xmin / 10));
    const width = Math.max(12, Math.min(100 - left, (xmax - xmin) / 10));
    const height = Math.max(3, Math.min(100 - top, (ymax - ymin) / 10));

    let styleClass = 'bg-white text-slate-950 border border-slate-300/90 rounded-2xl shadow-md';
    if (b.style === 'dark') {
      styleClass = 'bg-slate-950/95 text-white border border-slate-700 rounded-2xl shadow-lg';
    } else if (b.style === 'narration') {
      styleClass = 'bg-amber-50/95 text-slate-950 border-2 border-slate-800 rounded-md shadow-md';
    }

    return `
      <div class="ar-bubble-box absolute flex items-center justify-center text-center font-extrabold leading-snug px-2 py-1 select-text ${styleClass}"
           style="top:${top}%; left:${left}%; width:${width}%; min-height:${height}%; font-size:${fontSize}px; direction:rtl; z-index:10; word-break:break-word;">
        <span>${esc(b.ar)}</span>
      </div>
    `;
  }).join('');
}

function buildSliceHTML(s) {
  const loadingBadge = s.status === 'loading'
    ? `<div class="no-print absolute top-2 right-2 z-20 bg-cyan-500/90 text-slate-950 text-[11px] font-extrabold px-2.5 py-1 rounded-xl shadow animate-pulse">🤖 جاري ترجمة هذا الجزء...</div>`
    : '';

  const errorBadge = s.status === 'error'
    ? `<div class="no-print absolute top-2 right-2 z-20 bg-rose-600/95 text-white text-[11px] font-bold px-3 py-1.5 rounded-xl shadow flex items-center gap-2">
         <span>⚠️ ${esc(s.error)}</span>
         <button class="retry-slice-btn bg-white text-rose-700 px-2 py-0.5 rounded-lg text-[10px] font-extrabold">إعادة</button>
       </div>`
    : '';

  const fallbackBar = s.fallbackText
    ? `<div class="ar-overlay-layer bg-slate-900/95 border-y border-slate-800 p-3 text-sm text-slate-100 whitespace-pre-wrap leading-relaxed" style="display:${showOverlays ? 'block' : 'none'};">${esc(s.fallbackText)}</div>`
    : '';

  return `
    ${loadingBadge}
    ${errorBadge}
    <img src="${s.dataUrl}" class="w-full h-auto block m-0 p-0 border-0" loading="lazy" />
    <div class="ar-overlay-layer absolute inset-0 pointer-events-none" style="display:${showOverlays ? 'block' : 'none'};">
      ${buildBubblesHTML(s.bubbles)}
    </div>
    ${fallbackBar}
  `;
}

function bindSliceEvents(wrap, s) {
  const retryBtn = wrap.querySelector('.retry-slice-btn');
  if (retryBtn) {
    retryBtn.onclick = async () => {
      if (!settings.apiKey) return openSettings();
      await translateSingleSlice(s);
    };
  }
}

// ===== OVERLAY BOUNDING-BOX SYSTEM PROMPT =====
function buildSystemPrompt() {
  const presets = {
    general: 'استخدم عربية فصحى سلسة وطبيعية تناسب حوارات المانهوا.',
    baseball: 'هذا العمل رياضي عن البيسبول (مثل Winning Shot). ترجم مصطلحات البيسبول بدقة طبيعية (الرامي، الملتقط، الضارب، سترايك، هوم ران، الكرة السريعة، الشوط).',
    murim: 'هذا العمل موريم وفنون قتالية. استخدم مصطلحات الموريم الأصيلة (طائفة، تشي، طاقة داخلية، فنون السيف، الطائفة الشيطانية).',
    fantasy: 'هذا العمل فانتازيا وأبراج ونظام. حافظ على وضوح رسائل النظام وترجم المهارات بدقة.',
    school: 'هذا العمل مدرسي/نفسي/قتال شوارع. اجعل الحوارات حادة وطبيعية.'
  };

  const presetNote = presets[genrePreset.value] || presets.general;
  const glossaryNote = customGlossary.value.trim()
    ? `\nمصطلحات وأسماء شخصيات ثابتة: ${customGlossary.value.trim()}`
    : '';

  return `You are a professional Manhwa/Manga visual translator and bubble detector.
Task: Detect EVERY speech bubble, thought bubble, and narration box in the image, return its exact 2D bounding box in 0-1000 normalized coordinates [ymin, xmin, ymax, xmax], and translate its text into natural Arabic.

Rules:
1. ${presetNote}${glossaryNote}
2. Output ONLY a valid JSON array (no markdown, no explanation):
[
  {"box_2d": [ymin, xmin, ymax, xmax], "ar": "الترجمة العربية هنا", "style": "white"}
]
3. "style" must be:
   - "white" for standard white/light speech or thought bubbles.
   - "dark" for black/dark speech bubbles.
   - "narration" for rectangular narration/caption boxes.
4. Keep the Arabic translation concise so it fits nicely inside the bubble box.
5. If there is no text in the image, return an empty array: []`;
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
    ? `Detect all speech bubbles & narration boxes and translate them to Arabic as JSON.\n(Previous context for continuity only: ${prevContext})`
    : 'Detect all speech bubbles & narration boxes and translate them to Arabic as JSON.';

  // 1) Direct Gemini API
  if (!apiKey.startsWith('sk-or-')) {
    let geminiModel = rawModel.replace(/^models\//i, '').replace(/^google\//i, '').replace(/\s+/g, '-').toLowerCase();
    if (geminiModel.includes('/')) geminiModel = 'gemini-2.5-flash';

    const match = dataUrl.match(/^data:(.*?);base64,(.*)$/);
    if (!match) throw new Error('صيغة الصورة غير صالحة');

    const payload = {
      systemInstruction: { parts: [{ text: sysPrompt }] },
      generationConfig: { responseMimeType: 'application/json' },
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
    return data?.candidates?.[0]?.content?.parts?.map(p => p.text).join('').trim() || '[]';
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
  return data?.choices?.[0]?.message?.content?.trim() || '[]';
}

function parseBubblesResponse(raw) {
  const cleaned = raw.replace(/```json/gi, '').replace(/```/g, '').trim();
  const match = cleaned.match(/\[[\s\S]*\]/);
  if (match) {
    try {
      const arr = JSON.parse(match[0]);
      if (Array.isArray(arr)) return { bubbles: arr, fallbackText: '' };
    } catch {}
  }
  // Fallback if model returned plain text
  return { bubbles: [], fallbackText: cleaned === '[]' ? '' : cleaned };
}

async function translateSingleSlice(s, prevContext = '') {
  s.status = 'loading';
  s.error = '';
  updateSliceDOM(s);
  try {
    const raw = await callVisionAPI(s.dataUrl, prevContext);
    const parsed = parseBubblesResponse(raw);
    s.bubbles = parsed.bubbles;
    s.fallbackText = parsed.fallbackText;
    s.status = 'done';
  } catch (err) {
    s.status = 'error';
    s.error = err.message;
  }
  updateSliceDOM(s);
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
      const txt = s.bubbles.map(b => b.ar).join(' | ') || s.fallbackText;
      if (txt) lastContext = txt.slice(-180);
      continue;
    }

    const pct = Math.round(((i + 1) / slices.length) * 100);
    statusText.textContent = `🤖 جاري ترجمة الجزء ${i + 1} من ${slices.length} ووضعها فوق الفقاعات...`;
    progressPct.textContent = `${pct}%`;
    progressBar.style.width = `${pct}%`;

    await translateSingleSlice(s, lastContext);
    const txt = s.bubbles.map(b => b.ar).join(' | ') || s.fallbackText;
    if (txt) lastContext = txt.slice(-180);

    if (delayMs > 0 && i < slices.length - 1 && !shouldStop) {
      statusText.textContent = `⏳ انتظار ${settings.delay} ثوانٍ لتجنب حد السرعة...`;
      await sleep(delayMs);
    }
  }

  isRunning = false;
  btnStart.disabled = false;
  btnStop.classList.add('hidden');
  statusText.textContent = shouldStop ? '⏹️ تم الإيقاف (تقدر تكمل بالضغط على ابدأ).' : '✅ اكتملت الترجمة المباشرة فوق الفقاعات!';
};

btnStop.onclick = () => { shouldStop = true; };

// ===== EXPORT TXT / OFFLINE HTML / PDF =====
document.getElementById('btn-export-txt').onclick = () => {
  if (!slices.length) return;
  const txt = slices.map((s, i) => {
    const lines = s.bubbles.length ? s.bubbles.map(b => `• ${b.ar}`).join('\n') : (s.fallbackText || '(مشهد صامت)');
    return `=== #${i + 1} (${s.label}) ===\n${lines}\n`;
  }).join('\n');
  const blob = new Blob([txt], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `translated-chapter-${new Date().toISOString().slice(0, 10)}.txt`;
  a.click();
};

document.getElementById('btn-export-html').onclick = () => {
  if (!slices.length) return;
  const fontSize = settings.fontSize || 13;
  const body = slices.map(s => {
    const bubblesHtml = (s.bubbles || []).map(b => {
      const box = b.box_2d || b.box;
      if (!Array.isArray(box) || box.length !== 4 || !b.ar) return '';
      const [ymin, xmin, ymax, xmax] = box.map(Number);
      const top = Math.max(0, Math.min(98, ymin / 10));
      const left = Math.max(0, Math.min(95, xmin / 10));
      const width = Math.max(12, Math.min(100 - left, (xmax - xmin) / 10));
      const height = Math.max(3, Math.min(100 - top, (ymax - ymin) / 10));
      const bg = b.style === 'dark' ? '#020617' : (b.style === 'narration' ? '#fffbeb' : '#ffffff');
      const color = b.style === 'dark' ? '#ffffff' : '#020617';
      const border = b.style === 'narration' ? '2px solid #1e293b' : '1px solid #cbd5e1';
      const radius = b.style === 'narration' ? '6px' : '16px';
      return `<div style="position:absolute;top:${top}%;left:${left}%;width:${width}%;min-height:${height}%;background:${bg};color:${color};border:${border};border-radius:${radius};display:flex;align-items:center;justify-content:center;text-align:center;font-weight:800;font-size:${fontSize}px;padding:4px 8px;box-sizing:border-box;line-height:1.35;direction:rtl;">${esc(b.ar)}</div>`;
    }).join('');
    return `<div style="position:relative;width:100%;margin:0;padding:0;"><img src="${s.dataUrl}" style="width:100%;display:block;" />${bubblesHtml}</div>`;
  }).join('');

  const fullHtml = `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>فصل مترجم</title></head><body style="margin:0;background:#000;font-family:system-ui,sans-serif;"><div style="max-width:760px;margin:0 auto;">${body}</div></body></html>`;
  const blob = new Blob([fullHtml], { type: 'text/html;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `chapter-translated-offline-${new Date().toISOString().slice(0, 10)}.html`;
  a.click();
};

document.getElementById('btn-print-pdf').onclick = () => window.print();

// Init
initOverlayControls();
