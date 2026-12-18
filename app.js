(function () {
  const status = document.getElementById("sdk-status");
  const details = document.getElementById("sdk-details");
  const form = document.getElementById("group-form");
  const fields = document.getElementById("group-fields");
  const formMessage = document.getElementById("form-message");
  const createButton = document.getElementById("create-group-button");
  const nameInput = document.getElementById("group-name");
  const existingGroup = document.getElementById("existing-group");
  const existingGroupName = document.getElementById("existing-group-name");
  const existingGroupDetails = document.getElementById("existing-group-details");
  const existingGroupStatus = document.getElementById("existing-group-status");
  const webApp = window.Eitaa && window.Eitaa.WebApp;
  const apiBase = (window.BISIM_API_BASE || "").replace(/\/$/, "");

  // Keep the bearer token in memory only. Never write it to localStorage,
  // sessionStorage, the page URL, or the console.
  let sessionToken = "";
  let groupCreated = false;

  function show(message, description) {
    status.textContent = message;
    details.textContent = description;
  }

  function enableGroupForm(enabled) {
    fields.disabled = !enabled;
    formMessage.textContent = enabled
      ? "ورود شما تأیید شد؛ اکنون می‌توانید گروه خود را ایجاد کنید."
      : "برای فعال شدن فرم، ورود ایتا و اتصال سرور لازم است.";
  }

  function errorMessage(code) {
    const messages = {
      group_creation_limit_reached: "این حساب قبلاً یک گروه ایجاد کرده است و امکان ساخت گروه دیگری ندارد.",
      invalid_group_name: "نام گروه معتبر نیست؛ نامی بین ۱ تا ۶۰ نویسه وارد کنید.",
      invalid_group_category: "دسته‌بندی انتخاب‌شده معتبر نیست.",
      invalid_group_visibility: "نحوه عضویت انتخاب‌شده معتبر نیست.",
      session_required: "نشست ورود پیدا نشد؛ برنامک را دوباره از داخل ایتا باز کنید.",
      session_invalid_or_expired: "نشست ورود معتبر نیست یا منقضی شده است؛ دوباره وارد شوید."
    };
    return messages[code] || "ایجاد گروه انجام نشد. اتصال سرور را بررسی کنید و دوباره تلاش کنید.";
  }

  async function readJson(response) {
    try {
      return await response.json();
    } catch {
      return {};
    }
  }

  function renderExistingGroup(group) {
    const categories = {
      factory: "کارخانه و تولید",
      workshop: "کارگاه و پروژه ساختمانی",
      warehouse: "انبار و لجستیک",
      security: "حراست و نگهبانی",
      services: "خدمات و پشتیبانی",
      other: "سایر"
    };
    const visibilities = {
      private: "خصوصی؛ فقط با دعوت",
      approval: "عضویت با درخواست و تأیید",
      public: "عمومی؛ قابل جست‌وجو با تأیید مدیر"
    };
    const states = {
      active: "فعال",
      suspended: "معلق",
      deleted: "حذف‌شده"
    };

    existingGroupName.textContent = group.name || "گروه شما";
    existingGroupDetails.textContent = [
      categories[group.category] || "دسته‌بندی ثبت‌شده",
      visibilities[group.visibility] || "نحوه عضویت ثبت‌شده",
      "ظرفیت: " + (Number.isSafeInteger(group.maxMembers) ? group.maxMembers : 20) + " عضو"
    ].join(" • ");
    existingGroupStatus.textContent = "وضعیت: " + (states[group.status] || "نامشخص");
    existingGroup.hidden = false;
    form.hidden = true;
    fields.disabled = true;
    formMessage.textContent = "این حساب قبلاً گروه خود را ایجاد کرده است.";
  }

  async function loadMyGroup() {
    try {
      const response = await fetch(apiBase + "/api/v1/groups/mine", {
        method: "GET",
        headers: { "Authorization": "Bearer " + sessionToken },
        cache: "no-store",
        credentials: "omit"
      });
      const result = await readJson(response);

      if (response.status === 401) {
        sessionToken = "";
        enableGroupForm(false);
        formMessage.textContent = "نشست معتبر نیست؛ برنامک را دوباره از داخل ایتا باز کنید.";
        show("نیاز به ورود مجدد", "نشست ورود معتبر نیست یا منقضی شده است.");
        return;
      }
      if (!response.ok || !result.ok) {
        enableGroupForm(false);
        formMessage.textContent = "اطلاعات گروه از سرور دریافت نشد.";
        show("دریافت اطلاعات گروه ناموفق بود", "اتصال سرور یا پایگاه داده را بررسی کنید و دوباره وارد شوید.");
        return;
      }

      if (result.group) {
        renderExistingGroup(result.group);
        const stateLabels = { active: "فعال", suspended: "معلق", deleted: "حذف‌شده" };
        if (result.group.status === "active") {
          show("گروه شما آماده است", "اطلاعات گروه از سرور دریافت شد.");
        } else {
          show("وضعیت گروه: " + (stateLabels[result.group.status] || "نامشخص"),
            "این حساب قبلاً گروه خود را ایجاد کرده است؛ وضعیت فعلی را از مدیر سامانه پیگیری کنید.");
        }
      } else {
        existingGroup.hidden = true;
        form.hidden = false;
        enableGroupForm(true);
        show("ورود با موفقیت تأیید شد", "هنوز گروهی با این حساب ایجاد نشده است؛ می‌توانید گروه خود را بسازید.");
      }
    } catch {
      enableGroupForm(false);
      formMessage.textContent = "ارتباط با سرور برقرار نشد.";
      show("دریافت اطلاعات گروه ناموفق بود", "پس از بررسی اتصال دوباره تلاش کنید.");
    }
  }

  async function createGroup(event) {
    event.preventDefault();
    if (!sessionToken || groupCreated) return;

    const name = nameInput.value.trim();
    if (!name) {
      nameInput.focus();
      formMessage.textContent = "لطفاً نام گروه را وارد کنید.";
      return;
    }

    const payload = {
      name,
      category: document.getElementById("group-category").value,
      visibility: document.getElementById("group-visibility").value
    };

    createButton.disabled = true;
    createButton.textContent = "در حال ایجاد گروه…";
    formMessage.textContent = "درخواست به سرور ارسال شد.";

    try {
      const response = await fetch(apiBase + "/api/v1/groups", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "Bearer " + sessionToken
        },
        cache: "no-store",
        credentials: "omit",
        body: JSON.stringify(payload)
      });
      const result = await readJson(response);

      if (!response.ok || !result.ok || !result.group) {
        formMessage.textContent = errorMessage(result.error);
        if (response.status === 401) {
          sessionToken = "";
          enableGroupForm(false);
          show("نیاز به ورود مجدد", "نشست معتبر نیست؛ برنامک را دوباره از داخل ایتا باز کنید.");
        }
        return;
      }

      groupCreated = true;
      renderExistingGroup(result.group);
      show("گروه با موفقیت ایجاد شد", "گروه شما ذخیره شد و از دفعات بعد نیز در همین بخش نمایش داده می‌شود.");
    } catch {
      formMessage.textContent = "ارتباط با سرور برقرار نشد. پس از بررسی اتصال دوباره تلاش کنید.";
    } finally {
      if (!groupCreated) {
        createButton.disabled = false;
        createButton.textContent = "ایجاد گروه";
      }
    }
  }

  async function authenticate() {
    enableGroupForm(false);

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
      show("اتصال سرور هنوز تنظیم نشده", "رابط ساخت گروه آماده است؛ پس از ثبت نشانی سرور و راه‌اندازی پایگاه داده، ورود و ایجاد گروه فعال می‌شود.");
      formMessage.textContent = "پیش‌نمایش فرم فعال است؛ برای ایجاد واقعی گروه هنوز اتصال سرور لازم است.";
      return;
    }

    show("در حال بررسی ورود…", "اطلاعات امضاشده برای اعتبارسنجی به سرور ارسال می‌شود.");
    try {
      const response = await fetch(apiBase + "/api/v1/auth/eitaa", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        credentials: "omit",
        body: JSON.stringify({ initData })
      });
      const result = await readJson(response);

      if (!response.ok || !result.authenticated ||
          !result.session || typeof result.session.token !== "string" ||
          !result.session.token) {
        if (response.status === 503) {
          show("سرور هنوز آماده نیست", "ورود ایتا دریافت شد، اما سرویس احراز هویت یا پایگاه داده در دسترس نیست.");
          formMessage.textContent = "ایجاد گروه پس از آماده شدن سرور و پایگاه داده فعال می‌شود.";
        } else {
          show("ورود تأیید نشد", "اطلاعات ورود معتبر نیست یا تنظیمات سرور کامل نشده است. برنامک را دوباره باز کنید.");
        }
        return;
      }

      sessionToken = result.session.token;
      const name = result.user && result.user.firstName ? result.user.firstName : "کاربر ایتا";
      show("ورود با موفقیت تأیید شد", "سلام " + name + "؛ در حال دریافت وضعیت گروه شما هستیم.");
      await loadMyGroup();
    } catch {
      show("سرور در دسترس نیست", "اتصال به سرور برقرار نشد. پس از راه‌اندازی میزبان دوباره تلاش کنید.");
      formMessage.textContent = "ایجاد گروه تا برقراری اتصال سرور غیرفعال است.";
    }
  }

  form.addEventListener("submit", createGroup);
  authenticate().catch(function () {
    show("خطا در راه‌اندازی برنامک", "لطفاً برنامک را دوباره از داخل ایتا باز کنید.");
  });
})();
