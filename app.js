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

// ===== SMART GUTTER DETECTION (CUT ONLY ON EMPTY SPACE BETWEEN PANELS) =====
const MAX_WIDTH = 1050;
const SLICE_HEIGHT = 2200;

function findBestGutterY(canvas, minCutY, maxCutY) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const w = canvas.width;
  const startY = Math.max(10, Math.floor(minCutY));
  const endY = Math.min(canvas.height - 10, Math.floor(maxCutY));
  if (endY <= startY) return Math.min(canvas.height, Math.floor(maxCutY));

  const bandH = endY - startY;
  const imgData = ctx.getImageData(0, startY, w, bandH).data;
  const stepX = Math.max(4, Math.floor(w / 60)); // sample ~60 points across width

  let bestY = endY;
  let bestScore = Infinity;

  for (let row = 0; row < bandH; row += 2) {
    const rowOffset = row * w * 4;
    const r0 = imgData[rowOffset];
    const g0 = imgData[rowOffset + 1];
    const b0 = imgData[rowOffset + 2];

    let diffSum = 0;
    let samples = 0;
    for (let x = stepX; x < w; x += stepX) {
      const idx = rowOffset + x * 4;
      diffSum += Math.abs(imgData[idx] - r0) + Math.abs(imgData[idx + 1] - g0) + Math.abs(imgData[idx + 2] - b0);
      samples++;
    }

    const avgDiff = diffSum / Math.max(1, samples);
    // Prefer uniform solid rows (white/black gutters) and slightly prefer lower rows to maximize slice length
    const score = avgDiff - (row / bandH) * 0.5;
    if (score < bestScore) {
      bestScore = score;
      bestY = startY + row;
      if (avgDiff < 1.5 && row > bandH * 0.35) {
        // Found a completely clean solid gutter
        bestY = startY + row;
        break;
      }
    }
  }
  return bestY;
}

function cropCanvasTop(srcCanvas, height) {
  const c = document.createElement('canvas');
  c.width = srcCanvas.width;
  c.height = height;
  c.getContext('2d').drawImage(srcCanvas, 0, 0, srcCanvas.width, height, 0, 0, srcCanvas.width, height);
  return c;
}

// ===== IMAGE SLICING (SMART) =====
function sliceImageElement(img, baseName) {
  const out = [];
  const scale = Math.min(1, MAX_WIDTH / img.width);
  const targetW = Math.round(img.width * scale);
  const targetH = Math.round(img.height * scale);

  if (targetH <= SLICE_HEIGHT + 350) {
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    canvas.getContext('2d').drawImage(img, 0, 0, targetW, targetH);
    out.push({ label: baseName, dataUrl: canvas.toDataURL('image/jpeg', 0.84) });
    return out;
  }

  let y = 0;
  let part = 1;
  while (y < targetH) {
    const remaining = targetH - y;
    const renderH = Math.min(SLICE_HEIGHT + 350, remaining);
    if (renderH < 120 && out.length > 0) break;

    const temp = document.createElement('canvas');
    temp.width = targetW;
    temp.height = renderH;
    temp.getContext('2d').drawImage(img, 0, y / scale, img.width, renderH / scale, 0, 0, targetW, renderH);

    let cutH = renderH;
    if (remaining > SLICE_HEIGHT + 350) {
      cutH = findBestGutterY(temp, SLICE_HEIGHT - 600, renderH - 20);
    }

    const finalCanvas = cutH < renderH ? cropCanvasTop(temp, cutH) : temp;
    out.push({ label: `${baseName} (جزء ${part})`, dataUrl: finalCanvas.toDataURL('image/jpeg', 0.84) });

    y += cutH; // Zero overlap!
    part++;
  }
  return out;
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

// ===== PDF TO SMART-SLICED IMAGES (SAFARI FULL-PAGE SAFE) =====
async function processPDFFile(file) {
  const buf = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
  const out = [];

  for (let p = 1; p <= pdf.numPages; p++) {
    statusText.textContent = `📄 جاري التقطيع الذكي لصفحة PDF رقم ${p} من ${pdf.numPages}...`;
    const page = await pdf.getPage(p);
    const baseVp = page.getViewport({ scale: 1 });
    const scale = Math.min(2.0, MAX_WIDTH / baseVp.width);
    const vp = page.getViewport({ scale });

    const totalW = Math.round(vp.width);
    const totalH = Math.round(vp.height);

    let y = 0;
    let part = 1;
    while (y < totalH) {
      const remaining = totalH - y;
      const renderH = Math.min(SLICE_HEIGHT + 350, remaining);
      if (renderH < 120 && out.length > 0) break;

      const temp = document.createElement('canvas');
      temp.width = totalW;
      temp.height = renderH;
      const ctx = temp.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, totalW, renderH);

      ctx.save();
      ctx.translate(0, -y);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      ctx.restore();

      let cutH = renderH;
      if (remaining > SLICE_HEIGHT + 350) {
        cutH = findBestGutterY(temp, SLICE_HEIGHT - 600, renderH - 20);
      }

      const finalCanvas = cutH < renderH ? cropCanvasTop(temp, cutH) : temp;
      const lbl = pdf.numPages === 1 ? `شريحة ${part}` : `صفحة ${p} - جزء ${part}`;
      out.push({ label: lbl, dataUrl: finalCanvas.toDataURL('image/jpeg', 0.84) });

      if (remaining <= SLICE_HEIGHT + 350) break;
      y += cutH; // Zero overlap!
      part++;
    }
  }
  return out;
}

// ===== ZIP TO SLICED IMAGES =====
async function processZIPFile(file) {
  const zip = await JSZip.loadAsync(file);
  const imgNames = Object.keys(zip.files)
    .filter(n => !zip.files[n].dir && /\.(png|jpe?g|webp)$/i.test(n) && !n.startsWith('__MACOSX'))
    .sort(naturalSort);

  const out = [];
  for (let i = 0; i < imgNames.length; i++) {
    statusText.textContent = `📦 جاري استخراج وتجهيز الصورة ${i + 1} من ${imgNames.length}...`;
    const blob = await zip.files[imgNames[i]].async('blob');
    const img = await blobToImage(blob);
    const cleanName = imgNames[i].split('/').pop();
    out.push(...sliceImageElement(img, cleanName));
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
  progressBar.style.width = '10%';
  progressPct.textContent = '...';
  statusText.textContent = '⏳ جاري التقطيع الذكي لصفحات الفصل...';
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
        rawItems.push(...sliceImageElement(img, `صفحة ${i + 1}`));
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
    fileSummaryText.textContent = `✅ تم التقطيع الذكي إلى ${slices.length} شريحة نظيفة وجاهزة للترجمة.`;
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

// ===== RENDER READER FEED =====
function renderFeed() {
  readerFeed.innerHTML = '';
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

  let bodyHtml = '<div class="text-xs text-slate-500">لم تُترجم هذه الشريحة بعد.</div>';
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
    ? `ترجم كل النصوص والفقاعات في هذه الشريحة إلى العربية.\n(سياق آخر حوارين من الشريحة السابقة للحفاظ على الترابط فقط، لا تعِد ترجمتهما:\n${prevContext})`
    : 'ترجم كل النصوص والفقاعات في هذه الشريحة إلى العربية بالترتيب من الأعلى للأسفل.';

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
    statusText.textContent = `🤖 جاري ترجمة الشريحة ${i + 1} من ${slices.length}...`;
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
  statusText.textContent = shouldStop ? '⏹️ تم إيقاف الترجمة (تقدر تكمل من نفس النقطة بالضغط على ابدأ).' : '✅ اكتملت ترجمة الفصل بالكامل!';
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
