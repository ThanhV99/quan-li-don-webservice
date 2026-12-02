// Chạy trên jtexpress.vn (world riêng của tiện ích). J&T bắt kiểm tra Cloudflare trước khi hiện hành trình: người dùng
// tự qua bước đó trong Chrome, trang J&T tự tải lại và hiện hành trình → gửi phần hành trình đang hiển thị về
// background.js. Không tự giải / vượt bước xác minh; chỉ chạy trên trang tra cứu có ?billcode=.
(() => {
  const code = (new URLSearchParams(location.search).get("billcode") || "").trim();
  if (!code || code.includes(",")) return;  // chỉ tra 1 mã / lần
  const toBg = msg => { try { chrome.runtime.sendMessage({code, ...msg}).catch(() => {}); } catch {} };
  const visible = el => !!(el && !el.classList.contains("hidden") && el.getClientRects().length);
  let tries = 0;
  const tick = () => {
    const items = [...document.querySelectorAll(".result-vandon-item")];
    if (items.length) { toBg({type: "jt-page", html: items.map(e => e.outerHTML).join("\n")}); return true; }
    const guard = document.getElementById("tracking-guard");
    if (guard) {
      const msg = guard.querySelector("[data-guard-message]");
      const interactive = !!(msg && msg.dataset.interactive && msg.textContent.trim() === msg.dataset.interactive.trim());
      toBg({type: "jt-state", captcha: interactive, failed: visible(guard.querySelector("[data-guard-error]"))});
      return false;
    }
    // trang đã tải xong, không có bước xác minh mà cũng không có hành trình (sai mã / 4 số cuối SĐT)
    if (document.readyState === "complete" && ++tries >= 3) { toBg({type: "jt-page", html: ""}); return true; }
    return false;
  };
  const iv = setInterval(() => { if (tick()) clearInterval(iv); }, 1000);
})();
