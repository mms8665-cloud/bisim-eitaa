(function () {
  const status = document.getElementById("sdk-status");
  const details = document.getElementById("sdk-details");
  const webApp = window.Eitaa && window.Eitaa.WebApp;
  const apiBase = (window.BISIM_API_BASE || "").replace(/\/$/, "");

  function show(message, description) {
    status.textContent = message;
    details.textContent = description;
  }

  async function authenticate() {
    if (!webApp) {
      show("در انتظار اجرای ایتا", "برای دریافت اطلاعات ورود، برنامک را از داخل پیام‌رسان ایتا باز کنید.");
      return;
    }

    if (typeof webApp.ready === "function") webApp.ready();
    if (typeof webApp.expand === "function") webApp.expand();

    const initData = typeof webApp.initData === "string" ? webApp.initData : "";
    if (!initData) {
      show("اطلاعات ورود دریافت نشد", "برنامک را از مسیر رسمی داخل ایتا باز کنید و دوباره امتحان کنید.");
      return;
    }

    if (!apiBase) {
      show("اتصال سرور هنوز آماده نیست", "اطلاعات ورود ایتا شناسایی شد؛ پس از راه‌اندازی سرور، اتصال امن فعال می‌شود.");
      return;
    }

    show("در حال بررسی ورود…", "اطلاعات امضاشده برای اعتبارسنجی به سرور ارسال می‌شود.");
    try {
      const response = await fetch(apiBase + "/api/v1/auth/eitaa", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ initData })
      });
      const result = await response.json();
      if (!response.ok || !result.authenticated) {
        show("ورود تأیید نشد", "اطلاعات ورود معتبر نیست یا تنظیمات سرور کامل نشده است. برنامک را دوباره باز کنید.");
        return;
      }

      const name = result.user && result.user.firstName ? result.user.firstName : "کاربر ایتا";
      show("ورود با موفقیت تأیید شد", "سلام " + name + "؛ بخش گروه‌ها هنوز در دست ساخت است.");
    } catch {
      show("سرور در دسترس نیست", "اتصال به سرور برقرار نشد. پس از راه‌اندازی میزبان دوباره تلاش کنید.");
    }
  }

  authenticate().catch(function () {
    show("خطا در راه‌اندازی برنامک", "لطفاً برنامک را دوباره از داخل ایتا باز کنید.");
  });
})();
