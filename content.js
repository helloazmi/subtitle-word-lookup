// Subtitle Word Lookup for SVT Play.
//
// Press S (or right-click the player) to pause and make the current subtitle
// clickable. Click a word to look it up; Shift+click a second word to look up
// the whole phrase between them (e.g. "ge upp"). Esc or S again closes and
// resumes playback.

(() => {
  if (window.__swlLoaded) return;
  window.__swlLoaded = true;

  const HOTKEY = 's';
  const SUB_SEL = '[data-rt="subtitles-container"]';
  const PLAYER_SEL = '[data-rt="video-player-fullscreen"]';
  const POPUP_WIDTH = 400;

  let active = false;
  let resumeOnClose = false;
  let hiddenSub = null;
  let host, shadow, overlay, popup;
  let selection = null; // {from, to} word indices
  let words = []; // word spans in the overlay
  const cache = new Map();

  // =====================================================================
  // Fetching (through the background worker; SVT's CSP blocks the page)
  // =====================================================================

  function fetchText(url) {
    if (!(globalThis.chrome && chrome.runtime && chrome.runtime.id)) {
      return fetch(url).then((r) => (r.status === 404 ? '' : r.ok ? r.text() : Promise.reject(r.status)));
    }
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type: 'fetch', url }, (res) => {
        if (chrome.runtime.lastError) return reject(chrome.runtime.lastError.message);
        res && res.ok ? resolve(res.text) : reject(res ? res.error : 'no response');
      });
    });
  }

  const parseHTML = (html) => new DOMParser().parseFromString(html, 'text/html');
  const htmlToText = (html) => parseHTML(html).body.textContent.replace(/\s+/g, ' ').trim();
  const squash = (s) => s.replace(/\s+/g, ' ').trim();
  const uniq = (arr) => [...new Set(arr)];

  // Split "a (x), b (y), c" style lists on the "), " boundaries.
  function splitParenList(s) {
    if (!s) return [];
    return s
      .split(/\),\s+/)
      .map((p, i, a) => (i < a.length - 1 ? p + ')' : p))
      .map((p) => squash(p.replace(/,$/, '')))
      .filter(Boolean);
  }

  // =====================================================================
  // Folkets lexikon  →  [{lemma, pos, note, translations, fields, see}]
  // =====================================================================

  async function folkets(word) {
    const url = `https://folkets-lexikon.csc.kth.se/folkets/service?lang=sv&interface=en&word=${encodeURIComponent(word)}`;
    const doc = parseHTML(await fetchText(url));
    return [...doc.querySelectorAll('p')]
      .filter((p) => (p.querySelector('img')?.alt || '').includes('Svenska'))
      .map(parseFolketsEntry)
      .filter((e) => e.lemma);
  }

  function parseFolketsEntry(p) {
    // Head line: <b>lemma</b> pos (note), [EN flag] <b>tr</b>, <b>tr</b>
    let lemma = '';
    let posText = '';
    let seenEn = false;
    const translations = [];
    const lines = [''];
    let inHead = true;

    for (const n of p.childNodes) {
      if (n.nodeName === 'BR') {
        inHead = false;
        lines.push('');
        continue;
      }
      if (inHead) {
        if (n.nodeName === 'IMG') {
          if ((n.alt || '').includes('Engelska')) seenEn = true;
        } else if (n.nodeName === 'B') {
          const t = squash(n.textContent);
          if (!lemma) lemma = t;
          else if (seenEn) translations.push(...t.split(/\s*,\s*/));
        } else if (lemma && !seenEn) {
          posText += n.textContent;
        }
      } else {
        lines[lines.length - 1] += n.textContent;
      }
    }

    posText = squash(posText).replace(/^,|,$/g, '').trim();
    const m = posText.match(/^([^(]*?)\s*(\(.*\))?$/);
    const pos = (m ? m[1] : posText).trim();
    const note = m && m[2] ? m[2].slice(1, -1) : '';

    const fields = {};
    let see = null;
    let key = null;
    for (const raw of lines.slice(1)) {
      const line = squash(raw);
      if (!line) continue;
      const seeM = line.match(/^See (.+)$/);
      if (seeM) {
        see = seeM[1].trim();
        continue;
      }
      const fm = line.match(/^([A-Za-z ]+):\s*(.*)$/);
      if (fm) {
        key = fm[1];
        fields[key] = fm[2];
      } else if (key) {
        fields[key] += ' ' + line;
      }
    }

    return { lemma: lemma.replace(/\|/g, ''), display: lemma.replace(/\|/g, '·'), pos, note, translations: translations.filter(Boolean), fields, see };
  }

  // =====================================================================
  // Wiktionary  →  [{pos, defs:[{text, formOf, example}]}]
  // =====================================================================

  async function wiktionary(word) {
    const url = `https://en.wiktionary.org/api/rest_v1/page/definition/${encodeURIComponent(word)}`;
    const text = await fetchText(url);
    if (!text) return [];
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return [];
    }
    return (data.sv || [])
      .map((entry) => ({
        pos: entry.partOfSpeech || '',
        defs: (entry.definitions || [])
          .map((d) => {
            const doc = parseHTML(d.definition || '');
            const link = doc.querySelector('.form-of-definition-link a');
            const ex = (d.parsedExamples || [])[0];
            return {
              text: squash(doc.body.textContent),
              formOf: link ? squash(link.getAttribute('title') || link.textContent) : null,
              example: ex ? { sv: htmlToText(ex.example || ''), en: htmlToText(ex.translation || '') } : null,
            };
          })
          .filter((d) => d.text),
      }))
      .filter((e) => e.defs.length);
  }

  // =====================================================================
  // Combined lookup → one clean model
  //
  // {
  //   word,                                   // what was clicked
  //   forms:  [{label, base}],                // "definite singular" of "hus"
  //   lemmas: [{lemma, isRoot, groups:[{pos, senses, defs, inflections, examples, idioms}]}],
  //   errors: []
  // }
  // =====================================================================

  // =====================================================================
  // Compound splitting: "sjukhuspersonal" → sjukhus + personal
  //
  // Asks Wiktionary which substrings are Swedish words (50 titles per
  // request, filtered by the "Swedish lemmas / non-lemma forms / prefixes"
  // categories), then picks the split with the fewest, longest parts.
  // A linking "s" is allowed (fritid+s+hus).
  // =====================================================================

  const SV_CATEGORIES = 'Category:Swedish lemmas|Category:Swedish non-lemma forms|Category:Swedish prefixes';

  async function swedishTitles(titles) {
    const found = new Set();
    const batches = [];
    for (let i = 0; i < titles.length; i += 50) batches.push(titles.slice(i, i + 50));
    await Promise.all(
      batches.map(async (batch) => {
        const params = new URLSearchParams({
          action: 'query',
          format: 'json',
          formatversion: '2',
          origin: '*',
          prop: 'categories',
          cllimit: 'max',
          clcategories: SV_CATEGORIES,
          titles: batch.join('|'),
        });
        const text = await fetchText(`https://en.wiktionary.org/w/api.php?${params}`);
        const data = JSON.parse(text || '{}');
        for (const p of data.query?.pages || []) {
          if (!p.missing && p.categories && p.categories.length) found.add(p.title);
        }
      })
    );
    return found;
  }

  async function splitCompound(word) {
    const w = word.toLowerCase();
    const n = w.length;
    if (n < 6 || /[^\p{L}]/u.test(w)) return null;

    const MIN = 3;
    const titles = [];
    for (let i = 0; i < n; i++) {
      for (let j = i + MIN; j <= n; j++) {
        if (i === 0 && j === n) continue;
        titles.push(w.slice(i, j));
        if (i === 0) titles.push(w.slice(i, j) + '-'); // prefixes like "mini-"
      }
    }
    const sv = await swedishTitles(titles);

    // best[i] = best split of w.slice(0, i)
    const best = new Array(n + 1).fill(null);
    best[0] = { parts: [], count: 0, sq: 0 };
    for (let i = 0; i < n; i++) {
      if (!best[i]) continue;
      for (let j = i + MIN; j <= n; j++) {
        const s = w.slice(i, j);
        let part = null;
        if (sv.has(s) && !(i === 0 && j === n)) part = { text: s, lookup: s, link: '' };
        else if (i === 0 && sv.has(s + '-')) part = { text: s, lookup: s + '-', link: '' };
        else if (j < n && s.endsWith('s') && sv.has(s.slice(0, -1))) part = { text: s.slice(0, -1), lookup: s.slice(0, -1), link: 's' };
        if (!part) continue;
        const cand = { parts: [...best[i].parts, part], count: best[i].count + 1, sq: best[i].sq + s.length ** 2 };
        const cur = best[j];
        if (!cur || cand.count < cur.count || (cand.count === cur.count && cand.sq > cur.sq)) best[j] = cand;
      }
    }
    const res = best[n];
    return res && res.parts.length >= 2 ? res.parts : null;
  }

  // First short English gloss of a lookup result (for "≈ mini monster master").
  function firstGloss(res) {
    if (res.direct.length) return res.direct[0].replace(/-$/, '');
    for (const l of res.lemmas) {
      for (const g of l.groups) {
        if (g.senses.length) return g.senses[0].translations[0].replace(/-$/, '');
        if (g.defs.length) return g.defs[0].text.replace(/-$/, '').replace(/^(a|an|the|to)\s+/i, '').split(/[;,(]/)[0].trim();
      }
    }
    return '?';
  }

  async function lookup(word, allowSplit = true) {
    const key = word.toLowerCase();
    if (cache.has(key)) return cache.get(key);
    const result = await lookupWord(word);

    if (allowSplit && !result.lemmas.length && !result.direct.length && !word.includes(' ')) {
      try {
        const parts = await splitCompound(word);
        if (parts) {
          result.split = await Promise.all(
            parts.map(async (p) => ({ ...p, res: await lookup(p.lookup, false) }))
          );
          result.direct = ['≈ ' + result.split.map((p) => firstGloss(p.res)).join(' ')];
        }
      } catch (e) {
        result.errors.push('Compound split: ' + e);
      }
    }

    if (!result.errors.length) cache.set(key, result);
    return result;
  }

  async function lookupWord(word) {
    const key = word.toLowerCase();

    const errors = [];
    const safe = (name, p) =>
      p.catch((e) => {
        errors.push(`${name}: ${e}`);
        return [];
      });

    let [folk, wik] = await Promise.all([safe('Folkets', folkets(key)), safe('Wiktionary', wiktionary(key))]);
    if (!wik.length && key !== word) wik = await safe('Wiktionary', wiktionary(word));

    const forms = [];
    const direct = []; // translations of the exact clicked form, e.g. gick → went
    const lemmas = new Map(); // lemma -> Map(pos -> group)

    const groupFor = (lemma, pos, display) => {
      const l = lemma.toLowerCase();
      if (!lemmas.has(l)) lemmas.set(l, { lemma, display: display || lemma, groups: new Map() });
      if (display && display !== lemma) lemmas.get(l).display = display;
      const groups = lemmas.get(l).groups;
      const p = (pos || 'other').toLowerCase();
      if (!groups.has(p)) {
        groups.set(p, { pos: p, senses: [], defs: [], inflections: '', examples: [], idioms: [] });
      }
      return groups.get(p);
    };

    const addForm = (label, base) => {
      if (!base || base.toLowerCase() === key) return;
      const existing = forms.find((f) => f.base.toLowerCase() === base.toLowerCase());
      if (existing) {
        if (label && !existing.label) existing.label = label;
      } else {
        forms.push({ label, base });
      }
    };

    // "long" + "long, tall" → just "long, tall"
    const addSense = (g, translations) => {
      const set = new Set(translations.map((t) => t.toLowerCase()));
      const covered = (x) => x.translations.every((t) => set.has(t.toLowerCase()));
      if (g.senses.some((x) => translations.every((t) => x.translations.some((u) => u.toLowerCase() === t.toLowerCase())))) return;
      g.senses = g.senses.filter((x) => !covered(x));
      g.senses.push({ translations });
    };

    const addFolkets = (entries) => {
      for (const e of entries) {
        // An entry with no part of speech + "See X" is an inflected form
        // ("gick , went, walked — See gå"): X is the root, and its
        // translations are the direct meaning of the clicked word.
        // On a full entry, "See X" only means "see also", so it is ignored.
        if (!e.pos && e.see) {
          addForm('', e.see.replace(/,.*$/, '').trim());
          if (e.lemma.toLowerCase() === key) direct.push(...e.translations);
          continue;
        }
        if (e.lemma.toLowerCase() !== key) addForm('', e.lemma);
        const g = groupFor(e.lemma, e.pos, e.display);
        if (e.translations.length) addSense(g, e.translations);
        if (e.fields.Inflections && !g.inflections) g.inflections = squash(e.fields.Inflections);
        g.examples.push(...splitParenList(e.fields.Example));
        g.idioms.push(
          ...splitParenList(e.fields.Idiom).map((s) =>
            squash(s.replace(/\s*\("[^"]*"\)/g, '')).replace(/\s+\)/g, ')')
          )
        );
      }
    };

    const addWiktionary = (entries, lemma) => {
      for (const e of entries) {
        for (const d of e.defs) {
          if (d.formOf) {
            addForm((d.text.match(/^(.*?)\s+of\s+/) || [, ''])[1].trim(), d.formOf);
          } else {
            groupFor(lemma, e.pos).defs.push(d);
          }
        }
      }
    };

    addFolkets(folk);
    addWiktionary(wik, key);

    // Fetch base forms we don't have yet (e.g. "gick" → "gå").
    for (const f of forms.slice(0, 2)) {
      const b = f.base.toLowerCase();
      const have = lemmas.get(b);
      const haveFolkets = have && [...have.groups.values()].some((g) => g.senses.length);
      const haveWik = have && [...have.groups.values()].some((g) => g.defs.length);
      const [bf, bw] = await Promise.all([
        haveFolkets ? [] : safe('Folkets', folkets(b)),
        haveWik ? [] : safe('Wiktionary', wiktionary(b)),
      ]);
      addFolkets(bf.filter((e) => e.lemma.toLowerCase() === b));
      addWiktionary(bw, b);
    }

    // Order: the clicked word's own meaning first, then root words.
    const ordered = [...lemmas.values()]
      .map((l) => ({
        lemma: l.lemma,
        display: l.display,
        isRoot: l.lemma.toLowerCase() !== key,
        groups: [...l.groups.values()].filter((g) => g.senses.length || g.defs.length),
      }))
      .filter((l) => l.groups.length)
      .sort((a, b) => a.isRoot - b.isRoot);

    return { word, direct: uniq(direct), forms, lemmas: ordered, errors: uniq(errors), split: null };
  }

  // =====================================================================
  // UI
  // =====================================================================

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }

    /* clickable subtitle */
    .overlay {
      position: fixed; z-index: 2147483646;
      background: rgba(0,0,0,.85); color: #fff;
      padding: 6px 14px; border-radius: 6px; text-align: center;
      line-height: 1.35; box-shadow: 0 0 0 2px #2b8; pointer-events: auto;
      font-family: system-ui, -apple-system, sans-serif;
    }
    .line { display: block; white-space: nowrap; }
    .w { cursor: pointer; border-radius: 3px; padding: 0 1px; }
    .w:hover { background: rgba(255,255,255,.2); }
    .w.sel { background: #fd3; color: #000; }
    .hint { font-size: 11px; color: #9db; margin-top: 4px; }

    /* popup */
    .popup {
      position: fixed; z-index: 2147483647; width: ${POPUP_WIDTH}px;
      display: flex; flex-direction: column;
      background: #fff; color: #1d1d1f; border-radius: 12px; overflow: hidden;
      font: 14px/1.45 system-ui, -apple-system, sans-serif;
      box-shadow: 0 12px 40px rgba(0,0,0,.5); pointer-events: auto;
    }
    .p-head { padding: 20px 22px 18px; border-bottom: 1px solid #ececec; }
    .p-title { display: flex; align-items: center; gap: 8px; }
    .p-word { font-size: 24px; font-weight: 700; flex: 1; letter-spacing: -.01em; }
    .x { cursor: pointer; border: 0; background: #f2f2f4; width: 26px; height: 26px;
         border-radius: 50%; font-size: 16px; line-height: 26px; color: #666; padding: 0; }
    .x:hover { background: #e4e4e8; }
    .direct { font-size: 16px; font-weight: 600; color: #1d1d1f; margin-top: 2px; }
    .direct:empty { display: none; }
    .context { margin-top: 6px; color: #777; font-size: 13px; font-style: italic; }
    .context mark { background: #fff1a8; color: #1d1d1f; font-style: normal; border-radius: 2px; padding: 0 2px; }
    .forms { margin-top: 12px; display: flex; flex-wrap: wrap; gap: 6px; }
    .form { display: inline-flex; align-items: center; gap: 6px; background: #eef4ff; color: #2456b3;
            border-radius: 999px; padding: 3px 10px; font-size: 12px; }
    .form b { font-weight: 700; }
    .link-s { color: #7a93c7; margin-left: -4px; }

    .p-body { padding: 20px 22px 22px; overflow-y: auto; display: flex; flex-direction: column; gap: 16px; }
    .divider { display: flex; align-items: center; gap: 12px; margin: 10px 0 0;
               font-size: 12px; font-weight: 800; letter-spacing: .1em; text-transform: uppercase; color: #2456b3; }
    .divider:first-child { margin-top: 0; }
    .divider::before, .divider::after { content: ''; flex: 1; height: 4px; background: #7ea2e6; border-radius: 2px; }
    /* language tags: SV = yellow, EN = blue */
    .lang { display: inline-block; font: 800 9px/1 system-ui, sans-serif; letter-spacing: .06em;
            padding: 3px 5px; border-radius: 4px; vertical-align: middle; flex: none; }
    .lang.sv { background: #fde68a; color: #7a5b00; }
    .lang.en { background: #dbeafe; color: #1e40af; }
    .p-word .lang { margin-left: 8px; position: relative; top: -3px; }
    .direct .lang { margin-right: 8px; position: relative; top: -2px; }
    .c-head .lang { position: relative; top: -2px; }
    .meaning { display: flex; align-items: flex-start; gap: 8px; }
    .meaning .lang { margin-top: 5px; }
    .meaning .senses { flex: 1; margin: 0; }
    .senses.single { list-style: none; padding-left: 0; }
    .also { display: flex; flex-direction: column; gap: 6px; padding: 0 4px; }
    .also-item { font-size: 13px; }
    .sv-text { color: #1d1d1f; }
    .en-text { color: #6b6f7a; }
    .pairs .th { font-size: 10px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase;
                 color: #999; background: #f6f7fa; padding: 5px 10px; }
    .card { background: #f7f7f9; border-radius: 12px; padding: 16px 18px; }
    .card.root { background: #f3f7ff; }
    .c-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 10px; }
    .c-lemma { font-size: 18px; font-weight: 700; }
    .badge { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .06em;
             color: #2456b3; background: #dfe9ff; border-radius: 4px; padding: 2px 6px; }
    .group + .group { margin-top: 16px; padding-top: 16px; border-top: 1px solid #e6e6ea; }
    .pos { display: inline-block; margin-bottom: 6px !important; font-size: 11px; font-weight: 600; color: #666; text-transform: lowercase;
           border: 1px solid #d6d6dc; border-radius: 4px; padding: 0 6px; margin-bottom: 4px; }
    .senses { margin: 2px 0 0; padding-left: 20px; }
    .senses li { margin: 4px 0; }
    .tr { font-weight: 600; font-size: 15px; }
    .note { color: #888; font-size: 12px; margin-left: 4px; }

    details { margin-top: 12px; }
    summary { cursor: pointer; color: #2456b3; font-size: 12px; font-weight: 600; user-select: none; }
    .more { margin-top: 10px; display: flex; flex-direction: column; gap: 14px; font-size: 13px; color: #444; }
    .label { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: #999; margin-bottom: 2px; }
    .more ul { margin: 0; padding-left: 18px; }
    .more li { margin: 3px 0; }
    .pairs { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
             background: #fff; border: 1px solid #e3e6ee; border-radius: 8px; overflow: hidden; }
    .pairs > div { padding: 7px 10px; border-top: 1px solid #eef0f4; }
    .pairs > div:nth-child(-n+2) { border-top: 0; }
    .pairs .sv { color: #1d1d1f; font-weight: 500; }
    .pairs .en { color: #6b6f7a; border-left: 1px solid #eef0f4; }
    .pairs mark { background: none; color: #2456b3; font-weight: 700; }

    .muted { color: #888; }
    .error { color: #b3261e; font-size: 12px; }
    .p-foot { padding: 12px 22px; border-top: 1px solid #ececec; background: #fafafa;
              display: flex; gap: 14px; flex-wrap: wrap; font-size: 12px; }
    .p-foot a { color: #2456b3; text-decoration: none; }
    .p-foot a:hover { text-decoration: underline; }
  `;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function ensureHost() {
    if (!host) {
      host = document.createElement('div');
      host.id = 'swl-host';
      host.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;';
      shadow = host.attachShadow({ mode: 'open' });
      shadow.appendChild(el('style', null, CSS));
      // Keep clicks inside our UI from reaching the video player.
      for (const ev of ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'contextmenu', 'wheel']) {
        host.addEventListener(ev, (e) => e.stopPropagation());
      }
    }
    const parent = document.fullscreenElement || document.body;
    if (host.parentNode !== parent) parent.appendChild(host);
  }

  const getVideo = () => document.querySelector('video');

  function currentSubtitle() {
    const sub = document.querySelector(SUB_SEL);
    const text = sub ? sub.innerText.trim() : '';
    if (sub && text) {
      const range = document.createRange();
      range.selectNodeContents(sub);
      const rect = range.getBoundingClientRect();
      const textEl = sub.querySelector('span') || sub;
      return { sub, text, rect, fontSize: getComputedStyle(textEl).fontSize };
    }
    // Fallback: the video's text track.
    const v = getVideo();
    for (const track of v ? v.textTracks : []) {
      const cues = [...(track.activeCues || [])];
      if (!cues.length) continue;
      const text = cues.map((c) => parseHTML(c.text).body.textContent).join('\n').trim();
      if (!text) continue;
      const vr = v.getBoundingClientRect();
      return { sub: null, text, rect: { left: vr.left, right: vr.right, top: vr.bottom - 120, bottom: vr.bottom - 60 }, fontSize: '28px' };
    }
    return null;
  }

  const cleanWord = (tok) => tok.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');

  function activate() {
    const v = getVideo();
    if (!v) return;
    const cur = currentSubtitle();
    resumeOnClose = !v.paused;
    v.pause();
    active = true;
    ensureHost();

    overlay = el('div', 'overlay');
    overlay.style.fontSize = cur ? cur.fontSize : '20px';
    words = [];
    selection = null;

    if (!cur) {
      overlay.appendChild(el('span', 'line', 'No subtitle on screen'));
    } else {
      cur.text.split('\n').forEach((lineText, lineNo) => {
        const line = el('span', 'line');
        for (const tok of lineText.split(/(\s+)/)) {
          const w = cleanWord(tok);
          if (!w) {
            line.appendChild(document.createTextNode(tok));
            continue;
          }
          const span = el('span', 'w', tok);
          span.dataset.word = w;
          span.dataset.i = String(words.length);
          span.dataset.line = String(lineNo);
          words.push(span);
          line.appendChild(span);
        }
        overlay.appendChild(line);
      });
      if (cur.sub) {
        hiddenSub = cur.sub;
        hiddenSub.style.visibility = 'hidden';
      }
    }
    overlay.appendChild(el('div', 'hint', 'click a word · shift+click for a phrase · Esc to resume'));
    shadow.appendChild(overlay);

    // Position over the original subtitle.
    const r = cur ? cur.rect : v.getBoundingClientRect();
    const ow = overlay.offsetWidth;
    const cx = (r.left + r.right) / 2;
    overlay.style.left = Math.max(8, Math.min(window.innerWidth - ow - 8, cx - ow / 2)) + 'px';
    overlay.style.top = Math.max(8, r.bottom - overlay.offsetHeight + 24) + 'px';

    overlay.addEventListener('click', onWordClick);
    overlay.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      onWordClick(e);
    });
  }

  function deactivate(resume = true) {
    if (!active) return;
    active = false;
    overlay?.remove();
    popup?.remove();
    overlay = popup = null;
    words = [];
    if (hiddenSub) hiddenSub.style.visibility = '';
    hiddenSub = null;
    const v = getVideo();
    if (resume && resumeOnClose && v) v.play();
  }

  function onWordClick(e) {
    const span = e.target.closest && e.target.closest('.w');
    if (!span) return;
    const i = Number(span.dataset.i);
    if (e.shiftKey && selection) {
      selection = { from: Math.min(selection.from, i), to: Math.max(selection.to, i) };
    } else {
      selection = { from: i, to: i };
    }
    words.forEach((w, j) => w.classList.toggle('sel', j >= selection.from && j <= selection.to));
    const phrase = words
      .slice(selection.from, selection.to + 1)
      .map((w) => w.dataset.word)
      .join(' ');
    showPopup(phrase, words[selection.from].getBoundingClientRect(), buildContext());
  }

  // The subtitle line(s) containing the selection, with the selection marked.
  function buildContext() {
    const lines = uniq(words.slice(selection.from, selection.to + 1).map((w) => w.dataset.line));
    const box = el('div', 'context');
    box.appendChild(document.createTextNode('"'));
    let first = true;
    words.forEach((w, j) => {
      if (!lines.includes(w.dataset.line)) return;
      if (!first) box.appendChild(document.createTextNode(' '));
      first = false;
      const inSel = j >= selection.from && j <= selection.to;
      box.appendChild(inSel ? el('mark', null, w.textContent) : document.createTextNode(w.textContent));
    });
    box.appendChild(document.createTextNode('"'));
    return box;
  }

  function showPopup(phrase, anchor, contextEl) {
    popup?.remove();
    popup = el('div', 'popup');
    popup.style.left = Math.max(8, Math.min(window.innerWidth - POPUP_WIDTH - 8, anchor.left - 24)) + 'px';
    if (anchor.top > window.innerHeight / 2) {
      popup.style.bottom = window.innerHeight - anchor.top + 18 + 'px';
      popup.style.maxHeight = anchor.top - 30 + 'px';
    } else {
      popup.style.top = anchor.bottom + 18 + 'px';
      popup.style.maxHeight = window.innerHeight - anchor.bottom - 30 + 'px';
    }

    // Header: the clicked word, its sentence, and (later) its form.
    const head = el('div', 'p-head');
    const title = el('div', 'p-title');
    const word = el('div', 'p-word', phrase);
    word.appendChild(langTag('sv'));
    title.appendChild(word);
    const x = el('button', 'x', '×');
    x.title = 'Close';
    x.addEventListener('click', () => {
      popup.remove();
      popup = null;
    });
    title.appendChild(x);
    head.appendChild(title);
    const directEl = el('div', 'direct');
    head.appendChild(directEl);
    head.appendChild(contextEl);
    const formsBox = el('div', 'forms');
    head.appendChild(formsBox);

    const body = el('div', 'p-body');
    body.appendChild(el('div', 'muted', 'Looking up…'));

    popup.append(head, body, footerLinks(phrase));
    shadow.appendChild(popup);

    const mine = popup;
    lookup(phrase).then(
      (res) => {
        if (popup !== mine) return;
        if (res.direct.length) directEl.replaceChildren(langTag('en'), document.createTextNode(res.direct.join(', ')));
        renderForms(formsBox, res);
        body.replaceChildren(...renderBody(res));
      },
      (err) => {
        if (popup !== mine) return;
        body.replaceChildren(el('div', 'error', 'Lookup failed: ' + err));
      }
    );
  }

  function footerLinks(phrase) {
    const q = encodeURIComponent(phrase.toLowerCase());
    const box = el('div', 'p-foot');
    const add = (label, href) => {
      const a = el('a', null, label + ' ↗');
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      box.appendChild(a);
    };
    add('Folkets', `https://folkets-lexikon.csc.kth.se/folkets/#lookup&${q}&0`);
    add('SAOL/SO', `https://svenska.se/tre/?sok=${q}&pz=1`);
    add('Wiktionary', `https://en.wiktionary.org/wiki/${q}#Swedish`);
    add('Google Translate', `https://translate.google.com/?sl=sv&tl=en&text=${q}`);
    return box;
  }

  // "definite singular of → hus"
  function renderForms(box, res) {
    if (res.split) {
      const pill = el('span', 'form');
      pill.appendChild(document.createTextNode('compound:'));
      res.split.forEach((p, i) => {
        if (i) pill.appendChild(document.createTextNode('+'));
        pill.appendChild(el('b', null, p.text));
        if (p.link) pill.appendChild(el('span', 'link-s', '(' + p.link + ')'));
      });
      box.appendChild(pill);
    }
    const byLabel = new Map();
    for (const f of res.forms) {
      const label = (f.label || 'form').replace(/\s+degree$/, '');
      if (!byLabel.has(label)) byLabel.set(label, []);
      byLabel.get(label).push(f.base);
    }
    for (const [label, bases] of [...byLabel].slice(0, 2)) {
      const pill = el('span', 'form');
      pill.appendChild(document.createTextNode(label + ' of'));
      bases.slice(0, 3).forEach((b, i) => {
        if (i) pill.appendChild(document.createTextNode('/'));
        pill.appendChild(el('b', null, b));
      });
      box.appendChild(pill);
    }
  }

  function glossOf(l) {
    for (const g of l.groups) {
      if (g.senses.length) return g.senses[0].translations.slice(0, 3).join(', ');
      if (g.defs.length) return g.defs[0].text;
    }
    return '';
  }

  const langTag = (lang) => el('span', 'lang ' + lang, lang.toUpperCase());

  // A labelled line: ─────── BASE WORD ───────
  function divider(label) {
    return el('div', 'divider', label);
  }

  function renderBody(res) {
    const out = [];
    const shown = res.lemmas.slice(0, 4);
    const own = shown.filter((l) => !l.isRoot);
    const roots = shown.filter((l) => l.isRoot);
    if (own.length && roots.length) out.push(divider('This word'));
    own.forEach((l) => out.push(renderLemma(l)));
    if (roots.length) {
      out.push(divider('Base word'));
      out.push(renderLemma(roots[0]));
      if (roots.length > 1) {
        const also = el('div', 'also');
        also.appendChild(el('span', 'label', 'Also from'));
        for (const l of roots.slice(1)) {
          const item = el('span', 'also-item');
          item.appendChild(el('b', 'sv-text', l.display || l.lemma));
          item.appendChild(el('span', 'en-text', ' – ' + glossOf(l)));
          also.appendChild(item);
        }
        out.push(also);
      }
    }
    if (res.split) {
      out.push(divider('Parts of the compound'));
      res.split.forEach((p, i) => {
        const l = p.res.lemmas.find((x) => !x.isRoot) || p.res.lemmas[0];
        if (l) out.push(renderLemma(l, `part ${i + 1} of ${res.split.length}`, p.text, 1));
        else {
          const card = el('div', 'card');
          card.appendChild(el('div', 'c-lemma', p.text));
          card.appendChild(el('div', 'muted', 'No entry found'));
          out.push(card);
        }
      });
    }
    if (!out.length) out.push(el('div', 'muted', 'No entry found. Try the links below.'));
    for (const err of res.errors) out.push(el('div', 'error', err));
    return out;
  }

  // Drop Wiktionary defs that just repeat a Folkets translation ("a house" vs "house").
  function dedupeDefs(group) {
    const trs = new Set(group.senses.flatMap((s) => s.translations).map((t) => t.toLowerCase()));
    return group.defs.filter((d) => !trs.has(d.text.toLowerCase().replace(/^(a|an|the|to)\s+/, '')));
  }

  // "var bor du? (where do you live?)" → {sv: "var bor du?", en: "where do you live?"}
  function toPair(t) {
    const m = t.match(/^(.*?)\s*\((.*)\)$/);
    return m ? { sv: m[1].trim(), en: m[2].trim() } : { sv: t.trim(), en: '' };
  }

  function uniqPairs(pairs) {
    const seen = new Set();
    return pairs.filter((p) => {
      const k = p.sv.toLowerCase();
      if (!p.sv || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  }

  // Swedish text with every form of the word highlighted.
  function highlighted(text, forms) {
    const frag = document.createDocumentFragment();
    for (const tok of text.split(/([\p{L}\p{N}]+)/u)) {
      if (tok && forms.has(tok.toLowerCase())) frag.appendChild(el('mark', null, tok));
      else if (tok) frag.appendChild(document.createTextNode(tok));
    }
    return frag;
  }

  // Two-column table: Swedish | English, one row per pair.
  function pairTable(label, pairs, forms) {
    if (!pairs.length) return null;
    const sec = el('div');
    sec.appendChild(el('div', 'label', label));
    const grid = el('div', 'pairs');
    grid.append(el('div', 'th', 'Swedish'), el('div', 'th', 'English'));
    for (const p of pairs) {
      const sv = el('div', 'sv');
      sv.appendChild(highlighted(p.sv, forms));
      grid.append(sv, el('div', 'en', p.en || '—'));
    }
    sec.appendChild(grid);
    return sec;
  }

  function renderLemma(l, badge, title, maxGroups = 3) {
    const card = el('div', 'card' + (l.isRoot || badge ? ' root' : ''));
    const h = el('div', 'c-head');
    h.appendChild(el('span', 'c-lemma', title || l.display || l.lemma));
    h.appendChild(langTag('sv'));
    if (badge) h.appendChild(el('span', 'badge', badge));
    card.appendChild(h);

    for (const g of l.groups.slice(0, maxGroups)) {
      const box = el('div', 'group');
      if (g.pos && g.pos !== 'other') box.appendChild(el('div', 'pos', g.pos));
      const meaning = el('div', 'meaning');
      meaning.appendChild(langTag('en'));

      const defs = dedupeDefs(g);
      const main = el('ol', 'senses');
      if (g.senses.length) {
        // Folkets translations are the headline meanings.
        for (const s of g.senses.slice(0, 4)) {
          const li = el('li');
          li.appendChild(el('span', 'tr', s.translations.join(', ')));
          // s.note is Swedish-only (e.g. "även avlägsna sig"), so it's not shown.
          main.appendChild(li);
        }
      } else {
        for (const d of defs.slice(0, 3)) main.appendChild(el('li', null, d.text));
      }
      if (main.children.length === 1) main.classList.add('single');
      meaning.appendChild(main);
      box.appendChild(meaning);

      // Everything else goes in a collapsed "More" section.
      const more = el('div', 'more');
      const addList = (label, items, render = (t) => document.createTextNode(t)) => {
        if (!items.length) return;
        const sec = el('div');
        sec.appendChild(el('div', 'label', label));
        const ul = el('ul');
        for (const it of items) {
          const li = el('li');
          li.appendChild(render(it));
          ul.appendChild(li);
        }
        sec.appendChild(ul);
        more.appendChild(sec);
      };
      if (g.inflections) {
        const sec = el('div');
        sec.appendChild(el('div', 'label', 'Inflections'));
        sec.appendChild(el('div', null, g.inflections));
        more.appendChild(sec);
      }
      // (Folkets' Swedish-only definitions are intentionally not shown.)
      if (g.senses.length) addList('Other meanings', defs.slice(0, 4).map((d) => d.text));
      else if (defs.length > 3) addList('More meanings', defs.slice(3, 7).map((d) => d.text));

      // Examples and idioms as one-line "Swedish – English" pairs.
      const wikEx = g.defs
        .filter((d) => d.example && d.example.sv && d.example.en)
        .map((d) => ({ sv: d.example.sv, en: d.example.en }));
      const examples = uniqPairs([...g.examples.map(toPair).filter((p) => p.en), ...wikEx]);
      const forms = new Set(
        [l.lemma, ...(g.inflections ? g.inflections.split(/\s*,\s*/) : [])].map((f) => f.toLowerCase()).filter(Boolean)
      );
      for (const sec of [
        pairTable('Examples', examples.slice(0, 5), forms),
        pairTable('Idioms', uniqPairs(g.idioms.map(toPair)).slice(0, 4), forms),
      ]) {
        if (sec) more.appendChild(sec);
      }

      if (more.childNodes.length) {
        const det = el('details');
        det.appendChild(el('summary', null, 'More'));
        det.appendChild(more);
        box.appendChild(det);
      }
      card.appendChild(box);
    }
    return card;
  }

  // =====================================================================
  // Events
  // =====================================================================

  const isTyping = (t) => t && t.closest && t.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]');

  window.addEventListener(
    'keydown',
    (e) => {
      if (isTyping(e.target)) return;
      if (e.key === 'Escape' && active) {
        e.preventDefault();
        e.stopPropagation();
        deactivate();
      } else if (e.key.toLowerCase() === HOTKEY && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (!getVideo()) return;
        e.preventDefault();
        e.stopPropagation();
        active ? deactivate() : activate();
      }
    },
    true
  );

  // Right-click on the player (outside our UI) also opens lookup mode.
  document.addEventListener(
    'contextmenu',
    (e) => {
      if (active || !e.target.closest || !e.target.closest(PLAYER_SEL)) return;
      if (!currentSubtitle()) return;
      e.preventDefault();
      activate();
    },
    true
  );

  // If playback resumes some other way, or fullscreen toggles, close.
  document.addEventListener(
    'play',
    (e) => {
      if (active && e.target === getVideo()) deactivate(false);
    },
    true
  );
  document.addEventListener('fullscreenchange', () => {
    if (active) deactivate(false);
    if (host) ensureHost();
  });
})();
