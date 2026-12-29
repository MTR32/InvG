// Runs on GitHub Actions. Reads Firebase, sends push notifications, remembers what it sent.
// Reads the new ledger app (investgroup_buckets) when it exists, otherwise the old app (investgroup).
// Force the old one with DATA_SOURCE: 'legacy'.
import admin from 'firebase-admin';
const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({ credential: admin.credential.cert(sa),
  databaseURL: 'https://investgroup-5f2f9-default-rtdb.firebaseio.com' });
const db = admin.database();
const LOAN_HOUR_UTC = +(process.env.LOAN_HOUR_UTC ?? 6);
const OVERDUE_EVERY_DAYS = +(process.env.OVERDUE_EVERY_DAYS ?? 3);
const LOAN_EVERY_DAYS = +(process.env.LOAN_EVERY_DAYS ?? 7);
const DIGEST_HOUR_UTC = +(process.env.DIGEST_HOUR_UTC ?? 6);
const WEEKLY_DIGEST = (process.env.WEEKLY_DIGEST ?? 'on') !== 'off';
const DATA_SOURCE = process.env.DATA_SOURCE || 'auto';
const APP_URL = process.env.APP_URL || './';

const get = async p => (await db.ref(p).once('value')).val();
const arr = v => Array.isArray(v) ? v.filter(Boolean) : Object.values(v || {});
const now = new Date(), todayStr = now.toISOString().slice(0, 10);

// ───────── Data models: both are turned into the same simple shape ─────────
// { source, currency, members:[{id,name}], loans:[{memberId,balance,principal,due}],
//   payments:[{id,kind:'dep'|'rep',mid,amount}], earned(mid,from,to) }
function ledgerModel(DB) {
  const evs = DB.events || [];
  const reversed = e => evs.some(x => x.rev === e.no);
  const live = evs.filter(e => !e.rev && !reversed(e));
  const bal = b => evs.reduce((s, e) => s + e.lines.reduce((a, l) => l[0] === b ? a + l[1] : a, 0), 0);
  const metas = live.filter(e => e.type === 'loan').map(e => e.meta);
  const intPaid = id => live.reduce((s, e) => s + (e.meta && e.meta.ref === id ? (e.meta.int || 0) : 0), 0);
  const loans = metas
    .filter(l => !live.some(e => e.type === 'off' && e.meta.ref === l.id))
    .map(l => { const principal = bal('LOAN:' + l.id);
      return { memberId: l.borrower, principal, balance: principal + (l.interest - intPaid(l.id)),
               due: l.due && l.due < '9999' ? l.due : null }; });
  const payments = [];
  for (const e of live) {
    if (e.type === 'in') {
      const l = e.lines.find(x => String(x[0]).startsWith('CAP:') && x[2] === 'contribution');
      if (l) payments.push({ id: e.no, kind: 'dep', mid: l[0].slice(4), amount: -l[1] });
    } else if (e.type === 'repay') {
      const cash = e.lines.filter(x => x[0] === 'CASH').reduce((s, x) => s + x[1], 0);
      const mid = (metas.find(l => l.id === e.meta.ref) || {}).borrower;
      if (mid && cash > 0) payments.push({ id: e.no, kind: 'rep', mid, amount: cash });
    }
  }
  const earned = (mid, from, to) => Math.max(0, live.filter(e => e.date > from && e.date <= to).reduce((s, e) =>
    s + e.lines.reduce((a, l) => l[0] === 'CAP:' + mid && /share|bonus|interest/.test(l[2] || '') ? a - l[1] : a, 0), 0));
  return { source: 'ledger', currency: (DB.info || {}).currency || '',
    members: (DB.members || []).map(m => ({ id: m.id, name: m.name, email: m.email || '' })), loans, payments, earned };
}

function legacyModel(GD) {
  const members = arr(GD.members).map(m => ({ id: m.id, name: m.name, email: m.email || '' }));
  const lname = s => (s || '').trim().toLowerCase();
  const bal = l => Math.max(0, l.amount + l.amount * l.rate / 100 - (l.repaid || 0));
  const loans = arr(GD.loans).filter(l => !l.writtenOff).map(l => {
    const m = l.borrowerMemberId ? { id: l.borrowerMemberId } : members.find(x => lname(x.name) === lname(l.borrower));
    return { memberId: m && m.id, principal: Math.max(0, l.amount - (l.repaid || 0)), balance: bal(l), due: l.dueDate || null };
  });
  const repayRe = /^repayment\s*[\u2014\u2013-]\s*(.+)$/i;     // "Repayment — Borrower Name"
  const payments = [];
  for (const t of arr(GD.transactions)) {
    if (t.type === 'contribution' && t.memberId && t.notes !== 'Initial') {
      payments.push({ id: t.id, kind: 'dep', mid: t.memberId, amount: +t.amount || 0 });
    } else if (t.type === 'loan_repayment' && !t.isAutoRepay) {   // auto-repayments are not announced
      const mt = repayRe.exec((t.desc || '').trim());
      if (!mt) continue;
      const name = lname(mt[1]);
      const loan = arr(GD.loans).find(x => lname(x.borrower) === name);
      const mem = members.find(x => lname(x.name) === name);
      const mid = (loan && loan.borrowerMemberId) || (mem && mem.id);
      if (mid) payments.push({ id: t.id, kind: 'rep', mid, amount: +t.amount || 0 });
    }
  }
  const earned = (mid, from, to) => arr(GD.transactions)
    .filter(t => t.type === 'profit' && t.memberId === mid && t.date > from && t.date <= to)
    .reduce((s, t) => s + (+t.amount || 0), 0);
  return { source: 'legacy', currency: (GD.settings && GD.settings.currency) || '', members, loans, payments, earned };
}

let model;
const ledgerRaw = DATA_SOURCE === 'legacy' ? null : await get('investgroup_buckets');
if (ledgerRaw && ledgerRaw.json) model = ledgerModel(JSON.parse(ledgerRaw.json));
else {
  const GD = await get('investgroup');
  if (GD) model = legacyModel(GD);
}
if (!model) { console.log('No group data'); process.exit(0); }
console.log('data source:', model.source);

const tokensAll = (await get('fcmTokens')) || {};
const cur = model.currency ? model.currency.trim() + ' ' : '';
const fmt = n => cur + Number(n).toLocaleString('en', { maximumFractionDigits: 2 });
const members = model.members;

function loanSummary(mid) {
  const open = model.loans.filter(l => l.memberId === mid && l.balance > 0.01);
  const total = open.reduce((s, l) => s + l.balance, 0);
  const odLoans = open.filter(l => l.due && l.due < todayStr && l.principal > 0.01);
  const od = odLoans.reduce((s, l) => s + l.balance, 0);
  const oldest = odLoans.map(l => l.due).sort()[0] || null;
  const next = open.map(l => l.due).filter(d => d && d >= todayStr).sort()[0] || null;
  return { open, total, od, oldest, next };
}

async function send(memberId, title, body, tag) {
  const entries = Object.keys(tokensAll[memberId] || {});
  if (!entries.length) { console.log('no token for member', memberId); return 0; }
  const res = await admin.messaging().sendEachForMulticast({
    tokens: entries,
    data: { title, body, tag: tag || '', url: APP_URL },
    webpush: { headers: { Urgency: 'high', TTL: String(60 * 60 * 24 * 3) } }
  });
  console.log('sent to', memberId, 'tokens:', entries.length, 'ok:', res.successCount);
  const dead = [];
  res.responses.forEach((r, i) => {
    if (r.error) console.log('FCM error', r.error.code, r.error.message);
    const c = r.error && r.error.code;
    if (c === 'messaging/registration-token-not-registered' || c === 'messaging/invalid-registration-token') dead.push(entries[i]);
  });
  for (const t of dead) { console.log('removing dead token for', memberId); await db.ref(`fcmTokens/${memberId}/${t}`).remove(); }
  return res.successCount;
}

// 1. Manual messages typed in the treasurer app
const outbox = (await get('outbox')) || {};
for (const [id, m] of Object.entries(outbox)) {
  if (m.sentAt) continue;
  const ids = m.to === 'all' || !m.to ? members.map(x => x.id) : [].concat(m.to);
  let n = 0;
  for (const mid of ids) n += await send(mid, m.title || 'Message from your treasurer', m.body || '', 'msg-' + id);
  await db.ref('outbox/' + id).update({ sentAt: now.toISOString(), delivered: n });
  console.log('outbox', id, '->', n);
}

const state = (await get('notifyState')) || {};

// 1b. Sign-in accounts: one Firebase account per member email, tagged with the member's ID.
// The member sets their own password from the email Firebase sends. The treasurer's account is tagged too.
const TREASURER_EMAIL = (process.env.TREASURER_EMAIL || '').trim().toLowerCase();
async function ensureAccount(email, claims) {
  let u;
  try { u = await admin.auth().getUserByEmail(email); }
  catch (e) {
    if (e.code !== 'auth/user-not-found') throw e;
    u = await admin.auth().createUser({ email, password: globalThis.crypto.randomUUID() + 'Aa1!' });
    console.log('account created', email);
  }
  const cur = u.customClaims || {};
  if (Object.keys(claims).some(k => cur[k] !== claims[k])) {
    await admin.auth().setCustomUserClaims(u.uid, { ...cur, ...claims });
    console.log('account tagged', email);
  }
}
{
  const b64 = e => Buffer.from(e).toString('base64url');
  const done = state.accounts || {};
  const emailOf = state.acctEmail || {};
  const wanted = {}, used = {};
  if (TREASURER_EMAIL) wanted[TREASURER_EMAIL] = { treasurer: true };
  for (const m of members) {
    const em = (m.email || '').trim().toLowerCase();
    if (!em) continue;
    if (used[em]) { console.log('duplicate email', em); continue; }
    used[em] = true;
    wanted[em] = { ...(wanted[em] || {}), memberId: m.id };
    // a member who changed email loses sign-in on the old address
    const old = emailOf[m.id];
    if (old && old !== em) {
      try { const u = await admin.auth().getUserByEmail(old);
        await admin.auth().setCustomUserClaims(u.uid, {}); await admin.auth().revokeRefreshTokens(u.uid);
        console.log('old email disabled', old); } catch (e) { console.log('old email', old, e.code || e.message); }
    }
    if (old !== em) await db.ref('notifyState/acctEmail/' + m.id).set(em);
  }
  for (const [em, claims] of Object.entries(wanted)) {
    const sig = JSON.stringify(claims);
    if (done[b64(em)] === sig && em !== TREASURER_EMAIL) continue;
    try { await ensureAccount(em, claims); await db.ref('notifyState/accounts/' + b64(em)).set(sig); }
    catch (e) { console.log('account error', em, e.code || e.message); }
  }
  console.log('accounts: emails saved for', Object.keys(used).length, 'of', members.length, 'members; checked', Object.keys(wanted).length,
    '; no email:', members.filter(m => !(m.email || '').trim()).map(m => m.name).join(', ') || 'none');
}

// 2. Deposits and loan payments (sent after the treasurer syncs)
const seen = state.seenTx || {};
const baseFlag = model.source === 'ledger' ? 'ledgerBaselined' : 'paymentsBaselined';
if (!state[baseFlag]) {                                          // first run on this data: do not announce history
  const base = { ...seen }; model.payments.forEach(p => base[p.id] = true);
  await db.ref('notifyState').update({ initialized: true, [baseFlag]: true, seenTx: base });
  state[baseFlag] = true;
  console.log('baseline set', model.payments.length);
} else {
  const fresh = model.payments.filter(p => !seen[p.id]);
  const byMember = {};
  fresh.forEach(p => (byMember[p.mid] = byMember[p.mid] || []).push(p));
  for (const [mid, list] of Object.entries(byMember)) {
    const sum = k => list.filter(p => p.kind === k).reduce((s, p) => s + p.amount, 0);
    const dep = sum('dep'), rep = sum('rep');
    const parts = [];
    if (dep > 0) parts.push(`Thank you! We received your deposit of ${fmt(dep)}.`);
    if (rep > 0) parts.push(`Thank you for your loan payment of ${fmt(rep)}.`);
    const ls = loanSummary(mid);
    if (ls.open.length) {
      parts.push(`Your remaining loan balance is ${fmt(ls.total)}${ls.od > 0.01 ? ` (${fmt(ls.od)} overdue)` : ''}${ls.next ? `, next due ${ls.next}` : ''}.`);
      parts.push(ls.od > 0.01 ? 'Please clear the overdue amount as soon as possible.' : 'Please complete it on time.');
    } else if (rep > 0) {
      parts.push('Your loans are fully cleared. Congratulations!');
    }
    const title = dep > 0 && rep > 0 ? 'Payments received' : rep > 0 ? 'Loan payment received' : 'Deposit received';
    const n = await send(mid, title, parts.join(' '), 'pay-' + mid);
    if (n && ls.open.length) {                                      // this message already shows the loan balance
      await db.ref('notifyState/loanReminded/' + mid).set(todayStr);
      state.loanReminded = state.loanReminded || {}; state.loanReminded[mid] = todayStr;
    }
  }
  const upd = {}; fresh.forEach(p => upd[p.id] = true);
  if (fresh.length) await db.ref('notifyState/seenTx').update(upd);
  console.log('payments announced', fresh.length);
}

// 2b. Saturday weekly summary (debt + what was earned this week). Turn off with WEEKLY_DIGEST: 'off'
if (WEEKLY_DIGEST && now.getUTCDay() === 6 && now.getUTCHours() >= DIGEST_HOUR_UTC) {
  const sent = state.weeklyDigest || {};
  const weekAgo = new Date(now - 7 * 864e5).toISOString().slice(0, 10);
  for (const m of members) {
    if (sent[m.id] === todayStr) continue;
    const ls = loanSummary(m.id);
    const earned = model.earned(m.id, weekAgo, todayStr);
    if (ls.total <= 0.01 && earned <= 0) continue;
    const parts = [];
    if (ls.total > 0.01) parts.push(`Loan balance: ${fmt(ls.total)}${ls.od > 0.01 ? ` (${fmt(ls.od)} overdue)` : ''}.`);
    if (earned > 0) parts.push(`Earned this week: ${fmt(earned)}.`);
    const n = await send(m.id, 'Your weekly summary', parts.join(' '), 'weekly-' + m.id);
    if (n) {
      await db.ref('notifyState/weeklyDigest/' + m.id).set(todayStr);
      await db.ref('notifyState/loanReminded/' + m.id).set(todayStr);
      state.loanReminded = state.loanReminded || {}; state.loanReminded[m.id] = todayStr;
    }
  }
}

// 3. Loan reminders (automatic)
if (now.getUTCHours() >= LOAN_HOUR_UTC) {
  const reminded = state.loanReminded || {};
  for (const m of members) {
    const ls = loanSummary(m.id);
    if (!ls.open.length) continue;
    const overdue = ls.od > 0.01;
    const gap = overdue ? OVERDUE_EVERY_DAYS : LOAN_EVERY_DAYS;
    const last = reminded[m.id];
    if (last && (new Date(todayStr) - new Date(last)) / 864e5 < gap) continue;
    let body = `Your total loan balance is ${fmt(ls.total)}.`;
    if (overdue) body += ` ${fmt(ls.od)} is overdue (oldest due ${ls.oldest}). Please make a repayment.`;
    else if (ls.next) body += ` Next due date: ${ls.next}.`;
    const n = await send(m.id, overdue ? 'Loan overdue' : 'Loan reminder', body, 'loan-' + m.id);
    if (n) await db.ref('notifyState/loanReminded/' + m.id).set(todayStr);
  }
}
console.log('done');
process.exit(0);
