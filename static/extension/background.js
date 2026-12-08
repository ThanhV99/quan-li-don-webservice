// Mở lần lượt từng link TikTok trong 1 tab nền (Chrome thật của người dùng), đọc tồn kho, gửi kết quả về tab web.
// TikTok / GHN chỉ chạy khi bấm nút trên web. J&T có thêm tự tra theo lịch (bật trên web, xem cuối file).
// Gặp captcha thì mở tab cho người dùng tự giải (tự tra theo lịch thì dừng lượt đó), không vượt.
importScripts("extract.js");

const GAP_MS = [6000, 10000];      // nghỉ giữa 2 link (mở dồn dập → TikTok hỏi captcha)
const CAPTCHA_WAIT_MS = 120000;    // chờ người dùng giải captcha, quá thì dừng cả lượt
let running = null;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isTikTok = u => { try { return /(^|\.)tiktok\.com$/.test(new URL(u).hostname); } catch { return false; } };

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type === "ghn-resp" || msg.type === "ghn-state") { ghnEvent(msg, sender.tab && sender.tab.id); return; }
  if (msg.type === "jt-page" || msg.type === "jt-state") { jtEvent(msg, sender.tab && sender.tab.id); return; }
  if (msg.type === "stop") { if (running) running.stop = true; reply({ok: true}); return; }
  if (msg.type !== "check" && msg.type !== "ghn" && msg.type !== "jt") return;
  if (running) { reply({busy: true}); return; }
  reply({started: true});
  if (msg.type === "ghn") {
    const items = (msg.items || []).filter(it => it && /^[A-Z0-9]{6,20}$/.test(it.code || "")).slice(0, 100);
    runGhn(items, sender.tab.id);
    return;
  }
  if (msg.type === "jt") {
    const items = (msg.items || []).filter(it => it && /^[A-Z0-9]{6,20}$/i.test(it.code || "")).slice(0, 100);
    runJt(items, sender.tab.id);
    return;
  }
  const items = (msg.items || []).filter(it => it && isTikTok(it.link)).slice(0, 200);
  run(items, sender.tab.id);
});

function loaded(tabId, timeout) {
  return new Promise(resolve => {
    const done = ok => { clearTimeout(t); chrome.tabs.onUpdated.removeListener(fn); resolve(ok); };
    const fn = (id, info) => { if (id === tabId && info.status === "complete") done(true); };
    const t = setTimeout(() => done(false), timeout);
    chrome.tabs.onUpdated.addListener(fn);
  });
}

async function read(tabId) {
  try {
    const [res] = await chrome.scripting.executeScript({target: {tabId}, func: extractStock});
    return res.result || {ok: false, error: "Không đọc được trang"};
  } catch (e) { return {ok: false, error: "Không đọc được trang: " + e.message}; }
}

// captcha → đưa tab TikTok lên trước để người dùng tự giải, đọc lại tới khi hết captcha / hết giờ / bấm dừng
async function waitCaptcha(tabId, webTab, item, send) {
  await send({qld: "captcha", ...item});
  const tab = await chrome.tabs.update(tabId, {active: true});
  await chrome.windows.update(tab.windowId, {focused: true}).catch(() => {});
  const end = Date.now() + CAPTCHA_WAIT_MS;
  let last = {ok: false, captcha: true};
  while (Date.now() < end && !running.stop) {
    await sleep(2000);
    last = await read(tabId);
    if (!last.captcha && !last.ok) {  // vừa giải xong, trang đang tải lại → đọc thêm vài lần
      for (let i = 0; i < 6 && !last.ok && !last.captcha; i++) { await sleep(1500); last = await read(tabId); }
    }
    if (!last.captcha) break;
  }
  chrome.tabs.update(webTab, {active: true}).catch(() => {});
  if (last.captcha) running.stop = running.reason = "captcha";
  return last;
}

async function checkOne(tabId, item, webTab, send) {
  const wait = loaded(tabId, 30000);
  await chrome.tabs.update(tabId, {url: item.link});
  await wait;
  // dữ liệu có thể chưa có ngay khi trang tải xong → đọc lại vài lần
  let last = {ok: false, error: "Trang không tải được"};
  for (let i = 0; i < 10; i++) {
    last = await read(tabId);
    if (last.ok) return last;
    if (last.captcha) return waitCaptcha(tabId, webTab, item, send);
    await sleep(1500);
  }
  return last;
}

async function run(items, webTab) {
  running = {stop: false};
  const send = msg => chrome.tabs.sendMessage(webTab, msg).catch(() => { running.stop = true; });
  let tab = null;
  try {
    tab = await chrome.tabs.create({url: "about:blank", active: false});
    for (let i = 0; i < items.length && !running.stop; i++) {
      let result;
      try { result = await checkOne(tab.id, items[i], webTab, send); }
      catch (e) { result = {ok: false, error: e.message}; }
      await send({qld: "progress", i: i + 1, n: items.length, ...items[i], result});
      if (i + 1 < items.length && !running.stop) await sleep(GAP_MS[0] + Math.random() * (GAP_MS[1] - GAP_MS[0]));
    }
  } finally {
    if (tab) chrome.tabs.remove(tab.id).catch(() => {});
    await send({qld: "done", stopped: !!running.stop, reason: running.reason || null});
    running = null;
  }
}

// ---------- GHN: API GHN bắt captcha Cloudflare → mở trang donhang.ghn.vn, người dùng tự giải, đọc hành trình ----------
const GHN_GAP_MS = [3000, 5000];       // nghỉ giữa 2 đơn
const GHN_LOAD_MS = 25000;             // chờ trang trả hành trình (không hỏi captcha)
const GHN_CAPTCHA_SHOW_MS = 4000;      // captcha hiện quá lâu (không tự qua) → đưa tab lên trước
let ghnWait = null;                    // {tabId, resolve, captcha, captchaSince}

function ghnEvent(msg, tabId) {
  const w = ghnWait;
  if (!w || tabId !== w.tabId) return;
  if (msg.type === "ghn-state") {
    w.captcha = msg.captcha;
    if (msg.captcha && !w.captchaSince) w.captchaSince = Date.now();
    if (!msg.captcha) w.captchaSince = 0;
    return;
  }
  const b = msg.body || {};
  const got = String((b.data && b.data.order_info && b.data.order_info.order_code) || "").toUpperCase();
  if (got && got !== w.code) return;  // phản hồi muộn của đơn trước
  if (b.code === 200 && b.data) return w.resolve({ok: true, data: b.data});
  const cm = String(b.code_message || "");
  if (/^CAPTCHA_/.test(cm)) return;  // trang tự hiện captcha rồi gọi lại
  if (/^PHONE_VERIFY/.test(cm)) return w.resolve({ok: false, error: "GHN không nhận 4 số cuối SĐT (sai SĐT người nhận?)"});
  w.resolve({ok: false, error: b.message || cm || "GHN trả lỗi"});
}

async function ghnOne(tabId, item, webTab, send) {
  const result = new Promise(resolve => { ghnWait = {tabId, resolve, code: item.code, captcha: false, captchaSince: 0}; });
  const url = `https://donhang.ghn.vn/?order_code=${encodeURIComponent(item.code)}${item.phone4 ? "#qld4=" + item.phone4 : ""}`;
  await chrome.tabs.update(tabId, {url});
  let end = Date.now() + GHN_LOAD_MS, shown = false, out = null;
  result.then(r => { out = r; });
  while (!out && !running.stop && Date.now() < end) {
    await sleep(500);
    const w = ghnWait;
    if (!shown && w && w.captcha && Date.now() - w.captchaSince > GHN_CAPTCHA_SHOW_MS) {
      shown = true;  // captcha không tự qua → đưa tab GHN lên cho người dùng bấm, chờ tối đa 2 phút
      end = Date.now() + CAPTCHA_WAIT_MS;
      await send({qld: "ghn-captcha", ...item});
      const tab = await chrome.tabs.update(tabId, {active: true});
      await chrome.windows.update(tab.windowId, {focused: true}).catch(() => {});
    }
  }
  ghnWait = null;
  if (shown) chrome.tabs.update(webTab, {active: true}).catch(() => {});
  if (out) return out;
  if (shown && !running.stop) { running.stop = running.reason = "captcha"; }
  return {ok: false, error: shown ? "Chưa giải captcha GHN" : running.stop ? "Đã dừng" : "Trang GHN không trả hành trình"};
}

async function runGhn(items, webTab) {
  running = {stop: false};
  const send = msg => chrome.tabs.sendMessage(webTab, msg).catch(() => { running.stop = true; });
  let tab = null;
  try {
    tab = await chrome.tabs.create({url: "about:blank", active: false});
    for (let i = 0; i < items.length && !running.stop; i++) {
      let result;
      try { result = await ghnOne(tab.id, items[i], webTab, send); }
      catch (e) { result = {ok: false, error: e.message}; }
      await send({qld: "ghn-progress", i: i + 1, n: items.length, ...items[i], result});
      if (i + 1 < items.length && !running.stop) await sleep(GHN_GAP_MS[0] + Math.random() * (GHN_GAP_MS[1] - GHN_GAP_MS[0]));
    }
  } finally {
    ghnWait = null;
    if (tab) chrome.tabs.remove(tab.id).catch(() => {});
    await send({qld: "ghn-done", stopped: !!running.stop, reason: running.reason || null});
    running = null;
  }
}

// ---------- J&T: jtexpress.vn bắt kiểm tra Cloudflare (12/2026) → mở trang tra cứu đã điền mã + 4 số cuối SĐT,
// người dùng tự qua bước xác minh khi J&T hỏi, jt_content.js gửi về hành trình trang hiện ra ----------
const JT_GAP_MS = [3000, 5000];
const JT_LOAD_MS = 30000;              // chờ trang tự qua bước xác minh + hiện hành trình
const JT_CAPTCHA_SHOW_MS = 3000;       // J&T bắt bấm ô xác minh → đưa tab lên trước
let jtWait = null;                     // {tabId, code, resolve, captcha, captchaSince}

function jtEvent(msg, tabId) {
  const w = jtWait;
  if (!w || tabId !== w.tabId || String(msg.code || "").toUpperCase() !== w.code.toUpperCase()) return;
  if (msg.type === "jt-state") {
    w.captcha = !!msg.captcha;
    if (w.captcha && !w.captchaSince) w.captchaSince = Date.now();
    if (!w.captcha) w.captchaSince = 0;
    if (msg.failed) w.resolve({ok: false, error: "J&T báo chưa xác minh được – thử lại sau vài phút"});
    return;
  }
  w.resolve(msg.html ? {ok: true, html: msg.html}
    : {ok: false, error: "Trang J&T không có hành trình (sai mã hoặc 4 số cuối SĐT?)"});
}

// auto = lượt tự tra theo lịch: không có tab web, J&T bắt bấm xác minh thì dừng luôn (không giật tab lên trước)
async function jtOne(tabId, item, webTab, send, auto = false) {
  if (!/^\d{4}$/.test(item.phone4 || "")) return {ok: false, error: "Đơn chưa có SĐT (J&T cần 4 số cuối)"};
  const result = new Promise(resolve => { jtWait = {tabId, resolve, code: item.code, captcha: false, captchaSince: 0}; });
  const url = `https://jtexpress.vn/vi/tracking?type=track&billcode=${encodeURIComponent(item.code)}&cellphone=${item.phone4}`;
  await chrome.tabs.update(tabId, {url});
  let end = Date.now() + JT_LOAD_MS, shown = false, out = null;
  result.then(r => { out = r; });
  while (!out && !running.stop && Date.now() < end) {
    await sleep(500);
    const w = jtWait;
    if (auto && w && w.captcha && Date.now() - w.captchaSince > JT_CAPTCHA_SHOW_MS) {
      running.stop = running.reason = "captcha";
      break;
    }
    if (!shown && w && w.captcha && Date.now() - w.captchaSince > JT_CAPTCHA_SHOW_MS) {
      shown = true;  // J&T cần bấm ô xác minh → đưa tab J&T lên cho người dùng bấm, chờ tối đa 2 phút
      end = Date.now() + CAPTCHA_WAIT_MS;
      await send({qld: "jt-captcha", ...item});
      const tab = await chrome.tabs.update(tabId, {active: true});
      await chrome.windows.update(tab.windowId, {focused: true}).catch(() => {});
    }
  }
  jtWait = null;
  if (shown) chrome.tabs.update(webTab, {active: true}).catch(() => {});
  if (out) return out;
  if (shown && !running.stop) { running.stop = running.reason = "captcha"; }
  return {ok: false, error: shown || running.reason === "captcha" ? "Chưa qua bước xác minh của J&T" : running.stop ? "Đã dừng" : "Trang J&T không hiện hành trình"};
}

async function runJt(items, webTab) {
  running = {stop: false};
  const send = msg => chrome.tabs.sendMessage(webTab, msg).catch(() => { running.stop = true; });
  let tab = null;
  try {
    tab = await chrome.tabs.create({url: "about:blank", active: false});
    for (let i = 0; i < items.length && !running.stop; i++) {
      let result;
      try { result = await jtOne(tab.id, items[i], webTab, send); }
      catch (e) { result = {ok: false, error: e.message}; }
      await send({qld: "jt-progress", i: i + 1, n: items.length, ...items[i], result});
      if (i + 1 < items.length && !running.stop) await sleep(JT_GAP_MS[0] + Math.random() * (JT_GAP_MS[1] - JT_GAP_MS[0]));
    }
  } finally {
    jtWait = null;
    if (tab) chrome.tabs.remove(tab.id).catch(() => {});
    await send({qld: "jt-done", stopped: !!running.stop, reason: running.reason || null});
    running = null;
  }
}

// ---------- J&T tự tra theo lịch (bật / chọn chu kỳ trên web: nút ⏰ Tự tra J&T cạnh 🧩 Tra đơn J&T qua Chrome) ----------
// 10 phút 1 lần hỏi web /api/jt-auto/next (dùng phiên đăng nhập web trong Chrome này); tới giờ thì web trả danh sách
// đơn → mở trang J&T trong 1 tab nền, đọc hành trình, gửi về /api/orders/<id>/jt-data. J&T bắt bấm ô xác minh thì
// dừng lượt đó, hiện "!" trên biểu tượng tiện ích để bạn vào web bấm 🧩 Tra qua Chrome.
const WEB = (() => {
  try { return new URL(chrome.runtime.getManifest().content_scripts[0].matches[0].replace(/\*$/, "")).origin; }
  catch { return ""; }
})();
const AUTO_ALARM = "jt-auto";

function setupAlarm() { chrome.alarms.create(AUTO_ALARM, {delayInMinutes: 1, periodInMinutes: 10}); }
chrome.runtime.onInstalled.addListener(setupAlarm);
chrome.runtime.onStartup.addListener(setupAlarm);
chrome.alarms.onAlarm.addListener(a => { if (a.name === AUTO_ALARM) jtAuto().catch(() => {}); });
chrome.action.onClicked.addListener(() => { if (WEB) chrome.tabs.create({url: WEB + "/"}); });

function badge(text, title) {
  chrome.action.setBadgeText({text}).catch(() => {});
  if (text) chrome.action.setBadgeBackgroundColor({color: "#b3261e"}).catch(() => {});
  chrome.action.setTitle({title: title || chrome.runtime.getManifest().name}).catch(() => {});
}

async function webApi(path, body) {
  const r = await fetch(WEB + "/api" + path, {method: "POST", credentials: "include",
    headers: {"Content-Type": "application/json"}, body: JSON.stringify(body || {})});
  if (r.status === 401) throw Object.assign(new Error("Chưa đăng nhập web"), {login: true});
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.detail || `HTTP ${r.status}`);
  return j;
}

async function jtAuto() {
  if (running || !WEB) return;
  // Chrome chạy nền không có cửa sổ nào → không mở tab, chờ lượt sau
  if (!(await chrome.windows.getAll({windowTypes: ["normal"]})).length) return;
  let next;
  try { next = await webApi("/jt-auto/next"); }
  catch (e) {
    if (e.login) badge("!", "Tự tra J&T: Chrome này chưa đăng nhập web quản lí đơn – bấm để mở web, đăng nhập");
    return;
  }
  if (!next.on) return badge("");
  const items = (next.items || []).filter(it => it && /^[A-Z0-9]{6,20}$/i.test(it.code || "") && /^\d{4}$/.test(it.phone4 || ""));
  if (!items.length || running) return;
  running = {stop: false, auto: true};
  const stat = {n: items.length, ok: 0, err: 0, reason: ""};
  let tab = null;
  try {
    tab = await chrome.tabs.create({url: "about:blank", active: false});
    for (let i = 0; i < items.length && !running.stop; i++) {
      let r;
      try { r = await jtOne(tab.id, items[i], null, null, true); }
      catch (e) { r = {ok: false, error: e.message}; }
      if (r.ok) {
        try { await webApi(`/orders/${items[i].id}/jt-data`, {html: r.html, code: items[i].code}); stat.ok++; }
        catch { stat.err++; }
      } else stat.err++;
      if (i + 1 < items.length && !running.stop) await sleep(JT_GAP_MS[0] + Math.random() * (JT_GAP_MS[1] - JT_GAP_MS[0]));
    }
  } finally {
    jtWait = null;
    if (tab) chrome.tabs.remove(tab.id).catch(() => {});
    stat.reason = running.reason || (running.stop ? "stopped" : "");
    running = null;
    badge(stat.reason === "captcha" ? "!" : "", stat.reason === "captcha"
      ? "Tự tra J&T dừng vì J&T hỏi xác minh – bấm để mở web, bấm 🧩 Tra đơn J&T qua Chrome và tự bấm ô xác minh" : "");
    await webApi("/jt-auto/report", stat).catch(() => {});
  }
}
