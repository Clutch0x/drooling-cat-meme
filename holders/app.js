/* $drooling holder ledger. Talks to DexScreener, RugCheck, and public Solana RPCs. */
(function () {
  "use strict";
  const L = window.Ledger;
  const WL_KEY = "droolingcat_watchlist_v1";
  const RPC_KEY = "droolingcat_custom_rpc_v1";
  const CLASS_ORDER = ["diamond", "whale", "accumulator", "fresh", "holder", "flipper", "mover", "paper", "unranked", "lp"];
  const PROVIDERS = [
    { id: "publicnode", name: "PublicNode", url: "https://solana-rpc.publicnode.com" },
    { id: "pocket", name: "Pocket", url: "https://solana.api.pocket.network" },
    { id: "crouton", name: "Crouton", url: "https://rpc.public.crouton.digital/mainnet/solana" },
    { id: "leorpc", name: "LeoRPC", url: "https://solana.leorpc.com/?api_key=FREE" }
  ];

  const state = {
    price: null,
    pairs: [],
    rug: null,
    supply: null,
    decimals: 6,
    directory: { owners: new Map(), tokenAccounts: new Map(), vaults: new Map() },
    holders: [],
    lps: [],
    holderMeta: null,
    holderError: "",
    classes: {},
    watch: [],
    inspect: null,
    inspectGen: 0,
    sort: { key: "amount", dir: "desc" },
    filter: "all",
    query: "",
    floorTs: null,
    endpoint: "",
    historyShallow: false
  };

  const cache = new Map();
  const txCache = new Map();
  const sticky = new Map();
  const tails = {};
  const gaps = {};
  const jobs = [];
  const queued = new Set();
  let draining = false;
  let paused = false;

  function $(id) { return document.getElementById(id); }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
  function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

  function setStatus(text, kind) {
    const el = $("statusLine");
    if (!el) return;
    el.textContent = text || "";
    el.className = "status" + (kind ? " " + kind : "");
  }

  function safeErr(err) {
    return String((err && err.message) || "request failed").replace(/api[_-]?key=[^&\s]+/gi, "api-key=…").slice(0, 200);
  }

  function storageGet(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try { localStorage.setItem(key, value); return true; } catch (e) { return false; }
  }
  function storageDel(key) {
    try { localStorage.removeItem(key); } catch (e) {}
  }

  function validRpc(raw) {
    const text = String(raw || "").trim();
    if (!text) return "";
    let url;
    try { url = new URL(text); } catch (e) { return ""; }
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return "";
    return url.toString();
  }

  function customUrl() { return validRpc(storageGet(RPC_KEY) || ""); }

  function hostOf(url) {
    try { return new URL(url).host; } catch (e) { return "custom rpc"; }
  }

  function paintRpcButton() {
    const btn = $("openRpc");
    if (btn) btn.textContent = customUrl() ? "custom rpc" : "rpc settings";
  }

  function pace(id) {
    const gap = gaps[id] || 260;
    const prev = tails[id] || Promise.resolve();
    const next = prev.then(function () { return sleep(gap); });
    tails[id] = next.catch(function () {});
    return next;
  }

  function penalize(id) {
    gaps[id] = Math.min(2200, (gaps[id] || 260) * 2);
  }

  function isRate(err) {
    if (!err) return false;
    return Boolean(err.rateLimit || err.http === 429 || /rate limit|too many requests/i.test(err.message || ""));
  }

  function softMiss(err) {
    return /method not found|not available|disabled on this node|excluded from account/i.test((err && err.message) || "");
  }

  function hardRefuse(err) {
    const msg = (err && err.message) || "";
    if (err && (err.http === 401 || err.http === 403)) return true;
    if (err && err.code === -32601) return true;
    return /indexed requests|personal token|not available on the public|access forbidden|invalid api key|api key is not allowed|excluded from account secondary/i.test(msg);
  }

  function refused(provider, method) {
    const until = sticky.get(provider.id + ":" + method) || 0;
    return until > Date.now();
  }

  function stick(provider, method, ms) {
    sticky.set(provider.id + ":" + method, Date.now() + ms);
  }

  function orderFor(method) {
    const pref = {
      getSignaturesForAddress: ["publicnode", "pocket", "crouton", "leorpc"],
      getTransaction: ["publicnode", "pocket", "crouton", "leorpc"],
      getTokenLargestAccounts: ["crouton", "leorpc", "pocket", "publicnode"],
      getProgramAccounts: ["crouton", "leorpc", "pocket", "publicnode"],
      getTokenAccountsByOwner: ["crouton", "leorpc", "pocket", "publicnode"],
      getTokenSupply: ["pocket", "crouton", "publicnode", "leorpc"]
    };
    const ids = pref[method] || ["pocket", "publicnode", "crouton", "leorpc"];
    const list = ids.map(function (id) { return PROVIDERS.find(function (p) { return p.id === id; }); }).filter(Boolean);
    const custom = customUrl();
    if (!custom) return list;
    return [{ id: "custom", name: hostOf(custom), url: custom }].concat(list);
  }

  async function jsonRpc(url, payload, timeout) {
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, timeout || 18000);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: ctrl.signal
      });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch (e) { body = null; }
      if (!res.ok) {
        const err = new Error((body && body.error && body.error.message) || text.slice(0, 180) || ("HTTP " + res.status));
        err.http = res.status;
        err.code = body && body.error && body.error.code;
        if (res.status === 429) err.rateLimit = true;
        throw err;
      }
      return body;
    } catch (err) {
      if (err && err.name === "AbortError") {
        const timeoutErr = new Error("RPC timed out");
        timeoutErr.timeout = true;
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async function rpc(method, params, opts) {
    const timeout = (opts && opts.timeout) || 18000;
    const order = orderFor(method);
    let last = null;
    for (let p = 0; p < order.length; p++) {
      const provider = order[p];
      if (refused(provider, method)) continue;
      const tries = provider.id === "crouton" ? 4 : provider.id === "leorpc" ? 2 : 1;
      for (let i = 0; i < tries; i++) {
        try {
          await pace(provider.id);
          const body = await jsonRpc(provider.url, { jsonrpc: "2.0", id: 1, method: method, params: params }, timeout);
          if (!body || body.error) {
            const err = new Error((body && body.error && body.error.message) || "RPC error");
            err.code = body && body.error && body.error.code;
            if (isRate(err)) err.rateLimit = true;
            throw err;
          }
          state.endpoint = provider.name;
          return body.result;
        } catch (err) {
          last = err;
          if (isRate(err)) {
            penalize(provider.id);
            last.rateLimit = true;
            await sleep(900);
            if (i < tries - 1) continue;
            break;
          }
          if (provider.id === "crouton" && softMiss(err) && i < tries - 1) continue;
          if (provider.id === "leorpc" && /internal|32603|HTTP 5/i.test(err.message || "") && i < tries - 1) {
            await sleep(350);
            continue;
          }
          if (!err.timeout && (hardRefuse(err) || softMiss(err))) {
            stick(provider, method, provider.id === "crouton" ? 45000 : 10 * 60 * 1000);
          }
          break;
        }
      }
    }
    if (!last) last = new Error("No public RPC accepted " + method);
    last.method = method;
    throw last;
  }

  async function rpcCached(method, params, ttl, opts) {
    const key = method + ":" + JSON.stringify(params);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.t < ttl) return hit.v;
    const value = await rpc(method, params, opts);
    cache.set(key, { t: Date.now(), v: value });
    return value;
  }

  function tokenInfoFromAccount(value) {
    if (!value) return null;
    const parsed = value.data && value.data.parsed && value.data.parsed.info;
    if (parsed && parsed.mint) return parsed;
    const b64 = value.data && Array.isArray(value.data) ? value.data[0] : "";
    const raw = b64 ? L.parseRawTokenAccount(b64) : null;
    if (!raw) return null;
    if (raw.tokenAmount.decimals == null) raw.tokenAmount.decimals = state.decimals || 6;
    return raw;
  }

  async function accountInfo(pubkey) {
    try {
      const parsed = await rpcCached("getAccountInfo", [pubkey, { encoding: "jsonParsed" }], 20000);
      if (parsed && parsed.value && parsed.value.data && parsed.value.data.parsed) return parsed.value;
    } catch (e) { /* try raw bytes */ }
    const raw = await rpcCached("getAccountInfo", [pubkey, { encoding: "base64" }], 20000);
    return raw && raw.value;
  }

  async function getMultiple(pubkeys, encoding) {
    const values = [];
    for (let i = 0; i < pubkeys.length; i += 100) {
      const slice = pubkeys.slice(i, i + 100);
      const res = await rpc("getMultipleAccounts", [slice, { encoding: encoding || "base64" }], { timeout: 20000 });
      (res.value || []).forEach(function (value) { values.push(value); });
      while (values.length < i + slice.length) values.push(null);
    }
    return values;
  }

  function rebuildDirectory() {
    state.directory = L.buildLpDirectory(state.pairs, state.rug);
  }

  function nickOf(address) {
    const row = state.watch.find(function (w) { return w.address === address; });
    return row && row.nickname ? row.nickname : "";
  }

  function usdOf(amount, decimals) {
    if (state.price == null || amount == null) return null;
    return L.uiFromRaw(amount, decimals == null ? state.decimals : decimals) * state.price;
  }

  function solscanAccount(address) { return "https://solscan.io/account/" + address; }
  function solscanTx(sig) { return "https://solscan.io/tx/" + sig; }

  function externalLink(href, label) {
    const a = document.createElement("a");
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = label;
    return a;
  }

  function button(label, className, onClick) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = className || "btn";
    btn.textContent = label;
    btn.addEventListener("click", onClick);
    return btn;
  }

  function badge(text, kind) {
    const span = document.createElement("span");
    span.className = "badge" + (kind ? " " + kind : "");
    span.textContent = text;
    return span;
  }

  function cell(label, child, numeric) {
    const td = document.createElement("td");
    td.dataset.label = label;
    if (numeric) td.className = "num";
    if (typeof child === "string") td.textContent = child;
    else if (child) td.append(child);
    return td;
  }

  function classView(owner) {
    return state.classes[owner] || null;
  }

  function behaviorText(cls) {
    if (!cls || cls.loading) return "reading…";
    return L.STANCE_LABELS[cls.stance] || "Holding";
  }

  function classText(cls) {
    if (!cls || cls.loading) return "reading…";
    return (L.CLASS_INFO[cls.id] && L.CLASS_INFO[cls.id].name) || "Unranked";
  }

  async function loadMarket() {
    const grid = $("marketGrid");
    const note = $("marketNote");
    try {
      const res = await fetch("https://api.dexscreener.com/latest/dex/tokens/" + L.MINT);
      if (!res.ok) throw new Error("DexScreener HTTP " + res.status);
      const data = await res.json();
      const pairs = (data && data.pairs ? data.pairs : []).slice().sort(function (a, b) {
        return ((b.liquidity && b.liquidity.usd) || 0) - ((a.liquidity && a.liquidity.usd) || 0);
      });
      state.pairs = pairs;
      rebuildDirectory();
      clear(grid);
      if (!pairs.length) {
        grid.append(statCard("price", "no pair", "DexScreener has no market yet"));
        note.textContent = "";
        return;
      }
      const pair = pairs[0];
      state.price = pair.priceUsd ? Number(pair.priceUsd) : null;
      const change = pair.priceChange && pair.priceChange.h24;
      const changeText = change == null ? pair.dexId || "" : ((Number(change) >= 0 ? "+" : "") + Number(change).toFixed(1) + "% 24h · " + (pair.dexId || ""));
      const txns = (pair.txns && pair.txns.h24) || {};
      const cards = [
        ["price", L.formatPrice(state.price), changeText],
        ["market cap", L.formatUsd(pair.marketCap || pair.fdv), "fully diluted when cap is missing"],
        ["liquidity", L.formatUsd(pair.liquidity && pair.liquidity.usd), "deepest pool"],
        ["24h volume", L.formatUsd(pair.volume && pair.volume.h24), (txns.buys || 0) + " buys · " + (txns.sells || 0) + " sells"]
      ];
      cards.forEach(function (card) { grid.append(statCard(card[0], card[1], card[2])); });
      clear(note);
      note.append(
        document.createTextNode("Tape from DexScreener. "),
        externalLink("https://dexscreener.com/solana/" + L.MINT, "chart"),
        document.createTextNode(" · "),
        externalLink("https://pump.fun/coin/" + L.MINT, "pump.fun"),
        document.createTextNode(" · "),
        externalLink(solscanAccount(L.MINT), "mint")
      );
    } catch (err) {
      clear(grid);
      grid.append(statCard("price", "—", "DexScreener didn't answer"));
      note.textContent = "Live market data didn't load (" + safeErr(err) + "). Holder tools below still work.";
    }
  }

  function statCard(kicker, value, sub) {
    const card = document.createElement("article");
    card.className = "stat";
    const span = document.createElement("span");
    span.textContent = kicker;
    const strong = document.createElement("b");
    strong.textContent = value;
    card.append(span, strong);
    if (sub) {
      const p = document.createElement("p");
      p.textContent = sub;
      card.append(p);
    }
    return card;
  }

  async function loadSafety() {
    const grid = $("safetyGrid");
    const risks = $("riskList");
    const note = $("safetyNote");
    clear(risks);
    try {
      const res = await fetch("https://api.rugcheck.xyz/v1/tokens/" + L.MINT + "/report");
      if (!res.ok) throw new Error("RugCheck HTTP " + res.status);
      const data = await res.json();
      state.rug = data;
      if (data.token && data.token.supply != null && state.supply == null) {
        state.supply = BigInt(String(data.token.supply).split(".")[0]);
        if (data.token.decimals != null) state.decimals = data.token.decimals;
      }
      rebuildDirectory();
      const score = data.score_normalised != null ? data.score_normalised : data.score;
      const pump = (data.markets || []).find(function (m) { return m.pubkey === L.POOL; });
      const locked = pump && pump.lp && pump.lp.lpLockedPct != null ? Math.round(pump.lp.lpLockedPct) + "% locked" : "see RugCheck";
      clear(grid);
      const cards = [
        ["risk score", score == null ? "—" : String(score), "RugCheck, lower is safer" + (data.rugged ? " · flagged rugged" : " · not rugged")],
        ["authorities", (!data.mintAuthority && !data.freezeAuthority) ? "revoked" : "check", "mint " + (data.mintAuthority ? "set" : "none") + " · freeze " + (data.freezeAuthority ? "set" : "none")],
        ["holders", data.totalHolders != null ? Number(data.totalHolders).toLocaleString("en-US") : "—", (data.graphInsidersDetected || 0) + " insider accounts · " + ((data.insiderNetworks || []).length) + " networks"],
        ["main LP", locked, "PumpSwap pool"]
      ];
      cards.forEach(function (card) { grid.append(statCard(card[0], card[1], card[2])); });
      const list = data.risks || [];
      if (!list.length) {
        const li = document.createElement("li");
        li.textContent = "RugCheck reported no risk items on this snapshot.";
        risks.append(li);
      } else {
        list.slice(0, 6).forEach(function (risk) {
          const li = document.createElement("li");
          const b = document.createElement("b");
          b.textContent = (risk.level ? risk.level + " · " : "") + (risk.name || "risk");
          li.append(b);
          if (risk.description) li.append(document.createTextNode(" " + risk.description));
          risks.append(li);
        });
      }
      const fee = data.transferFee && data.transferFee.pct != null ? data.transferFee.pct : 0;
      clear(note);
      note.append(
        document.createTextNode("Transfer fee " + fee + "%. Deployer token balance reported as " + (data.creatorBalance == null ? "unknown" : data.creatorBalance) + ". Insider counts are RugCheck heuristics, not named wallets. "),
        externalLink("https://rugcheck.xyz/tokens/" + L.MINT, "open RugCheck")
      );
    } catch (err) {
      clear(grid);
      grid.append(statCard("score", "—", "RugCheck didn't answer"));
      note.textContent = "Safety data didn't load (" + safeErr(err) + "). Price and wallet tools are independent of this panel.";
    }
  }

  async function loadSupply() {
    try {
      const res = await rpc("getTokenSupply", [L.MINT], { timeout: 12000 });
      if (res && res.value && res.value.amount != null) {
        state.supply = BigInt(res.value.amount);
        if (res.value.decimals != null) state.decimals = res.value.decimals;
      }
    } catch (e) { /* RugCheck supply is the fallback */ }
  }

  async function probeFloor() {
    try {
      const sigs = await rpc("getSignaturesForAddress", [L.POOL_TOKEN, { limit: 1000 }], { timeout: 15000 });
      if (!Array.isArray(sigs) || !sigs.length) return;
      const oldest = sigs[sigs.length - 1];
      state.floorTs = oldest.blockTime || null;
      if (state.floorTs) {
        const span = Date.now() / 1000 - state.floorTs;
        state.historyShallow = sigs.length < 1000 && span < 14 * 86400;
      }
    } catch (e) {
      state.floorTs = null;
    }
    renderHistory();
  }

  function renderHistory() {
    const note = $("historyNote");
    if (!note) return;
    if (!state.historyShallow || !state.floorTs) {
      note.textContent = state.floorTs ? "" : "";
      if (customUrl()) note.textContent = "Custom RPC is on, so hold length can reach past the public history window when that node stores it.";
      else if (!state.historyShallow) note.textContent = "";
      return;
    }
    note.textContent = "Public RPC history currently starts " + L.formatTime(state.floorTs) + ". Diamond hands and OG whale need a first buy at least 90 or 30 days ago, so they stay unconfirmed on this short window. Recent buys, sells, and transfers still get a class. A custom RPC with older history unlocks the long-hold labels.";
  }

  async function labelRows(rows) {
    rows.forEach(function (row) {
      const known = state.directory.tokenAccounts.get(row.tokenAccount) || state.directory.owners.get(row.owner) || "";
      row.lpLabel = known;
    });
    const need = rows.filter(function (row) { return !row.lpLabel; });
    if (!need.length) return rows;
    try {
      const owners = [];
      need.forEach(function (row) { if (owners.indexOf(row.owner) === -1) owners.push(row.owner); });
      const sample = owners.slice(0, 100);
      const values = await getMultiple(sample, "base64");
      const byOwner = new Map();
      sample.forEach(function (owner, i) { byOwner.set(owner, values[i]); });
      need.forEach(function (row) {
        if (row.lpLabel) return;
        row.lpLabel = L.authorityLabel(row.owner, byOwner.get(row.owner), state.directory) || "";
      });
    } catch (e) { /* known pools are still labeled */ }
    return rows;
  }

  function mergeOwners(rows) {
    const map = new Map();
    rows.forEach(function (row) {
      const prev = map.get(row.owner);
      if (!prev) {
        map.set(row.owner, {
          owner: row.owner,
          amount: row.amount,
          tokenAccounts: [row.tokenAccount],
          lpLabel: row.lpLabel || "",
          decimals: row.decimals || state.decimals || 6
        });
      } else {
        prev.amount += row.amount;
        prev.tokenAccounts.push(row.tokenAccount);
        if (!prev.lpLabel && row.lpLabel) prev.lpLabel = row.lpLabel;
      }
    });
    return Array.from(map.values()).sort(function (a, b) { return a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0; });
  }

  function publishRows(rows, meta) {
    const merged = mergeOwners(rows);
    state.lps = merged.filter(function (row) { return row.lpLabel; });
    state.holders = merged.filter(function (row) { return !row.lpLabel; }).slice(0, 50);
    state.holders.forEach(function (row, i) { row.rank = i + 1; });
    state.holderMeta = meta;
    state.holderError = "";
    renderHolders();
  }

  async function ownersFromLargest(list) {
    const addresses = list.map(function (row) { return row.address; });
    let values;
    try {
      values = await getMultiple(addresses, "jsonParsed");
    } catch (e) {
      values = await getMultiple(addresses, "base64");
    }
    return list.map(function (row, i) {
      const info = tokenInfoFromAccount(values[i]);
      return {
        tokenAccount: row.address,
        owner: info && info.owner ? info.owner : "",
        amount: BigInt(row.amount || (info && info.tokenAmount && info.tokenAmount.amount) || "0"),
        decimals: row.decimals || (info && info.tokenAmount && info.tokenAmount.decimals) || state.decimals || 6,
        lpLabel: ""
      };
    }).filter(function (row) { return row.owner && row.amount > 0n; });
  }

  async function loadHolders() {
    $("holderBanner").textContent = "Asking the chain for holders…";
    const custom = Boolean(customUrl());
    let scanError = "";
    try {
      const scanned = await rpc("getProgramAccounts", [L.TOKEN_2022, {
        encoding: "base64",
        commitment: "confirmed",
        dataSlice: { offset: 0, length: 72 },
        filters: [{ memcmp: { offset: 0, bytes: L.MINT } }]
      }], { timeout: custom ? 22000 : 12000 });
      const decoded = L.decodeHolderAccounts(scanned);
      if (!decoded.length) throw new Error("scan returned no token accounts");
      const candidates = decoded.slice(0, 120);
      await labelRows(candidates);
      publishRows(candidates, { mode: "scan", scanned: decoded.length, largest: 0 });
      return;
    } catch (err) {
      scanError = safeErr(err);
    }

    try {
      const largest = await rpc("getTokenLargestAccounts", [L.MINT, { commitment: "confirmed" }], { timeout: 15000 });
      const list = (largest && largest.value) || [];
      if (!list.length) throw new Error("largest-account list was empty");
      const detailed = await ownersFromLargest(list);
      if (!detailed.length) throw new Error("could not read holder owners");
      await labelRows(detailed);
      publishRows(detailed, { mode: "largest", scanned: 0, largest: list.length, scanError: scanError });
      return;
    } catch (err) {
      const rugRows = state.rug && state.rug.topHolders;
      if (rugRows && rugRows.length) {
        const detailed = rugRows.map(function (row) {
          return {
            tokenAccount: row.address,
            owner: row.owner,
            amount: BigInt(String(row.amount).split(".")[0] || "0"),
            decimals: row.decimals || state.decimals || 6,
            lpLabel: ""
          };
        }).filter(function (row) { return row.owner && row.amount > 0n; });
        await labelRows(detailed);
        publishRows(detailed, { mode: "rugcheck", scanned: 0, largest: 0, scanError: scanError });
        return;
      }
      state.holders = [];
      state.lps = [];
      state.holderMeta = null;
      state.holderError = "Holder list didn't load. " + scanError + " Largest accounts: " + safeErr(err) + ". Market and safety above are unaffected. Add a custom RPC and refresh.";
      renderHolders();
    }
  }

  function bannerText() {
    if (state.holderError) return state.holderError;
    const meta = state.holderMeta;
    if (!meta) return "Asking the chain for holders…";
    if (meta.mode === "scan") {
      return "Top " + state.holders.length + " non-LP holders from a Token-2022 account scan (" + Number(meta.scanned).toLocaleString("en-US") + " token accounts on this mint).";
    }
    if (meta.mode === "largest") {
      const limited = state.holders.length < 50;
      return "Showing " + state.holders.length + " non-LP holders from the " + meta.largest + " largest token accounts. getProgramAccounts was refused" + (limited ? ", so this is the public top-list fallback rather than a full top 50." : ". This node returned enough accounts to fill 50 non-LP holders.");
    }
    return "Public RPCs blocked both the full scan and the largest-account list. Showing RugCheck's top " + state.holders.length + " non-LP snapshot so the table isn't empty. A custom RPC unlocks a live top 50.";
  }

  function compareHolders(a, b) {
    const dir = state.sort.dir === "asc" ? 1 : -1;
    const ca = classView(a.owner) || {};
    const cb = classView(b.owner) || {};
    const key = state.sort.key;
    let av;
    let bv;
    if (key === "rank") { av = a.rank; bv = b.rank; }
    else if (key === "amount") { av = a.amount; bv = b.amount; }
    else if (key === "pct") { av = L.pctOf(a.amount, state.supply) || 0; bv = L.pctOf(b.amount, state.supply) || 0; }
    else if (key === "usd") { av = usdOf(a.amount, a.decimals) || 0; bv = usdOf(b.amount, b.decimals) || 0; }
    else if (key === "class") {
      av = CLASS_ORDER.indexOf(ca.id);
      bv = CLASS_ORDER.indexOf(cb.id);
      if (av < 0) av = 50;
      if (bv < 0) bv = 50;
    } else if (key === "stance") { av = ca.stance || "zzz"; bv = cb.stance || "zzz"; }
    else if (key === "held") { av = ca.seconds == null ? -1 : ca.seconds; bv = cb.seconds == null ? -1 : cb.seconds; }
    else if (key === "last") { av = ca.lastTs || 0; bv = cb.lastTs || 0; }
    else { av = (nickOf(a.owner) || a.owner).toLowerCase(); bv = (nickOf(b.owner) || b.owner).toLowerCase(); }
    if (typeof av === "bigint" || typeof bv === "bigint") {
      if (av > bv) return dir;
      if (av < bv) return -dir;
      return a.rank - b.rank;
    }
    if (av < bv) return -dir;
    if (av > bv) return dir;
    return a.rank - b.rank;
  }

  function visibleHolders() {
    const q = state.query.trim().toLowerCase();
    return state.holders.filter(function (row) {
      if (q && row.owner.toLowerCase().indexOf(q) === -1 && nickOf(row.owner).toLowerCase().indexOf(q) === -1) return false;
      if (state.filter === "all") return true;
      const cls = classView(row.owner);
      if (!cls || cls.loading) return false;
      if (state.filter === "sellers") return cls.stance === "selling" || cls.id === "paper";
      return cls.id === state.filter;
    }).sort(compareHolders);
  }

  function whoBlock(owner) {
    const wrap = document.createElement("div");
    wrap.className = "who";
    const nick = nickOf(owner);
    if (nick) {
      const local = document.createElement("span");
      local.className = "local";
      local.textContent = nick;
      wrap.append(local);
    }
    const btn = button(L.shortAddr(owner), "btn", function () { inspect(owner); });
    btn.title = owner;
    wrap.append(btn);
    return wrap;
  }

  function classCell(owner) {
    const cls = classView(owner);
    if (!cls || cls.loading) return "reading…";
    const wrap = document.createElement("div");
    wrap.className = "badges";
    const el = badge(classText(cls), cls.id);
    el.title = cls.reason || "";
    wrap.append(el);
    return wrap;
  }

  function stanceCell(owner) {
    const cls = classView(owner);
    if (!cls || cls.loading) return "reading…";
    return badge(behaviorText(cls), cls.stance);
  }

  function actionCluster(owner, watched) {
    const wrap = document.createElement("div");
    wrap.className = "row-actions";
    wrap.append(button("Inspect", "btn blue", function () { inspect(owner); }));
    if (watched) wrap.append(button("Watching", "btn", function () {}));
    else wrap.append(button("+ Watch", "btn", function () { addWatch(owner, ""); }));
    wrap.append(externalLink(solscanAccount(owner), "Solscan"));
    return wrap;
  }

  function renderHolderTable() {
    const body = $("holderBody");
    clear(body);
    const rows = visibleHolders();
    if (!rows.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 10;
      td.textContent = state.holders.length ? "Nothing in this filter." : "No holders in this snapshot.";
      tr.append(td);
      body.append(tr);
      return;
    }
    rows.forEach(function (row) {
      const cls = classView(row.owner);
      const tr = document.createElement("tr");
      tr.append(
        cell("Rank", String(row.rank), true),
        cell("Wallet", whoBlock(row.owner)),
        cell("Balance", L.formatTokens(row.amount, row.decimals), true),
        cell("% supply", L.formatPct(L.pctOf(row.amount, state.supply)), true),
        cell("USD", L.formatUsd(usdOf(row.amount, row.decimals)), true),
        cell("Class", classCell(row.owner)),
        cell("Recent", stanceCell(row.owner)),
        cell("Held", cls && !cls.loading ? L.formatHeld(cls) : "…", true),
        cell("Last", cls && cls.lastTs ? L.formatTime(cls.lastTs) : "…"),
        cell("Actions", actionCluster(row.owner, Boolean(nickOf(row.owner) || state.watch.some(function (w) { return w.address === row.owner; }))))
      );
      body.append(tr);
    });
  }

  function renderLps() {
    const body = $("lpBody");
    clear(body);
    if (!state.lps.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 5;
      td.textContent = "No pool vaults in this snapshot.";
      tr.append(td);
      body.append(tr);
      return;
    }
    state.lps.forEach(function (row) {
      const tr = document.createElement("tr");
      tr.append(
        cell("Label", badge(row.lpLabel || "LP pool", "lp")),
        cell("Owner", whoBlock(row.owner)),
        cell("Balance", L.formatTokens(row.amount, row.decimals), true),
        cell("% supply", L.formatPct(L.pctOf(row.amount, state.supply)), true),
        cell("Actions", actionCluster(row.owner, state.watch.some(function (w) { return w.address === row.owner; })))
      );
      body.append(tr);
    });
  }

  function renderDist() {
    const row = $("distRow");
    const progress = $("classProgress");
    clear(row);
    const total = state.holders.length;
    let ready = 0;
    let steady = 0;
    let selling = 0;
    const counts = {};
    state.holders.forEach(function (holder) {
      const cls = classView(holder.owner);
      if (!cls || cls.loading) return;
      ready += 1;
      counts[cls.id] = (counts[cls.id] || 0) + 1;
      if (cls.stance === "selling") selling += 1;
      if (cls.stance === "holding" || cls.stance === "buying") steady += 1;
    });
    const diamond = counts.diamond || 0;
    if (!total) progress.textContent = "";
    else if (!ready) progress.textContent = "Reading recent buys and sells for " + total + " holders…";
    else progress.textContent = diamond + " diamond hands · " + steady + " of " + ready + " buying or holding · " + selling + " selling" + (ready < total ? " · classified " + ready + "/" + total : "");
    CLASS_ORDER.forEach(function (id) {
      if (!counts[id]) return;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = L.CLASS_INFO[id].name + " " + counts[id];
      if (state.filter === id) btn.className = "on";
      btn.addEventListener("click", function () { setFilter(state.filter === id ? "all" : id); });
      row.append(btn);
    });
  }

  function renderSort() {
    document.querySelectorAll("[data-sort]").forEach(function (btn) {
      if (!btn.dataset.label) btn.dataset.label = btn.textContent.replace(/ [↑↓]$/, "");
      const on = state.sort.key === btn.dataset.sort;
      btn.textContent = btn.dataset.label + (on ? (state.sort.dir === "asc" ? " ↑" : " ↓") : "");
    });
  }

  function renderHolders() {
    $("holderBanner").textContent = bannerText();
    renderSort();
    renderHolderTable();
    renderLps();
    renderDist();
    renderHistory();
  }

  function setFilter(id) {
    state.filter = id;
    document.querySelectorAll("#filterBar button").forEach(function (btn) {
      btn.classList.toggle("on", btn.dataset.filter === id);
    });
    renderHolderTable();
    renderDist();
  }

  function renderLegend() {
    const list = $("legendList");
    clear(list);
    CLASS_ORDER.forEach(function (id) {
      const info = L.CLASS_INFO[id];
      if (!info) return;
      const li = document.createElement("li");
      const b = document.createElement("b");
      b.textContent = info.name + ". ";
      li.append(b, document.createTextNode(info.rule));
      list.append(li);
    });
    const sellers = document.createElement("li");
    const b = document.createElement("b");
    b.textContent = "Sellers filter. ";
    sellers.append(b, document.createTextNode("Paper hands, plus any wallet whose recent window is net selling."));
    list.append(sellers);
  }

  async function fetchSignatures(address, deep) {
    const maxPages = deep ? 6 : 1;
    let before = "";
    const all = [];
    for (let page = 0; page < maxPages; page++) {
      const cfg = { limit: 1000 };
      if (before) cfg.before = before;
      const batch = await rpc("getSignaturesForAddress", [address, cfg], { timeout: 15000 });
      if (!Array.isArray(batch) || !batch.length) break;
      batch.forEach(function (sig) { all.push(sig); });
      if (batch.length < 1000) break;
      before = batch[batch.length - 1].signature;
    }
    return all;
  }

  async function fetchOneTx(sig) {
    if (txCache.has(sig)) return txCache.get(sig);
    const order = orderFor("getTransaction").filter(function (provider) { return !refused(provider, "getTransaction"); });
    let sawRate = false;
    for (let i = 0; i < order.length; i++) {
      const provider = order[i];
      try {
        await pace(provider.id);
        const body = await jsonRpc(provider.url, {
          jsonrpc: "2.0",
          id: 1,
          method: "getTransaction",
          params: [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1 }]
        }, 15000);
        if (body && body.error) {
          const err = new Error(body.error.message || "transaction error");
          err.code = body.error.code;
          if (isRate(err)) { sawRate = true; penalize(provider.id); continue; }
          if (hardRefuse(err)) stick(provider, "getTransaction", 10 * 60 * 1000);
          continue;
        }
        if (body && body.result) {
          txCache.set(sig, body.result);
          state.endpoint = provider.name;
          return body.result;
        }
      } catch (err) {
        if (isRate(err)) { sawRate = true; penalize(provider.id); continue; }
        if (err && err.timeout) continue;
      }
    }
    if (sawRate) {
      const err = new Error("RPC rate limit while reading transactions");
      err.rateLimit = true;
      throw err;
    }
    return null;
  }

  async function fetchTxs(signatures) {
    const out = new Map();
    for (let i = 0; i < signatures.length; i++) {
      const sig = signatures[i];
      out.set(sig, await fetchOneTx(sig));
    }
    return out;
  }

  async function previewMoves(row, limit) {
    const accounts = row.tokenAccounts || [];
    let sigs = [];
    for (let i = 0; i < accounts.length; i++) {
      const part = await fetchSignatures(accounts[i], false);
      part.forEach(function (sig) { sigs.push(sig); });
    }
    sigs = sigs.filter(function (sig) { return sig && sig.signature && !sig.err; });
    sigs.sort(function (a, b) { return (b.blockTime || 0) - (a.blockTime || 0); });
    const recent = sigs.slice(0, limit);
    const txBySig = recent.length ? await fetchTxs(recent.map(function (sig) { return sig.signature; })) : new Map();
    const txs = [];
    recent.forEach(function (sig) {
      const tx = txBySig.get(sig.signature);
      const parsed = tx && L.parseTokenTx(tx, row.owner, state.directory);
      if (parsed) txs.push(parsed);
    });
    return { txs: txs, lastTs: recent.length ? recent[0].blockTime : null };
  }

  async function runClassify(row) {
    const owner = row.owner;
    const amount = row.amount || 0n;
    if (row.lpLabel) {
      const preview = await previewMoves(row, 8);
      const cls = L.walletClass({ lp: true, lpLabel: row.lpLabel, amount: amount, supply: state.supply });
      cls.txs = preview.txs;
      cls.lastTs = preview.lastTs;
      cls.at = Date.now();
      cls.txNote = "Pool vault. Recent movements are swaps against this liquidity, not a holder class.";
      state.classes[owner] = cls;
      afterClass(owner);
      return;
    }
    const accounts = row.tokenAccounts || [];
    if (!accounts.length) {
      const cls = L.walletClass({
        unranked: true,
        amount: amount,
        supply: state.supply,
        reason: amount > 0n ? "Balance is known, but no token account was available for history." : "No $drooling token account found for this address."
      });
      cls.txs = [];
      cls.at = Date.now();
      state.classes[owner] = cls;
      afterClass(owner);
      return;
    }
    let sigs = [];
    const deep = Boolean(customUrl());
    for (let i = 0; i < accounts.length; i++) {
      const part = await fetchSignatures(accounts[i], deep);
      part.forEach(function (sig) { sigs.push(sig); });
    }
    const seen = new Set();
    sigs = sigs.filter(function (sig) {
      if (!sig || !sig.signature || seen.has(sig.signature)) return false;
      seen.add(sig.signature);
      return true;
    }).sort(function (a, b) { return (b.blockTime || 0) - (a.blockTime || 0); });
    const ok = sigs.filter(function (sig) { return !sig.err; });
    const recent = ok.slice(0, 8);
    const oldest = ok.length ? ok[ok.length - 1] : null;
    const want = recent.map(function (sig) { return sig.signature; });
    if (oldest && want.indexOf(oldest.signature) === -1) want.push(oldest.signature);
    const txBySig = want.length ? await fetchTxs(want) : new Map();
    const parsed = [];
    recent.forEach(function (sig) {
      const tx = txBySig.get(sig.signature);
      const rowTx = tx && L.parseTokenTx(tx, owner, state.directory);
      if (rowTx) parsed.push(rowTx);
    });
    let buyCount = 0, sellCount = 0, transferCount = 0;
    let buyVol = 0n, sellVol = 0n, transferVol = 0n;
    parsed.forEach(function (tx) {
      if (tx.kind === "buy") { buyCount += 1; buyVol += tx.amount; }
      else if (tx.kind === "sell") { sellCount += 1; sellVol += tx.amount; }
      else { transferCount += 1; transferVol += tx.amount; }
    });
    let seconds = null;
    let exact = false;
    if (oldest && oldest.blockTime) {
      seconds = Math.max(0, Date.now() / 1000 - oldest.blockTime);
      const oldestTx = txBySig.get(oldest.signature);
      if (oldestTx && L.startedAtTx(oldestTx, owner)) exact = true;
    } else if (amount > 0n && state.floorTs) {
      seconds = Math.max(0, Date.now() / 1000 - state.floorTs);
    }
    const cls = L.walletClass({
      amount: amount,
      supply: state.supply,
      seconds: seconds,
      exact: exact,
      buyCount: buyCount,
      sellCount: sellCount,
      transferCount: transferCount,
      buyVol: buyVol,
      sellVol: sellVol,
      transferVol: transferVol
    });
    cls.txs = parsed;
    cls.firstTs = oldest ? oldest.blockTime : null;
    cls.lastTs = ok.length ? ok[0].blockTime : null;
    cls.at = Date.now();
    cls.txNote = ok.length > parsed.length ? "Parsed " + parsed.length + " of " + ok.length + " recent signatures in the RPC window." : "";
    state.classes[owner] = cls;
    afterClass(owner);
  }

  function afterClass(owner) {
    renderHolderTable();
    renderDist();
    renderWatch();
    if (state.inspect && state.inspect.wallet === owner) renderInspect();
  }

  function enqueueClassify(row, force) {
    if (!row || !row.owner) return;
    const prev = state.classes[row.owner];
    if (!force && prev && !prev.loading && Date.now() - (prev.at || 0) < 120000) return;
    if (queued.has(row.owner)) return;
    queued.add(row.owner);
    state.classes[row.owner] = { loading: true };
    jobs.push(function () { return classifyJob(row); });
    if (!draining && !paused) drain();
  }

  async function classifyJob(row) {
    try {
      await runClassify(row);
    } catch (err) {
        if (isRate(err)) {
          paused = true;
          jobs.unshift(function () { return classifyJob(row); });
          $("resumeBtn").hidden = false;
          setStatus("Public RPC is rate-limiting, so activity reads are paused. Resume, or add your own RPC URL.", "warn");
          return;
        }
        state.classes[row.owner] = L.walletClass({
          unranked: true,
          amount: row.amount || 0n,
          supply: state.supply,
          reason: "Couldn't read transactions (" + safeErr(err) + "). The balance is still shown."
        });
        state.classes[row.owner].txs = [];
        state.classes[row.owner].at = Date.now();
        afterClass(row.owner);
    } finally {
      queued.delete(row.owner);
    }
  }

  async function drain() {
    draining = true;
    while (jobs.length && !paused) {
      const job = jobs.shift();
      await job();
    }
    draining = false;
  }

  function startClasses(force) {
    state.holders.forEach(function (row) { enqueueClassify(row, force); });
    state.watch.forEach(function (row) {
      if (row.amount == null) return;
      enqueueClassify({
        owner: row.address,
        amount: row.amount,
        tokenAccounts: row.tokenAccounts || [],
        lpLabel: state.directory.owners.get(row.address) || ""
      }, force);
    });
  }

  async function resolveWallet(input) {
    const address = String(input || "").trim();
    if (!L.b58decode(address)) throw new Error("That doesn't look like a Solana address.");
    let wallet = address;
    let note = "";
    const tokenAccounts = [];
    let lpLabel = state.directory.owners.get(address) || state.directory.tokenAccounts.get(address) || "";

    const info = await accountInfo(address).catch(function () { return null; });
    const parsed = tokenInfoFromAccount(info);
    if (parsed && parsed.mint === L.MINT && parsed.owner) {
      wallet = parsed.owner;
      tokenAccounts.push({
        pubkey: address,
        amount: BigInt(parsed.tokenAmount.amount),
        decimals: parsed.tokenAmount.decimals || state.decimals || 6
      });
      note = "That address is a token account. Showing the wallet that owns it.";
      lpLabel = lpLabel || state.directory.owners.get(wallet) || "";
    }

    const vaults = state.directory.vaults.get(wallet) || state.directory.vaults.get(address);
    if (!tokenAccounts.length && vaults && vaults.length) {
      lpLabel = vaults[0].label;
      for (let i = 0; i < vaults.length; i++) {
        const acc = await accountInfo(vaults[i].tokenAccount).catch(function () { return null; });
        const vaultParsed = tokenInfoFromAccount(acc);
        if (vaultParsed && vaultParsed.mint === L.MINT) {
          tokenAccounts.push({
            pubkey: vaults[i].tokenAccount,
            amount: BigInt(vaultParsed.tokenAmount.amount),
            decimals: vaultParsed.tokenAmount.decimals || state.decimals || 6
          });
        }
      }
    }

    let indexNote = "";
    if (!tokenAccounts.length) {
      try {
        const ata = await L.associatedTokenAddress(wallet, L.MINT, L.TOKEN_2022);
        const acc = await accountInfo(ata).catch(function () { return null; });
        const ataParsed = tokenInfoFromAccount(acc);
        if (ataParsed && ataParsed.mint === L.MINT) {
          tokenAccounts.push({
            pubkey: ata,
            amount: BigInt(ataParsed.tokenAmount.amount),
            decimals: ataParsed.tokenAmount.decimals || state.decimals || 6
          });
        }
      } catch (e) {
        indexNote = "Couldn't derive the associated token account.";
      }
      try {
        const res = await rpc("getTokenAccountsByOwner", [wallet, { mint: L.MINT }, { encoding: "jsonParsed" }], { timeout: 12000 });
        (res.value || []).forEach(function (row) {
          const infoRow = row.account && row.account.data && row.account.data.parsed && row.account.data.parsed.info;
          if (!infoRow || infoRow.mint !== L.MINT) return;
          if (tokenAccounts.some(function (t) { return t.pubkey === row.pubkey; })) return;
          tokenAccounts.push({
            pubkey: row.pubkey,
            amount: BigInt(infoRow.tokenAmount.amount),
            decimals: infoRow.tokenAmount.decimals || state.decimals || 6
          });
        });
      } catch (e) {
        if (!tokenAccounts.length) indexNote = "Public RPC couldn't search every token account. Checked the associated token account only.";
      }
    }

    const amount = tokenAccounts.reduce(function (sum, row) { return sum + row.amount; }, 0n);
    const decimals = tokenAccounts.length ? tokenAccounts[0].decimals : (state.decimals || 6);
    let sol = null;
    try {
      const bal = await rpcCached("getBalance", [wallet], 20000);
      sol = bal.value;
    } catch (e) { sol = null; }
    return {
      input: address,
      wallet: wallet,
      amount: amount,
      decimals: decimals,
      sol: sol,
      note: [note, indexNote].filter(Boolean).join(" "),
      lpLabel: lpLabel,
      tokenAccounts: tokenAccounts.map(function (row) { return row.pubkey; })
    };
  }

  function renderInspect() {
    const resolved = state.inspect;
    const empty = $("inspectEmpty");
    const body = $("inspectBody");
    if (!resolved) {
      empty.hidden = false;
      body.hidden = true;
      return;
    }
    empty.hidden = true;
    body.hidden = false;
    clear(body);
    const cls = classView(resolved.wallet);
    const title = document.createElement("h3");
    title.textContent = nickOf(resolved.wallet) || "wallet";
    const addr = document.createElement("p");
    addr.className = "addr";
    addr.textContent = resolved.wallet;
    const badges = document.createElement("div");
    badges.className = "badges";
    if (cls && !cls.loading) {
      badges.append(badge(classText(cls), cls.id), badge(behaviorText(cls), cls.stance));
    } else badges.append(badge("reading activity", "unranked"));
    const grid = document.createElement("div");
    grid.className = "meta-grid";
    grid.append(
      statCard("balance", L.formatTokens(resolved.amount, resolved.decimals), L.uiFromRaw(resolved.amount, resolved.decimals).toLocaleString("en-US") + " $drooling"),
      statCard("% supply", L.formatPct(L.pctOf(resolved.amount, state.supply)), "of mint supply"),
      statCard("usd", L.formatUsd(usdOf(resolved.amount, resolved.decimals)), state.price == null ? "price unavailable" : "at the DexScreener price"),
      statCard("sol", L.formatSol(resolved.sol), "wallet balance")
    );
    const reason = document.createElement("p");
    reason.className = "reason";
    if (cls && cls.loading) reason.textContent = "Reading $drooling transactions…";
    else if (cls) reason.textContent = cls.reason || "";
    else reason.textContent = "Activity has not loaded yet.";
    const held = document.createElement("p");
    held.className = "note";
    if (cls && !cls.loading) {
      const first = cls.exact ? L.formatClock(cls.firstTs) : (cls.firstTs ? "before " + L.formatClock(cls.firstTs) : "unknown");
      held.textContent = "Held " + L.formatHeld(cls) + ". First visible activity: " + first + ". Last $drooling activity: " + (cls.lastTs ? L.formatTime(cls.lastTs) : "none in the RPC window") + ".";
    }
    const links = document.createElement("div");
    links.className = "row-actions";
    links.append(
      externalLink(solscanAccount(resolved.wallet), "Solscan"),
      button("copy address", "btn", function (event) { copyText(resolved.wallet, event.currentTarget); }),
      state.watch.some(function (w) { return w.address === resolved.wallet; })
        ? button("watching", "btn", function () {})
        : button("+ watch", "btn", function () { addWatch(resolved.wallet, ""); })
    );
    body.append(title, addr, badges, grid, reason, held, links);
    if (resolved.note) {
      const extra = document.createElement("p");
      extra.className = "note";
      extra.textContent = resolved.note;
      body.append(extra);
    }
    if (cls && cls.txNote) {
      const extra = document.createElement("p");
      extra.className = "note";
      extra.textContent = cls.txNote;
      body.append(extra);
    }
    const txs = (cls && cls.txs) || [];
    if (cls && !cls.loading) {
      const tableWrap = document.createElement("div");
      tableWrap.className = "scroll";
      const table = document.createElement("table");
      const thead = document.createElement("thead");
      const hr = document.createElement("tr");
      ["When", "Type", "Amount", "Counterparty", "Tx"].forEach(function (label) {
        const th = document.createElement("th");
        th.textContent = label;
        hr.append(th);
      });
      thead.append(hr);
      const tbody = document.createElement("tbody");
      if (!txs.length) {
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = 5;
        td.textContent = "No $drooling movements in the RPC window.";
        tr.append(td);
        tbody.append(tr);
      } else {
        txs.forEach(function (tx) {
          const tr = document.createElement("tr");
          const sign = tx.kind === "sell" || tx.kind === "out" ? "-" : "+";
          const who = tx.counterpartyLabel || (tx.counterparty ? L.shortAddr(tx.counterparty) : "—");
          const party = document.createElement("span");
          if (tx.counterparty) {
            const link = externalLink(solscanAccount(tx.counterparty), who);
            link.title = tx.counterparty;
            party.append(link);
          } else party.textContent = who;
          tr.append(
            cell("When", L.formatTime(tx.time)),
            cell("Type", L.TX_LABELS[tx.kind] || tx.kind),
            cell("Amount", sign + L.formatTokens(tx.amount, resolved.decimals), true),
            cell("Counterparty", party),
            cell("Tx", tx.signature ? externalLink(solscanTx(tx.signature), "view") : "—")
          );
          tbody.append(tr);
        });
      }
      table.append(thead, tbody);
      tableWrap.append(table);
      body.append(tableWrap);
    }
  }

  async function copyText(text, btn) {
    const old = btn.textContent;
    try {
      await navigator.clipboard.writeText(text);
      btn.textContent = "copied";
    } catch (e) {
      btn.textContent = "copy blocked";
    }
    setTimeout(function () { btn.textContent = old; }, 1200);
  }

  function setInspectHash(address) {
    const params = new URLSearchParams(location.hash.replace(/^#/, ""));
    if (address) params.set("i", address);
    else params.delete("i");
    const next = params.toString();
    history.replaceState(null, "", next ? "#" + next : location.pathname);
  }

  async function inspect(input) {
    const gen = ++state.inspectGen;
    const raw = String(input || "").trim();
    $("walletInput").value = raw;
    $("inspectEmpty").hidden = true;
    $("inspectBody").hidden = false;
    clear($("inspectBody"));
    const pending = document.createElement("p");
    pending.className = "reason";
    pending.textContent = "Looking up " + L.shortAddr(raw || "that address") + "…";
    $("inspectBody").append(pending);
    document.getElementById("inspect").scrollIntoView({ behavior: "smooth", block: "start" });
    try {
      const resolved = await resolveWallet(raw);
      if (gen !== state.inspectGen) return;
      state.inspect = resolved;
      setInspectHash(resolved.wallet);
      state.classes[resolved.wallet] = { loading: true };
      renderInspect();
      enqueueClassify({
        owner: resolved.wallet,
        amount: resolved.amount,
        tokenAccounts: resolved.tokenAccounts,
        lpLabel: resolved.lpLabel
      }, true);
    } catch (err) {
      if (gen !== state.inspectGen) return;
      state.inspect = null;
      $("inspectEmpty").hidden = false;
      $("inspectEmpty").textContent = safeErr(err);
      $("inspectBody").hidden = true;
    }
  }

  function loadWatch() {
    state.watch = [];
    const raw = storageGet(WL_KEY);
    if (!raw) return;
    try {
      const data = JSON.parse(raw);
      normalizeWatch(data).forEach(function (row) { state.watch.push(row); });
    } catch (e) { state.watch = []; }
  }

  function normalizeWatch(data) {
    const list = Array.isArray(data) ? data : (data && (data.wallets || data.list)) || [];
    const out = [];
    list.slice(0, 200).forEach(function (row) {
      const address = String((row && (row.address || row.a)) || "").trim();
      if (!L.b58decode(address)) return;
      if (out.some(function (item) { return item.address === address; })) return;
      out.push({
        address: address,
        nickname: cleanNick((row && (row.nickname || row.n)) || ""),
        addedAt: Date.now(),
        amount: null,
        tokenAccounts: [],
        sol: null
      });
    });
    return out;
  }

  function cleanNick(value) {
    return String(value || "").replace(/[\u0000-\u001f]/g, "").trim().slice(0, 32);
  }

  function saveWatch() {
    const payload = state.watch.map(function (row) {
      return { address: row.address, nickname: row.nickname || "", addedAt: row.addedAt || Date.now() };
    });
    const ok = storageSet(WL_KEY, JSON.stringify(payload));
    $("watchNote").textContent = ok
      ? "Saved in localStorage on this device. Nothing is uploaded."
      : "This browser blocked localStorage, so the list lasts only while the tab is open.";
  }

  function renderWatch() {
    const body = $("watchBody");
    clear(body);
    if (!state.watch.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 7;
      td.textContent = "No wallets yet. Add one above, or use + Watch on a holder.";
      tr.append(td);
      body.append(tr);
      return;
    }
    state.watch.forEach(function (row) {
      const cls = classView(row.address);
      const tr = document.createElement("tr");
      const actions = document.createElement("div");
      actions.className = "row-actions";
      actions.append(
        button("Inspect", "btn blue", function () { inspect(row.address); }),
        button("Refresh", "btn", function () { refreshOne(row.address); }),
        button(row.confirmRemove ? "sure?" : "Remove", "btn red", function () { removeWatch(row.address); })
      );
      tr.append(
        cell("Wallet", whoBlock(row.address)),
        cell("Balance", row.amount == null ? "…" : L.formatTokens(row.amount, state.decimals), true),
        cell("% supply", row.amount == null ? "…" : L.formatPct(L.pctOf(row.amount, state.supply)), true),
        cell("Class", classCell(row.address)),
        cell("Recent", stanceCell(row.address)),
        cell("Last", cls && cls.lastTs ? L.formatTime(cls.lastTs) : "…"),
        cell("Actions", actions)
      );
      body.append(tr);
    });
  }

  async function addWatch(address, nickname) {
    const nick = cleanNick(nickname);
    let wallet = String(address || "").trim();
    if (!L.b58decode(wallet)) {
      $("watchNote").textContent = "That doesn't look like a Solana address.";
      return;
    }
    try {
      const resolved = await resolveWallet(wallet);
      wallet = resolved.wallet;
      const existing = state.watch.find(function (row) { return row.address === wallet; });
      if (existing) {
        if (nick) existing.nickname = nick;
        existing.amount = resolved.amount;
        existing.tokenAccounts = resolved.tokenAccounts;
        existing.sol = resolved.sol;
      } else {
        state.watch.push({
          address: wallet,
          nickname: nick,
          addedAt: Date.now(),
          amount: resolved.amount,
          tokenAccounts: resolved.tokenAccounts,
          sol: resolved.sol
        });
      }
      enqueueClassify({
        owner: wallet,
        amount: resolved.amount,
        tokenAccounts: resolved.tokenAccounts,
        lpLabel: resolved.lpLabel
      }, true);
    } catch (err) {
      if (!state.watch.some(function (row) { return row.address === wallet; })) {
        state.watch.push({ address: wallet, nickname: nick, addedAt: Date.now(), amount: null, tokenAccounts: [] });
      }
      $("watchNote").textContent = "Saved the address. Balance didn't load yet (" + safeErr(err) + ").";
    }
    saveWatch();
    renderWatch();
    renderHolderTable();
  }

  function removeWatch(address) {
    const row = state.watch.find(function (item) { return item.address === address; });
    if (!row) return;
    if (!row.confirmRemove) {
      row.confirmRemove = true;
      renderWatch();
      setTimeout(function () {
        if (row.confirmRemove) {
          row.confirmRemove = false;
          renderWatch();
        }
      }, 2500);
      return;
    }
    state.watch = state.watch.filter(function (item) { return item.address !== address; });
    saveWatch();
    renderWatch();
    renderHolderTable();
  }

  async function refreshOne(address) {
    const row = state.watch.find(function (item) { return item.address === address; });
    if (!row) return;
    try {
      const resolved = await resolveWallet(address);
      row.amount = resolved.amount;
      row.tokenAccounts = resolved.tokenAccounts;
      row.sol = resolved.sol;
      enqueueClassify({
        owner: resolved.wallet,
        amount: resolved.amount,
        tokenAccounts: resolved.tokenAccounts,
        lpLabel: resolved.lpLabel
      }, true);
      $("watchNote").textContent = "Refreshed " + L.shortAddr(resolved.wallet) + ".";
    } catch (err) {
      $("watchNote").textContent = "Refresh failed (" + safeErr(err) + ").";
    }
    renderWatch();
  }

  async function refreshWatchBalances() {
    if (!state.watch.length) return;
    const atas = [];
    for (let i = 0; i < state.watch.length; i++) {
      try { state.watch[i].ata = await L.associatedTokenAddress(state.watch[i].address, L.MINT, L.TOKEN_2022); }
      catch (e) { state.watch[i].ata = ""; }
      if (state.watch[i].ata) atas.push(state.watch[i].ata);
    }
    if (!atas.length) {
      $("watchNote").textContent = "Couldn't derive token accounts for this watchlist.";
      return;
    }
    try {
      let values;
      try { values = await getMultiple(atas, "jsonParsed"); }
      catch (e) { values = await getMultiple(atas, "base64"); }
      const byAta = new Map();
      atas.forEach(function (ata, i) { byAta.set(ata, values[i]); });
      let sols = [];
      try { sols = await getMultiple(state.watch.map(function (row) { return row.address; }), "base64"); }
      catch (e) { sols = []; }
      state.watch.forEach(function (row, i) {
        const info = tokenInfoFromAccount(byAta.get(row.ata));
        if (info && info.mint === L.MINT) {
          row.amount = BigInt(info.tokenAmount.amount);
          row.tokenAccounts = [row.ata];
        } else {
          row.amount = 0n;
          row.tokenAccounts = [];
        }
        row.sol = sols[i] && sols[i].lamports != null ? sols[i].lamports : null;
      });
    } catch (err) {
      $("watchNote").textContent = "Watchlist balances didn't load (" + safeErr(err) + "). Hit Refresh on a row, or add a custom RPC.";
    }
    renderWatch();
  }

  function encodeWatch(list) {
    const json = JSON.stringify(list.map(function (row) { return { a: row.address, n: row.nickname || "" }; }));
    const bytes = new TextEncoder().encode(json);
    let bin = "";
    bytes.forEach(function (b) { bin += String.fromCharCode(b); });
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function decodeWatch(encoded) {
    const pad = encoded.length % 4 === 0 ? "" : "=".repeat(4 - (encoded.length % 4));
    const b64 = encoded.replace(/-/g, "+").replace(/_/g, "/") + pad;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return normalizeWatch(JSON.parse(new TextDecoder().decode(bytes)));
  }

  function readHash() {
    return new URLSearchParams(location.hash.replace(/^#/, ""));
  }

  function stripHash(key) {
    const params = readHash();
    params.delete(key);
    const next = params.toString();
    history.replaceState(null, "", next ? "#" + next : location.pathname);
  }

  function showImportBanner(encoded) {
    const banner = $("importBanner");
    let rows = [];
    try { rows = decodeWatch(encoded); } catch (e) { rows = []; }
    banner.hidden = false;
    clear(banner);
    if (!rows.length) {
      banner.textContent = "This link's watchlist could not be read.";
      return;
    }
    const span = document.createElement("span");
    span.textContent = "This link carries " + rows.length + " wallet" + (rows.length === 1 ? "" : "s") + ". Add them to this browser? ";
    banner.append(
      span,
      button("add", "btn blue", function () {
        rows.forEach(function (row) {
          const existing = state.watch.find(function (item) { return item.address === row.address; });
          if (existing) { if (row.nickname) existing.nickname = row.nickname; }
          else state.watch.push(row);
        });
        saveWatch();
        renderWatch();
        banner.hidden = true;
        stripHash("wl");
        refreshWatchBalances().then(function () { startClasses(false); });
      }),
      document.createTextNode(" "),
      button("dismiss", "btn", function () { banner.hidden = true; stripHash("wl"); })
    );
  }

  async function shareWatch() {
    if (!state.watch.length) {
      $("watchNote").textContent = "Add a wallet before sharing.";
      return;
    }
    const url = location.origin + location.pathname + "#wl=" + encodeWatch(state.watch);
    try {
      await navigator.clipboard.writeText(url);
      $("watchNote").textContent = "Share link copied. It includes the addresses and nicknames in this list.";
    } catch (e) {
      $("watchNote").textContent = url;
    }
  }

  function exportWatch() {
    const blob = new Blob([JSON.stringify({
      token: "drooling",
      mint: L.MINT,
      exportedAt: new Date().toISOString(),
      wallets: state.watch.map(function (row) { return { address: row.address, nickname: row.nickname || "" }; })
    }, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "drooling-watchlist.json";
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1500);
  }

  function openDialog() {
    const dialog = $("rpcDialog");
    $("rpcInput").value = customUrl();
    $("rpcMsg").textContent = customUrl() ? "Saved host: " + hostOf(customUrl()) : "No custom RPC saved.";
    if (dialog.showModal && !dialog.open) dialog.showModal();
    else dialog.setAttribute("open", "");
  }

  function closeDialog() {
    const dialog = $("rpcDialog");
    if (dialog.close && dialog.open) dialog.close();
    else dialog.removeAttribute("open");
  }

  async function testRpc() {
    const url = validRpc($("rpcInput").value);
    const msg = $("rpcMsg");
    if (!url) { msg.textContent = "Use an https URL. A local http://127.0.0.1 endpoint is also accepted."; return; }
    msg.textContent = "Testing " + hostOf(url) + "…";
    const checks = [
      ["getSlot", []],
      ["getBalance", [L.POOL]],
      ["getSignaturesForAddress", [L.POOL_TOKEN, { limit: 1 }]],
      ["getTokenLargestAccounts", [L.MINT]]
    ];
    const lines = [];
    for (let i = 0; i < checks.length; i++) {
      try {
        await jsonRpc(url, { jsonrpc: "2.0", id: 1, method: checks[i][0], params: checks[i][1] }, 12000);
        lines.push(checks[i][0] + ": ok");
      } catch (err) {
        lines.push(checks[i][0] + ": " + safeErr(err));
      }
    }
    msg.textContent = lines.join(" · ");
  }

  async function saveRpc(event) {
    event.preventDefault();
    const url = validRpc($("rpcInput").value);
    if (!url) {
      $("rpcMsg").textContent = "That URL needs to be https.";
      return;
    }
    storageSet(RPC_KEY, url);
    sticky.clear();
    cache.clear();
    paintRpcButton();
    closeDialog();
    setStatus("Saved custom RPC host " + hostOf(url) + ". Reloading holders…", "ok");
    await reloadChain();
  }

  async function clearRpc() {
    storageDel(RPC_KEY);
    $("rpcInput").value = "";
    sticky.clear();
    cache.clear();
    paintRpcButton();
    $("rpcMsg").textContent = "Cleared. Public RPCs will be used.";
    setStatus("Custom RPC cleared.", "ok");
    await reloadChain();
  }

  async function reloadChain() {
    rebuildDirectory();
    await Promise.allSettled([loadSupply(), probeFloor(), loadHolders(), refreshWatchBalances()]);
    startClasses(true);
    if (state.inspect) inspect(state.inspect.wallet);
  }

  function bind() {
    $("searchForm").addEventListener("submit", function (event) {
      event.preventDefault();
      inspect($("walletInput").value);
    });
    $("watchForm").addEventListener("submit", function (event) {
      event.preventDefault();
      const nick = $("watchNick").value;
      addWatch($("watchAddress").value, nick).then(function () {
        $("watchAddress").value = "";
        $("watchNick").value = "";
      });
    });
    $("refreshMarket").addEventListener("click", loadMarket);
    $("refreshSafety").addEventListener("click", loadSafety);
    $("refreshHolders").addEventListener("click", async function () {
      cache.clear();
      await loadHolders();
      startClasses(true);
    });
    $("holderQuery").addEventListener("input", function () {
      state.query = $("holderQuery").value;
      renderHolderTable();
    });
    $("holderSearch").addEventListener("submit", function (event) { event.preventDefault(); });
    document.querySelectorAll("[data-sort]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        const key = btn.dataset.sort;
        if (state.sort.key === key) state.sort.dir = state.sort.dir === "asc" ? "desc" : "asc";
        else state.sort = { key: key, dir: key === "rank" || key === "owner" ? "asc" : "desc" };
        renderHolderTable();
        renderSort();
      });
    });
    document.querySelectorAll("#filterBar button").forEach(function (btn) {
      btn.addEventListener("click", function () { setFilter(btn.dataset.filter); });
    });
    $("resumeBtn").addEventListener("click", function () {
      paused = false;
      $("resumeBtn").hidden = true;
      setStatus("Resuming activity reads…", "ok");
      drain();
    });
    $("shareWatch").addEventListener("click", shareWatch);
    $("exportWatch").addEventListener("click", exportWatch);
    $("importWatch").addEventListener("click", function () { $("importFile").click(); });
    $("importFile").addEventListener("change", async function () {
      const file = $("importFile").files && $("importFile").files[0];
      $("importFile").value = "";
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        const rows = normalizeWatch(data);
        if (!rows.length) throw new Error("no valid addresses");
        rows.forEach(function (row) {
          if (!state.watch.some(function (item) { return item.address === row.address; })) state.watch.push(row);
        });
        saveWatch();
        renderWatch();
        await refreshWatchBalances();
        startClasses(false);
        $("watchNote").textContent = "Imported " + rows.length + " wallet" + (rows.length === 1 ? "" : "s") + ".";
      } catch (err) {
        $("watchNote").textContent = "Import failed (" + safeErr(err) + "). Use a JSON file from Export.";
      }
    });
    $("openRpc").addEventListener("click", openDialog);
    $("closeRpc").addEventListener("click", closeDialog);
    $("rpcForm").addEventListener("submit", saveRpc);
    $("testRpc").addEventListener("click", testRpc);
    $("clearRpc").addEventListener("click", clearRpc);
    $("rpcDialog").addEventListener("click", function (event) {
      if (event.target === $("rpcDialog")) closeDialog();
    });
  }

  async function init() {
    if (!L) {
      setStatus("The ledger script did not load.", "warn");
      return;
    }
    bind();
    renderLegend();
    loadWatch();
    renderWatch();
    paintRpcButton();
    const hash = readHash();
    if (hash.get("wl")) showImportBanner(hash.get("wl"));
    setStatus("Fetching the tape and the chain…");
    await Promise.allSettled([loadMarket(), loadSafety(), loadSupply(), probeFloor()]);
    rebuildDirectory();
    await Promise.allSettled([loadHolders(), refreshWatchBalances()]);
    startClasses(false);
    const inspectAddr = hash.get("i");
    if (inspectAddr && L.b58decode(inspectAddr)) inspect(inspectAddr);
    if (!state.holderError) {
      setStatus("Books open." + (state.endpoint ? " Last chain answer: " + state.endpoint + "." : ""), "ok");
    } else setStatus(state.holderError, "warn");
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
