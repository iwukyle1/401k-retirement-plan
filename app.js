(() => {
  const $ = (id) => document.getElementById(id);
  const KEY = "qls-401k-v1";
  const money = (n) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
  const cents = (n) => Math.round(n * 100);
  const shareFmt = (n) => (Number.isInteger(n) ? String(n) : n.toLocaleString("en-US", { maximumFractionDigits: 3 }));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function fmtDate(iso, withWeekday) {
    const [y, m, d] = iso.split("-").map(Number);
    const opts = { year: "numeric", month: "long", day: "numeric" };
    if (withWeekday) opts.weekday = "long";
    return new Date(y, m - 1, d).toLocaleDateString("en-US", opts);
  }

  let D = null; // price data
  let S = null; // student state
  let list = []; // searchable companies
  let selected = null; // ticker currently shown in the quote box
  let activeIdx = -1;

  const load = () => { try { return JSON.parse(localStorage.getItem(KEY)); } catch (e) { return null; } };
  let savedTimer = null;
  const save = () => {
    let ok = true;
    try { localStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { ok = false; }
    const n = document.getElementById("savedNote");
    if (n) {
      n.textContent = ok ? "✓ Saved" : "⚠️ Not saved on this device — use a save code";
      n.classList.toggle("bad", !ok);
      n.classList.add("pulse");
      clearTimeout(savedTimer);
      savedTimer = setTimeout(() => n.classList.remove("pulse"), 900);
    }
  };

  // ---------- save codes (move work between devices) ----------
  const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const unb64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  async function pipe(bytes, stream) {
    const out = new Response(new Blob([bytes]).stream().pipeThrough(stream));
    return new Uint8Array(await out.arrayBuffer());
  }
  // Remember graded portfolios in this browser, so loading an older save code can't unlock them.
  const LOCKS = "qls-401k-locks";
  const sigOf = (st) => (st.picks || []).map((p) => `${p.t}x${p.shares}`).sort().join(",") + `|${st.tradeDate}|${st.mmf ? 1 : 0}`;
  function rememberLock() {
    try {
      const all = JSON.parse(localStorage.getItem(LOCKS) || "{}");
      all[sigOf(S)] = { final: S.final, ans: S.ans, cmpAns: S.cmpAns, showAnswers: S.showAnswers, cmpShow: S.cmpShow };
      localStorage.setItem(LOCKS, JSON.stringify(all));
    } catch (e) { /* storage blocked */ }
  }
  function applyKnownLock(st) {
    try {
      const rec = JSON.parse(localStorage.getItem(LOCKS) || "{}")[sigOf(st)];
      if (rec && !st.locked) Object.assign(st, rec, { locked: true, phase: "results" });
    } catch (e) { /* ignore */ }
    return st;
  }
  async function makeCode() {
    const json = new TextEncoder().encode(JSON.stringify(S));
    if (window.CompressionStream) return "401K2-" + b64url(await pipe(json, new CompressionStream("deflate-raw")));
    let s = ""; json.forEach((b) => (s += String.fromCharCode(b)));
    return "401K1-" + btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  async function readCode(code) {
    code = String(code || "").replace(/\s+/g, "");
    const m = code.match(/^401K([12])-(.+)$/);
    if (!m) throw new Error("bad");
    const bytes = unb64url(m[2]);
    const raw = m[1] === "2" ? await pipe(bytes, new DecompressionStream("deflate-raw")) : bytes;
    const obj = JSON.parse(new TextDecoder().decode(raw));
    if (!obj || obj.v !== 1 || !Array.isArray(obj.picks)) throw new Error("bad");
    return obj;
  }

  function fresh() {
    return { v: 1, name: "", snap: snapId(D), startDate: D.start_date, tradeDate: D.trade_date, budget: D.budget, phase: "pick", picks: [], mmf: false };
  }

  // ---------- price snapshots ----------
  // The site gets new prices every day. A student who has started keeps the prices from the day
  // they began (saved in data/archive/), so their numbers never change in the middle of the assignment.
  let LATEST = null;
  const snapId = (d) => d.snap || `${d.trade_date}_${d.as_of}`;
  const LEGACY_SNAP = "2021-12-09_2026-12-08"; // work started before snapshots were kept
  function setData(d) {
    D = d;
    list = Object.entries(D.stocks).map(([t, s]) => ({ t, n: s.n, a: s.a, nl: s.n.toLowerCase(), al: (s.a || "").toLowerCase() }));
    const mm = D.money_market;
    $("dataNote").innerHTML = `Stock prices are closing prices from Yahoo Finance as of ${fmtDate(D.as_of)}. Share counts include stock splits and reinvested dividends (each dividend buys more shares at that day's closing price). ` +
      (mm && mm.source ? `Money market growth is estimated from the ${esc(mm.source)}. ` : "") +
      `For classroom learning only — not investment advice.`;
  }
  async function dataFor(state) {
    const want = state.snap || (state.tradeDate === "2021-12-09" ? LEGACY_SNAP : null);
    if (!want || want === snapId(LATEST)) return LATEST;
    const r = await fetch(`data/archive/${want}.json`, { cache: "force-cache" });
    if (!r.ok) throw new Error("snapshot missing");
    return r.json();
  }

  const budgetC = () => cents(S.budget);
  const spentC = () => S.picks.reduce((a, p) => a + cents(p.p0) * p.shares, 0);
  const remainingC = () => budgetC() - spentC();
  const owned = (t) => S.picks.find((p) => p.t === t);

  // ---------- size (market cap) + sector ----------
  function capOf(t) {
    const s = D.stocks[t];
    if (!s || s.c0 == null) return null;
    return s.c0 >= 10 ? "large" : s.c0 >= 2 ? "mid" : "small";
  }
  const CAP_NAME = { large: "Large cap", mid: "Mid cap", small: "Small cap" };
  const capPill = (t) => { const c = capOf(t); return c ? `<span class="cap cap-${c}">${CAP_NAME[c]}</span>` : `<span class="muted">—</span>`; };
  const sectorOf = (t) => (D.stocks[t] && D.stocks[t].sec) || "";
  function capWords(t) {
    const s = D.stocks[t];
    if (!s || s.c0 == null) return "";
    const v = s.c0 >= 1 ? `$${s.c0 >= 100 ? Math.round(s.c0).toLocaleString("en-US") : s.c0.toFixed(1)} billion` : `$${Math.round(s.c0 * 1000)} million`;
    return `${CAP_NAME[capOf(t)]} — the whole company was worth about ${v}`;
  }

  // ---------- ideas for students who are stuck ----------
  function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
    return arr;
  }
  function pickIdeas(cap, howMany) {
    // spread the ideas across different sectors
    const bySector = {};
    shuffle(Object.keys(D.stocks).filter((t) => capOf(t) === cap && !owned(t))).forEach((t) => {
      const k = sectorOf(t) || "Other";
      (bySector[k] = bySector[k] || []).push(t);
    });
    const groups = shuffle(Object.values(bySector));
    const out = [];
    while (out.length < howMany && groups.some((g) => g.length)) {
      for (const g of groups) { if (g.length && out.length < howMany) out.push(g.shift()); }
    }
    return out;
  }
  let ideasMode = "size";
  function sectorPicks(sec, howMany) {
    const remain = remainingC();
    const pool = shuffle(Object.keys(D.stocks).filter((t) => D.stocks[t].sec === sec && !owned(t)));
    const pick = [];
    ["large", "mid", "small"].forEach((cap) => { const t = pool.find((x) => capOf(x) === cap && !pick.includes(x)); if (t) pick.push(t); });
    pool.sort((x, y) => (cents(D.stocks[x].p0) <= remain ? 0 : 1) - (cents(D.stocks[y].p0) <= remain ? 0 : 1));
    for (const t of pool) { if (pick.length >= howMany) break; if (!pick.includes(t)) pick.push(t); }
    return pick.slice(0, howMany);
  }
  function sectorCard(sec, howMany) {
    const pick = sectorPicks(sec, howMany);
    return `<div class="missed-sector"><h4>${esc(sec)}</h4><p class="muted small">${esc(SECTOR_INFO[sec] || "")}</p>` +
      (pick.length ? pick.map((t) => `<button type="button" class="idea" data-t="${esc(t)}"><b>${esc(D.stocks[t].n)}</b><span>${capOf(t) ? CAP_NAME[capOf(t)] + " · " : ""}${money(D.stocks[t].p0)}</span></button>`).join("") : `<p class="muted small">You already own every company we have here.</p>`) +
      `</div>`;
  }
  function allSectors() {
    return [...new Set(Object.values(D.stocks).map((s) => s.sec).filter(Boolean))].sort();
  }
  function renderIdeas() {
    setTimeout(() => linkTerms($("ideas")), 0);
    document.querySelectorAll("#ideas .tab").forEach((b) => b.classList.toggle("active", b.dataset.mode === ideasMode));
    $("ideasBySize").hidden = ideasMode !== "size";
    $("ideasBySector").hidden = ideasMode !== "sector";
    if (ideasMode === "sector") {
      $("ideasSectorGrid").innerHTML = allSectors().map((sec) => sectorCard(sec, 4)).join("");
      return;
    }
    [["large", "ideasLarge"], ["mid", "ideasMid"], ["small", "ideasSmall"]].forEach(([cap, id]) => {
      const list = pickIdeas(cap, 8);
      $(id).innerHTML = list.length
        ? list.map((t) => `<button type="button" class="idea" data-t="${esc(t)}"><b>${esc(D.stocks[t].n)}</b><span>${esc(sectorOf(t))} · ${money(D.stocks[t].p0)}</span></button>`).join("")
        : `<p class="muted small">None to show.</p>`;
    });
  }

  // ---------- search ----------
  function search(q) {
    q = q.trim().toLowerCase();
    if (!q) return [];
    const out = [];
    for (const c of list) {
      let score = -1;
      if (c.t.toLowerCase() === q) score = 0;
      else if (c.nl.startsWith(q)) score = 1;
      else if (c.t.toLowerCase().startsWith(q)) score = 2;
      else if (c.nl.includes(q)) score = 3;
      else if (c.al.includes(q)) score = 4;
      if (score >= 0) out.push([score, c]);
    }
    out.sort((a, b) => a[0] - b[0] || a[1].n.localeCompare(b[1].n));
    return out.slice(0, 8).map((x) => x[1]);
  }

  function showSuggestions() {
    const box = $("suggestions");
    const q = $("search").value;
    const res = search(q);
    activeIdx = res.length ? 0 : -1;
    if (!q.trim()) { box.hidden = true; return; }
    if (!res.length) {
      box.innerHTML = `<li class="none">No match. Try a different spelling, or click "Stuck? See example companies" below.</li>`;
    } else {
      box.innerHTML = res.map((c, i) =>
        `<li data-t="${esc(c.t)}" class="${i === 0 ? "active" : ""}"><span>${esc(c.n)}${c.a ? ` <span class="sym">(${esc(c.a)})</span>` : ""}</span><span class="sym">${esc(c.t)}${owned(c.t) ? " · owned" : ""}</span></li>`).join("");
    }
    box.hidden = false;
  }

  function choose(t) {
    selected = t;
    $("suggestions").hidden = true;
    $("search").value = D.stocks[t].n;
    renderQuote();
  }

  function renderQuote() {
    const q = $("quote");
    if (!selected || S.phase === "results") { q.hidden = true; return; }
    const s = D.stocks[selected];
    const have = owned(selected);
    const price = have ? have.p0 : s.p0;
    const remain = remainingC();
    let note = "";
    let disabled = false;
    let label = `Buy 1 share`;
    if (have && S.phase === "pick" && S.picks.length < D.min_stocks) {
      disabled = true; note = `You already own this one. Once you have ${D.min_stocks} stocks, you can buy more shares.`;
    } else if (have) {
      label = "Buy 1 more share";
      if (cents(price) > remain) { disabled = true; note = `You only have ${money(remain / 100)} left, so you can't afford another share.`; }
    } else if (S.picks.length >= D.max_stocks) {
      disabled = true; note = `You already have ${D.max_stocks} stocks, which is the maximum. You can buy more shares of the ones you own.`;
    } else if (cents(price) > remain) {
      disabled = true; note = `You only have ${money(remain / 100)} left, so you can't afford one share of this company. Pick a different one.`;
    }
    q.innerHTML = `<div><div class="qname">${esc(s.n)} <span class="muted">(${esc(selected)})</span></div>
      ${capOf(selected) || sectorOf(selected) ? `<div class="tags">${capOf(selected) ? capPill(selected) : ""}${sectorOf(selected) ? `<span class="sector">${esc(sectorOf(selected))}</span>` : ""}</div>` : ""}
      ${capWords(selected) ? `<div class="muted small">${esc(capWords(selected))}</div>` : ""}
      <div class="muted small">Price of 1 share at the close on ${fmtDate(S.tradeDate)}</div>
      <div class="qprice">${money(price)}</div></div>
      <button class="btn primary" id="buyBtn" ${disabled ? "disabled" : ""}>${label}</button>
      ${note ? `<p class="msg" style="flex-basis:100%;margin:0">${esc(note)}</p>` : ""}`;
    q.hidden = false;
    const b = $("buyBtn");
    if (b && !disabled) b.onclick = () => buy(selected);
  }

  function buy(t) {
    const have = owned(t);
    if (have) have.shares += 1;
    else S.picks.push({ t, n: D.stocks[t].n, p0: D.stocks[t].p0, shares: 1 });
    save();
    flash($("pickMsg"), have ? `Bought 1 more share of ${D.stocks[t].n}.` : `Added ${D.stocks[t].n} to your portfolio.`, "ok");
    if (!have) { $("search").value = ""; selected = null; if ($("ideas").hidden) $("search").focus(); else renderIdeas(); }
    render();
  }

  function flash(el, text, kind) {
    el.textContent = text;
    el.className = "msg" + (kind ? " " + kind : "");
    el.hidden = false;
  }

  // ---------- portfolio ----------
  function renderPortfolio() {
    const tb = $("rows");
    // + / − buttons work in step 2, and also as soon as the student owns the minimum number of stocks
    const adjusting = S.phase === "adjust" || (S.phase === "pick" && S.picks.length >= D.min_stocks);
    const remain = remainingC();
    tb.innerHTML = S.picks.map((p, i) => {
      const canAdd = adjusting && cents(p.p0) <= remain;
      const sharesCell = adjusting
        ? `<span class="shares"><button class="step-btn" data-act="minus" data-i="${i}" ${p.shares <= 1 ? "disabled" : ""} aria-label="One fewer share">−</button><b>${p.shares}</b><button class="step-btn" data-act="plus" data-i="${i}" ${canAdd ? "" : "disabled"} aria-label="One more share">+</button></span>`
        : `<b>${p.shares}</b>`;
      const canRemove = S.phase === "pick" || (S.phase === "adjust" && S.picks.length > D.min_stocks);
      return `<tr><td>${esc(p.n)}</td><td>${esc(p.t)}</td><td>${capPill(p.t)}</td><td class="sector-cell">${esc(sectorOf(p.t)) || '<span class="muted">—</span>'}</td><td class="num">${money(p.p0)}</td><td class="num">${sharesCell}</td>
        <td class="num">${money(p.p0 * p.shares)}</td>
        <td>${canRemove ? `<button class="remove" data-act="remove" data-i="${i}">Remove</button>` : ""}</td></tr>`;
    }).join("");
    $("totalCost").textContent = money(spentC() / 100);
    $("emptyNote").hidden = S.picks.length > 0;
    const n = S.picks.length;
    const done = $("donePicking");
    done.hidden = S.phase !== "pick" || (n >= D.min_stocks && (!S.moreStocks || n >= D.max_stocks));
    done.disabled = n < D.min_stocks;
    done.textContent = n < D.min_stocks
      ? `Pick at least ${D.min_stocks - n} more stock${D.min_stocks - n === 1 ? "" : "s"}`
      : "I'm done picking my stocks";
  }

  $("rows").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-act]");
    if (!b) return;
    const i = Number(b.dataset.i);
    const p = S.picks[i];
    if (b.dataset.act === "plus" && cents(p.p0) <= remainingC()) p.shares += 1;
    if (b.dataset.act === "minus" && p.shares > 1) p.shares -= 1;
    if (b.dataset.act === "remove") S.picks.splice(i, 1);
    save();
    render();
  });

  // ---------- budget + steps ----------
  function renderBudget() {
    const spent = spentC(), remain = remainingC();
    $("spent").textContent = money(spent / 100);
    $("remaining").textContent = money(remain / 100);
    $("remaining").className = "amt " + (remain < 0 ? "bad" : "good");
    $("count").textContent = `${S.picks.length} / ${D.max_stocks}`;
    $("meterFill").style.width = Math.min(100, (spent / budgetC()) * 100) + "%";
  }

  function renderAdjust() {
    const remain = remainingC();
    $("leftText").textContent = money(remain / 100);
    $("mmfToggle").checked = !!S.mmf;
    const affordable = S.picks.filter((p) => cents(p.p0) <= remain).map((p) => p.n);
    const msg = $("adjustMsg");
    if (S.leftoverChoice) {
      flash(msg, S.leftoverChoice === "mmf"
        ? `You chose to put your remaining ${money(remain / 100)} in a high-yield money market. Click the button below to see what your 401k is worth today — or buy more shares first if you change your mind.`
        : `You chose to keep your remaining ${money(remain / 100)} as cash. Click the button below to see what your 401k is worth today — or buy more shares first if you change your mind.`, "ok");
    } else if (affordable.length) {
      flash(msg, `Tip: you still have enough money to buy another share of ${affordable.slice(0, 4).join(", ")}${affordable.length > 4 ? ", and more" : ""}.`);
    } else if (S.picks.length < D.max_stocks) {
      flash(msg, `You can't afford another share of the stocks you own. You could search for a cheaper company to add (you have ${S.picks.length} of ${D.max_stocks}), or put the rest in the money market.`);
    } else {
      flash(msg, "You can't afford any more shares. Decide what to do with your leftover money, then click the button below.", "ok");
    }
  }

  // ---------- stock splits ----------
  function ratioWords(r) {
    // 10 -> "10-for-1", 1.5 -> "3-for-2", 0.1 -> "1-for-10"
    for (let d = 1; d <= 20; d++) {
      const n = r * d;
      if (Math.abs(n - Math.round(n)) < 1e-6) return `${Math.round(n)}-for-${d}`;
    }
    return `${r}-for-1`;
  }
  function splitStory(r) {
    const s = D.stocks[r.p.t];
    const events = (s && s.sp) || [];
    const name = esc(r.p.n);
    const bought = r.p.shares;
    let shares = bought;
    const parts = events.map(([date, ratio]) => {
      const before = shares;
      shares = shares * ratio;
      const kind = ratio >= 1 ? "split" : "reverse split";
      return `On ${fmtDate(date)}, ${name} did a <strong>${ratioWords(ratio)} ${kind}</strong>: your ${shareFmt(before)} share${before === 1 ? "" : "s"} became <strong>${shareFmt(shares)} share${shares === 1 ? "" : "s"}</strong>, and the price of each share was ${ratio >= 1 ? "divided" : "multiplied"} by ${ratio >= 1 ? shareFmt(ratio) : shareFmt(1 / ratio)}.`;
    });
    const priceThenAdj = r.p.p0 / r.f;
    return parts.join(" ") +
      ` The split itself didn't change what your investment was worth — it just ${r.f >= 1 ? "cut it into more, cheaper shares" : "combined it into fewer, more expensive shares"}.` +
      ` Your ${money(r.c)} bought what became ${shareFmt(r.splitShares)} share${r.splitShares === 1 ? "" : "s"} after the split, so you really paid ${money(priceThenAdj)} for each of today's shares.` +
      (r.divShares > 0.0005 ? ` Reinvested dividends added ${shareFmt(r.divShares)} more share${r.divShares === 1 ? "" : "s"}.` : "") +
      ` <strong>Today: ${shareFmt(r.nowShares)} share${r.nowShares === 1 ? "" : "s"} × ${money(r.p1)} = ${money(r.v)}</strong>.`;
  }

  // ---------- sector review ----------
  const SECTOR_INFO = {
    "Technology": "computers, phones, software and chips",
    "Communication Services": "social media, TV, movies, video games and phone service",
    "Consumer Cyclical": "things people buy when they have extra money: cars, clothes, restaurants, travel",
    "Consumer Defensive": "things people buy no matter what: food, drinks, soap, groceries",
    "Healthcare": "medicine, hospitals, health insurance and medical devices",
    "Financial Services": "banks, credit cards, insurance and investing",
    "Industrials": "airplanes, machines, trucks, trains and shipping",
    "Energy": "oil, gas and fuel",
    "Utilities": "electricity, gas and water for homes",
    "Real Estate": "buildings, warehouses, cell towers and storage",
    "Basic Materials": "raw materials like steel, paint, chemicals, gold and copper",
  };
  function renderReview() {
    $("reviewPies").innerHTML = piesHTML("Your sectors vs. the S&P 500");
    const sectorsAll = allSectors();
    const mine = {};
    S.picks.forEach((p) => { const s = sectorOf(p.t); if (s) (mine[s] = mine[s] || []).push(p.n); });
    const missed = sectorsAll.filter((s) => !mine[s]);
    $("sectorsHave").innerHTML = `<p><strong>Your stocks cover ${Object.keys(mine).length} of ${sectorsAll.length} sectors:</strong></p>` +
      `<div class="sector-chips">${Object.entries(mine).sort((x, y) => y[1].length - x[1].length).map(([s, names]) =>
        `<span class="chip have" title="${esc(names.join(", "))}">✓ ${esc(s)} <b>${names.length}</b></span>`).join("")}</div>`;
    if (!missed.length) {
      $("sectorsMissed").innerHTML = `<p class="msg ok">🎉 You have at least one stock in every sector. That's very diversified!</p>`;
      return;
    }
    const remain = remainingC();
    $("sectorsMissed").innerHTML = `<p><strong>Sectors you don't have yet (${missed.length}):</strong> here are some companies in each one. Click a company to see its price.</p>` +
      `<div class="missed-grid">${missed.map((sec) => sectorCard(sec, 4)).join("")}</div>`;
  }

  // ---------- sector pie charts ----------
  const SECTOR_COLORS = {
    "Technology": "#2f6fdb", "Communication Services": "#8e5bd6", "Consumer Cyclical": "#e8833a",
    "Consumer Defensive": "#2bae8e", "Healthcare": "#d9486f", "Financial Services": "#1f8fbf",
    "Industrials": "#7a8699", "Energy": "#c9a227", "Utilities": "#5cbf4a", "Real Estate": "#b5651d",
    "Basic Materials": "#4a5a8c", "Other": "#bbbbbb",
  };
  function myWeights() {
    const dollars = {};
    let total = 0;
    S.picks.forEach((p) => {
      const sec = sectorOf(p.t) || "Other";
      const v = p.p0 * p.shares;
      dollars[sec] = (dollars[sec] || 0) + v;
      total += v;
    });
    const out = {};
    Object.entries(dollars).forEach(([k, v]) => (out[k] = total ? (v / total) * 100 : 0));
    return out;
  }
  function pieSVG(weights, title) {
    const entries = Object.entries(weights).filter(([, v]) => v > 0).sort((x, y) => y[1] - x[1]);
    const total = entries.reduce((s, [, v]) => s + v, 0) || 1;
    let angle = -Math.PI / 2;
    const R = 80, C = 90;
    const parts = entries.map(([k, v]) => {
      const frac = v / total;
      const color = SECTOR_COLORS[k] || SECTOR_COLORS.Other;
      if (frac >= 0.9999) return `<circle cx="${C}" cy="${C}" r="${R}" fill="${color}"><title>${esc(k)}: 100%</title></circle>`;
      const a2 = angle + frac * 2 * Math.PI;
      const x1 = C + R * Math.cos(angle), y1 = C + R * Math.sin(angle);
      const x2 = C + R * Math.cos(a2), y2 = C + R * Math.sin(a2);
      const large = frac > 0.5 ? 1 : 0;
      angle = a2;
      return `<path d="M${C},${C} L${x1.toFixed(2)},${y1.toFixed(2)} A${R},${R} 0 ${large} 1 ${x2.toFixed(2)},${y2.toFixed(2)} Z" fill="${color}" stroke="#fff" stroke-width="1.5"><title>${esc(k)}: ${(frac * 100).toFixed(1)}%</title></path>`;
    }).join("");
    return `<figure class="pie"><svg viewBox="0 0 180 180" width="180" height="180" role="img" aria-label="${esc(title)}">${parts}</svg><figcaption>${esc(title)}</figcaption></figure>`;
  }
  function piesHTML(heading) {
    const mine = myWeights();
    const sp = (D.sp500_sectors && D.sp500_sectors.weights) || {};
    const spTotal = Object.values(sp).reduce((s, v) => s + v, 0) || 100;
    const sectors = [...new Set([...Object.keys(sp), ...Object.keys(mine)])]
      .sort((x, y) => Math.max(mine[y] || 0, (sp[y] || 0) / spTotal * 100) - Math.max(mine[x] || 0, (sp[x] || 0) / spTotal * 100));
    const rows = sectors.map((s) => {
      const m = mine[s] || 0, b = ((sp[s] || 0) / spTotal) * 100;
      const diff = m - b;
      const note = Math.abs(diff) < 3 ? "" : diff > 0 ? `<span class="more">+${diff.toFixed(0)} more</span>` : `<span class="less">${diff.toFixed(0)} less</span>`;
      return `<tr><td><span class="swatch" style="background:${SECTOR_COLORS[s] || SECTOR_COLORS.Other}"></span>${esc(s)}</td><td class="num">${m ? m.toFixed(1) + "%" : "—"}</td><td class="num">${b.toFixed(1)}%</td><td class="num small">${note}</td></tr>`;
    }).join("");
    return `<div class="pies-block"><h3>${esc(heading)}</h3>
      <p class="muted small">Your pie shows how your money is split by sector (based on how much you spent on each stock). The S&amp;P 500 pie shows how the 500 biggest U.S. companies are split.</p>
      <div class="pies">${pieSVG(mine, "Your stocks")}${Object.keys(sp).length ? pieSVG(sp, "S&P 500") : ""}
        <table class="pie-table"><thead><tr><th>Sector</th><th class="num">You</th><th class="num">S&amp;P 500</th><th></th></tr></thead><tbody>${rows}</tbody></table>
      </div>
      ${D.sp500_sectors && D.sp500_sectors.source ? `<p class="muted small">S&amp;P 500 sectors: ${esc(D.sp500_sectors.source)}.</p>` : ""}</div>`;
  }

  // ---------- risk compared with the S&P 500 ----------
  function riskHTML() {
    let stockCost = 0, weighted = 0, small = 0;
    const betas = [];
    S.picks.forEach((p) => {
      const s = D.stocks[p.t] || {};
      const cost = p.p0 * p.shares;
      const b = typeof s.b === "number" ? s.b : 1;
      stockCost += cost;
      weighted += cost * b;
      if (capOf(p.t) === "small") small += cost;
      if (typeof s.b === "number") betas.push([p.n, s.b]);
    });
    const leftover = remainingC() / 100;
    const beta = weighted / S.budget; // money market and cash have a beta of 0
    const verdict = beta >= 1.1 ? "riskier" : beta <= 0.9 ? "conservative" : "same";
    const head = {
      riskier: `Your plan was <strong>riskier</strong> than the S&amp;P 500.`,
      conservative: `Your plan was <strong>more conservative</strong> (safer) than the S&amp;P 500.`,
      same: `Your plan was <strong>about as risky</strong> as the S&amp;P 500.`,
    }[verdict];
    const reasons = [];
    reasons.push(`Your plan's beta is <strong>${beta.toFixed(2)}</strong>. The S&amp;P 500's beta is 1.00. That means when the stock market went up or down 10%, your plan tended to go up or down about <strong>${(beta * 10).toFixed(1)}%</strong>.`);
    betas.sort((x, y) => y[1] - x[1]);
    if (betas.length >= 2) {
      reasons.push(`Your bumpiest stock was <strong>${esc(betas[0][0])}</strong> (beta ${betas[0][1].toFixed(2)}). Your steadiest was <strong>${esc(betas[betas.length - 1][0])}</strong> (beta ${betas[betas.length - 1][1].toFixed(2)}).`);
    }
    reasons.push(`You own ${S.picks.length} companies. An S&amp;P 500 fund owns 500. With fewer companies, one bad stock can hurt your whole plan more.`);
    const mine = myWeights();
    const top = Object.entries(mine).sort((x, y) => y[1] - x[1])[0];
    const sp = (D.sp500_sectors && D.sp500_sectors.weights) || {};
    if (top && top[1] - (sp[top[0]] || 0) >= 15) {
      reasons.push(`${top[1].toFixed(0)}% of your stock money is in <strong>${esc(top[0])}</strong>, compared with ${(sp[top[0]] || 0).toFixed(0)}% for the S&amp;P 500. Putting a lot in one sector adds risk.`);
    }
    if (stockCost && small / stockCost >= 0.2) {
      reasons.push(`${(small / stockCost * 100).toFixed(0)}% of your stock money is in <strong>small cap</strong> companies, which tend to be riskier.`);
    }
    if (leftover > 0) {
      reasons.push(S.mmf
        ? `Keeping ${money(leftover)} in the money market made your plan a little safer, because money markets don't go down like stocks.`
        : `You kept ${money(leftover)} as cash. Cash is safe, but it doesn't grow.`);
    }
    const pos = (v) => Math.max(0, Math.min(100, (v / 2) * 100));
    return `<div class="risk-box risk-${verdict}"><h3>Was your plan risky?</h3>
      <p class="risk-head">${head}</p>
      <div class="risk-scale" aria-hidden="true"><div class="risk-track"></div>
        <span class="risk-mark sp" style="left:${pos(1)}%"><i></i>S&amp;P 500</span>
        <span class="risk-mark you" style="left:${pos(beta)}%"><i></i>You</span>
        <span class="risk-end l">Safer</span><span class="risk-end r">Riskier</span></div>
      <ul>${reasons.map((r) => `<li>${r}</li>`).join("")}</ul>
      <p class="muted small"><strong>Beta</strong> measures how much a stock moves compared with the whole market, using weekly prices from ${fmtDate(S.tradeDate)} to ${fmtDate(D.as_of)}. Riskier plans can win big or lose big. Conservative plans usually grow more slowly but steadily.</p></div>`;
  }

  // ---------- gain / loss practice ----------
  const round2 = (n) => Math.round(n * 100) / 100;
  function parseNum(str) {
    if (str == null) return NaN;
    let s = String(str).trim().replace(/[−–—]/g, "-").replace(/[$,%\s]/g, "");
    if (!s) return NaN;
    let neg = false;
    if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
    if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(s)) return NaN;
    const v = parseFloat(s);
    return neg ? -Math.abs(v) : v;
  }
  function correctAnswers(r) {
    const g = round2(round2(r.v) - round2(r.c));
    return { g, p: (g / round2(r.c)) * 100 };
  }
  function grade(r, kind) {
    const ans = (S.ans && S.ans[r.p.t]) || {};
    return gradeRaw(ans[kind], correctAnswers(r)[kind], TOL);
  }
  function gradeRaw(raw, c, tol) {
    const v = parseNum(raw);
    if (isNaN(v)) return { ok: false, blank: !String(raw || "").trim() };
    // compare with the correctly rounded answer (2 decimal places), allowing off by 0.01
    if (Math.abs(v - round2(c)) <= tol || Math.abs(v - c) <= tol) return { ok: true };
    // right answer, but rounded to the tenth or a whole number instead of the hundredth?
    const typed = String(raw).replace(/[^0-9.]/g, "");
    const decimals = typed.includes(".") ? typed.split(".")[1].length : 0;
    if (decimals < 2) {
      const f = Math.pow(10, decimals);
      const rounded = Math.round(c * f) / f;
      if (Math.abs(Math.abs(v) - Math.abs(rounded)) < 1e-9) return { ok: false, round: true };
    }
    if (Math.abs(-v - c) <= tol && c !== 0) return { ok: false, sign: true };
    return { ok: false };
  }
  const quizDone = () => S.showAnswers || S.allRight;
  // Answers within 1 cent (or 0.01 percentage point) of the correct answer count as correct.
  const TOL = 0.0101;

  // Explain what probably went wrong, so students learn from the mistake.
  function explain(kind, raw, it, res, userG) {
    const v = parseNum(raw);
    const c = it.ctx;
    const right = it.ans[kind];
    const eq = (x) => isFinite(x) && (Math.abs(v - round2(x)) < 0.006 || Math.abs(v - x) < 0.006);
    const trunc2 = (x) => Math.trunc(x * 100) / 100;
    const unit = kind === "g" ? "cent" : "hundredth";
    if (res.round) return `Your answer is rounded too much. Round to 2 decimal places (the nearest ${unit}).`;
    if (res.sign) {
      return kind === "g"
        ? (right < 0 ? `Value today (${money(c.value)}) is less than Cost (${money(c.cost)}), so this is a loss. A loss is negative — put a minus sign in front.`
                     : `Value today (${money(c.value)}) is more than Cost (${money(c.cost)}), so this is a gain. A gain is positive — remove the minus sign.`)
        : (right < 0 ? "This investment lost money, so the percent change is negative. Put a minus sign in front."
                     : "This investment gained money, so the percent change is positive. Remove the minus sign.");
    }
    if (Math.abs(v - trunc2(right)) < 1e-9 && Math.abs(trunc2(right) - round2(right)) > 1e-9) {
      return "Close! You cut off the extra digits instead of rounding. Look at the third decimal place: if it's 5 or more, round the second decimal place up.";
    }
    if (kind === "g") {
      if (eq(c.value + c.cost)) return "You added Value today and Cost. Gain/loss means subtract: Value today − Cost.";
      if (c.perShare && c.nowShares !== 1 && eq(c.p1 - c.p0)) {
        return `It looks like you subtracted the price of one share (${money(c.p1)} − ${money(c.p0)}). ` +
          (c.f !== 1 ? `The stock split, so you now own ${shareFmt(c.nowShares)} shares.` : `You own ${shareFmt(c.nowShares)} shares.`) +
          " Use Value today − Cost so you count all of your shares.";
      }
      if (eq(c.value)) return "That's the Value today. Gain/loss is how much it changed: Value today − Cost.";
      if (c.isTotal && eq(c.value - c.stockCost)) return `For the whole 401k, subtract the full ${money(S.budget)} you started with.`;
      return `Gain/loss = Value today (${money(c.value)}) − Cost (${money(c.cost)}). Check your subtraction.`;
    }
    // percent change (ROI)
    const g = it.ans.g;
    if (eq((g / c.value) * 100)) return `You divided by Value today (${money(c.value)}). ROI divides by what you paid: Cost (${money(c.cost)}).`;
    if (eq(g / c.cost)) return "You forgot to multiply by 100. Gain/loss ÷ Cost gives a decimal; × 100 turns it into a percent.";
    if (eq((c.value / c.cost) * 100)) return "You did Value today ÷ Cost × 100. That's the new value as a percent of what you paid. Use Gain/loss ÷ Cost × 100 instead (or subtract 100 from your answer).";
    if (eq(c.value / c.cost)) return "You did Value today ÷ Cost. Use Gain/loss ÷ Cost, then multiply by 100.";
    if (c.perShare && c.f !== 1 && eq(((c.p1 - c.p0) / c.p0) * 100)) {
      return `You compared the price of one share today (${money(c.p1)}) with the price then (${money(c.p0)}). The stock split, so one share then became ${shareFmt(c.f)} shares. Use Gain/loss ÷ Cost × 100.`;
    }
    if (c.isTotal && eq((g / c.stockCost) * 100)) return `For the whole 401k, divide by the full ${money(S.budget)} you started with, not just what you spent on stocks.`;
    const ug = parseNum(userG);
    if (!isNaN(ug) && Math.abs(ug - g) > 0.004 && eq((ug / c.cost) * 100)) {
      return "Your method is right, but you used your gain/loss answer, which isn't correct yet. Fix the gain/loss first, then redo this one.";
    }
    return `ROI = Gain/loss ÷ Cost (${money(c.cost)}) × 100. Check your division, and make sure your gain/loss is right first.`;
  }

  // First-try record, used for the grade on the printout.
  function recordFirstTries(entries) {
    S.first = S.first || {};
    entries.forEach(([id, raw, ok]) => {
      if (id in S.first) return;
      if (!String(raw || "").trim()) return; // blank: not attempted yet
      S.first[id] = ok;
    });
  }

  let printing = false;
  const grading = () => printing || (S && S.locked);
  function beforePrint() {
    if (!S || S.phase !== "results" || printing) return;
    printing = true;   // grade every answer now, even ones never checked
    render();
    if (!S.locked) {
      // the first printout is the final grade: lock the answers
      S.final = {
        right: gradeInfo.itemsRight + gradeInfo.cmpRight,
        total: gradeInfo.items + gradeInfo.cmp,
        blank: gradeInfo.blank,
        sections: JSON.parse(JSON.stringify(gradeInfo.sections)),
        shown: !!(S.showAnswers || S.cmpShow),
        when: new Date().toISOString(),
      };
      S.locked = true;
      rememberLock();
      save();
      render();
    }
  }
  function afterPrint() {
    if (!printing) return;
    printing = false;
    render();
    if (S.locked && $("answerKey") && !$("answerKey").hidden) {
      setTimeout(() => $("answerKey").scrollIntoView({ behavior: "smooth", block: "start" }), 300);
    }
  }
  window.addEventListener("beforeprint", beforePrint);
  window.addEventListener("afterprint", afterPrint);
  // Every student is graded out of the same total. Each section's points are split evenly
  // among the answers in that section, so the number of stocks doesn't change the total.
  const GRADE_SECTIONS = [
    { id: "gl", label: "Gain/loss for each stock", points: 15 },
    { id: "roi", label: "% change (ROI) for each stock", points: 15 },
    { id: "tot", label: "Total rows (stocks total, money market, Total 401k)", points: 10 },
    { id: "cmp", label: "Comparisons (S&P 500 fund and money market)", points: 10 },
  ];
  const GRADE_TOTAL = GRADE_SECTIONS.reduce((s, x) => s + x.points, 0);
  const gradeInfo = { items: 0, cmp: 0, itemsRight: 0, cmpRight: 0, blank: 0,
    sections: { gl: { right: 0, n: 0 }, roi: { right: 0, n: 0 }, tot: { right: 0, n: 0 }, cmp: { right: 0, n: 0 } } };
  function renderGrade() {
    const Fs = S.final && S.final.sections;
    if (!S.final || Fs) {
      const secs = Fs || gradeInfo.sections;
      const F = S.final;
      const blank = F ? F.blank : gradeInfo.blank;
      const shown = F ? F.shown : !!(S.showAnswers || S.cmpShow);
      let earned = 0;
      const lines = GRADE_SECTIONS.map((g) => {
        const s = secs[g.id] || { right: 0, n: 0 };
        const pts = s.n ? (g.points * s.right) / s.n : 0;
        earned += pts;
        return `<tr><td>${esc(g.label)}</td><td class="num">${s.right} of ${s.n} correct</td><td class="num"><b>${pts.toFixed(1)}</b> / ${g.points}</td></tr>`;
      }).join("");
      const total = Math.round(earned);
      const pct = (total / GRADE_TOTAL) * 100;
      $("gradeBox").innerHTML = `<div class="grade-top"><div class="grade-pts"><span class="label">Points</span><b>${total} / ${GRADE_TOTAL}</b></div>
        <div class="grade-pct"><span class="label">Grade</span><b>${pct.toFixed(1)}%</b></div>
        <div class="grade-notes"><strong>Calculation grade</strong>${blank > 0 ? `<br>${blank} answer${blank === 1 ? "" : "s"} left blank` : ""}${F ? `<br>Answers locked ${new Date(F.when).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : ""}${shown ? "<br>Used “Show me the correct answers” — answers that weren't right before that count as wrong" : ""}</div></div>
        <table class="grade-table"><tbody>${lines}</tbody><tfoot><tr><td>Total (rounded to the nearest point)</td><td></td><td class="num"><b>${total}</b> / ${GRADE_TOTAL}</td></tr></tfoot></table>`;
      return;
    }
    // (answers locked by an older version of the site: 1 point per answer)
    const F = S.final;
    const totalQs = F ? F.total : gradeInfo.items + gradeInfo.cmp;
    const right = F ? F.right : gradeInfo.itemsRight + gradeInfo.cmpRight;
    const blank = F ? F.blank : gradeInfo.blank;
    const shown = F ? F.shown : !!(S.showAnswers || S.cmpShow);
    const pct = totalQs ? (right / totalQs) * 100 : 0;
    $("gradeBox").innerHTML = `<div class="grade-pts"><span class="label">Points</span><b>${right} / ${totalQs}</b></div>
      <div class="grade-pct"><span class="label">Grade</span><b>${pct.toFixed(1)}%</b></div>
      <div class="grade-notes"><strong>Calculation grade</strong> (1 point per answer: each gain/loss, each % change, and each comparison)${blank > 0 ? `<br>${blank} answer${blank === 1 ? "" : "s"} left blank` : ""}${F ? `<br>Answers locked ${new Date(F.when).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}` : ""}${shown ? "<br>Used “Show me the correct answers” — answers that weren't right before that count as wrong" : ""}</div>`;
  }

  // ---------- results ----------
  function renderResults() {
    const rows = [];
    let cost = 0, value = 0, anySplit = false, anyDiv = false;
    for (const p of S.picks) {
      const s = D.stocks[p.t];
      const f = s ? s.f : 1;
      const p1 = s ? s.p1 : p.p0;
      const c = p.p0 * p.shares;
      const d = s && s.d ? s.d : 1;
      const splitShares = p.shares * f;
      const nowShares = Math.round(splitShares * d * 1000) / 1000; // shares rounded to 3 decimals, as shown
      const divShares = Math.max(0, nowShares - splitShares);
      if (divShares > 0.0005) anyDiv = true;
      const v = nowShares * p1;
      if (f !== 1) anySplit = true;
      cost += c; value += v;
      rows.push({ p, c, nowShares, splitShares, divShares, nd: (s && s.nd) || 0, p1, v, f, pct: (v - c) / c * 100 });
    }
    const leftover = remainingC() / 100;
    const mmfGrowth = (D.money_market && D.money_market.growth) || 1;
    // totals are built from the rounded numbers students see, so their adding matches ours
    const costR = round2(rows.reduce((s, r) => s + round2(r.c), 0));
    const valueR = round2(rows.reduce((s, r) => s + round2(r.v), 0));
    const leftoverNow = round2(S.mmf ? leftover * mmfGrowth : leftover);
    const total = round2(valueR + leftoverNow);
    const gain = round2(total - S.budget);

    // every gain/loss and % change the students must calculate
    const items = rows.map((r) => ({ key: r.p.t, label: r.p.n, ans: correctAnswers(r), hintG: "Value today − Cost", hintP: "ROI: gain ÷ cost × 100",
      ctx: { cost: round2(r.c), value: round2(r.v), p0: r.p.p0, p1: r.p1, f: r.f, nowShares: r.nowShares, perShare: true } }));
    const stocksAns = { g: round2(valueR - costR), p: (round2(valueR - costR) / costR) * 100 };
    items.push({ key: "_stocks", label: "Stocks total", ans: stocksAns, hintG: "Total value today − total cost", hintP: "Stocks gain ÷ stocks cost × 100", ctx: { cost: costR, value: valueR } });
    const mmfAns = { g: round2(leftoverNow - leftover), p: leftover ? (round2(leftoverNow - leftover) / leftover) * 100 : 0 };
    if (leftover > 0 && S.mmf) items.push({ key: "_mmf", label: "High-yield money market", ans: mmfAns, hintG: "Value today − amount you put in", hintP: "Interest earned ÷ amount put in × 100", ctx: { cost: leftover, value: leftoverNow } });
    const totalAns = { g: gain, p: (gain / S.budget) * 100 };
    items.push({ key: "_total", label: "Total 401k", ans: totalAns, hintG: "Total worth today − " + money(S.budget), hintP: "Total gain ÷ " + money(S.budget) + " × 100", ctx: { cost: S.budget, value: total, isTotal: true, stockCost: costR } });
    const byKey = Object.fromEntries(items.map((i) => [i.key, i]));
    keyItems = items;
    keyRows = rows;
    keyExtra = { costR, valueR, leftover, leftoverNow, total, mmf: S.mmf };
    const gradeItem = (it, kind) => gradeRaw(((S.ans && S.ans[it.key]) || {})[kind], it.ans[kind], TOL);
    const done = quizDone();

    $("asOf").textContent = fmtDate(D.as_of);
    $("studentLine").textContent = `Bought at the close on ${fmtDate(S.tradeDate)} · Valued at the close on ${fmtDate(D.as_of)}`;
    $("rInvested").textContent = money(S.budget);
    $("rNow").textContent = money(total);
    if (done) {
      $("rGain").textContent = (gain >= 0 ? "+" : "−") + money(Math.abs(gain)) + ` (${gain >= 0 ? "+" : ""}${totalAns.p.toFixed(2)}%)`;
      $("rGain").className = "amt " + (gain >= 0 ? "good" : "bad");
    } else {
      $("rGain").innerHTML = `<span class="calc-it">You calculate it! ↓</span>`;
      $("rGain").className = "amt";
    }

    const signed = (n) => `<span class="${n >= 0 ? "good" : "bad"}">${n >= 0 ? "+" : "−"}${money(Math.abs(n))}</span>`;
    const pctCell = (n) => `<span class="${n >= 0 ? "good" : "bad"}">${n >= 0 ? "+" : ""}${n.toFixed(2)}%</span>`;
    const quizCell = (key, kind) => {
      const it = byKey[key];
      const correct = it.ans;
      if (S.showAnswers) {
        const mine = gradeItem(it, kind).ok;
        const val = kind === "g" ? signed(correct.g) : pctCell(correct.p);
 return `<td class="num">${val}${S.checked || grading() ? (mine ? ' <span class="mark ok">✓</span>' : ' <span class="mark no">✗</span>') : ""}</td>`;
      }
      const ans = (S.ans && S.ans[key]) || {};
      const res = S.checked || grading() ? gradeItem(it, kind) : null;
      const cls = res ? (res.ok ? "right" : "wrong") : "";
      const hint = res && !res.ok && !S.locked
        ? (res.blank ? "Fill this in" : res.round ? (kind === "g" ? "Round to the nearest cent (2 decimal places)" : "Round to the nearest hundredth (2 decimal places)") : res.sign ? "Right number, wrong sign" : kind === "g" ? it.hintG : it.hintP + ", nearest hundredth")
        : "";
      return `<td class="num quiz-cell"><span class="ans-wrap">${kind === "g" ? '<span class="unit">$</span>' : ""}<input class="ans ${cls}" inputmode="decimal" placeholder="0.00" data-t="${esc(key)}" data-k="${kind}" value="${esc(ans[kind] || "")}" ${S.locked || (res && res.ok) ? "readonly" : ""} aria-label="${kind === "g" ? "Gain or loss in dollars" : "Percent change"} for ${esc(it.label)}">${kind === "p" ? '<span class="unit">%</span>' : ""}${res ? (res.ok ? '<span class="mark ok">✓</span>' : '<span class="mark no">✗</span>') : ""}</span>${hint ? `<span class="hint">${esc(hint)}</span>` : ""}</td>`;
    };
    $("resultRows").innerHTML = rows.map((r) => `<tr>
      <td>${esc(r.p.n)} <span class="muted">(${esc(r.p.t)})</span></td>
      <td class="num">${r.p.shares}</td><td class="num">${money(r.p.p0)}</td><td class="num">${money(r.c)}</td>
      <td class="num">${shareFmt(r.nowShares)}${r.f !== 1 ? ' <span class="split" title="Stock split">✂️</span>' : ""}${r.divShares > 0.0005 ? `<span class="div-note">💵 +${shareFmt(r.divShares)} from dividends</span>` : ""}</td>
      <td class="num">${money(r.p1)}</td><td class="num"><b>${money(r.v)}</b></td>
      ${quizCell(r.p.t, "g")}${quizCell(r.p.t, "p")}</tr>` +
      (r.f !== 1 ? `<tr class="split-row"><td colspan="9"><span class="split">✂️ Stock split</span> ${splitStory(r)}</td></tr>` : "")).join("");

    let foot = `<tr><td>Stocks total</td><td></td><td></td><td class="num">${money(costR)}</td><td></td><td></td><td class="num">${money(valueR)}</td>${quizCell("_stocks", "g")}${quizCell("_stocks", "p")}</tr>`;
    if (leftover > 0) {
      foot += S.mmf
        ? `<tr class="sub"><td>High-yield money market</td><td></td><td></td><td class="num">${money(leftover)}</td><td></td><td></td><td class="num">${money(leftoverNow)}</td>${quizCell("_mmf", "g")}${quizCell("_mmf", "p")}</tr>`
        : `<tr class="sub"><td>Cash not invested</td><td></td><td></td><td class="num">${money(leftover)}</td><td></td><td></td><td class="num">${money(leftover)}</td><td class="num">${signed(0)}</td><td class="num">${pctCell(0)}</td></tr>`;
    }
    foot += `<tr><td>Total 401k</td><td></td><td></td><td class="num">${money(S.budget)}</td><td></td><td></td><td class="num">${money(total)}</td>${quizCell("_total", "g")}${quizCell("_total", "p")}</tr>`;
    $("resultFoot").innerHTML = foot;
    $("splitNote").hidden = !anySplit;
    $("divNote").hidden = !anyDiv;
    $("barsWrap").hidden = !done;
    $("checkBtn").hidden = done || S.locked;
    $("showAnswersBtn").hidden = done || S.locked || (S.tries || 0) < 2;
    $("checkFree").hidden = done || S.locked;
    $("showWarn").hidden = $("showAnswersBtn").hidden;
    $("quizBox").classList.toggle("done", done);
    if (S.justChecked) {
      const entries = [];
      items.forEach((it) => ["g", "p"].forEach((k) => entries.push([`${it.key}|${k}`, ((S.ans || {})[it.key] || {})[k], gradeItem(it, k).ok])));
      recordFirstTries(entries);
      S.justChecked = false;
      save();
    }
    // explain each mistake
    const explainList = [];
    if (S.checked && !S.showAnswers && !S.locked) {
      items.forEach((it) => ["g", "p"].forEach((k) => {
        const raw = ((S.ans || {})[it.key] || {})[k];
        const res = gradeItem(it, k);
        if (res.ok || res.blank) return;
        explainList.push(`<li><strong>${esc(it.label)} — ${k === "g" ? "Gain/loss" : "% change"}:</strong> ${explain(k, raw, it, res, ((S.ans || {})[it.key] || {}).g)}</li>`);
      }));
    }
    $("quizExplain").innerHTML = explainList.length ? `<h4>Why some answers are wrong</h4><ul>${explainList.join("")}</ul>` : "";
    $("quizExplain").hidden = !explainList.length;
    gradeInfo.items = items.length * 2;
    gradeInfo.itemsRight = 0;
    gradeInfo.blank = 0;
    ["gl", "roi", "tot"].forEach((k) => (gradeInfo.sections[k] = { right: 0, n: 0 }));
    items.forEach((it) => ["g", "p"].forEach((k) => {
      const res = gradeItem(it, k);
      const sec = it.key.startsWith("_") ? "tot" : k === "g" ? "gl" : "roi";
      gradeInfo.sections[sec].n++;
      if (res.ok) { gradeInfo.itemsRight++; gradeInfo.sections[sec].right++; }
      else if (res.blank) gradeInfo.blank++;
    }));
    if (S.locked) {
      $("quizMsg").hidden = true;
    } else if (S.checked) {
      let right = 0;
      items.forEach((it) => { if (gradeItem(it, "g").ok) right++; if (gradeItem(it, "p").ok) right++; });
      const totalQs = items.length * 2;
      const m = $("quizMsg");
      if (S.showAnswers) flash(m, "The correct answers are shown above.");
      else if (right === totalQs) flash(m, "🎉 All of your answers are correct! Great work. Scroll down to see which stocks did best.", "ok");
      else flash(m, `Some answers need fixing. Look at the boxes marked ✗ and read why below, then check again. (Checking never lowers your grade.)${(S.tries || 0) >= 2 ? " Stuck? You can show the correct answers." : ""}`, "error");
    } else {
      $("quizMsg").hidden = true;
    }

    // bar chart of % change
    const sorted = [...rows].sort((a, b) => b.pct - a.pct);
    const lo = Math.min(0, ...sorted.map((r) => r.pct));
    const hi = Math.max(0, ...sorted.map((r) => r.pct));
    const span = hi - lo || 1;
    const zero = (-lo / span) * 100;
    $("bars").innerHTML = sorted.map((r) => {
      const w = (Math.abs(r.pct) / span) * 100;
      const left = r.pct >= 0 ? zero : zero - w;
      return `<div class="bar-row"><span>${esc(r.p.n)}</span>
        <div class="bar-track"><div class="bar ${r.pct >= 0 ? "up" : "down"}" style="left:${left}%;width:${w}%"></div><div class="bar-zero" style="left:${zero}%"></div></div>
        <span class="bar-pct ${r.pct >= 0 ? "good" : "bad"}">${r.pct >= 0 ? "+" : ""}${r.pct.toFixed(0)}%</span></div>`;
    }).join("");

    // comparisons
    const cmp = [[`Your plan`, total, "The stocks you picked" + (leftover > 0 ? (S.mmf ? " plus the money market" : " plus your leftover cash") : ""), true]];
    if (D.spy) cmp.push([`S&P 500 index fund`, S.budget / D.spy.p0 * D.spy.f * (D.spy.d || 1) * D.spy.p1, `If you had put all ${money(S.budget)} in a fund that owns the 500 biggest U.S. companies (SPY), with dividends reinvested`]);
    if (D.money_market) cmp.push([`All in a money market`, S.budget * mmfGrowth, `If you had put all ${money(S.budget)} in a high-yield money market account`]);
    cmp.push([`Kept it as cash`, S.budget, "If you had not invested at all"]);
    $("compare").innerHTML = cmp.map(([t, v, d, mine]) =>
      `<div class="tile ${mine ? "mine" : ""}"><span class="label">${esc(t)}</span><span class="amt">${money(v)}</span><p>${esc(d)}</p></div>`).join("");
    renderCmpQuiz(cmp);
    renderAnswerKey();
    futPlan = total;
    renderFuture();
    renderGrade();
    $("riskWrap").innerHTML = piesHTML("Your sectors vs. the S&P 500") + riskHTML();
  }


  // ---------- "What if you kept going?" retirement projection ----------
  let futPlan = 0; // the plan's value today, set by renderResults
  function futureRates() {
    const yearsHeld = Math.max(1, (new Date(D.as_of) - new Date(S.tradeDate)) / (365.25 * 24 * 3600 * 1000));
    const mine = (Math.pow(futPlan / S.budget, 1 / yearsHeld) - 1) * 100;
    const spyVal = D.spy ? S.budget / D.spy.p0 * D.spy.f * (D.spy.d || 1) * D.spy.p1 : 0;
    const spy = D.spy ? (Math.pow(spyVal / S.budget, 1 / yearsHeld) - 1) * 100 : 10;
    const mm = D.money_market && D.money_market.current_rate != null ? D.money_market.current_rate : 4;
    return { yearsHeld, mine: round2(mine), spy: round2(spy), mm: round2(mm) };
  }
  function futureSettings() {
    const rates = futureRates();
    const f = Object.assign({ age: 27, contrib: S.budget, mode: "longrun", custom: 7 }, S.fut || {});
    const modes = {
      mine: { label: `My plan's yearly return (${rates.mine.toFixed(2)}%)`, rate: rates.mine },
      spy: { label: `S&P 500, last ${Math.round(rates.yearsHeld)} years (${rates.spy.toFixed(2)}%)`, rate: rates.spy },
      longrun: { label: "Stock market long-run average (10.00%)", rate: 10 },
      mm: { label: `Money market (${rates.mm.toFixed(2)}%)`, rate: rates.mm },
      custom: { label: "Choose my own rate", rate: Number(f.custom) || 0 },
    };
    return { f, rates, modes, rate: (modes[f.mode] || modes.longrun).rate };
  }
  function renderFuture() {
    const { f, rates, modes } = futureSettings();
    $("futureWrap").innerHTML = `<h3>🚀 What if you kept going?</h3>
      <p>Your 401k is worth <strong>${money(futPlan)}</strong> today. Most people keep adding money to their 401k every year until they retire, around age 65. Let's see what could happen.</p>
      <p class="muted small">Your plan grew about <strong>${rates.mine.toFixed(2)}% per year</strong> on average. (That's the yearly rate that turns ${money(S.budget)} into ${money(futPlan)} in ${rates.yearsHeld.toFixed(0)} years: (${money(futPlan)} ÷ ${money(S.budget)})<sup>1/${rates.yearsHeld.toFixed(0)}</sup> − 1.)</p>
      <div class="fut-inputs">
        <label>Your age now <input id="futAge" type="number" min="18" max="64" step="1" value="${esc(f.age)}"></label>
        <label>Money you add each year <span class="ans-wrap"><span class="unit">$</span><input id="futContrib" type="number" min="0" step="100" value="${esc(f.contrib)}"></span></label>
        <fieldset><legend>Yearly growth rate</legend>
          ${Object.entries(modes).map(([k, m]) => `<label class="radio"><input type="radio" name="futMode" value="${k}" ${f.mode === k ? "checked" : ""}> ${esc(m.label)}${k === "custom" ? ` <input id="futCustom" type="number" step="0.5" min="-20" max="30" value="${esc(f.custom)}" class="fut-custom">%` : ""}</label>`).join("")}
        </fieldset>
      </div>
      <div id="futOut"></div>`;
    renderFutureOut();
  }
  function renderFutureOut() {
    const { f, rate } = futureSettings();
    const age = Math.max(18, Math.min(64, Math.round(Number(f.age) || 27)));
    const n = 65 - age;
    const r = rate / 100;
    const C = Math.max(0, Number(f.contrib) || 0);
    const P = futPlan;
    // year-by-year: grow, then add this year's money
    const pts = [{ age, bal: P, put: P }];
    let bal = P, put = P;
    for (let y = 1; y <= n; y++) { bal = bal * (1 + r) + C; put += C; pts.push({ age: age + y, bal, put }); }
    const fv = bal;
    const growthOnly = P * Math.pow(1 + r, n);
    const fromContrib = fv - growthOnly;
    const totalPut = C * n;
    const earned = fv - P - totalPut;
    // chart
    const W = 640, H = 220, padL = 70, padB = 28, padT = 10;
    const maxV = Math.max(...pts.map((p) => Math.max(p.bal, p.put)), 1);
    const x = (i) => padL + (i / Math.max(1, n)) * (W - padL - 10);
    const y = (v) => padT + (1 - Math.max(0, v) / maxV) * (H - padT - padB);
    const line = (key) => pts.map((p, i) => `${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`).join(" ");
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => `<g><line x1="${padL}" x2="${W - 10}" y1="${y(maxV * t)}" y2="${y(maxV * t)}" class="grid"/><text x="${padL - 6}" y="${y(maxV * t) + 4}" text-anchor="end">${t ? "$" + (maxV * t >= 1e6 ? (maxV * t / 1e6).toFixed(1) + "M" : Math.round(maxV * t / 1000) + "k") : "$0"}</text></g>`).join("");
    const xt = pts.filter((p, i) => i === 0 || i === n || (p.age % 10 === 0)).map((p) => `<text x="${x(p.age - age)}" y="${H - 8}" text-anchor="middle">${p.age}</text>`).join("");
    const area = `${padL},${y(0)} ${line("bal")} ${x(n)},${y(0)}`;
    $("futOut").innerHTML = n <= 0 ? `<p class="msg">Pick an age under 65.</p>` : `
      <div class="fut-result">
        <div class="tile mine"><span class="label">At age 65 you could have</span><span class="amt">${money(fv)}</span><p>${n} years of growing at ${rate.toFixed(2)}% per year</p></div>
        <div class="tile"><span class="label">Money you put in</span><span class="amt">${money(S.budget + totalPut)}</span><p>${money(S.budget)} at the start + ${money(C)} × ${n} years</p></div>
        <div class="tile"><span class="label">Growth (money your money made)</span><span class="amt ${earned + (P - S.budget) >= 0 ? "good" : "bad"}">${money(fv - S.budget - totalPut)}</span><p>That's compound growth at work.</p></div>
      </div>
      <svg class="fut-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="401k balance by age">
        ${ticks}<polygon points="${area}" class="area"/><polyline points="${line("bal")}" class="bal"/><polyline points="${line("put")}" class="put"/>${xt}
      </svg>
      <p class="legend"><span class="key bal"></span> Your 401k balance <span class="key put"></span> Money you put in</p>
      <div class="formula">
        <p><strong>The math:</strong> each year your money grows by ${rate.toFixed(2)}%, then you add ${money(C)}.</p>
        <p><span>Future value = P × (1 + r)<sup>n</sup> + C ×</span> <span class="frac"><span>(1 + r)<sup>n</sup> − 1</span><span>r</span></span></p>
        <p class="muted small">P = ${money(P)} (your 401k today), r = ${rate.toFixed(2)}% = ${(r).toFixed(4)}, n = ${n} years, C = ${money(C)} per year</p>
      </div>
      <p class="muted small">This is only an estimate. Real returns go up and down every year, and prices rise over time (inflation), so money in the future buys less than it does today.</p>`;
    linkTerms($("futureWrap"));
  }
  function saveFut(patch) { S.fut = Object.assign({ age: 27, contrib: S.budget, mode: "longrun", custom: 7 }, S.fut || {}, patch); save(); }
  $("futureWrap").addEventListener("input", (e) => {
    const t = e.target;
    if (t.id === "futAge") saveFut({ age: t.value });
    else if (t.id === "futContrib") saveFut({ contrib: t.value });
    else if (t.id === "futCustom") saveFut({ custom: t.value, mode: "custom" });
    else if (t.name === "futMode") saveFut({ mode: t.value });
    else return;
    if (t.id === "futCustom") document.querySelector('input[name="futMode"][value="custom"]').checked = true;
    renderFutureOut();
  });

  // ---------- answer key with work (shown after the answers are locked) ----------
  let keyItems = [], keyRows = [], keyExtra = {}, keyCmp = { plan: 0, qs: [] };
  function renderAnswerKey() {
    const box = $("answerKey");
    if (!S.locked) { box.hidden = true; box.innerHTML = ""; return; }
    const sgn = (n) => (n < 0 ? "−" : "") + money(Math.abs(n));
    const mark = (ok) => (ok ? '<span class="mark ok">✓</span>' : '<span class="mark no">✗</span>');
    const yours = (raw, ok) => `<span class="yours">Your answer: ${String(raw || "").trim() ? esc(raw) : "<em>blank</em>"} ${mark(ok)}</span>`;
    const rowsByKey = Object.fromEntries(keyRows.map((r) => [r.p.t, r]));
    const blocks = keyItems.map((it) => {
      const c = it.ctx, A = (S.ans || {})[it.key] || {};
      const okG = gradeRaw(A.g, it.ans.g, TOL).ok, okP = gradeRaw(A.p, it.ans.p, TOL).ok;
      const r = rowsByKey[it.key];
      let valueWork = "";
      if (r) valueWork = `<li>Value today = shares now × price today = ${shareFmt(r.nowShares)} × ${money(r.p1)} = <b>${money(c.value)}</b></li>`;
      else if (it.key === "_stocks") valueWork = `<li>Total cost = ${keyRows.map((x) => money(round2(x.c))).join(" + ")} = <b>${money(c.cost)}</b></li><li>Total value today = ${keyRows.map((x) => money(round2(x.v))).join(" + ")} = <b>${money(c.value)}</b></li>`;
      else if (it.key === "_mmf") valueWork = `<li>Value today = ${money(c.cost)} × ${(D.money_market && D.money_market.growth || 1).toFixed(6)} (growth from interest) = <b>${money(c.value)}</b></li>`;
      else if (it.key === "_total") valueWork = `<li>Total worth today = stocks ${money(keyExtra.valueR)} + ${keyExtra.mmf ? "money market" : "cash"} ${money(keyExtra.leftoverNow)} = <b>${money(c.value)}</b></li>`;
      return `<div class="key-item"><h4>${esc(it.label)}</h4><ul>${valueWork}
        <li>Gain/loss = Value today − Cost = ${money(c.value)} − ${money(c.cost)} = <b>${sgn(it.ans.g)}</b> ${yours(A.g, okG)}</li>
        <li>% change (ROI) = Gain/loss ÷ Cost × 100 = ${sgn(it.ans.g)} ÷ ${money(c.cost)} × 100 = <b>${it.ans.p < 0 ? "−" : ""}${Math.abs(it.ans.p).toFixed(2)}%</b> ${yours(A.p, okP)}</li></ul></div>`;
    }).join("");
    const cmpBlocks = keyCmp.qs.map((q) => {
      const raw = (S.cmpAns || {})[q.key];
      const ok = gradeRaw(raw, q.correct, TOL).ok;
      return `<li>Your plan − ${esc(q.label)} = ${money(keyCmp.plan)} − ${money(q.other)} = <b>${sgn(q.correct)}</b> ${yours(raw, ok)}</li>`;
    }).join("");
    box.innerHTML = `<h3>📝 Answer key with work</h3>
      <p class="muted small">Your answers were graded and locked when you printed. Compare your work with the steps below to see where any mistakes happened.</p>
      <div class="key-grid">${blocks}</div>
      ${cmpBlocks ? `<div class="key-item"><h4>How your plan compared</h4><ul>${cmpBlocks}</ul></div>` : ""}`;
    box.hidden = false;
    linkTerms(box);
  }

  // ---------- compare-your-plan practice ----------
  function renderCmpQuiz(cmp) {
    const plan = round2(cmp[0][1]);
    const qs = cmp.slice(1).filter(([t]) => t !== "Kept it as cash").map(([t, v]) => ({
      key: t.startsWith("S&P") ? "spy" : "mmf", label: t, other: round2(v), correct: round2(plan - round2(v)),
    }));
    const A = S.cmpAns || {};
    const show = S.cmpShow;
    const checked = S.cmpChecked || grading();
    keyCmp = { plan, qs };
    let right = 0;
    gradeInfo.cmp = qs.length;
    gradeInfo.cmpRight = 0;
    gradeInfo.sections.cmp = { right: 0, n: qs.length };
    qs.forEach((q) => {
      const res = gradeRaw(A[q.key], q.correct, TOL);
      if (res.ok) { gradeInfo.cmpRight++; gradeInfo.sections.cmp.right++; }
      else if (res.blank) gradeInfo.blank++;
    });
    if (S.cmpJustChecked) {
      recordFirstTries(qs.map((q) => [`cmp|${q.key}`, A[q.key], gradeRaw(A[q.key], q.correct, TOL).ok]));
      S.cmpJustChecked = false;
      save();
    }
    const cmpExplain = (q, res) => {
      const v = parseNum(A[q.key]);
      if (res.blank) return "Fill this in";
      if (res.round) return "Round to 2 decimal places (the nearest cent).";
      if (res.sign) return q.correct < 0 ? `Your plan is worth less than ${q.label}, so the answer is negative. Put a minus sign in front.` : `Your plan is worth more than ${q.label}, so the answer is positive. Remove the minus sign.`;
      if (Math.abs(v - round2(plan + q.other)) < 0.006) return "You added. Subtract: Your plan − " + q.label + ".";
      return `Subtract: ${money(plan)} − ${money(q.other)}. Check your subtraction.`;
    };
    const rowsHtml = qs.map((q) => {
      const res = checked ? gradeRaw(A[q.key], q.correct, TOL) : null;
      if (res && res.ok) right++;
      let cell;
      if (show) {
        cell = `<b>${q.correct >= 0 ? "" : "−"}${money(Math.abs(q.correct))}</b>${checked ? (res.ok ? ' <span class="mark ok">✓</span>' : ' <span class="mark no">✗</span>') : ""}`;
      } else {
        const cls = res ? (res.ok ? "right" : "wrong") : "";
        const hint = res && !res.ok && !S.locked ? cmpExplain(q, res) : "";
        cell = `<span class="ans-wrap"><span class="unit">$</span><input class="ans ${cls}" inputmode="decimal" placeholder="0.00" data-c="${q.key}" value="${esc(A[q.key] || "")}" ${S.locked || (res && res.ok) ? "readonly" : ""} aria-label="Your plan minus ${esc(q.label)}">${res ? (res.ok ? '<span class="mark ok">✓</span>' : '<span class="mark no">✗</span>') : ""}</span>${hint ? `<span class="hint">${esc(hint)}</span>` : ""}`;
      }
      return `<div class="cmp-row"><div class="cmp-eq">Your plan <span class="muted">(${money(plan)})</span> − ${esc(q.label)} <span class="muted">(${money(q.other)})</span> =</div><div class="cmp-ans">${cell}</div></div>`;
    }).join("");
    const allRight = checked && right === qs.length;
    let msg = "";
    if (checked && !S.locked) {
      if (allRight || show) {
        const words = qs.map((q) => `${money(Math.abs(q.correct))} ${q.correct >= 0 ? "more" : "less"} than ${q.key === "spy" ? "the S&P 500 index fund" : "the money market"}`);
        msg = `<p class="msg ${allRight ? "ok" : ""}">${allRight ? "🎉 Correct! " : ""}Your plan is worth ${words.join(", and ")}.${qs[0] && qs[0].correct < 0 ? " Many professional investors don't beat the S&P 500 either — that's why lots of people invest in index funds." : ""}</p>`;
      } else {
        msg = `<p class="msg error">Some answers need fixing. Look at the boxes marked ✗, then check again.</p>`;
      }
    }
    $("cmpQuiz").innerHTML = `<h3>Your turn: how did your plan compare? <button type="button" class="th-help" data-formula="cmp" aria-label="How to calculate the comparison"><span class="i">ⓘ</span> Formula</button></h3>
      <p>Subtract to find how much more your plan is worth than each choice. <strong>Round to the nearest cent (2 decimal places).</strong> Being off by $0.01 is OK. If your plan is worth <em>less</em>, your answer will be negative — use a minus sign (like <code>-125.40</code>).</p>
      ${rowsHtml}
      <div class="quiz-actions no-print">
        ${allRight || show || S.locked ? "" : '<button id="cmpCheck" class="btn primary" type="button">Check my comparisons</button><span class="muted small">Checking never lowers your grade.</span>'}
        ${!allRight && !show && !S.locked && (S.cmpTries || 0) >= 2 ? '<button id="cmpShow" class="btn ghost" type="button">Show me the correct answers</button><p class="warn-label">⚠️ <strong>Warning:</strong> If you click “Show me the correct answers,” every answer you haven’t gotten right yet will count as <strong>wrong</strong> on your grade.</p>' : ""}
      </div>${msg}`;
  }


  // ---------- vocabulary ----------
  const VOCAB = [
    ["401k", "A retirement savings account you get through your job. Money comes out of your paycheck before taxes, and many companies add extra money (a \"match\"). You usually can't take it out without a penalty until about age 59½.", ["401(k)"]],
    ["Employer match", "Money your company adds to your 401k when you put money in. For example, a company might add 50¢ for every $1 you save. It's like free money.", ["company's contribution", "company contribution"]],
    ["Retirement", "The time in life when you stop working, usually in your 60s. A 401k helps you save money to live on then.", []],
    ["Invest", "To put money into something, like stocks, hoping it will grow over time.", ["investing", "investment", "invested"]],
    ["Stock", "A small piece of ownership in a company. If the company does well, the stock usually goes up in value.", ["stocks"]],
    ["Share", "One unit of a company's stock. If you buy 3 shares, you own 3 pieces of that company.", ["shares"]],
    ["Stock price", "How much it costs to buy one share of a company's stock. It changes every day the stock market is open.", ["price per share", "share price"]],
    ["Closing price", "The last price of a stock at the end of a trading day (4 PM Eastern time).", ["close of trading"]],
    ["Stock symbol", "A short code for a company's stock, like AAPL for Apple or NKE for Nike. Also called a ticker.", ["ticker", "stock symbol"]],
    ["Portfolio", "All of the investments you own, together.", []],
    ["Market cap", "What a whole company is worth: the price of one share × the number of shares. Short for market capitalization.", ["market capitalization"]],
    ["Large cap", "A company worth more than $10 billion. Usually big, well-known, and steadier.", []],
    ["Mid cap", "A company worth $2 billion to $10 billion. Often growing, with some risk.", []],
    ["Small cap", "A company worth less than $2 billion. Can grow fast, but is usually riskier.", []],
    ["Sector", "A part of the economy, like technology, health care or energy. Companies in the same sector do similar kinds of business.", ["sectors"]],
    ["Diversification", "Spreading your money across many different investments and sectors, so one bad investment doesn't hurt you too much. \"Don't put all your eggs in one basket.\"", ["diversified", "diversifying"]],
    ["Dividend", "Part of a company's profits paid out to the people who own its stock, usually every 3 months.", ["dividends"]],
    ["Reinvest", "To use money you earned from an investment (like a dividend) to buy more of that investment.", ["reinvested", "reinvesting"]],
    ["Stock split", "When a company turns each share into more shares and divides the price by the same number. A 2-for-1 split turns 1 share worth $100 into 2 shares worth $50. Your total value doesn't change.", ["stock splits", "split their stock"]],
    ["Reverse split", "The opposite of a stock split: shares are combined into fewer shares that each cost more. Your total value doesn't change.", []],
    ["Money market", "A very safe savings account that pays interest. Your money grows slowly but doesn't go down like stocks can.", ["money market account", "high-yield money market"]],
    ["Interest", "Money a bank or account pays you for keeping your money there. It's usually a percent of your balance each year.", []],
    ["Cash", "Money that isn't invested. It's safe, but it doesn't grow.", []],
    ["S&P 500", "A list of about 500 of the biggest companies in the U.S. People use it to measure how the whole stock market is doing.", []],
    ["Index fund", "A single investment that owns all the stocks in an index, like the S&P 500. It's an easy way to diversify.", ["index funds"]],
    ["Cost", "How much you paid for an investment: price per share × number of shares you bought.", []],
    ["Value", "How much an investment is worth now: number of shares you own × today's price.", ["value today"]],
    ["Gain", "Money you made on an investment. Gain = value today − cost (when the answer is positive).", []],
    ["Loss", "Money you lost on an investment. When value today is less than cost, the gain/loss is negative.", []],
    ["Return on investment (ROI)", "How much your investment grew, as a percent of what you paid. ROI = (value today − cost) ÷ cost × 100.", ["ROI", "return on investment", "rate of return"]],
    ["Percent change", "How much something went up or down, as a percent of where it started. Percent change = (new − old) ÷ old × 100.", ["% change"]],
    ["Risk", "The chance that an investment loses money or goes up and down a lot.", ["risky", "riskier"]],
    ["Conservative", "An investing plan that takes less risk. It usually grows more slowly but more steadily.", []],
    ["Beta", "A number that shows how much a stock moves compared with the whole market. The S&P 500's beta is 1. A beta of 2 means it tended to move about twice as much as the market, up or down.", []],
    ["Compound growth", "When your earnings start earning money too, so your money grows faster and faster over time. Reinvested dividends and interest both compound.", ["compounding", "compounded"]],
  ];
  const vocabIndex = [];
  VOCAB.forEach(([term, def, alts]) => [term, ...alts].forEach((w) => vocabIndex.push({ w, term, def })));
  vocabIndex.sort((a, b) => b.w.length - a.w.length);
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const termRe = new RegExp("(^|[^A-Za-z0-9&])(" + vocabIndex.map((v) => escRe(v.w)).join("|") + ")(?![A-Za-z0-9])", "i");
  const findTerm = (word) => vocabIndex.find((v) => v.w.toLowerCase() === word.toLowerCase());

  function renderVocab(filter) {
    const q = (filter || "").trim().toLowerCase();
    const list = [...VOCAB].sort((a, b) => a[0].localeCompare(b[0]))
      .filter(([t, d, alts]) => !q || t.toLowerCase().includes(q) || d.toLowerCase().includes(q) || alts.some((x) => x.toLowerCase().includes(q)));
    $("vocabList").innerHTML = list.length
      ? list.map(([t, d]) => `<dt id="vocab-${esc(t.replace(/\W+/g, "-"))}">${esc(t)}</dt><dd>${esc(d)}</dd>`).join("")
      : `<p class="muted">No words match "${esc(filter)}".</p>`;
  }
  function openVocab(term) {
    hideTermPop();
    $("vocabSearch").value = "";
    renderVocab("");
    $("vocabPanel").hidden = false;
    if (term) {
      const el = document.getElementById("vocab-" + term.replace(/\W+/g, "-"));
      if (el) { el.scrollIntoView({ block: "center" }); el.classList.add("flash"); setTimeout(() => el.classList.remove("flash"), 1600); }
    } else {
      $("vocabSearch").focus();
    }
  }
  // Underline vocabulary words in the page text (first time each word appears in a section).
  function linkTerms(root) {
    if (!root) return;
    const seen = new Set([...root.querySelectorAll(".term")].map((t) => t.dataset.term));
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement.closest("button, input, .term, script, h1, h2, h3, h4, label, .amt, .cap, .sector, .chip, .idea, table, .risk-scale, figcaption, code") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach((node) => {
      let text = node.nodeValue;
      const frag = document.createDocumentFragment();
      let changed = false;
      let m;
      while ((m = termRe.exec(text))) {
        const hit = findTerm(m[2]);
        if (!hit || seen.has(hit.term)) {
          const cut = m.index + m[0].length;
          frag.appendChild(document.createTextNode(text.slice(0, cut)));
          text = text.slice(cut);
          continue;
        }
        seen.add(hit.term);
        changed = true;
        const start = m.index + m[1].length;
        frag.appendChild(document.createTextNode(text.slice(0, start)));
        const span = document.createElement("span");
        span.className = "term";
        span.tabIndex = 0;
        span.dataset.term = hit.term;
        span.textContent = m[2];
        frag.appendChild(span);
        text = text.slice(start + m[2].length);
      }
      if (!changed) return;
      frag.appendChild(document.createTextNode(text));
      node.parentNode.replaceChild(frag, node);
    });
  }
  function showTermPop(el) {
    const t = VOCAB.find((v) => v[0] === el.dataset.term);
    if (!t) return;
    const pop = $("termPop");
    pop.innerHTML = `<strong>${esc(t[0])}</strong><p>${esc(t[1])}</p><button type="button" class="link-btn" data-open="${esc(t[0])}">See all vocabulary words →</button>`;
    pop.hidden = false;
    const r = el.getBoundingClientRect();
    const w = Math.min(320, window.innerWidth - 20);
    pop.style.width = w + "px";
    pop.style.left = Math.max(10, Math.min(window.innerWidth - w - 10, r.left + window.scrollX)) + "px";
    pop.style.top = r.bottom + window.scrollY + 6 + "px";
  }
  function hideTermPop() { $("termPop").hidden = true; }

  // ---------- formula help on the results table ----------
  const FORMULAS = {
    cost: { title: "Cost", f: "Cost = Price then × Shares bought",
      ex: "Example: 3 shares bought at $40.00 each → $40.00 × 3 = $120.00" },
    shares: { title: "Shares now", f: "Shares now = Shares bought × stock split + shares from reinvested dividends",
      ex: "Example: 1 share with a 2-for-1 split becomes 2 shares. If dividends bought 0.05 more, you have 2.05 shares. (This one is already filled in for you.)" },
    value: { title: "Value today", f: "Value today = Shares now × Price today",
      ex: "Example: 2.05 shares × $60.00 = $123.00 (This one is already filled in for you.)" },
    gl: { title: "Gain / loss", f: "Gain / loss = Value today − Cost",
      ex: "Example: Value today $150.00 − Cost $120.00 = $30.00 (a gain). If Value today is less than Cost, the answer is negative (a loss), like $90.00 − $120.00 = −$30.00.",
      more: "Total rows: use the row's own Value today and Cost. For Total 401k, Cost is the full $3,000.00. Round to the nearest cent (2 decimal places, like 30.25). Being off by $0.01 is OK." },
    roi: { title: "% change (ROI)", f: "ROI = (Value today − Cost) ÷ Cost × 100 = Gain / loss ÷ Cost × 100",
      ex: "Example: $30.00 ÷ $120.00 × 100 = 25.00%. A loss gives a negative percent: −$30.00 ÷ $120.00 × 100 = −25.00%.",
      more: "Always divide by Cost (what you paid), not Value today. Round to the nearest hundredth of a percent (2 decimal places, like 25.13). Being off by 0.01 is OK." },
    cmp: { title: "Comparing your plan", f: "Difference = Your plan − the other choice",
      ex: "Example: $4,000.00 − $4,500.00 = −$500.00, so your plan is worth $500.00 less. A positive answer means your plan is worth more.",
      more: "Round to the nearest cent (2 decimal places). Being off by $0.01 is OK." },
  };
  function showFormulaPop(el) {
    const F = FORMULAS[el.dataset.formula];
    if (!F) return;
    const pop = $("termPop");
    pop.innerHTML = `<strong>${esc(F.title)}</strong><p class="formula-line">${esc(F.f)}</p><p>${esc(F.ex)}</p>${F.more ? `<p class="muted small">${esc(F.more)}</p>` : ""}`;
    pop.hidden = false;
    const r = el.getBoundingClientRect();
    const w = Math.min(340, window.innerWidth - 20);
    pop.style.width = w + "px";
    pop.style.left = Math.max(10, Math.min(window.innerWidth - w - 10, r.left + window.scrollX + r.width / 2 - w / 2)) + "px";
    pop.style.top = r.bottom + window.scrollY + 6 + "px";
  }
  window.addEventListener("scroll", () => { if (!$("termPop").hidden) hideTermPop(); }, { passive: true });
  document.addEventListener("click", (e) => {
    const t = e.target.closest(".term");
    if (t) { showTermPop(t); return; }
    const fh = e.target.closest(".th-help");
    if (fh) { showFormulaPop(fh); return; }
    const open = e.target.closest("[data-open]");
    if (open) { openVocab(open.dataset.open); return; }
    if (!e.target.closest("#termPop")) hideTermPop();
  });
  document.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.classList && e.target.classList.contains("term")) { e.preventDefault(); showTermPop(e.target); }
    if (e.key === "Escape") { hideTermPop(); $("vocabPanel").hidden = true; $("savePanel").hidden = true; }
  });
  $("vocabBtn").addEventListener("click", () => openVocab(null));
  $("vocabClose").addEventListener("click", () => ($("vocabPanel").hidden = true));
  $("vocabPanel").addEventListener("click", (e) => { if (e.target.id === "vocabPanel") $("vocabPanel").hidden = true; });
  $("vocabSearch").addEventListener("input", (e) => renderVocab(e.target.value));
  const TERM_AREAS = ["intro", "pickHelp", "ideas", "choiceStep", "reviewStep", "adjustStep", "quizBox", "splitNote", "divNote", "riskWrap", "cmpQuiz"];
  const linkAll = () => TERM_AREAS.forEach((id) => linkTerms($(id)));

  // ---------- master render ----------
  function render() {
    const phase = S.phase;
    $("startDate").textContent = fmtDate(S.startDate, true);
    document.querySelectorAll(".tradeDate").forEach((el) => (el.textContent = fmtDate(S.tradeDate)));
    document.querySelectorAll(".budgetAmt").forEach((el) => (el.textContent = money(S.budget).replace(".00", "")));
    $("budgetText").textContent = money(S.budget).replace(".00", "");
    document.querySelectorAll(".minS").forEach((el) => (el.textContent = D.min_stocks));
    document.querySelectorAll(".maxS").forEach((el) => (el.textContent = D.max_stocks));

    $("intro").hidden = false;
    $("budgetBar").hidden = phase === "results";
    $("pickStep").hidden = phase === "results" || phase === "review";
    $("reviewStep").hidden = phase !== "review";
    if (phase === "review") renderReview();
    $("portfolioStep").hidden = phase === "results";
    $("adjustStep").hidden = phase !== "adjust";
    $("results").hidden = phase !== "results";
    const n = S.picks.length;
    const showChoice = phase === "pick" && n >= D.min_stocks && (!S.moreStocks || n >= D.max_stocks);
    const wasHidden = $("choiceStep").hidden;
    $("choiceStep").hidden = !showChoice;
    if (showChoice) {
      $("choiceCount").textContent = n;
      $("choiceLeft").textContent = money(remainingC() / 100);
      $("choiceMore").hidden = n >= D.max_stocks;
      if (wasHidden) setTimeout(() => $("choiceStep").scrollIntoView({ behavior: "smooth", block: "center" }), 50);
    }

    $("pickTitle").textContent = phase === "pick" ? "Step 1: Pick your stocks" : "Add more stocks";
    const full = S.picks.length >= D.max_stocks && phase === "pick";
    $("search").disabled = full;
    $("ideasBtn").parentElement.hidden = full;
    if (full) $("ideas").hidden = true;
    $("search").placeholder = full ? `You have ${D.max_stocks} stocks — that's the maximum` : "Search for a company…";

    if (phase !== "results") { renderBudget(); renderPortfolio(); renderQuote(); }
    if (phase === "adjust") renderAdjust();
    if (phase === "results") renderResults();
    linkAll();
  }

  // ---------- events ----------
  $("search").addEventListener("input", () => { selected = null; $("quote").hidden = true; showSuggestions(); });
  $("search").addEventListener("keydown", (e) => {
    const items = [...$("suggestions").querySelectorAll("li[data-t]")];
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!items.length) return;
      e.preventDefault();
      activeIdx = (activeIdx + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items.forEach((li, i) => li.classList.toggle("active", i === activeIdx));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!$("suggestions").hidden && items[activeIdx]) choose(items[activeIdx].dataset.t);
      else if (selected && $("buyBtn") && !$("buyBtn").disabled) buy(selected);
    } else if (e.key === "Escape") {
      $("suggestions").hidden = true;
    }
  });
  $("suggestions").addEventListener("mousedown", (e) => {
    const li = e.target.closest("li[data-t]");
    if (li) { e.preventDefault(); choose(li.dataset.t); }
  });
  $("search").addEventListener("blur", () => setTimeout(() => ($("suggestions").hidden = true), 150));

  $("ideasBtn").addEventListener("click", () => {
    const open = $("ideas").hidden;
    $("ideas").hidden = !open;
    $("ideasBtn").textContent = open ? "Hide example companies" : "Stuck? See example companies by size or sector";
    if (open) renderIdeas();
  });
  $("ideasShuffle").addEventListener("click", renderIdeas);
  document.querySelectorAll("#ideas .tab").forEach((b) => b.addEventListener("click", () => { ideasMode = b.dataset.mode; renderIdeas(); }));
  $("ideas").addEventListener("click", (e) => {
    const b = e.target.closest("button.idea");
    if (!b) return;
    choose(b.dataset.t);
    $("quote").scrollIntoView({ behavior: "smooth", block: "center" });
  });
  function changeStocks(t) {
    S.phase = "pick"; S.moreStocks = true; save(); render();
    if (t) choose(t);
    $("pickStep").scrollIntoView({ behavior: "smooth", block: "start" });
    flash($("pickMsg"), `To swap a stock, click Remove next to it in your portfolio, then add a new one. You can have up to ${D.max_stocks} stocks. Click "I'm done picking my stocks" when you're finished.`);
  }
  $("reviewYes").addEventListener("click", () => changeStocks(null));
  $("reviewNo").addEventListener("click", () => {
    S.phase = "adjust"; save(); render();
    $("adjustStep").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  $("sectorsMissed").addEventListener("click", (e) => {
    const b = e.target.closest("button.idea");
    if (b) changeStocks(b.dataset.t);
  });
  $("choiceMore").addEventListener("click", () => {
    S.moreStocks = true; save(); render();
    $("search").focus();
    $("pickStep").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  $("choiceShares").addEventListener("click", () => { S.leftoverChoice = null; save(); $("donePicking").click(); });
  $("choiceMMF").addEventListener("click", () => { S.mmf = true; S.leftoverChoice = "mmf"; save(); $("donePicking").click(); });
  $("choiceCash").addEventListener("click", () => { S.mmf = false; S.leftoverChoice = "cash"; save(); $("donePicking").click(); });
  $("donePicking").addEventListener("click", () => {
    if (S.picks.length < D.min_stocks) return;
    S.phase = "review"; save(); render();
    $("reviewStep").scrollIntoView({ behavior: "smooth", block: "start" });
  });
  $("mmfToggle").addEventListener("change", (e) => {
    S.mmf = e.target.checked;
    if (S.leftoverChoice) S.leftoverChoice = S.mmf ? "mmf" : "cash";
    save(); render();
  });
  $("reveal").addEventListener("click", () => {
    if (S.picks.length < D.min_stocks) return;
    S.phase = "results"; save(); render();
    window.scrollTo({ top: $("results").offsetTop - 10, behavior: "smooth" });
  });
  document.querySelector(".results-table").addEventListener("input", (e) => {
    const i = e.target.closest("input.ans");
    if (!i) return;
    S.ans = S.ans || {};
    S.ans[i.dataset.t] = S.ans[i.dataset.t] || {};
    S.ans[i.dataset.t][i.dataset.k] = i.value;
    save();
  });
  document.querySelector(".results-table").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.closest("input.ans")) $("checkBtn").click();
  });
  $("checkBtn").addEventListener("click", () => {
    S.checked = true;
    S.justChecked = true;
    S.tries = (S.tries || 0) + 1;
    save(); render();
    // all right?
    const allRight = [...document.querySelectorAll(".results-table input.ans")].every((i) => i.classList.contains("right"));
    if (allRight && !S.allRight) { S.allRight = true; save(); render(); }
    $("quizMsg").scrollIntoView({ behavior: "smooth", block: "center" });
  });
  $("showAnswersBtn").addEventListener("click", () => { S.showAnswers = true; S.checked = true; save(); render(); });
  $("cmpQuiz").addEventListener("input", (e) => {
    const i = e.target.closest("input.ans");
    if (!i) return;
    S.cmpAns = S.cmpAns || {};
    S.cmpAns[i.dataset.c] = i.value;
    save();
  });
  $("cmpQuiz").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.closest("input.ans") && $("cmpCheck")) $("cmpCheck").click();
  });
  $("cmpQuiz").addEventListener("click", (e) => {
    if (e.target.id === "cmpCheck") { S.cmpChecked = true; S.cmpJustChecked = true; S.cmpTries = (S.cmpTries || 0) + 1; save(); render(); }
    if (e.target.id === "cmpShow") { S.cmpShow = true; S.cmpChecked = true; save(); render(); }
  });
  const doPrint = () => { beforePrint(); setTimeout(() => window.print(), 50); };
  $("printBtn").addEventListener("click", () => { if (S.locked) doPrint(); else $("printConfirm").hidden = false; });
  $("printYes").addEventListener("click", () => { $("printConfirm").hidden = true; doPrint(); });
  $("printNo").addEventListener("click", () => ($("printConfirm").hidden = true));
  $("printConfirm").addEventListener("click", (e) => { if (e.target.id === "printConfirm") $("printConfirm").hidden = true; });
  document.querySelectorAll(".restart-btn").forEach((b) => b.addEventListener("click", () => {
    $("restartConfirm").hidden = false;
    $("restartNo").focus();
  }));
  $("restartNo").addEventListener("click", () => ($("restartConfirm").hidden = true));
  $("saveCodeBtn").addEventListener("click", async () => {
    $("savePanel").hidden = false;
    $("copyMsg").textContent = ""; $("loadMsg").hidden = true; $("loadCode").value = "";
    $("saveCode").value = "Making your code…";
    try { $("saveCode").value = await makeCode(); } catch (e) { $("saveCode").value = "Sorry — couldn't make a code in this browser."; }
  });
  $("saveClose").addEventListener("click", () => ($("savePanel").hidden = true));
  $("savePanel").addEventListener("click", (e) => { if (e.target.id === "savePanel") $("savePanel").hidden = true; });
  $("copyCode").addEventListener("click", async () => {
    $("saveCode").select();
    try { await navigator.clipboard.writeText($("saveCode").value); $("copyMsg").textContent = "Copied! Paste it somewhere safe."; }
    catch (e) { document.execCommand && document.execCommand("copy"); $("copyMsg").textContent = "Copied (or press Ctrl+C)."; }
  });
  $("loadBtn").addEventListener("click", async () => {
    const m = $("loadMsg");
    try {
      const obj = await readCode($("loadCode").value);
      setData(await dataFor(obj)); // use the prices that work was started with
      S = applyKnownLock(obj); selected = null; save(); render();
      flash(m, `✓ Loaded! You have ${S.picks.length} stock${S.picks.length === 1 ? "" : "s"}. Your work is now saved in this browser too.`, "ok");
      setTimeout(() => { $("savePanel").hidden = true; window.scrollTo({ top: 0 }); }, 1200);
    } catch (e) {
      flash(m, "That code didn't work. Make sure you copied the whole code (it starts with 401K).", "error");
    }
  });
  $("restartConfirm").addEventListener("click", (e) => { if (e.target.id === "restartConfirm") $("restartConfirm").hidden = true; });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") $("restartConfirm").hidden = true; });
  $("restartYes").addEventListener("click", () => {
    if (LATEST) setData(LATEST); // starting over uses today's prices
    S = fresh(); selected = null; save();
    $("restartConfirm").hidden = true; $("search").value = "";
    $("ideas").hidden = true; $("quote").hidden = true; $("pickMsg").hidden = true;
    render(); window.scrollTo({ top: 0 });
  });

  // ---------- start ----------
  fetch("data/prices.json", { cache: "no-cache" })
    .then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(async (data) => {
      LATEST = data;
      const saved = load();
      const started = saved && saved.v === 1 && Array.isArray(saved.picks) && (saved.picks.length > 0 || saved.phase !== "pick");
      let note = "";
      if (started) {
        try {
          setData(await dataFor(saved));
          if (!saved.snap) saved.snap = snapId(D);
        } catch (e) {
          setData(LATEST); // the old prices are no longer available
          note = "The prices from when you started are no longer available, so this page is using today's prices. Click Start over for a fresh start.";
        }
        S = saved;
      } else {
        setData(LATEST);
        S = fresh();
      }
      $("loading").hidden = true;
      save();
      render();
      if (note) flash($("pickMsg"), note, "error");
    })
    .catch(() => {
      $("loading").innerHTML = "Stock prices haven't loaded yet. If this site was just set up, the price update may still be running — try again in a few minutes.";
    });
})();
