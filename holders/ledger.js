/* Pure helpers for the $drooling holder ledger. No DOM, no network. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.Ledger = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const MINT = "B6f27ETGcjgGNB1fqULJbXVmw9FnL8HgBp7R83hmpump";
  const POOL = "2mQYy3LfJCnauyfufYnLGtLCXmb6M2shXQGV2mHx7Mpy";
  const POOL_TOKEN = "9JWY45arxFToLqC2BhPAoBQ96XX9JxaHXd8FGcVX7THQ";
  const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
  const TOKEN_LEGACY = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
  const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const P = (1n << 255n) - 19n;

  function mod(a, m) {
    const r = a % m;
    return r < 0n ? r + m : r;
  }

  function modPow(base, exp, modulus) {
    let result = 1n;
    let b = mod(base, modulus);
    let e = exp;
    while (e > 0n) {
      if (e & 1n) result = mod(result * b, modulus);
      b = mod(b * b, modulus);
      e >>= 1n;
    }
    return result;
  }

  const D = mod(-121665n * modPow(121666n, P - 2n, P), P);

  function b58decode(str) {
    if (typeof str !== "string") return null;
    const s = str.trim();
    if (s.length < 32 || s.length > 44) return null;
    let n = 0n;
    for (const c of s) {
      const i = B58.indexOf(c);
      if (i < 0) return null;
      n = n * 58n + BigInt(i);
    }
    const hex = n.toString(16);
    const even = hex.length % 2 ? "0" + hex : hex;
    const bytes = [];
    for (let i = 0; i < even.length; i += 2) bytes.push(parseInt(even.slice(i, i + 2), 16));
    let zeros = 0;
    for (const c of s) {
      if (c === "1") zeros += 1;
      else break;
    }
    const out = new Uint8Array(zeros + bytes.length);
    out.set(bytes, zeros);
    if (out.length !== 32) return null;
    return out;
  }

  function b58encode(bytes) {
    let n = 0n;
    for (const b of bytes) n = (n << 8n) + BigInt(b);
    let s = "";
    while (n > 0n) {
      const r = n % 58n;
      n /= 58n;
      s = B58[Number(r)] + s;
    }
    for (const b of bytes) {
      if (b === 0) s = "1" + s;
      else break;
    }
    return s || "1";
  }

  function isOnCurve(bytes) {
    if (!bytes || bytes.length !== 32) return false;
    let y = 0n;
    for (let i = 0; i < 32; i++) y |= BigInt(bytes[i]) << BigInt(8 * i);
    const sign = (y >> 255n) & 1n;
    y &= (1n << 255n) - 1n;
    if (y >= P) return false;
    const y2 = mod(y * y, P);
    const u = mod(y2 - 1n, P);
    const v = mod(D * y2 + 1n, P);
    const v3 = modPow(v, 3n, P);
    const v7 = modPow(v, 7n, P);
    let x = mod(u * v3 * modPow(mod(u * v7, P), (P - 5n) / 8n, P), P);
    let vx2 = mod(v * x * x, P);
    if (vx2 !== u) {
      x = mod(x * modPow(2n, (P - 1n) / 4n, P), P);
      vx2 = mod(v * x * x, P);
      if (vx2 !== u) return false;
    }
    if (x === 0n && sign === 1n) return false;
    if ((x & 1n) !== sign) x = mod(P - x, P);
    return true;
  }

  async function sha256(parts) {
    let len = 0;
    for (const p of parts) len += p.length;
    const buf = new Uint8Array(len);
    let o = 0;
    for (const p of parts) {
      buf.set(p, o);
      o += p.length;
    }
    const digest = await crypto.subtle.digest("SHA-256", buf);
    return new Uint8Array(digest);
  }

  async function findProgramAddress(seeds, programId) {
    const program = typeof programId === "string" ? b58decode(programId) : programId;
    const marker = new TextEncoder().encode("ProgramDerivedAddress");
    for (let bump = 255; bump >= 0; bump--) {
      const hash = await sha256([...seeds, Uint8Array.of(bump), program, marker]);
      if (!isOnCurve(hash)) return b58encode(hash);
    }
    throw new Error("no program address");
  }

  async function associatedTokenAddress(owner, mint, tokenProgram) {
    return findProgramAddress(
      [b58decode(owner), b58decode(tokenProgram || TOKEN_2022), b58decode(mint || MINT)],
      ATA_PROGRAM
    );
  }

  function readU64(bytes, offset) {
    let n = 0n;
    for (let i = 0; i < 8; i++) n |= BigInt(bytes[offset + i]) << BigInt(8 * i);
    return n;
  }

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function parseRawTokenAccount(b64) {
    if (!b64) return null;
    let raw;
    try { raw = b64ToBytes(b64); } catch (e) { return null; }
    if (raw.length < 72) return null;
    return {
      mint: b58encode(raw.subarray(0, 32)),
      owner: b58encode(raw.subarray(32, 64)),
      tokenAmount: { amount: readU64(raw, 64).toString(), decimals: null }
    };
  }

  function decodeHolderAccounts(accounts) {
    const rows = [];
    for (const acc of accounts || []) {
      const data = acc && acc.account && acc.account.data;
      const b64 = Array.isArray(data) ? data[0] : typeof data === "string" ? data : "";
      if (!b64) continue;
      let raw;
      try { raw = b64ToBytes(b64); } catch (e) { continue; }
      if (raw.length < 72) continue;
      const amount = readU64(raw, 64);
      if (amount === 0n) continue;
      rows.push({
        tokenAccount: acc.pubkey,
        owner: b58encode(raw.subarray(32, 64)),
        amount: amount
      });
    }
    rows.sort(function (a, b) { return a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0; });
    return rows;
  }

  const DEX_PROGRAMS = {
    "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA": "PumpSwap",
    "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "Pump.fun",
    "6Vo3245eszAb5wuqEMw8mGdbfRUdKbHhDHP5LcaGuTAB": "Router",
    "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ": "Pump fee",
    "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4": "Jupiter",
    "JUP4Fb2cqiRUcaTHdrPC8h2gNsA2ETXiPDD33WcGuJB": "Jupiter",
    "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium",
    "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C": "Raydium",
    "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK": "Raydium",
    "routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS": "Raydium",
    "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo": "Meteora",
    "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB": "Meteora",
    "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG": "Meteora",
    "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc": "Orca",
    "9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP": "Orca",
    "DF1ow4tspfHX9JwWJsAb9epbkA8hmpSEAtxXy1V27QBH": "DFlow"
  };

  const AMM_LABELS = {
    "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA": "PumpSwap LP",
    "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "Pump.fun LP",
    "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium LP",
    "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C": "Raydium LP",
    "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK": "Raydium LP",
    "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo": "Meteora LP",
    "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB": "Meteora LP",
    "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG": "Meteora LP",
    "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc": "Orca LP",
    "9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP": "Orca LP"
  };

  function venueLabel(text) {
    const t = String(text || "").toLowerCase();
    if (t.includes("pump")) return "PumpSwap LP";
    if (t.includes("meteor")) return "Meteora LP";
    if (t.includes("raydium")) return "Raydium LP";
    if (t.includes("orca")) return "Orca LP";
    return "LP pool";
  }

  function buildLpDirectory(pairs, rug) {
    const owners = new Map();
    const tokenAccounts = new Map();
    const vaults = new Map();
    function addVault(owner, tokenAccount, label) {
      if (!owner || !tokenAccount) return;
      owners.set(owner, label);
      tokenAccounts.set(tokenAccount, label);
      const list = vaults.get(owner) || [];
      if (!list.some(function (row) { return row.tokenAccount === tokenAccount; })) {
        list.push({ tokenAccount: tokenAccount, label: label });
      }
      vaults.set(owner, list);
    }
    addVault(POOL, POOL_TOKEN, "PumpSwap LP");
    (pairs || []).forEach(function (pair) {
      if (pair && pair.pairAddress) owners.set(pair.pairAddress, venueLabel(pair.dexId));
    });
    ((rug && rug.markets) || []).forEach(function (market) {
      const label = venueLabel(market.marketType || market.dexId);
      if (market.pubkey) owners.set(market.pubkey, label);
      if (market.liquidityA && market.mintA === MINT) addVault(market.pubkey, market.liquidityA, label);
      if (market.liquidityB && market.mintB === MINT) addVault(market.pubkey, market.liquidityB, label);
    });
    const known = (rug && rug.knownAccounts) || {};
    Object.keys(known).forEach(function (addr) {
      const info = known[addr];
      if (!info || typeof info !== "object") return;
      if (info.type === "AMM") owners.set(addr, venueLabel(info.name));
      else if (info.type === "LOCKER") owners.set(addr, "Locker");
    });
    return { owners: owners, tokenAccounts: tokenAccounts, vaults: vaults };
  }

  function authorityLabel(owner, account, directory) {
    if (directory && directory.owners && directory.owners.has(owner)) return directory.owners.get(owner);
    if (directory && directory.tokenAccounts && directory.tokenAccounts.has(owner)) return directory.tokenAccounts.get(owner);
    const program = account && account.owner;
    if (program && AMM_LABELS[program]) return AMM_LABELS[program];
    const bytes = b58decode(owner);
    if (bytes && !isOnCurve(bytes)) return "Program vault";
    return "";
  }

  function collectPrograms(tx) {
    const ids = new Set();
    const msg = tx && tx.transaction && tx.transaction.message;
    ((msg && msg.instructions) || []).forEach(function (ix) { if (ix.programId) ids.add(ix.programId); });
    (((tx && tx.meta && tx.meta.innerInstructions) || [])).forEach(function (inner) {
      (inner.instructions || []).forEach(function (ix) { if (ix.programId) ids.add(ix.programId); });
    });
    return ids;
  }

  function mintBalances(tx) {
    const pre = new Map();
    const post = new Map();
    ((tx.meta && tx.meta.preTokenBalances) || []).forEach(function (b) {
      if (b.mint === MINT && b.owner) pre.set(b.owner, BigInt(b.uiTokenAmount.amount));
    });
    ((tx.meta && tx.meta.postTokenBalances) || []).forEach(function (b) {
      if (b.mint === MINT && b.owner) post.set(b.owner, BigInt(b.uiTokenAmount.amount));
    });
    return { pre: pre, post: post };
  }

  function parseTokenTx(tx, wallet, directory) {
    if (!tx || !tx.meta || tx.meta.err) return null;
    const balances = mintBalances(tx);
    if (!balances.pre.has(wallet) && !balances.post.has(wallet)) return null;
    const before = balances.pre.get(wallet) || 0n;
    const after = balances.post.get(wallet) || 0n;
    const delta = after - before;
    if (delta === 0n) return null;
    let counterparty = "";
    let counterDelta = 0n;
    const owners = new Set([...balances.pre.keys(), ...balances.post.keys()]);
    owners.forEach(function (owner) {
      if (owner === wallet) return;
      const d = (balances.post.get(owner) || 0n) - (balances.pre.get(owner) || 0n);
      if (delta > 0n && d < counterDelta) {
        counterDelta = d;
        counterparty = owner;
      } else if (delta < 0n && d > counterDelta) {
        counterDelta = d;
        counterparty = owner;
      }
    });
    const programs = collectPrograms(tx);
    let dexName = "";
    programs.forEach(function (id) {
      if (!dexName && DEX_PROGRAMS[id]) dexName = DEX_PROGRAMS[id];
    });
    const lpName = (counterparty && directory && directory.owners && directory.owners.get(counterparty)) || "";
    const isDex = Boolean(dexName || lpName);
    const kind = isDex ? (delta > 0n ? "buy" : "sell") : (delta > 0n ? "in" : "out");
    const sigs = tx.transaction && tx.transaction.signatures;
    return {
      kind: kind,
      amount: delta < 0n ? -delta : delta,
      counterparty: counterparty,
      counterpartyLabel: lpName || "",
      venue: lpName || (dexName ? dexName : ""),
      time: tx.blockTime || null,
      signature: sigs && sigs.length ? sigs[0] : ""
    };
  }

  function startedAtTx(tx, wallet) {
    if (!tx || !tx.meta || tx.meta.err) return false;
    const balances = mintBalances(tx);
    const before = balances.pre.get(wallet) || 0n;
    const after = balances.post.get(wallet) || 0n;
    return after > 0n && before === 0n;
  }

  const CLASS_INFO = {
    lp: {
      name: "LP Pool",
      rule: "The token account is a liquidity vault: its authority is a known pool (PumpSwap, Meteora, Raydium, Orca) or an off-curve program account."
    },
    paper: {
      name: "Paper Hands",
      rule: "In the recent window they sold more than they bought, and either dumped about a fifth of the bag with no buys, sold at least twice what they bought and a quarter of the bag, or they are a confirmed holder under 14 days who is already net selling."
    },
    flipper: {
      name: "Flipper / Swing Trader",
      rule: "At least one DEX buy and one DEX sell in the recent window, without the heavier dump that would mark paper hands."
    },
    mover: {
      name: "Mover",
      rule: "At least two direct wallet-to-wallet transfers, moving more $drooling that way than through swaps."
    },
    whale: {
      name: "OG Whale",
      rule: "At least 1.5% of supply, first visible $drooling activity at least 30 days ago, and no sells in the recent window."
    },
    diamond: {
      name: "Diamond Hands",
      rule: "First visible $drooling activity at least 90 days ago and no sells in the recent window."
    },
    accumulator: {
      name: "Accumulator",
      rule: "At least one DEX buy and no sells in the recent window, without a long enough proven hold to be diamond hands or an OG whale."
    },
    fresh: {
      name: "Fresh Entry",
      rule: "The token account's first transaction is under 14 days old, the balance started at zero there, and there are no sells."
    },
    holder: {
      name: "Holder",
      rule: "Still in the bag, without the size or proven time for a stronger class. A small trim stays here and shows as Selling instead of paper hands."
    },
    unranked: {
      name: "Unranked",
      rule: "The balance is known, but transaction history did not load, so no behavior class is assigned."
    }
  };

  function pctOf(amount, supply) {
    if (amount == null || supply == null || supply === 0n) return null;
    return Number((amount * 1000000n) / supply) / 10000;
  }

  function walletClass(stats) {
    const seconds = stats.seconds == null ? null : Math.max(0, stats.seconds);
    const days = seconds == null ? null : seconds / 86400;
    const exact = Boolean(stats.exact);
    const buyCount = stats.buyCount || 0;
    const sellCount = stats.sellCount || 0;
    const transferCount = stats.transferCount || 0;
    const buyVol = stats.buyVol || 0n;
    const sellVol = stats.sellVol || 0n;
    const transferVol = stats.transferVol || 0n;
    const amount = stats.amount || 0n;
    const pct = pctOf(amount, stats.supply);
    const base = {
      exact: exact,
      seconds: seconds,
      days: days,
      pct: pct,
      buyCount: buyCount,
      sellCount: sellCount,
      transferCount: transferCount
    };

    if (stats.lp) {
      return Object.assign(base, {
        id: "lp",
        stance: "holding",
        reason: (stats.lpLabel || "LP pool") + " — liquidity sits here so trades can clear. It is separated from holder rankings."
      });
    }

    if (stats.unranked) {
      return Object.assign(base, {
        id: "unranked",
        stance: amount > 0n ? "holding" : "holding",
        reason: stats.reason || "Transaction history did not load. The balance above is still live. A custom RPC usually clears this."
      });
    }

    const bag = amount + sellVol;
    const noBuyDump = sellVol > buyVol && buyVol === 0n && sellCount >= 1 && bag > 0n && sellVol * 100n >= bag * 20n;
    const outweighed = sellVol > buyVol * 2n && bag > 0n && sellVol * 100n >= bag * 25n;
    const shortDump = exact && days != null && days < 14 && sellVol > buyVol && sellVol > 0n;
    const paper = noBuyDump || outweighed || shortDump;
    const flipper = !paper && buyCount >= 1 && sellCount >= 1;
    const mover = !paper && !flipper && transferCount >= 2 && transferVol > buyVol + sellVol;
    const noSells = sellCount === 0 && sellVol === 0n;
    const whale = noSells && pct != null && pct >= 1.5 && days != null && days >= 30;
    const diamond = noSells && !whale && days != null && days >= 90;
    const fresh = exact && noSells && days != null && days < 14 && amount > 0n;
    const accumulator = noSells && buyCount >= 1 && !whale && !diamond && !fresh;

    let id = "holder";
    if (paper) id = "paper";
    else if (flipper) id = "flipper";
    else if (mover) id = "mover";
    else if (whale) id = "whale";
    else if (diamond) id = "diamond";
    else if (accumulator) id = "accumulator";
    else if (fresh) id = "fresh";
    else id = amount > 0n ? "holder" : "unranked";

    let stance = "holding";
    if (id === "paper" || (sellVol > buyVol && sellVol > 0n && !flipper)) stance = "selling";
    else if (id === "flipper") stance = "mixed";
    else if (id === "mover") stance = "transfer";
    else if (buyCount > 0 && sellCount === 0) stance = "buying";
    else stance = "holding";

    const windowBits = buyCount + " buy" + (buyCount === 1 ? "" : "s") + " · " +
      sellCount + " sell" + (sellCount === 1 ? "" : "s") + " · " +
      transferCount + " transfer" + (transferCount === 1 ? "" : "s");
    let tenure;
    if (seconds == null) tenure = "Hold length is unknown because history did not load.";
    else if (exact) tenure = "First $drooling transaction was " + formatHeld({ seconds: seconds, exact: true }) + " ago.";
    else tenure = "Public history only reaches back " + formatHeld({ seconds: seconds, exact: false }) + ", and the balance already existed then, so the real hold is longer.";

    let reason = CLASS_INFO[id].name + ". " + windowBits + ". " + tenure;
    if (id === "whale" && days != null && days >= 90) {
      reason += " That hold is also long enough for diamond hands.";
    }
    return Object.assign(base, { id: id, stance: stance, reason: reason });
  }

  function formatHeld(info) {
    if (!info || info.seconds == null) return "—";
    const prefix = info.exact ? "" : "≥ ";
    const s = info.seconds;
    if (s < 3600) return prefix + Math.max(1, Math.round(s / 60)) + "m";
    if (s < 86400 * 2) return prefix + Math.round(s / 3600) + "h";
    const d = Math.floor(s / 86400);
    return prefix + d + (d === 1 ? " day" : " days");
  }

  function formatPct(pct) {
    if (pct == null || !Number.isFinite(pct)) return "—";
    if (pct > 0 && pct < 0.01) return "<0.01%";
    if (pct >= 10) return pct.toFixed(1) + "%";
    return pct.toFixed(2) + "%";
  }

  function formatUsd(n) {
    if (n == null || !Number.isFinite(Number(n))) return "—";
    const v = Number(n);
    const sign = v < 0 ? "-" : "";
    const abs = Math.abs(v);
    if (abs >= 1e9) return sign + "$" + (abs / 1e9).toFixed(2) + "B";
    if (abs >= 1e6) return sign + "$" + (abs / 1e6).toFixed(2) + "M";
    if (abs >= 1e3) return sign + "$" + (abs / 1e3).toFixed(2) + "K";
    if (abs >= 1) return sign + "$" + abs.toFixed(2);
    if (abs === 0) return "$0";
    return sign + "$" + abs.toPrecision(3);
  }

  function formatPrice(n) {
    if (n == null || !Number.isFinite(Number(n))) return "—";
    const v = Number(n);
    if (v >= 1) return "$" + v.toFixed(2);
    if (v >= 0.01) return "$" + v.toFixed(4);
    return "$" + v.toPrecision(4);
  }

  function formatCompact(n) {
    if (n == null || !Number.isFinite(Number(n))) return "—";
    const v = Number(n);
    const sign = v < 0 ? "-" : "";
    const abs = Math.abs(v);
    if (abs >= 1e9) return sign + (abs / 1e9).toFixed(2) + "B";
    if (abs >= 1e6) return sign + (abs / 1e6).toFixed(2) + "M";
    if (abs >= 1e3) return sign + (abs / 1e3).toFixed(2) + "K";
    if (abs >= 1) return sign + abs.toLocaleString("en-US", { maximumFractionDigits: 2 });
    return sign + abs.toLocaleString("en-US", { maximumFractionDigits: 4 });
  }

  function uiFromRaw(amount, decimals) {
    const neg = amount < 0n;
    const a = neg ? -amount : amount;
    const scale = 10n ** BigInt(decimals);
    const whole = a / scale;
    const frac = (a % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
    const text = frac ? whole.toString() + "." + frac : whole.toString();
    return Number(neg ? "-" + text : text);
  }

  function formatTokens(amount, decimals) {
    if (amount == null) return "—";
    return formatCompact(uiFromRaw(amount, decimals == null ? 6 : decimals));
  }

  function formatSol(lamports) {
    if (lamports == null) return "—";
    const sol = Number(lamports) / 1e9;
    if (sol >= 1000) return sol.toLocaleString("en-US", { maximumFractionDigits: 0 }) + " SOL";
    if (sol >= 1) return sol.toFixed(3) + " SOL";
    return sol.toFixed(4) + " SOL";
  }

  function shortAddr(addr) {
    if (!addr) return "";
    if (addr.length <= 12) return addr;
    return addr.slice(0, 4) + "…" + addr.slice(-4);
  }

  function formatTime(ts) {
    if (!ts) return "—";
    const then = ts * 1000;
    const delta = Date.now() - then;
    if (delta < 0) return "just now";
    const min = Math.floor(delta / 60000);
    if (min < 1) return "just now";
    if (min < 60) return min + "m ago";
    const hr = Math.floor(min / 60);
    if (hr < 48) return hr + "h ago";
    const day = Math.floor(hr / 24);
    if (day < 60) return day + "d ago";
    return new Date(then).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }

  function formatClock(ts) {
    if (!ts) return "—";
    return new Date(ts * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }

  const TX_LABELS = {
    buy: "DEX buy",
    sell: "DEX sell",
    in: "Transfer in",
    out: "Transfer out"
  };

  const STANCE_LABELS = {
    buying: "Accumulating",
    holding: "Holding",
    selling: "Selling",
    mixed: "Active Trader",
    transfer: "Direct Transfer"
  };

  return {
    MINT: MINT,
    POOL: POOL,
    POOL_TOKEN: POOL_TOKEN,
    TOKEN_2022: TOKEN_2022,
    TOKEN_LEGACY: TOKEN_LEGACY,
    ATA_PROGRAM: ATA_PROGRAM,
    CLASS_INFO: CLASS_INFO,
    DEX_PROGRAMS: DEX_PROGRAMS,
    AMM_LABELS: AMM_LABELS,
    TX_LABELS: TX_LABELS,
    STANCE_LABELS: STANCE_LABELS,
    b58decode: b58decode,
    b58encode: b58encode,
    isOnCurve: isOnCurve,
    associatedTokenAddress: associatedTokenAddress,
    decodeHolderAccounts: decodeHolderAccounts,
    parseRawTokenAccount: parseRawTokenAccount,
    buildLpDirectory: buildLpDirectory,
    authorityLabel: authorityLabel,
    parseTokenTx: parseTokenTx,
    startedAtTx: startedAtTx,
    walletClass: walletClass,
    pctOf: pctOf,
    formatHeld: formatHeld,
    formatPct: formatPct,
    formatUsd: formatUsd,
    formatPrice: formatPrice,
    formatCompact: formatCompact,
    formatTokens: formatTokens,
    formatSol: formatSol,
    uiFromRaw: uiFromRaw,
    shortAddr: shortAddr,
    formatTime: formatTime,
    formatClock: formatClock,
    venueLabel: venueLabel
  };
});
