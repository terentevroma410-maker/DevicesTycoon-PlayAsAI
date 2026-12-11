// Play as AI – select a starting competitor in Settings > BetterDT > Mods.
BetterDT.register('play-as-ai', (rt) => {
  if (globalThis.__dtPlayAsAI) globalThis.__dtPlayAsAI.dispose();

  const gv = rt.globalVars;
  const SETTINGS_KEY = 'play-as-ai.company';
  const settings = globalThis.BetterDT && globalThis.BetterDT.settings;

  const RATINGS_ARRAY = 'ArrayRatingsCompanies';
  const NAMES_ARRAY = 'ArrayCompanyNames';
  const COUNTRIES_ARRAY = 'ArrayCountries';

  // Layout of ArrayRatingsCompanies (width x 11 x 5), layer z = 0.
  const ROW_NAME_ID = 0;     // index into ArrayCompanyNames
  const ROW_YEAR = 1;        // founding year
  const ROW_END_YEAR = 2;    // closing year
  const ROW_COUNTRY = 3;     // country name
  const ROW_CAPITAL = 4;     // startup capital / rating, in millions
  const ROW_FANS = 6;        // popularity / fans
  const ROW_RATING = 7;      // rating
  const ROW_CATEGORIES = 10; // comma-separated categories

  let appliedCompany = '';
  let lastAttempt = 0;
  let layoutListenerAdded = false;

  function getArray(name) {
    try { return rt.objects[name].getFirstInstance(); } catch { return null; }
  }

  function arrayValue(a, x, y = 0, z = 0) {
    try { return a.getAt(x, y, z); } catch { return undefined; }
  }

  function arraySize(a) {
    return {
      w: Math.max(0, Number(a.width) || 0),
      h: Math.max(1, Number(a.height) || 1),
      d: Math.max(1, Number(a.depth) || 1)
    };
  }

  function toNumber(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
    const n = Number(String(value ?? '').trim().replace(',', '.'));
    return Number.isFinite(n) ? n : NaN;
  }

  function toText(value) {
    return value === undefined || value === null ? '' : String(value).trim();
  }

  function companyNameFromId(names, id) {
    if (!names || !Number.isFinite(id)) return '';
    return toText(arrayValue(names, id, 0, 0));
  }

  function readCompanyAt(ratings, x) {
    return {
      x,
      nameId: toNumber(arrayValue(ratings, x, ROW_NAME_ID, 0)),
      year: toNumber(arrayValue(ratings, x, ROW_YEAR, 0)),
      endYear: toNumber(arrayValue(ratings, x, ROW_END_YEAR, 0)),
      country: toText(arrayValue(ratings, x, ROW_COUNTRY, 0)),
      capital: toNumber(arrayValue(ratings, x, ROW_CAPITAL, 0)),
      fans: toNumber(arrayValue(ratings, x, ROW_FANS, 0)),
      rating: toNumber(arrayValue(ratings, x, ROW_RATING, 0)),
      categories: toText(arrayValue(ratings, x, ROW_CATEGORIES, 0))
    };
  }

  // Settings id format: rating|x|companyNameId|name
  function parseCompanyId(id) {
    const parts = String(id).split('|');
    if (parts.length < 4) return null;
    return { kind: parts[0], x: Number(parts[1]), nameId: Number(parts[2]), name: parts.slice(3).join('|') };
  }

  // ── the company list shown in Settings ───────────────────────────────────────────────────────
  function getCompanies() {
    const ratings = getArray(RATINGS_ARRAY);
    if (!ratings) return [];
    const names = getArray(NAMES_ARRAY);
    const { w } = arraySize(ratings);
    const list = [];

    for (let x = 0; x < w; x++) {
      const c = readCompanyAt(ratings, x);
      const name = companyNameFromId(names, c.nameId);
      if (!name) continue;
      const year = Number.isFinite(c.year) && c.year > 0 ? String(c.year) : '?';
      const country = c.country || '?';
      list.push({
        id: `rating|${x}|${Number.isFinite(c.nameId) ? c.nameId : ''}|${name}`,
        label: `${name} (${country}, ${year})`,
        name,
        country: c.country,
        year: c.year,
        rating: Number.isFinite(c.rating) ? c.rating : 0
      });
    }

    list.sort((a, b) => (b.rating - a.rating) || a.name.localeCompare(b.name));
    return list;
  }

  function findCountryIndex(countries, country) {
    const target = toText(country).toLowerCase();
    if (!target) return -1;
    const { w } = arraySize(countries);
    for (let x = 0; x < w; x++) {
      if (toText(arrayValue(countries, x, 0, 0)).toLowerCase() === target) return x;
    }
    for (let x = 0; x < w; x++) {
      const v = toText(arrayValue(countries, x, 0, 0)).toLowerCase();
      if (v && (v.includes(target) || target.includes(v))) return x;
    }
    return -1;
  }

  // Remove a competitor column, shifting the remaining columns left and shrinking the width.
  function removeCompanyAt(ratings, x) {
    if (!ratings || typeof ratings.setSize !== 'function' || typeof ratings.setAt !== 'function') return false;
    const { w, h, d } = arraySize(ratings);
    if (x < 0 || x >= w) return false;

    for (let cx = x; cx < w - 1; cx++) {
      for (let z = 0; z < d; z++) for (let y = 0; y < h; y++) {
        ratings.setAt(arrayValue(ratings, cx + 1, y, z), cx, y, z);
      }
    }

    // Clear the trailing column on every layer (z = 0..4).
    const last = w - 1;
    for (let z = 0; z < d; z++) for (let y = 0; y < h; y++) {
      try { ratings.setAt(0, last, y, z); } catch { }
    }

    ratings.setSize(w - 1, h, d);
    return true;
  }

  function notifyStarted(name, budget, fans) {
    try {
      const budgetStr = String(budget).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
      const fansStr = String(fans).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
      gv.EditorNotification = 'ON';
      gv.EditorNotificationText = `Новая игра: вы возглавили ${name}\nБюджет: $${budgetStr} | Фанаты: ${fansStr}`;
      if (typeof rt.callFunction === 'function') rt.callFunction('EditorNotification_ON');
    } catch (e) {
      console.warn('[play-as-ai] could not show notification', e);
    }
  }

  // Locate the chosen company's column. Match only by exact nameId or name — no fallback to saved x,
  // because after removal the array shifts and fallback would pick the wrong company.
  function findCompanyColumn(ratings, names, info) {
    const { w } = arraySize(ratings);
    const targetName = toText(info.name).toLowerCase();

    for (let x = 0; x < w; x++) {
      const nameId = toNumber(arrayValue(ratings, x, ROW_NAME_ID, 0));
      const name = companyNameFromId(names, nameId);
      if (Number.isFinite(info.nameId) && Number.isFinite(nameId) && nameId === info.nameId) return x;
      if (targetName && name && name.toLowerCase() === targetName) return x;
    }
    return -1;
  }

  // Replace on-screen text that still shows the previous company name.
  function replaceTextObjects(oldName, newName) {
    if (!oldName || oldName === newName) return;
    let instances = [];
    try {
      const textObj = rt.objects.Text;
      instances = textObj && typeof textObj.getAllInstances === 'function' ? textObj.getAllInstances() : [];
    } catch (e) {
      console.warn('[play-as-ai] could not read text objects', e);
      return;
    }
    for (const inst of instances) {
      try {
        const txt = String(inst.text);
        if (txt === oldName || txt === 'My Company') inst.text = newName;
      } catch { }
    }
  }

  function isMainGameLayout() {
    try {
      const name = rt.layout?.name || '';
      return !/MENU|NEW|CREATE|COMPANY|SETTINGS|LOAD|INTRO/i.test(name);
    } catch {
      return false;
    }
  }

  // Year-based scaling coefficient for starting values (powerful corporate balance).
  function getYearCoefficient() {
    const year = Number(gv.Year);
    if (!Number.isFinite(year)) return 1;
    if (year <= 2009) return 1.0;
    if (year <= 2014) return 2.5;
    if (year <= 2019) return 5.0;
    return 12.0;
  }

  function applySelectedCompany(id) {
    const info = parseCompanyId(id);
    const ratings = getArray(RATINGS_ARRAY);
    if (!info || !ratings) return false;

    const names = getArray(NAMES_ARRAY);
    const x = findCompanyColumn(ratings, names, info);
    if (x < 0) return false;

    const c = readCompanyAt(ratings, x);
    const name = companyNameFromId(names, c.nameId) || info.name;
    if (!name) return false;

    const previousName = String(gv.CompanyName || '');

    // 1. Company name.
    gv.CompanyName = name;

    // 2. Country id – look the country up in ArrayCountries (y = 0).
    const countries = getArray(COUNTRIES_ARRAY);
    if (countries && c.country) {
      const countryId = findCountryIndex(countries, c.country);
      if (countryId >= 0) gv.CompanyCountryID = countryId;
    }

    // 3. Startup budget – powerful corporate balance.
    const capitalM = Number.isFinite(c.capital) ? c.capital : 0;
    const yearCoeff = getYearCoefficient();
    const finalBudget = Math.max(150000000, Math.round(Math.max(capitalM, 20) * 10000000 * yearCoeff));
    gv.Budget = finalBudget;
    gv.CompanyCountryAddBudget = 0;

    // 4. Fans – powerful corporate balance.
    const fanKeys = Object.keys(gv).filter(k => /Fan|Subs/i.test(k));
    const finalFans = Math.max(2000000, Math.round((Number.isFinite(c.fans) ? c.fans : 25) * 150000 * yearCoeff));
    for (const k of fanKeys) gv[k] = finalFans;

    // 5. Rating.
    const ratingKeys = Object.keys(gv).filter(k => /^(?:Company|My)?Rating$/i.test(k));
    const ratingValue = Number.isFinite(c.rating) ? c.rating : 20;
    for (const k of ratingKeys) gv[k] = ratingValue;

    // 6. ResearchCoins – powerful corporate balance.
    const finalResearchCoins = Math.max(1000, Math.round(ratingValue * 80 * yearCoeff));
    gv.ResearchCoins = Math.max(Number(gv.ResearchCoins) || 0, finalResearchCoins);

    // 7. Refresh interface text objects that still show the old name or 'My Company'.
    replaceTextObjects(previousName, name);

    // 8. Drop the chosen company from the competitors table (no duplicate on the market).
    removeCompanyAt(ratings, x);

    // 9. Notify the player with final values.
    notifyStarted(name, finalBudget, finalFans);
    return true;
  }

  function applyNow() {
    const id = String(settings.get(SETTINGS_KEY) || '');
    if (!id) return false;
    return applySelectedCompany(id);
  }

  function tick() {
    if (!settings) return;

    const budget = Number(gv.Budget);
    const currentName = String(gv.CompanyName || '');

    // Back in main menu (no active game) – reset for future start.
    if (!Number.isFinite(budget) || budget <= 0 || currentName === '') {
      appliedCompany = '';
    }
  }

  // Listen for layout changes (like hire-tools.js) to apply company when entering the main game screen
  function onLayoutStart() {
    if (!settings) return;
    const id = String(settings.get(SETTINGS_KEY) || '');
    if (!id || appliedCompany === id) return;
    if (!isMainGameLayout()) return;

    // Initial apply after game finishes generating new game and adding country bonus.
    setTimeout(() => {
      if (applySelectedCompany(id)) {
        appliedCompany = id;
        console.info('[play-as-ai] applied company on layout start', id);

        // Re-verify after 1.5s in case the game overwrote our values.
        setTimeout(() => {
          const info = parseCompanyId(id);
          const ratings = getArray(RATINGS_ARRAY);
          const names = getArray(NAMES_ARRAY);
          if (!info || !ratings || !names) return;
          const x = findCompanyColumn(ratings, names, info);
          if (x < 0) return;
          const c = readCompanyAt(ratings, x);
          const name = companyNameFromId(names, c.nameId) || info.name;
          const yearCoeff = getYearCoefficient();
          const capitalM = Number.isFinite(c.capital) ? c.capital : 0;
          const finalBudget = Math.max(150000000, Math.round(Math.max(capitalM, 20) * 10000000 * yearCoeff));
          const finalFans = Math.max(2000000, Math.round((Number.isFinite(c.fans) ? c.fans : 25) * 150000 * yearCoeff));
          const ratingValue = Number.isFinite(c.rating) ? c.rating : 20;
          const finalResearchCoins = Math.max(1000, Math.round(ratingValue * 80 * yearCoeff));

          // If game overwrote our values, restore them (without removing from array again).
          if (gv.CompanyName !== name || Number(gv.Budget) !== finalBudget) {
            gv.CompanyName = name;
            gv.Budget = finalBudget;
            gv.CompanyCountryAddBudget = 0;
            const fanKeys = Object.keys(gv).filter(k => /Fan|Subs/i.test(k));
            for (const k of fanKeys) gv[k] = finalFans;
            const ratingKeys = Object.keys(gv).filter(k => /^(?:Company|My)?Rating$/i.test(k));
            for (const k of ratingKeys) gv[k] = ratingValue;
            gv.ResearchCoins = Math.max(Number(gv.ResearchCoins) || 0, finalResearchCoins);
            replaceTextObjects(String(gv.CompanyName || ''), name);
            console.info('[play-as-ai] re-verified and restored company values');
          }
        }, 1500);
      }
    }, 600);
  }

  if (!layoutListenerAdded) {
    rt.addEventListener('afteranylayoutstart', onLayoutStart);
    layoutListenerAdded = true;
  }

  rt.addEventListener('tick', tick);
  globalThis.__dtPlayAsAI = {
    getCompanies,
    applyNow,
    dispose() {
      rt.removeEventListener('tick', tick);
      rt.removeEventListener('afteranylayoutstart', onLayoutStart);
      layoutListenerAdded = false;
    }
  };
});
