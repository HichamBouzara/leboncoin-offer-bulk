// content.js — LBC bulk scraper (storage.local + SPA-aware) + Floating Progress HUD
// Start by clicking the extension icon on a /recherche page.
// background.js should set chrome.storage.local { lbc_active: "1" } and dispatch "lbc-kick".

(() => {
  if (!location.hostname.includes("leboncoin.fr")) return;

  // ----- storage helpers (local = resistant to site scripts) -----
  const L = chrome.storage.local;
  const G = async (k, d=null) => (await L.get(k))[k] ?? d;
  const S = async (k, v) => L.set({ [k]: v });
  const M = async (obj)   => L.set(obj);
  const R = async (keys)  => L.remove(keys);

  // ----- keys -----
  const K = {
    ACTIVE: "lbc_active",  // "1" when user clicked
    MODE:   "lbc_mode",    // "collect" | "details"
    START:  "lbc_start",
    PAGES:  "lbc_pages",
    PIDX:   "lbc_pidx",
    DATA:   "lbc_data",
    QUEUE:  "lbc_queue"
  };

  // ----- config -----
  const MAX_PAGES = Infinity; // set to 2–3 for testing
  const MAX_ADS   = Infinity; // set to 30–50 for testing

  // ----- small utils -----
  const normalize = s => (s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  const toNum     = s => { if (!s) return null; const n = String(s).replace(/[^\d]/g, ""); return n ? Number(n) : null; };
  const pad       = n => String(n).padStart(2, "0");
  const nowName   = () => { const d=new Date(); return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}-${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
  const isResults = () => /\/recherche(\?|$)/.test(location.pathname);
  const wait      = ms => new Promise(r => setTimeout(r, ms));
  const waitFor   = (probe, { timeout=20000, interval=150 }={}) => new Promise(res=>{
    const t0=performance.now(); const tick=()=>{ const v=probe(); if(v) return res(v);
      if(performance.now()-t0>=timeout) return res(null); setTimeout(tick, interval); };
    tick();
  });

  async function tryAcceptConsent() {
    const labels = ["Tout accepter", "Accepter", "J'accepte"];
    const btns = [...document.querySelectorAll("button,[role='button']")];
    const hit = btns.find(b => labels.some(t => (b.innerText||"").toLowerCase().includes(t.toLowerCase())));
    if (hit) { hit.click(); await wait(500); }
  }

  // ----- URL change watcher (SPA) -----
  let lastHref = location.href;
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      document.dispatchEvent(new CustomEvent("lbc-kick"));
    }
  }, 300);

  // ----- robust link finder -----
  function findAdUrlFromMarker(marker) {
    const article = marker.closest("article") || marker.parentElement?.closest?.("article");
    const candidates = [];
    if (article) candidates.push(...article.querySelectorAll("a[href]"));
    candidates.push(...marker.querySelectorAll("a[href]"));
    const prefer = candidates.find(a =>
      a.getAttribute("data-qa-id") === "aditem_container" ||
      a.getAttribute("data-test-id") === "adcard-link" ||
      /leboncoin\.fr\//.test(a.href)
    );
    return (prefer?.href || candidates[0]?.href || null);
  }

  // ----- scrape one results page -----
  function scrapeListPage() {
    const out = [];

    const brandsBtn = document.querySelector("button[aria-label='Ouvrir le filtre Marque']");
    const modelsBtn = document.querySelector("button[aria-label='Ouvrir le filtre Modèle']");
    const brandList = brandsBtn?.title ? brandsBtn.title.split(",").map(s => normalize(s).toLowerCase()) : [];
    const modelList = modelsBtn?.title ? modelsBtn.title.split(",").map(s => normalize(s).toLowerCase()) : [];

    const cards = document.querySelectorAll("[data-test-id='big-picture-vehicles']");
    cards.forEach(marker => {
      const url = findAdUrlFromMarker(marker);
      if (!url) return;

      const title = marker.querySelector("[data-test-id='adcard-title']")?.textContent?.trim() || null;
      const priceText  = (marker.parentElement?.querySelector("p[data-test-id='price']") ||
                          marker.querySelector("p[data-test-id='price']"))?.textContent?.trim() || null;
      const priceValue = toNum(priceText);

      let sellerType = "particulier";
      const proTag = marker.parentElement?.querySelector("[data-spark-component='tag']") ||
                     marker.querySelector("[data-spark-component='tag']");
      if (proTag && /pro/i.test(proTag.textContent)) sellerType = "pro";
      const srSeller = marker.parentElement?.querySelector("p.sr-only") || marker.querySelector("p.sr-only");
      if (/vendeur professionnel/i.test(srSeller?.textContent || "")) sellerType = "pro";

      let year=null, mileageKm=null, fuel=null, gearbox=null;
      const paramsLight = marker.parentElement?.querySelector("[data-test-id='ad-params-light']") ||
                          marker.querySelector("[data-test-id='ad-params-light']");
      if (paramsLight) {
        const parts = paramsLight.textContent.split("·").map(s => normalize(s)).filter(Boolean);
        parts.forEach(p => {
          const low = p.toLowerCase();
          if (!year && /^\d{4}$/.test(p)) year = Number(p);
          else if (!mileageKm && /\d/.test(low) && /km/.test(low)) mileageKm = toNum(p);
          else if (!fuel && /(essence|diesel|electrique|électrique|hybride|gpl|ethanol|éthanol)/i.test(low)) fuel = p;
          else if (!gearbox && /(auto|manuelle|bo[iî]te|bva|bvm)/i.test(low)) gearbox = p;
        });
      }
      if (srSeller) {
        const txt = srSeller.textContent;
        const y = txt.match(/Année:\s*"?(\d{4})"?/i);
        const km = txt.match(/Kilométrage:\s*"?([\d\s.]+)\s*km"?/i);
        const fu = txt.match(/Carburant:\s*"?([^".]+)"?/i);
        const gb = txt.match(/Bo[îi]te de vitesse:\s*"?([^".]+)"?/i);
        if (y && !year) year = Number(y[1]);
        if (km && !mileageKm) mileageKm = toNum(km[1]);
        if (fu && !fuel) fuel = normalize(fu[1]);
        if (gb && !gearbox) gearbox = normalize(gb[1]);
      }

      const postcode = (() => {
        const locEl = marker.parentElement?.querySelector("[data-test-id='item_address'], p[aria-label^='Située à']") ||
                      marker.querySelector("[data-test-id='item_address'], p[aria-label^='Située à']");
        const txt = locEl?.getAttribute?.("aria-label") || locEl?.textContent || "";
        const m = txt.match(/\b(\d{5})\b/);
        return m ? m[1] : null;
      })();

      let brand=null, model=null;
      const normTitle = normalize(title || "").toLowerCase();
      if (brandList.length) brand = brandList.find(b => normTitle.includes(b)) || null;
      if (modelList.length) model = modelList.find(m => normTitle.includes(m)) || null;

      out.push({ url, title, priceText, priceValue, sellerType, year, mileageKm, fuel, gearbox, postcode, brand, model });
    });

    return out;
  }

  function getResultPages() {
    const links = [...document.querySelectorAll("a[data-spark-component=pagination-item][href]")]
      .map(a => new URL(a.href, location.href).toString());
    const seen = new Set();
    const ordered = links.filter(u => (seen.has(u) ? false : seen.add(u)));
    const cur = location.href.split("#")[0];
    if (!ordered.length || ordered[0] !== cur) ordered.unshift(cur);
    return ordered.slice(0, Number.isFinite(MAX_PAGES) ? MAX_PAGES : ordered.length);
  }

  // ----- scrape detail page -----
  async function scrapeDetailPage() {
    await tryAcceptConsent();
    window.scrollTo(0, 400);

    const descNode = await waitFor(() =>
      document.querySelector("[data-qa-id='adview_description']") ||
      document.querySelector("[data-qa-id='adview_description_container']") ||
      document.querySelector("[data-qa-id='adview_content']")
    , { timeout: 20000 });

    let description = null;
    if (descNode) {
      const txt = descNode.innerText?.trim();
      if (txt && txt.length > 10) description = txt;
    }

    if (!description) {
      const scripts = [...document.querySelectorAll('script[type="application/ld+json"]')];
      for (const s of scripts) {
        try {
          const obj = JSON.parse(s.textContent || "{}");
          const arr = Array.isArray(obj) ? obj : [obj];
          for (const node of arr) {
            if (node && typeof node === "object" && node.description) {
              const t = String(node.description).trim();
              if (t) { description = t; break; }
            }
          }
          if (description) break;
        } catch {}
      }
    }

    if (!description) {
      const og = document.querySelector('meta[property="og:description"]')?.content?.trim();
      if (og && og.length > 10) description = og;
    }

    const title = document.querySelector("h1, [data-qa-id='adview_title']")?.textContent?.trim() || null;
    const sellerName =
      document.querySelector("[data-qa-id='adview_profile_card'] [data-qa-id='adview_profile_username']")?.textContent?.trim() ||
      document.querySelector("[data-qa-id='profile_link']")?.textContent?.trim() ||
      null;

    return { description, titleDetail: title, sellerName };
  }

  // ----- final download -----
  function downloadAndClear(data) {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement("a"), { href: url, download: `scraped_articles_${nowName()}.json` });
    document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
    R(Object.values(K)).catch(()=>{});
    console.log("[LBC] Finished. Downloaded JSON with", (data||[]).length, "items.");
  }

  // =========================
  // Floating HUD (progress UI)
  // =========================
  let hud = null, hudShadow = null, hudEls = {};
  function mountHUD() {
    if (document.getElementById("lbc-hud-root")) return;
    hud = document.createElement("div");
    hud.id = "lbc-hud-root";
    Object.assign(hud.style, {
      position: "fixed", bottom: "16px", right: "16px", zIndex: "2147483647",
      width: "320px", maxWidth: "90vw", fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    });
    hudShadow = hud.attachShadow({ mode: "open" });
    hudShadow.innerHTML = `
      <style>
        :host { all: initial; }
        .card {
          box-sizing: border-box;
          background: rgba(20,22,25,.92);
          color: #f3f5f7;
          padding: 12px 12px 10px;
          border-radius: 12px;
          box-shadow: 0 8px 24px rgba(0,0,0,.35);
          font-size: 13px;
          line-height: 1.3;
        }
        .row { display:flex; align-items:center; justify-content:space-between; gap:8px; }
        .phase { font-weight: 600; font-size: 13px; }
        .muted { color:#b7c0c8; }
        .progress {
          position: relative; height: 8px; width: 100%;
          background: #2a2f36; border-radius: 999px; overflow:hidden; margin: 8px 0 6px;
        }
        .bar { height:100%; width:0%; background:#4caf50; transition: width .2s ease; }
        .stats { display:grid; grid-template-columns: 1fr 1fr; gap:4px; margin-top:4px; }
        .stats div { color:#cbd5dc; }
        button.stop {
          margin-top: 10px; width:100%;
          background: #e53935; color:white; border:0; border-radius: 9px;
          padding: 8px 10px; font-weight:600; cursor:pointer;
        }
        button.stop:hover { filter: brightness(1.05); }
        .tiny { font-size:11px; color:#98a2ab; margin-top:6px; text-align:right; }
      </style>
      <div class="card" role="region" aria-label="Leboncoin scraper status">
        <div class="row">
          <div class="phase" id="phase">Ready</div>
          <div class="muted" id="counts"></div>
        </div>
        <div class="progress" aria-label="Progress" role="progressbar" aria-valuemin="0" aria-valuemax="100">
          <div class="bar" id="bar"></div>
        </div>
        <div class="stats">
          <div id="s1">—</div>
          <div id="s2" style="text-align:right">—</div>
        </div>
        <button class="stop" id="stop">Stop & Download</button>
        <div class="tiny" id="note">LBC bulk scraper</div>
      </div>
    `;
    hudEls = {
      phase: hudShadow.getElementById("phase"),
      counts: hudShadow.getElementById("counts"),
      bar: hudShadow.getElementById("bar"),
      s1: hudShadow.getElementById("s1"),
      s2: hudShadow.getElementById("s2"),
      stop: hudShadow.getElementById("stop"),
      note: hudShadow.getElementById("note"),
      progressRegion: hudShadow.querySelector(".progress")
    };
    hudEls.stop.addEventListener("click", async () => {
      try {
        hudEls.phase.textContent = "Stopping…";
        hudEls.note.textContent = "Preparing download…";
        const data = await G(K.DATA, []);
        await M({ [K.ACTIVE]: "0" }); // flip off
        await R([K.MODE, K.QUEUE, K.PAGES, K.PIDX]); // clear workflow state
        downloadAndClear(data); // download partial results
        hudEls.phase.textContent = "Stopped";
        hudEls.counts.textContent = "";
        hudEls.bar.style.width = "0%";
        hudEls.s1.textContent = "Download saved";
        hudEls.s2.textContent = "";
        hudEls.note.textContent = "Click extension icon to start again";
      } catch (e) {
        console.error(e);
      }
    });
    document.documentElement.appendChild(hud);
  }

  async function refreshHUD() {
    try {
      const [active, mode, pages, pidx, data, queue] = await Promise.all([
        G(K.ACTIVE, "0"), G(K.MODE, null), G(K.PAGES, []), G(K.PIDX, 0), G(K.DATA, []), G(K.QUEUE, [])
      ]);
      const totalPages = (pages||[]).length || 0;
      const totalAds = (data||[]).filter(d => d.url).length;
      const remaining = (queue||[]).length;
      const doneDetails = Math.max(totalAds - remaining, 0);

      let phase = "Idle";
      let counts = "";
      let percent = 0;
      let stat1 = "", stat2 = "";

      if (active !== "1") {
        phase = "Idle";
        counts = "";
        percent = 0;
        stat1 = "Click the extension icon to start";
        stat2 = "";
      } else if (mode === "collect") {
        phase = "Collecting pages";
        const cur = Number(pidx) || 0;
        percent = totalPages ? Math.min(100, Math.round((cur/totalPages)*100)) : 10;
        counts = totalPages ? `${Math.min(cur,totalPages)}/${totalPages} pages` : "Scanning…";
        stat1 = `Ads found: ${totalAds}`;
        stat2 = `Queue: ${remaining}`;
      } else if (mode === "details") {
        phase = "Scraping details";
        percent = totalAds ? Math.round((doneDetails/totalAds)*100) : 0;
        counts = `${doneDetails}/${totalAds} ads`;
        stat1 = `Remaining: ${remaining}`;
        stat2 = `Total collected: ${totalAds}`;
      } else {
        phase = "Initializing…";
        counts = "";
        percent = 5;
        stat1 = "";
        stat2 = "";
      }

      hudEls.phase.textContent = phase;
      hudEls.counts.textContent = counts;
      hudEls.bar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
      hudEls.progressRegion.setAttribute("aria-valuenow", String(percent));
      hudEls.s1.textContent = stat1;
      hudEls.s2.textContent = stat2;
    } catch (e) {
      console.error("[LBC] HUD refresh error", e);
    }
  }

  // keep HUD in sync on storage mutations and SPA jumps
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (!hud) return;
    refreshHUD();
  });
  document.addEventListener("lbc-kick", () => { if (hud) refreshHUD(); });

  // ----- main state machine -----
  async function run() {
    mountHUD();
    await refreshHUD();

    const active = await G(K.ACTIVE, "0");
    if (active !== "1") return;

    let mode  = await G(K.MODE);
    let start = await G(K.START);
    let pages = await G(K.PAGES);
    let pidx  = Number(await G(K.PIDX, 0));
    let data  = await G(K.DATA, []);
    let queue = await G(K.QUEUE, []);

    if (!mode) {
      if (!isResults()) { console.warn("[LBC] Start from a /recherche page."); return; }
      // wait for render
      await waitFor(() =>
        document.querySelectorAll("[data-test-id='big-picture-vehicles']").length > 0 ||
        document.querySelector("[data-spark-component='pagination-item']")
      );
      mode  = "collect";
      start = location.href.split("#")[0];
      pages = getResultPages();
      pidx  = 0;
      data  = [];
      queue = [];
      await M({ [K.MODE]:mode, [K.START]:start, [K.PAGES]:pages, [K.PIDX]:pidx, [K.DATA]:data, [K.QUEUE]:queue });
      console.log("[LBC] Start COLLECT. Pages:", pages);
      refreshHUD();
    }

    if (mode === "collect") {
      if (!isResults()) { console.log("[LBC] Not on results; going back."); location.href = start; return; }

      await waitFor(() =>
        document.querySelectorAll("[data-test-id='big-picture-vehicles']").length > 0 ||
        document.querySelector("[data-spark-component='pagination-item']")
      );

      let chunk = scrapeListPage();
      if (!chunk || chunk.length === 0) {
        console.warn("[LBC] No ads yet — retrying this page.");
        await wait(800); window.scrollTo(0, 400); await wait(400);
        chunk = scrapeListPage();
        if (!chunk || chunk.length === 0) { console.warn("[LBC] Still no ads, holding."); return; }
      }

      const seen = new Set(data.map(d => d.url));
      for (const item of chunk) if (item.url && !seen.has(item.url)) { data.push(item); seen.add(item.url); }

      let urls = data.map(d => d.url).filter(Boolean);
      if (Number.isFinite(MAX_ADS)) urls = urls.slice(0, MAX_ADS);
      queue = urls.slice();

      await M({ [K.DATA]:data, [K.QUEUE]:queue });

      console.log(`[LBC] COLLECT ${pidx+1}/${pages.length} -> +${chunk.length}; total ${data.length}`);
      refreshHUD();

      pidx += 1; await S(K.PIDX, pidx);
      if (pidx < pages.length && queue.length < MAX_ADS) {
        const next = pages[pidx];
        setTimeout(() => {
          // stop-safe navigation
          G(K.ACTIVE, "0").then(v => { if (v === "1") location.href = next; });
        }, 350);
        return;
      }

      await S(K.MODE, "details");
      refreshHUD();
      const first = queue[0];
      if (first) {
        console.log("[LBC] → DETAILS", first);
        setTimeout(() => {
          G(K.ACTIVE, "0").then(v => { if (v === "1") location.href = first; });
        }, 400);
      } else {
        console.warn("[LBC] No ads queued; not downloading. Will wait for render/retry.");
      }
      return;
    }

    if (mode === "details") {
      const current = location.href.split("#")[0];
      const idxQ = queue.indexOf(current);

      if (idxQ !== -1) {
        const details = await scrapeDetailPage();
        const di = data.findIndex(d => d.url && d.url.split("#")[0] === current);
        if (di !== -1) data[di] = { ...data[di], ...details };
        else data.push({ url: current, ...details });
        await S(K.DATA, data);
        queue.splice(idxQ, 1);
        await S(K.QUEUE, queue);
        console.log(`[LBC] DETAILS scraped. Remaining: ${queue.length}`);
        refreshHUD();
      }

      const nextAd = queue[0];
      if (nextAd) {
        setTimeout(() => {
          G(K.ACTIVE, "0").then(v => { if (v === "1") location.href = nextAd; });
        }, 350);
      } else {
        downloadAndClear(data);
        refreshHUD();
      }
      return;
    }

    // If we ever get here, don't finalize early—reset mode based on page:
    if (isResults()) {
      await R([K.MODE]); // force re-init on results
      document.dispatchEvent(new CustomEvent("lbc-kick"));
    } else {
      // on a detail page with no mode, try to continue details if we have a queue
      if ((queue||[]).length) { await S(K.MODE, "details"); document.dispatchEvent(new CustomEvent("lbc-kick")); }
    }
  }

  // re-run hooks
  document.addEventListener("lbc-kick", () => { run().catch(console.error); });
  mountHUD();
  refreshHUD();
  run().catch(console.error);
})();
