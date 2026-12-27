(function () {
  const status = document.getElementById("sdk-status");
  const welcomeMessage = document.getElementById("welcome-message");
  const details = document.getElementById("sdk-details");
  const form = document.getElementById("group-form");
  const fields = document.getElementById("group-fields");
  const formMessage = document.getElementById("form-message");
  const createButton = document.getElementById("create-group-button");
  const nameInput = document.getElementById("group-name");
  const existingGroup = document.getElementById("existing-group");
  const existingGroupName = document.getElementById("existing-group-name");
  const existingGroupDetails = document.getElementById("existing-group-details");
  const existingGroupId = document.getElementById("existing-group-id");
  const existingGroupStatus = document.getElementById("existing-group-status");

  const accountTools = document.getElementById("account-tools");
  const currentAccountId = document.getElementById("current-account-id");
  const notificationsMessage = document.getElementById("notifications-message");
  const notificationsList = document.getElementById("notifications-list");
  const logoutMessage = document.getElementById("logout-message");
  const confirmAccountDeletion = document.getElementById("confirm-account-deletion");
  const deleteAccountButton = document.getElementById("delete-account-button");
  const deleteAccountMessage = document.getElementById("delete-account-message");
  const inviteAcceptForm = document.getElementById("invite-accept-form");
  const inviteTokenInput = document.getElementById("invite-token");
  const inviteAcceptButton = document.getElementById("accept-invite-button");
  const inviteAcceptMessage = document.getElementById("invite-accept-message");
  const membershipRequestForm = document.getElementById("membership-request-form");
  const requestGroupIdInput = document.getElementById("request-group-id");
  const sendRequestButton = document.getElementById("send-request-button");
  const membershipRequestMessage = document.getElementById("membership-request-message");
  const loadMembersForm = document.getElementById("load-members-form");
  const memberGroupIdInput = document.getElementById("member-group-id");
  const loadMembersButton = document.getElementById("load-members-button");
  const groupMemberMessage = document.getElementById("group-member-message");
  const groupMemberList = document.getElementById("group-member-list");
  const publicGroupSearchForm = document.getElementById("public-group-search-form");
  const publicGroupSearchInput = document.getElementById("public-group-search");
  const publicGroupSearchButton = document.getElementById("public-group-search-button");
  const publicGroupSearchMessage = document.getElementById("public-group-search-message");
  const publicGroupResults = document.getElementById("public-group-results");
  const loadMorePublicGroupsButton = document.getElementById("load-more-public-groups-button");

  const managementTools = document.getElementById("group-management-tools");
  const managedGroupIdInput = document.getElementById("managed-group-id");
  const invitedUserIdInput = document.getElementById("invited-eitaa-user-id");
  const createInviteForm = document.getElementById("create-invite-form");
  const createInviteButton = document.getElementById("create-invite-button");
  const createInviteMessage = document.getElementById("create-invite-message");
  const inviteResult = document.getElementById("invite-result");
  const issuedInviteToken = document.getElementById("issued-invite-token");
  const loadRequestsButton = document.getElementById("load-requests-button");
  const requestListMessage = document.getElementById("request-list-message");
  const pendingRequestList = document.getElementById("pending-request-list");
  const loadMoreRequestsButton = document.getElementById("load-more-requests-button");
  const unbanMemberForm = document.getElementById("unban-member-form");
  const unbanMemberIdInput = document.getElementById("unban-member-id");
  const loadBannedMembersButton = document.getElementById("load-banned-members-button");
  const bannedMemberListMessage = document.getElementById("banned-member-list-message");
  const bannedMemberList = document.getElementById("banned-member-list");
  const loadRemovedMembersButton = document.getElementById("load-removed-members-button");
  const removedMemberListMessage = document.getElementById("removed-member-list-message");
  const removedMemberList = document.getElementById("removed-member-list");
  const loadMoreRemovedMembersButton = document.getElementById("load-more-removed-members-button");
  const loadMoreBannedMembersButton = document.getElementById("load-more-banned-members-button");

  const webApp = window.Eitaa && window.Eitaa.WebApp;
  const writeAccessButton = document.getElementById("request-write-access-button");
  const writeAccessMessage = document.getElementById("write-access-message");
  const apiBase = (window.BISIM_API_BASE || "").replace(/\/$/, "");

  // Session tokens remain in memory only. They are never placed in URLs,
  // browser storage, page markup, or console output.
  let sessionToken = "";
  let currentEitaaUserId = "";
  let currentGroup = null;
  let groupCreated = false;
  let removedMembersNextOffset = null;
  let bannedMembersNextOffset = null;
  let membershipRequestsNextOffset = null;
  let membershipRequestsGroupId = "";
  let publicGroupsNextOffset = null;
  let publicGroupsQuery = "";
  let removedMembersGroupId = "";
  let bannedMembersGroupId = "";

  function show(message, description) {
    status.textContent = message;
    details.textContent = description;
  }

  function setMessage(element, message) {
    element.textContent = message || "";
  }

  function isEitaaColor(value) {
    return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
  }

  function applyEitaaTheme() {
    if (!webApp) return;
    const root = document.documentElement;
    const scheme = webApp.colorScheme;
    if (scheme === "light" || scheme === "dark") {
      root.dataset.eitaaTheme = scheme;
      root.style.colorScheme = scheme;
    } else {
      delete root.dataset.eitaaTheme;
    }

    const params = webApp.themeParams || {};
    const colors = {
      "--eitaa-page-bg": params.bg_color,
      "--eitaa-text": params.text_color,
      "--eitaa-hint": params.hint_color,
      "--eitaa-surface": params.section_bg_color || params.secondary_bg_color,
      "--eitaa-border": params.section_separator_color,
      "--eitaa-button": params.button_color,
      "--eitaa-button-text": params.button_text_color,
      "--eitaa-secondary": params.secondary_bg_color,
      "--eitaa-danger": params.destructive_text_color
    };
    for (const [property, value] of Object.entries(colors)) {
      if (isEitaaColor(value)) root.style.setProperty(property, value);
    }
  }

  function applyEitaaInsets() {
    if (!webApp) return;
    const root = document.documentElement;
    const sides = ["top", "right", "bottom", "left"];
    const sources = [
      [webApp.safeAreaInset, "--tg-safe-area-inset-"],
      [webApp.contentSafeAreaInset, "--tg-content-safe-area-inset-"]
    ];
    for (const [insets, prefix] of sources) {
      if (!insets || typeof insets !== "object") continue;
      for (const side of sides) {
        const value = Number(insets[side]);
        if (Number.isFinite(value) && value >= 0) {
          root.style.setProperty(prefix + side, value + "px");
        }
      }
    }
  }

  function applyEitaaViewport() {
    if (!webApp) return;
    const height = Number(webApp.viewportHeight);
    if (Number.isFinite(height) && height > 0) {
      document.documentElement.style.setProperty("--eitaa-viewport-height", height + "px");
    }
  }

  let eitaaReadyNotified = false;

  function notifyEitaaReady() {
    if (eitaaReadyNotified || !webApp || typeof webApp.ready !== "function") return;
    eitaaReadyNotified = true;
    try { webApp.ready(); } catch { /* Older Eitaa clients may reject ready(). */ }
  }

  function setupEitaaEvents() {
    if (!webApp || typeof webApp.onEvent !== "function") return;
    webApp.onEvent("themeChanged", applyEitaaTheme);
    webApp.onEvent("safeAreaChanged", applyEitaaInsets);
    webApp.onEvent("contentSafeAreaChanged", applyEitaaInsets);
    webApp.onEvent("viewportChanged", applyEitaaViewport);
    webApp.onEvent("writeAccessRequested", event => {
      if (event && event.status === "allowed") {
        writeAccessButton.disabled = true;
        setMessage(writeAccessMessage, "اجازه ارسال پیام دریافت شد؛ در حال ارسال پیام خوشامدگویی…");
      } else if (event && event.status === "cancelled") {
        writeAccessButton.disabled = false;
        setMessage(writeAccessMessage, "درخواست اجازه ارسال پیام لغو شد؛ استفاده از برنامک همچنان ممکن است.");
      }
    });
  }

  async function sendEitaaWelcomeMessage() {
    setMessage(writeAccessMessage, "اجازه ارسال پیام دریافت شد؛ در حال ارسال پیام خوشامدگویی…");
    try {
      const { response, result } = await apiRequest("/api/v1/me/welcome-message", {
        method: "POST"
      });
      if (response.ok && result.sent === true) {
        writeAccessButton.hidden = true;
        setMessage(writeAccessMessage, "پیام خوشامدگویی با موفقیت در ایتا ارسال شد.");
        return;
      }
      if (response.ok && result.alreadySent === true) {
        writeAccessButton.hidden = true;
        setMessage(writeAccessMessage, "پیام خوشامدگویی قبلاً برای این حساب ارسال شده است.");
        return;
      }
      if (result.error === "welcome_message_rejected") {
        writeAccessButton.disabled = false;
        setMessage(writeAccessMessage, "ایتا ارسال پیام را نپذیرفت. پس از بررسی دسترسی، می‌توانید دوباره تلاش کنید.");
      } else if (result.error === "welcome_message_delivery_unknown") {
        writeAccessButton.disabled = true;
        writeAccessButton.hidden = true;
        setMessage(writeAccessMessage, "نتیجه ارسال از ایتا تأیید نشد؛ برای جلوگیری از ارسال تکراری، تلاش خودکار متوقف شد.");
      } else if (result.error === "welcome_message_in_progress") {
        writeAccessButton.disabled = true;
        setMessage(writeAccessMessage, "درخواست ارسال پیام در حال پردازش است.");
      } else if (result.error === "welcome_message_not_eligible") {
        writeAccessButton.hidden = true;
        setMessage(writeAccessMessage, "ارسال پیام خوشامدگویی فقط برای ثبت‌نام اولیه فعال است.");
      } else {
        writeAccessButton.disabled = false;
        setMessage(writeAccessMessage, "ارسال پیام انجام نشد؛ اتصال سرور را بررسی کنید و دوباره تلاش کنید.");
      }
    } catch {
      writeAccessButton.disabled = false;
      setMessage(writeAccessMessage, "ارتباط با سرور برقرار نشد؛ بعداً دوباره تلاش کنید.");
    }
  }

  function requestEitaaWriteAccess() {
    if (!webApp || typeof webApp.requestWriteAccess !== "function") {
      setMessage(writeAccessMessage, "درخواست این مجوز در نسخه فعلی ایتا در دسترس نیست.");
      return;
    }
    writeAccessButton.disabled = true;
    setMessage(writeAccessMessage, "در انتظار پاسخ ایتا…");
    try {
      webApp.requestWriteAccess(granted => {
        writeAccessButton.disabled = false;
        if (granted === true) {
          writeAccessButton.disabled = true;
          void sendEitaaWelcomeMessage();
        } else {
          setMessage(writeAccessMessage, "اجازه ارسال پیام داده نشد؛ می‌توانید بدون این مجوز از برنامک استفاده کنید.");
        }
      });
    } catch {
      writeAccessButton.disabled = false;
      setMessage(writeAccessMessage, "درخواست مجوز از ایتا انجام نشد؛ بعداً دوباره تلاش کنید.");
    }
  }

  function enableGroupForm(enabled) {
    fields.disabled = !enabled;
    if (enabled) {
      setMessage(formMessage, "ورود شما تأیید شد؛ اکنون می‌توانید گروه خود را ایجاد کنید.");
    } else {
      setMessage(formMessage, "برای فعال شدن فرم، ورود ایتا و اتصال سرور لازم است.");
    }
  }

  function setAuthenticatedToolsVisible(visible) {
    accountTools.hidden = !visible;
    managementTools.hidden = !visible;
  }

  function clearAuthenticatedData() {
    currentEitaaUserId = "";
    currentGroup = null;
    groupCreated = false;
    currentAccountId.textContent = "";
    notificationsList.replaceChildren();
    setMessage(notificationsMessage, "");
    confirmAccountDeletion.checked = false;
    deleteAccountButton.disabled = true;

    existingGroup.hidden = true;
    existingGroupName.textContent = "";
    existingGroupDetails.textContent = "";
    existingGroupId.textContent = "";
    existingGroupStatus.textContent = "";
    form.hidden = false;
    form.reset();
    fields.disabled = true;

    inviteAcceptForm.reset();
    membershipRequestForm.reset();
    loadMembersForm.reset();
    createInviteForm.reset();
    unbanMemberForm.reset();
    inviteResult.hidden = true;
    issuedInviteToken.value = "";

    groupMemberList.replaceChildren();
    publicGroupSearchForm.reset();
    publicGroupResults.replaceChildren();
    publicGroupsNextOffset = null;
    publicGroupsQuery = "";
    loadMorePublicGroupsButton.hidden = true;
    setMessage(publicGroupSearchMessage, "برای جست‌وجو، اتصال سرور لازم است.");
    pendingRequestList.replaceChildren();
    membershipRequestsNextOffset = null;
    membershipRequestsGroupId = "";
    loadMoreRequestsButton.hidden = true;
    bannedMemberList.replaceChildren();
    removedMemberList.replaceChildren();
    bannedMembersNextOffset = null;
    removedMembersNextOffset = null;
    bannedMembersGroupId = "";
    removedMembersGroupId = "";
    loadMoreBannedMembersButton.hidden = true;
    loadMoreRemovedMembersButton.hidden = true;

    [
      formMessage, logoutMessage, deleteAccountMessage, inviteAcceptMessage, membershipRequestMessage,
      groupMemberMessage, createInviteMessage, bannedMemberListMessage,
      removedMemberListMessage, requestListMessage
    ].forEach(element => setMessage(element, ""));

    setAuthenticatedToolsVisible(false);
  }

  function disableAuthenticatedSession() {
    sessionToken = "";
    clearAuthenticatedData();
    enableGroupForm(false);
    show("نیاز به ورود مجدد", "نشست معتبر نیست؛ برنامک را دوباره از داخل ایتا باز کنید.");
  }

  async function readJson(response) {
    try {
      return await response.json();
    } catch {
      return {};
    }
  }

  async function apiRequest(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (sessionToken) headers.Authorization = "Bearer " + sessionToken;
    const response = await fetch(apiBase + path, {
      ...options,
      headers,
      cache: "no-store",
      credentials: "omit"
    });
    const result = await readJson(response);
    if (response.status === 401) {
      disableAuthenticatedSession();
    }
    return { response, result };
  }

  function groupErrorMessage(code) {
    const messages = {
      group_creation_limit_reached: "این حساب قبلاً یک گروه ایجاد کرده است و امکان ساخت گروه دیگری ندارد.",
      invalid_group_name: "نام گروه معتبر نیست؛ نامی بین ۱ تا ۶۰ نویسه وارد کنید.",
      invalid_group_category: "دسته‌بندی انتخاب‌شده معتبر نیست.",
      invalid_group_visibility: "نحوه عضویت انتخاب‌شده معتبر نیست."
    };
    return messages[code] || "ایجاد گروه انجام نشد. اتصال سرور را بررسی کنید و دوباره تلاش کنید.";
  }

  async function copyText(value, messageElement) {
    if (!value) {
      setMessage(messageElement, "متنی برای کپی وجود ندارد.");
      return;
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(value);
        setMessage(messageElement, "کپی شد.");
        return;
      }
    } catch {
      // Continue with the selection fallback for embedded browsers.
    }

    try {
      const temporary = document.createElement("textarea");
      temporary.value = value;
      temporary.setAttribute("readonly", "");
      temporary.style.position = "fixed";
      temporary.style.opacity = "0";
      document.body.appendChild(temporary);
      temporary.select();
      const copied = document.execCommand("copy");
      temporary.remove();
      setMessage(messageElement, copied
        ? "کپی شد."
        : "کپی خودکار در این محیط در دسترس نیست؛ متن را انتخاب و کپی کنید.");
    } catch {
      setMessage(messageElement, "کپی خودکار در این محیط در دسترس نیست؛ متن را انتخاب و کپی کنید.");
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

    currentGroup = group;
    groupCreated = true;
    existingGroupName.textContent = group.name || "گروه شما";
    const expiryTimestamp = group.expiresAt ? Date.parse(group.expiresAt) : NaN;
    const expiryDetails = Number.isFinite(expiryTimestamp)
      ? ["اعتبار تا: " + new Date(expiryTimestamp).toLocaleDateString("fa-IR")]
      : [];
    existingGroupDetails.textContent = [
      categories[group.category] || "دسته‌بندی ثبت‌شده",
      visibilities[group.visibility] || "نحوه عضویت ثبت‌شده",
      "ظرفیت: " + (Number.isSafeInteger(group.maxMembers) ? group.maxMembers : 20) + " عضو",
      ...expiryDetails
    ].join(" • ");
    existingGroupId.textContent = group.id || "";
    existingGroupStatus.textContent = "وضعیت: " + (states[group.status] || "نامشخص");
    existingGroup.hidden = false;
    form.hidden = true;
    fields.disabled = true;
    managedGroupIdInput.value = group.id || "";
    memberGroupIdInput.value = group.id || "";
    setMessage(formMessage, "این حساب قبلاً گروه خود را ایجاد کرده است.");
  }

  async function loadUserNotifications() {
    try {
      const { response, result } = await apiRequest("/api/v1/me/notifications", { method: "GET" });
      if (!response.ok || !Array.isArray(result.notifications)) {
        setMessage(notificationsMessage, "بارگذاری اعلان‌ها انجام نشد؛ بعداً دوباره تلاش کنید.");
        return;
      }
      notificationsList.replaceChildren();
      if (result.notifications.length === 0) {
        setMessage(notificationsMessage, "اعلان خوانده‌نشده یا جدیدی وجود ندارد.");
        return;
      }
      setMessage(notificationsMessage, "");
      for (const notice of result.notifications) {
        const item = document.createElement("article");
        item.className = "request-item";
        const heading = document.createElement("h3");
        heading.textContent = notice.title || "اعلان";
        const body = document.createElement("p");
        body.textContent = notice.body || "";
        item.append(heading, body);
        if (!notice.readAt) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "secondary";
          button.textContent = "علامت‌گذاری به‌عنوان خوانده‌شده";
          button.addEventListener("click", async () => {
            button.disabled = true;
            try {
              const { response: readResponse } = await apiRequest(
                "/api/v1/me/notifications/" + encodeURIComponent(notice.id) + "/read",
                { method: "POST" }
              );
              if (readResponse.ok) await loadUserNotifications();
              else button.disabled = false;
            } catch {
              button.disabled = false;
            }
          });
          item.append(button);
        } else {
          const readLabel = document.createElement("p");
          readLabel.className = "hint";
          readLabel.textContent = "خوانده‌شده";
          item.append(readLabel);
        }
        notificationsList.append(item);
      }
    } catch {
      setMessage(notificationsMessage, "ارتباط با سرور برای دریافت اعلان‌ها برقرار نشد.");
    }
  }

  async function loadMyGroup() {
    try {
      const { response, result } = await apiRequest("/api/v1/groups/mine", {
        method: "GET"
      });

      if (!response.ok || !result.ok) {
        enableGroupForm(false);
        setMessage(formMessage, "اطلاعات گروه از سرور دریافت نشد.");
        show("دریافت اطلاعات گروه ناموفق بود", "اتصال سرور یا پایگاه داده را بررسی کنید و دوباره وارد شوید.");
        return;
      }

      if (result.group) {
        renderExistingGroup(result.group);
        const stateLabels = { active: "فعال", suspended: "معلق", deleted: "حذف‌شده" };
        if (result.group.status === "active") {
          show("گروه شما آماده است", "اطلاعات گروه از سرور دریافت شد.");
          await loadGroupMembers();
        } else {
          show("وضعیت گروه: " + (stateLabels[result.group.status] || "نامشخص"),
            "این حساب قبلاً گروه خود را ایجاد کرده است؛ وضعیت فعلی را از مدیر سامانه پیگیری کنید.");
        }
      } else {
        currentGroup = null;
        groupCreated = false;
        existingGroup.hidden = true;
        form.hidden = false;
        managedGroupIdInput.value = "";
        enableGroupForm(true);
        show("ورود با موفقیت تأیید شد", "هنوز گروهی با این حساب ایجاد نشده است؛ می‌توانید گروه خود را بسازید یا به گروه دیگری درخواست عضویت بدهید.");
      }
    } catch {
      enableGroupForm(false);
      setMessage(formMessage, "ارتباط با سرور برقرار نشد.");
      show("دریافت اطلاعات گروه ناموفق بود", "پس از بررسی اتصال دوباره تلاش کنید.");
    }
  }

  async function createGroup(event) {
    event.preventDefault();
    if (!sessionToken || groupCreated) return;

    const name = nameInput.value.trim();
    if (!name) {
      nameInput.focus();
      setMessage(formMessage, "لطفاً نام گروه را وارد کنید.");
      return;
    }

    const payload = {
      name,
      category: document.getElementById("group-category").value,
      visibility: document.getElementById("group-visibility").value
    };

    createButton.disabled = true;
    createButton.textContent = "در حال ایجاد گروه…";
    setMessage(formMessage, "درخواست به سرور ارسال شد.");

    try {
      const { response, result } = await apiRequest("/api/v1/groups", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });

      if (!response.ok || !result.ok || !result.group) {
        setMessage(formMessage, groupErrorMessage(result.error));
        return;
      }

      renderExistingGroup(result.group);
      show("گروه با موفقیت ایجاد شد", "گروه شما ذخیره شد و از دفعات بعد نیز در همین بخش نمایش داده می‌شود.");
      await loadGroupMembers();
    } catch {
      setMessage(formMessage, "ارتباط با سرور برقرار نشد. پس از بررسی اتصال دوباره تلاش کنید.");
    } finally {
      if (!groupCreated) {
        createButton.disabled = false;
        createButton.textContent = "ایجاد گروه";
      }
    }
  }

  async function acceptInvite(event) {
    event.preventDefault();
    if (!sessionToken) return;

    const token = inviteTokenInput.value.trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
      setMessage(inviteAcceptMessage, "کد دعوت باید دقیقاً ۴۳ نویسه معتبر داشته باشد.");
      inviteTokenInput.focus();
      return;
    }

    inviteAcceptButton.disabled = true;
    inviteAcceptButton.textContent = "در حال بررسی دعوت…";
    setMessage(inviteAcceptMessage, "کد دعوت در حال بررسی است.");

    try {
      const { response, result } = await apiRequest("/api/v1/invites/accept", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token })
      });
      if (!response.ok || !result.ok) {
        const messages = {
          invite_wrong_account: "این دعوت برای حساب ایتای دیگری صادر شده است.",
          invite_expired: "اعتبار این دعوت به پایان رسیده است.",
          invite_already_used: "این دعوت قبلاً استفاده شده است.",
          invite_not_found: "کد دعوت معتبر نیست یا باطل شده است.",
          member_banned: "این حساب از عضویت در گروه مسدود شده است.",
          group_full: "ظرفیت گروه تکمیل است.",
          already_member: "این حساب هم‌اکنون عضو گروه است."
        };
        setMessage(inviteAcceptMessage, messages[result.error] || "پذیرش دعوت انجام نشد؛ وضعیت اتصال و کد را بررسی کنید.");
        return;
      }

      inviteTokenInput.value = "";
      memberGroupIdInput.value = result.membership.groupId || "";
      setMessage(inviteAcceptMessage,
        "با موفقیت به گروه «" + (result.membership.groupName || "گروه") + "» پیوستید.");
      show("عضویت با دعوت انجام شد", "حساب ایتای شما به گروه دعوت‌کننده اضافه شد.");
      await loadGroupMembers();
    } catch {
      setMessage(inviteAcceptMessage, "ارتباط با سرور برقرار نشد.");
    } finally {
      inviteAcceptButton.disabled = false;
      inviteAcceptButton.textContent = "پذیرش دعوت و عضویت";
    }
  }

  async function performMemberAction(groupId, targetId, action, button) {
    const labels = {
      remove: "حذف عضو", ban: "مسدود کردن", unban: "رفع مسدودی",
      promote_deputy: "تبدیل به معاون", demote_deputy: "تنزل از معاونت",
      transfer_owner: "انتقال مدیریت اصلی"
    };
    const prompts = {
      remove: "عضو از گروه خارج شود؟",
      ban: "این حساب از عضویت در گروه مسدود شود؟",
      unban: "مسدودیت این حساب برداشته شود؟",
      promote_deputy: "این عضو به معاون گروه تبدیل شود؟",
      demote_deputy: "سمت معاون از این حساب گرفته شود؟",
      transfer_owner: "مدیریت اصلی گروه به این معاون منتقل شود؟ پس از انتقال، شما معاون خواهید بود."
    };
    if (!window.confirm(prompts[action] || "این تغییر انجام شود؟")) return false;
    if (!sessionToken) return false;
    if (button) button.disabled = true;
    setMessage(groupMemberMessage, "در حال ثبت عملیات «" + labels[action] + "»…");
    try {
      const { response, result } = await apiRequest(
        "/api/v1/groups/" + encodeURIComponent(groupId) + "/members/" +
          encodeURIComponent(targetId) + "/action",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action })
        }
      );
      if (!response.ok || !result.ok) {
        const messages = {
          member_management_permission_denied: "اجازه مدیریت اعضا را ندارید.",
          owner_only_action: "این عملیات فقط برای مدیر اصلی مجاز است.",
          deputy_cannot_manage_manager: "معاون فقط می‌تواند اعضای عادی را مدیریت کند.",
          cannot_manage_group_owner: "مدیر اصلی گروه قابل حذف یا مسدودسازی نیست.",
          deputy_limit_reached: "حداکثر چهار معاون می‌توانند در گروه فعال باشند.",
          owner_transfer_requires_active_deputy: "انتقال مدیریت فقط به معاون فعال امکان‌پذیر است.",
          target_not_active: "این حساب عضو فعال گروه نیست.",
          target_not_banned: "این حساب در وضعیت مسدودشده نیست.",
          target_not_ordinary_member: "فقط عضو عادی را می‌توان به معاون ارتقا داد.",
          target_not_deputy: "این حساب معاون گروه نیست."
        };
        setMessage(groupMemberMessage, messages[result.error] || "عملیات انجام نشد؛ وضعیت عضویت و مجوزها را بررسی کنید.");
        return false;
      }
      setMessage(groupMemberMessage, "عملیات «" + labels[action] + "» با موفقیت ثبت شد.");
      await loadGroupMembers();
      return true;
    } catch {
      setMessage(groupMemberMessage, "ارتباط با سرور برقرار نشد؛ نتیجه عملیات را با تازه‌سازی فهرست بررسی کنید.");
      return false;
    } finally {
      if (button) button.disabled = false;
    }
  }

  function addMemberAction(actions, groupId, member, action, label, secondary = false) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    if (secondary) button.className = "secondary";
    button.addEventListener("click", () =>
      performMemberAction(groupId, member.eitaaUserId, action, button));
    actions.append(button);
  }

  function renderGroupMembers(roster) {
    const roleLabels = { owner: "مدیر اصلی", deputy: "معاون", member: "عضو" };
    groupMemberList.replaceChildren();
    const heading = document.createElement("h3");
    heading.textContent = roster.groupName + " — اعضا";
    groupMemberList.append(heading);

    const summary = document.createElement("p");
    summary.textContent = roster.activeMembers + " عضو فعال از ظرفیت " + roster.maxMembers;
    groupMemberList.append(summary);

    const currentMember = roster.members.find(member => member.eitaaUserId === currentEitaaUserId);
    const actorRole = currentMember?.role || "member";

    if (currentMember && currentMember.role !== "owner") {
      const leaveButton = document.createElement("button");
      leaveButton.type = "button";
      leaveButton.className = "secondary";
      leaveButton.textContent = "ترک گروه";
      leaveButton.addEventListener("click", () => leaveCurrentGroup(roster.groupId, leaveButton));
      groupMemberList.append(leaveButton);
    }

    for (const member of roster.members) {
      const item = document.createElement("article");
      item.className = "request-item";
      const name = document.createElement("h3");
      name.textContent = member.firstName || member.username || "کاربر ایتا";
      const identity = document.createElement("p");
      identity.textContent = "شناسه ایتا: " + member.eitaaUserId;
      const role = document.createElement("p");
      role.textContent = "سمت: " + (roleLabels[member.role] || "عضو");
      item.append(name, identity, role);

      const canManage = member.eitaaUserId !== currentEitaaUserId &&
        (actorRole === "owner" ||
          (actorRole === "deputy" && member.role === "member"));
      if (canManage) {
        const actions = document.createElement("div");
        actions.className = "inline-actions";
        addMemberAction(actions, roster.groupId, member, "remove", "حذف عضو", true);
        addMemberAction(actions, roster.groupId, member, "ban", "مسدودسازی");
        if (actorRole === "owner" && member.role === "member") {
          addMemberAction(actions, roster.groupId, member, "promote_deputy", "ارتقا به معاون", true);
        }
        if (actorRole === "owner" && member.role === "deputy") {
          addMemberAction(actions, roster.groupId, member, "demote_deputy", "تنزل معاون", true);
          addMemberAction(actions, roster.groupId, member, "transfer_owner", "انتقال مدیریت اصلی");
        }
        item.append(actions);
      }
      groupMemberList.append(item);
    }
  }

  async function leaveCurrentGroup(groupId, button) {
    if (!window.confirm("از این گروه خارج می‌شوید؟ برای عضویت دوباره باید دعوت یا تأیید مدیر را دریافت کنید.")) return;
    button.disabled = true;
    setMessage(groupMemberMessage, "در حال خروج از گروه…");
    try {
      const { response, result } = await apiRequest(
        "/api/v1/groups/" + encodeURIComponent(groupId) + "/leave",
        { method: "POST" }
      );
      if (!response.ok || !result.ok) {
        setMessage(groupMemberMessage,
          result.error === "owner_must_transfer_first"
            ? "مدیر اصلی ابتدا باید مدیریت را به یک معاون فعال منتقل کند."
            : "خروج از گروه انجام نشد؛ وضعیت عضویت و اتصال سرور را بررسی کنید.");
        return;
      }
      groupMemberList.replaceChildren();
      setMessage(groupMemberMessage, "با موفقیت از گروه خارج شدید.");
    } catch {
      setMessage(groupMemberMessage, "ارتباط با سرور برقرار نشد.");
    } finally {
      button.disabled = false;
    }
  }

  function renderPublicGroups(groups, append = false) {
    if (!append) publicGroupResults.replaceChildren();
    if (!Array.isArray(groups) || groups.length === 0) {
      if (!append) setMessage(publicGroupSearchMessage, "گروه عمومی فعالی با این نام پیدا نشد.");
      else setMessage(publicGroupSearchMessage, "گروه دیگری برای نمایش باقی نمانده است.");
      return;
    }

    for (const group of groups) {
      if (!group || typeof group.id !== "string" || typeof group.name !== "string") continue;
      const item = document.createElement("article");
      item.className = "request-item";

      const title = document.createElement("h3");
      title.textContent = group.name;
      const details = document.createElement("p");
      const count = Number.isSafeInteger(group.activeMembers) && group.activeMembers >= 0
        ? group.activeMembers : 0;
      const capacity = Number.isSafeInteger(group.maxMembers) && group.maxMembers > 0
        ? group.maxMembers : 0;
      details.textContent = capacity
        ? "اعضای فعال: " + count + " از " + capacity
        : "اعضای فعال: " + count;

      const id = document.createElement("p");
      id.className = "code-text";
      id.textContent = "شناسه گروه: " + group.id;

      const requestButton = document.createElement("button");
      requestButton.type = "button";
      requestButton.textContent = "درخواست عضویت";
      requestButton.addEventListener("click", () => {
        requestGroupIdInput.value = group.id;
        setMessage(membershipRequestMessage, "شناسه گروه انتخاب شد؛ برای ارسال درخواست، دکمه ارسال درخواست عضویت را بزنید.");
        membershipRequestForm.scrollIntoView({ behavior: "smooth", block: "center" });
      });

      item.append(title, details, id, requestButton);
      publicGroupResults.append(item);
    }
    setMessage(publicGroupSearchMessage, "تعداد گروه‌های پیدا شده: " + publicGroupResults.childElementCount);
  }

  async function searchPublicGroups(event) {
    event.preventDefault();
    const query = publicGroupSearchInput.value.trim();
    if (query.length > 60) {
      setMessage(publicGroupSearchMessage, "عبارت جست‌وجو نباید بیشتر از ۶۰ نویسه باشد.");
      return;
    }
    if (!apiBase) {
      setMessage(publicGroupSearchMessage, "سرور هنوز تنظیم نشده است؛ پس از راه‌اندازی سرور جست‌وجو فعال می‌شود.");
      return;
    }

    publicGroupSearchButton.disabled = true;
    loadMorePublicGroupsButton.hidden = true;
    publicGroupsNextOffset = null;
    publicGroupsQuery = query;
    setMessage(publicGroupSearchMessage, "در حال جست‌وجوی گروه‌های عمومی…");
    publicGroupResults.replaceChildren();
    try {
      const { response, result } = await apiRequest(
        "/api/v1/groups/discover?q=" + encodeURIComponent(query) + "&offset=0",
        { method: "GET" }
      );
      if (!response.ok || !result.ok || !Array.isArray(result.groups) ||
          !(result.nextOffset === null || Number.isSafeInteger(result.nextOffset))) {
        setMessage(publicGroupSearchMessage,
          response.status === 503
            ? "سرویس جست‌وجوی گروه‌ها فعلاً در دسترس نیست."
            : "جست‌وجوی گروه‌ها انجام نشد؛ دوباره تلاش کنید.");
        return;
      }
      renderPublicGroups(result.groups);
      publicGroupsNextOffset = result.nextOffset;
      loadMorePublicGroupsButton.hidden = publicGroupsNextOffset === null;
    } catch {
      setMessage(publicGroupSearchMessage, "ارتباط با سرور برقرار نشد؛ اتصال اینترنت را بررسی کنید.");
    } finally {
      publicGroupSearchButton.disabled = false;
    }
  }

  async function loadMorePublicGroups() {
    if (publicGroupsNextOffset === null || loadMorePublicGroupsButton.disabled || !apiBase) return;
    const offset = publicGroupsNextOffset;
    loadMorePublicGroupsButton.disabled = true;
    setMessage(publicGroupSearchMessage, "در حال دریافت گروه‌های بیشتر…");
    try {
      const path = "/api/v1/groups/discover?q=" + encodeURIComponent(publicGroupsQuery) +
        "&offset=" + encodeURIComponent(String(offset));
      const { response, result } = await apiRequest(path, { method: "GET" });
      if (!response.ok || !result.ok || !Array.isArray(result.groups) ||
          !(result.nextOffset === null || Number.isSafeInteger(result.nextOffset))) {
        setMessage(publicGroupSearchMessage, "دریافت گروه‌های بیشتر انجام نشد؛ دوباره تلاش کنید.");
        return;
      }
      renderPublicGroups(result.groups, true);
      publicGroupsNextOffset = result.nextOffset;
      loadMorePublicGroupsButton.hidden = publicGroupsNextOffset === null;
    } catch {
      setMessage(publicGroupSearchMessage, "ارتباط با سرور برقرار نشد؛ دوباره تلاش کنید.");
    } finally {
      loadMorePublicGroupsButton.disabled = false;
    }
  }

  async function loadGroupMembers(event) {
    if (event) event.preventDefault();
    if (!sessionToken) return;

    const groupId = memberGroupIdInput.value.trim();
    if (!groupId) {
      setMessage(groupMemberMessage, "شناسه گروه را وارد کنید.");
      return;
    }

    loadMembersButton.disabled = true;
    setMessage(groupMemberMessage, "در حال دریافت فهرست اعضا…");
    groupMemberList.replaceChildren();

    try {
      const { response, result } = await apiRequest(
        "/api/v1/groups/" + encodeURIComponent(groupId) + "/members",
        { method: "GET" }
      );
      if (!response.ok || !result.ok || !result.roster) {
        setMessage(groupMemberMessage,
          response.status === 404
            ? "گروه پیدا نشد یا حساب شما عضو فعال آن نیست."
            : "دریافت فهرست اعضا انجام نشد؛ اتصال سرور را بررسی کنید.");
        return;
      }

      renderGroupMembers(result.roster);
      setMessage(groupMemberMessage, "فهرست اعضا به‌روزرسانی شد.");
    } catch {
      setMessage(groupMemberMessage, "ارتباط با سرور برقرار نشد.");
    } finally {
      loadMembersButton.disabled = false;
    }
  }

  async function issueRejoinInvite(groupId, member, button) {
    if (!window.confirm("برای این حساب کد دعوت یک‌بارمصرف جدید صادر شود؟")) return;
    button.disabled = true;
    setMessage(removedMemberListMessage, "در حال صدور دعوت مجدد…");
    try {
      const { response, result } = await apiRequest(
        "/api/v1/groups/" + encodeURIComponent(groupId) + "/invites",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ invitedEitaaUserId: member.eitaaUserId })
        }
      );
      if (!response.ok || !result.ok || !result.invitation) {
        setMessage(removedMemberListMessage,
          result.error === "member_banned"
            ? "این حساب مسدود است و امکان دعوت مجدد ندارد."
            : "صدور دعوت مجدد انجام نشد؛ مجوز و وضعیت گروه را بررسی کنید.");
        return;
      }
      const token = result.invitation.token;
      setMessage(removedMemberListMessage,
        "کد دعوت اختصاصی برای " + member.eitaaUserId + " صادر شد. این کد فقط برای همان حساب و تا ۷ روز معتبر است: " + token);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        try { await navigator.clipboard.writeText(token); } catch {}
      }
    } catch {
      setMessage(removedMemberListMessage, "ارتباط با سرور برقرار نشد.");
    } finally {
      button.disabled = false;
    }
  }

  async function loadRemovedMembers(loadMore = false) {
    const groupId = managedGroupIdInput.value.trim();
    if (!groupId || !sessionToken) return;
    if (loadMore && (groupId !== removedMembersGroupId || removedMembersNextOffset === null)) return;
    const offset = loadMore ? removedMembersNextOffset : 0;
    if (!loadMore) {
      removedMembersGroupId = groupId;
      removedMembersNextOffset = null;
      removedMemberList.replaceChildren();
      loadMoreRemovedMembersButton.hidden = true;
    }
    loadRemovedMembersButton.disabled = true;
    loadMoreRemovedMembersButton.disabled = true;
    setMessage(removedMemberListMessage, loadMore ? "در حال دریافت صفحه بعدی اعضای حذف‌شده…" : "در حال دریافت فهرست اعضای حذف‌شده…");
    try {
      const { response, result } = await apiRequest(
        "/api/v1/groups/" + encodeURIComponent(groupId) + "/removed-members?offset=" + offset,
        { method: "GET" }
      );
      if (!response.ok || !result.ok || !Array.isArray(result.members)) {
        setMessage(removedMemberListMessage, "دریافت فهرست انجام نشد؛ فقط مدیر اصلی یا معاون فعال مجاز است.");
        return;
      }
      if (!loadMore && result.members.length === 0) {
        setMessage(removedMemberListMessage, "هیچ عضو حذف‌شده‌ای در این گروه وجود ندارد.");
        return;
      }
      for (const member of result.members) {
        const item = document.createElement("article");
        item.className = "request-item";
        const name = document.createElement("h3");
        name.textContent = member.firstName || member.username || "کاربر ایتا";
        const identity = document.createElement("p");
        identity.textContent = "شناسه ایتا: " + member.eitaaUserId;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "secondary";
        button.textContent = "صدور دعوت مجدد";
        button.addEventListener("click", () => issueRejoinInvite(groupId, member, button));
        item.append(name, identity, button);
        removedMemberList.append(item);
      }
      removedMembersNextOffset = Number.isSafeInteger(result.nextOffset) && result.nextOffset > offset ? result.nextOffset : null;
      loadMoreRemovedMembersButton.hidden = removedMembersNextOffset === null;
      setMessage(removedMemberListMessage, removedMemberList.childElementCount + " عضو حذف‌شده نمایش داده شده است." +
        (removedMembersNextOffset === null ? "" : " برای مشاهده موارد بعدی، دکمه بارگذاری بیشتر را بزنید."));
    } catch {
      setMessage(removedMemberListMessage, "ارتباط با سرور برقرار نشد.");
    } finally {
      loadRemovedMembersButton.disabled = false;
      loadMoreRemovedMembersButton.disabled = false;
    }
  }

  async function loadBannedMembers(loadMore = false) {
    const groupId = managedGroupIdInput.value.trim();
    if (!groupId || !sessionToken) return;
    if (loadMore && (groupId !== bannedMembersGroupId || bannedMembersNextOffset === null)) return;
    const offset = loadMore ? bannedMembersNextOffset : 0;
    if (!loadMore) {
      bannedMembersGroupId = groupId;
      bannedMembersNextOffset = null;
      bannedMemberList.replaceChildren();
      loadMoreBannedMembersButton.hidden = true;
    }
    loadBannedMembersButton.disabled = true;
    loadMoreBannedMembersButton.disabled = true;
    setMessage(bannedMemberListMessage, loadMore ? "در حال دریافت صفحه بعدی حساب‌های مسدودشده…" : "در حال دریافت فهرست حساب‌های مسدودشده…");
    try {
      const { response, result } = await apiRequest(
        "/api/v1/groups/" + encodeURIComponent(groupId) + "/banned-members?offset=" + offset,
        { method: "GET" }
      );
      if (!response.ok || !result.ok || !Array.isArray(result.members)) {
        setMessage(bannedMemberListMessage, response.status === 403
          ? "فقط مدیر اصلی می‌تواند فهرست مسدودشده‌ها را ببیند."
          : "دریافت فهرست انجام نشد؛ اتصال سرور را بررسی کنید.");
        return;
      }
      if (!loadMore && result.members.length === 0) {
        setMessage(bannedMemberListMessage, "در حال حاضر هیچ حساب مسدودشده‌ای در این گروه وجود ندارد.");
        return;
      }
      for (const member of result.members) {
        const item = document.createElement("article");
        item.className = "request-item";
        const name = document.createElement("h3");
        name.textContent = member.firstName || member.username || "کاربر ایتا";
        const identity = document.createElement("p");
        identity.textContent = "شناسه ایتا: " + member.eitaaUserId;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "secondary";
        button.textContent = "رفع مسدودی";
        button.addEventListener("click", async () => {
          const succeeded = await performMemberAction(groupId, member.eitaaUserId, "unban", button);
          if (succeeded) await loadBannedMembers(false);
        });
        item.append(name, identity, button);
        bannedMemberList.append(item);
      }
      bannedMembersNextOffset = Number.isSafeInteger(result.nextOffset) && result.nextOffset > offset ? result.nextOffset : null;
      loadMoreBannedMembersButton.hidden = bannedMembersNextOffset === null;
      setMessage(bannedMemberListMessage, bannedMemberList.childElementCount + " حساب مسدودشده نمایش داده شده است." +
        (bannedMembersNextOffset === null ? "" : " برای مشاهده موارد بعدی، دکمه بارگذاری بیشتر را بزنید."));
    } catch {
      setMessage(bannedMemberListMessage, "ارتباط با سرور برقرار نشد.");
    } finally {
      loadBannedMembersButton.disabled = false;
      loadMoreBannedMembersButton.disabled = false;
    }
  }

  async function sendMembershipRequest(event) {
    event.preventDefault();
    if (!sessionToken) return;

    const groupId = requestGroupIdInput.value.trim();
    memberGroupIdInput.value = groupId;
    sendRequestButton.disabled = true;
    sendRequestButton.textContent = "در حال ارسال درخواست…";
    setMessage(membershipRequestMessage, "درخواست به سرور ارسال شد.");

    try {
      const { response, result } = await apiRequest(
        "/api/v1/groups/" + encodeURIComponent(groupId) + "/requests",
        { method: "POST" }
      );
      if (!response.ok || !result.ok) {
        const messages = {
          group_not_open_for_requests: "این گروه خصوصی است و فقط با دعوت می‌توان به آن پیوست.",
          group_not_found: "گروهی با این شناسه پیدا نشد.",
          member_banned: "این حساب از عضویت در گروه مسدود شده است.",
          already_member: "این حساب هم‌اکنون عضو گروه است.",
          group_not_active: "این گروه در حال حاضر فعال نیست."
        };
        setMessage(membershipRequestMessage, messages[result.error] || "ارسال درخواست انجام نشد؛ شناسه گروه را بررسی کنید.");
        return;
      }

      setMessage(membershipRequestMessage, result.request.alreadyPending
        ? "درخواست قبلی شما هنوز در انتظار بررسی مدیر گروه است."
        : "درخواست عضویت ارسال شد و پس از تأیید مدیر فعال می‌شود.");
    } catch {
      setMessage(membershipRequestMessage, "ارتباط با سرور برقرار نشد.");
    } finally {
      sendRequestButton.disabled = false;
      sendRequestButton.textContent = "ارسال درخواست عضویت";
    }
  }

  async function createInvite(event) {
    event.preventDefault();
    if (!sessionToken) return;

    const groupId = managedGroupIdInput.value.trim();
    const invitedEitaaUserId = invitedUserIdInput.value.trim();
    createInviteButton.disabled = true;
    createInviteButton.textContent = "در حال صدور دعوت…";
    inviteResult.hidden = true;
    setMessage(createInviteMessage, "درخواست صدور دعوت به سرور ارسال شد.");

    try {
      const { response, result } = await apiRequest(
        "/api/v1/groups/" + encodeURIComponent(groupId) + "/invites",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ invitedEitaaUserId })
        }
      );
      if (!response.ok || !result.ok || !result.invitation) {
        const messages = {
          invite_permission_denied: "صدور دعوت فقط برای مدیر اصلی یا معاون فعال مجاز است.",
          member_banned: "این حساب از عضویت در گروه مسدود شده است.",
          already_member: "این حساب هم‌اکنون عضو گروه است.",
          group_not_found: "گروهی با این شناسه پیدا نشد.",
          group_not_active: "گروه در حال حاضر فعال نیست.",
          cannot_invite_self: "نمی‌توانید برای حساب خودتان دعوت صادر کنید."
        };
        setMessage(createInviteMessage, messages[result.error] || "صدور دعوت انجام نشد؛ شناسه‌ها و سطح دسترسی را بررسی کنید.");
        return;
      }

      issuedInviteToken.value = result.invitation.token;
      inviteResult.hidden = false;
      invitedUserIdInput.value = "";
      setMessage(createInviteMessage,
        "کد دعوت برای حساب " + result.invitation.invitedEitaaUserId + " صادر شد؛ اعتبار آن ۷ روز است.");
    } catch {
      setMessage(createInviteMessage, "ارتباط با سرور برقرار نشد.");
    } finally {
      createInviteButton.disabled = false;
      createInviteButton.textContent = "صدور کد دعوت اختصاصی";
    }
  }

  function addRequestItem(request) {
    const item = document.createElement("article");
    item.className = "request-item";

    const name = document.createElement("h3");
    name.textContent = request.firstName || request.username || "عضو درخواست‌دهنده";
    const identity = document.createElement("p");
    identity.textContent = "شناسه ایتا: " + request.eitaaUserId;
    const requestId = document.createElement("p");
    requestId.textContent = "شناسه درخواست: " + request.id;
    item.append(name, identity, requestId);

    const actions = document.createElement("div");
    actions.className = "inline-actions";

    const approveButton = document.createElement("button");
    approveButton.type = "button";
    approveButton.textContent = "تأیید عضویت";
    approveButton.addEventListener("click", () => decideRequest(request.id, "approve", approveButton));

    const rejectButton = document.createElement("button");
    rejectButton.type = "button";
    rejectButton.className = "secondary";
    rejectButton.textContent = "رد درخواست";
    rejectButton.addEventListener("click", () => decideRequest(request.id, "reject", rejectButton));

    actions.append(approveButton, rejectButton);
    item.append(actions);
    pendingRequestList.append(item);
  }

  async function loadPendingRequests(loadMore = false) {
    if (!sessionToken) return;

    const groupId = managedGroupIdInput.value.trim();
    if (!groupId) {
      setMessage(requestListMessage, "ابتدا شناسه گروه را وارد کنید.");
      return;
    }
    if (loadMore && (membershipRequestsGroupId !== groupId ||
        membershipRequestsNextOffset === null)) return;

    const offset = loadMore ? membershipRequestsNextOffset : 0;
    const button = loadMore ? loadMoreRequestsButton : loadRequestsButton;
    button.disabled = true;
    setMessage(requestListMessage, loadMore ? "در حال دریافت درخواست‌های بیشتر…" : "در حال دریافت درخواست‌ها…");
    if (!loadMore) {
      pendingRequestList.replaceChildren();
      membershipRequestsNextOffset = null;
      membershipRequestsGroupId = groupId;
      loadMoreRequestsButton.hidden = true;
    }

    try {
      const { response, result } = await apiRequest(
        "/api/v1/groups/" + encodeURIComponent(groupId) + "/requests?offset=" + offset,
        { method: "GET" }
      );
      if (!response.ok || !result.ok) {
        const messages = {
          request_permission_denied: "فقط مدیر اصلی یا معاون فعال می‌تواند درخواست‌ها را مشاهده کند.",
          group_not_found: "گروهی با این شناسه پیدا نشد.",
          group_not_active: "گروه در حال حاضر فعال نیست.",
          invalid_membership_request_pagination: "صفحه درخواست‌ها معتبر نیست؛ دوباره فهرست را بارگذاری کنید."
        };
        setMessage(requestListMessage, messages[result.error] || "دریافت درخواست‌ها انجام نشد.");
        if (!loadMore) membershipRequestsGroupId = "";
        return;
      }

      if (!Array.isArray(result.requests)) {
        setMessage(requestListMessage, "پاسخ سرور برای فهرست درخواست‌ها معتبر نیست.");
        return;
      }

      result.requests.forEach(addRequestItem);
      membershipRequestsNextOffset = result.nextOffset;
      membershipRequestsGroupId = groupId;
      loadMoreRequestsButton.hidden = result.nextOffset === null;
      const loadedCount = pendingRequestList.childElementCount;
      setMessage(requestListMessage, loadedCount === 0
        ? "درخواست در انتظار بررسی وجود ندارد."
        : loadedCount + " درخواست بارگذاری شده است.");
    } catch {
      setMessage(requestListMessage, "ارتباط با سرور برقرار نشد.");
    } finally {
      button.disabled = false;
    }
  }

  async function decideRequest(requestId, decision, button) {
    if (!sessionToken) return;
    button.disabled = true;
    setMessage(requestListMessage, decision === "approve" ? "در حال تأیید عضویت…" : "در حال رد درخواست…");

    try {
      const groupId = managedGroupIdInput.value.trim();
      const { response, result } = await apiRequest(
        "/api/v1/groups/" + encodeURIComponent(groupId) + "/requests/" +
          encodeURIComponent(requestId) + "/decision",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ decision })
        }
      );
      if (!response.ok || !result.ok) {
        const messages = {
          request_permission_denied: "شما مجوز بررسی درخواست را ندارید.",
          request_already_decided: "این درخواست قبلاً بررسی شده است.",
          member_banned: "عضویت این حساب مسدود است.",
          group_full: "ظرفیت گروه تکمیل است."
        };
        setMessage(requestListMessage, messages[result.error] || "ثبت تصمیم انجام نشد.");
        return;
      }

      setMessage(requestListMessage, decision === "approve"
        ? (result.request.memberAdded ? "عضویت تأیید و عضو اضافه شد." : "درخواست تأیید شد؛ این حساب از قبل عضو گروه بود.")
        : "درخواست عضویت رد شد.");
      await loadPendingRequests();
    } catch {
      setMessage(requestListMessage, "ارتباط با سرور برقرار نشد.");
    } finally {
      button.disabled = false;
    }
  }

  async function logout() {
    if (!sessionToken) return;
    const button = document.getElementById("logout-button");
    const message = document.getElementById("logout-message");
    button.disabled = true;
    setMessage(message, "");
    try {
      const { response, result } = await apiRequest("/api/v1/auth/logout", { method: "POST" });
      if (!response.ok || !result.loggedOut) {
        setMessage(message, "خروج از حساب انجام نشد؛ اتصال سرور را بررسی کنید.");
        return;
      }
      sessionToken = "";
      clearAuthenticatedData();
      enableGroupForm(false);
      show("از حساب خارج شدید", "برای ورود دوباره، برنامک را از داخل ایتا باز کنید.");
    } catch {
      setMessage(message, "ارتباط با سرور برقرار نشد؛ نشست شما همچنان فعال است.");
    } finally {
      button.disabled = false;
    }
  }

  async function deleteAccount() {
    if (!sessionToken || !confirmAccountDeletion.checked) return;
    deleteAccountButton.disabled = true;
    setMessage(deleteAccountMessage, "در حال حذف حساب و گروه‌های متعلق به آن…");
    try {
      const { response, result } = await apiRequest("/api/v1/me/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: true })
      });
      if (!response.ok || result.accountDeleted !== true) {
        const message = response.status === 404
          ? "حساب در سرور پیدا نشد؛ ممکن است قبلاً حذف شده باشد."
          : response.status === 503
            ? "حذف حساب فعلاً انجام نشد؛ سرور یا پایگاه داده در دسترس نیست."
            : "حذف حساب انجام نشد. دوباره وضعیت اتصال را بررسی کنید.";
        setMessage(deleteAccountMessage, message);
        return;
      }

      sessionToken = "";
      clearAuthenticatedData();
      enableGroupForm(false);
      show("حساب شما حذف شد", "حساب و گروه‌های تحت مالکیت آن حذف شدند. برای استفاده دوباره باید از داخل ایتا وارد شوید.");
    } catch {
      setMessage(deleteAccountMessage, "ارتباط با سرور برقرار نشد؛ حذف حساب تأیید نشده است و نشست شما حفظ شده است.");
    } finally {
      deleteAccountButton.disabled = !sessionToken || !confirmAccountDeletion.checked;
    }
  }

  async function authenticate() {
    enableGroupForm(false);
    setAuthenticatedToolsVisible(false);

    if (!webApp) {
      show("در انتظار اجرای ایتا", "برای دریافت اطلاعات ورود، برنامک را از داخل پیام‌رسان ایتا باز کنید.");
      return;
    }

    setupEitaaEvents();
    applyEitaaTheme();
    applyEitaaInsets();
    applyEitaaViewport();

    if (typeof webApp.expand === "function") {
      try { webApp.expand(); } catch { /* Older clients may not support expand. */ }
    }

    // This is the root screen; keep the native BackButton hidden here.
    try {
      const backButton = webApp.BackButton;
      if (backButton && typeof backButton.hide === "function") backButton.hide();
    } catch {
      // Older Eitaa clients may not expose BackButton.
    }

    // The essential DOM is already present; do not keep Eitaa's loader visible
    // while waiting for the network or backend authentication.
    notifyEitaaReady();

    try {
      const initData = typeof webApp.initData === "string" ? webApp.initData : "";
      if (!initData) {
        show("اطلاعات ورود دریافت نشد", "برنامک را از مسیر رسمی داخل ایتا باز کنید و دوباره امتحان کنید.");
        return;
      }

      if (!apiBase) {
        show("اتصال سرور هنوز تنظیم نشده", "رابط برنامک آماده است؛ پس از ثبت نشانی سرور و راه‌اندازی پایگاه داده، ورود و عضویت فعال می‌شود.");
        setMessage(formMessage, "برای ایجاد گروه، پذیرش دعوت یا درخواست عضویت هنوز اتصال سرور لازم است.");
        return;
      }

      show("در حال بررسی ورود…", "اطلاعات امضاشده برای اعتبارسنجی به سرور ارسال می‌شود.");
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
          !result.session.token || !result.user || !result.user.id) {
        if (response.status === 503) {
          show("سرور هنوز آماده نیست", "ورود ایتا دریافت شد، اما سرویس احراز هویت یا پایگاه داده در دسترس نیست.");
          setMessage(formMessage, "امکانات گروه پس از آماده شدن سرور و پایگاه داده فعال می‌شوند.");
        } else {
          show("ورود تأیید نشد", "اطلاعات ورود معتبر نیست یا تنظیمات سرور کامل نشده است. برنامک را دوباره باز کنید.");
        }
        return;
      }

      sessionToken = result.session.token;
      welcomeMessage.hidden = result.isNewUser !== true &&
        result.welcomeMessageStatus !== "pending" &&
        result.welcomeMessageStatus !== "unknown" &&
        result.welcomeMessageStatus !== "sending";
      writeAccessButton.hidden = result.welcomeMessageStatus !== "pending";
      writeAccessButton.disabled = false;
      setMessage(writeAccessMessage,
        result.welcomeMessageStatus === "unknown"
          ? "نتیجه تلاش قبلی برای ارسال پیام مشخص نیست؛ برای جلوگیری از پیام تکراری امکان تلاش مجدد خودکار وجود ندارد."
          : result.welcomeMessageStatus === "sending"
            ? "درخواست ارسال قبلی هنوز تعیین تکلیف نشده است؛ ارسال دوباره خودکار انجام نمی‌شود."
            : "");
      currentEitaaUserId = String(result.user.id);
      currentAccountId.textContent = currentEitaaUserId;
      setAuthenticatedToolsVisible(true);
      if (typeof result.startParam === "string" &&
          /^[A-Za-z0-9_-]{43}$/.test(result.startParam)) {
        inviteTokenInput.value = result.startParam;
        setMessage(inviteAcceptMessage,
          "کد دعوت از پیوند برنامک دریافت شد؛ برای عضویت، دکمه پذیرش را بزنید.");
      }
      show("ورود با موفقیت تأیید شد", "سلام " + (result.user.firstName || "کاربر ایتا") + "؛ در حال دریافت وضعیت گروه شما هستیم.");
      await loadMyGroup();
      await loadUserNotifications();
    } catch {
      show("سرور در دسترس نیست", "اتصال به سرور برقرار نشد. پس از راه‌اندازی میزبان دوباره تلاش کنید.");
      setMessage(formMessage, "امکانات گروه تا برقراری اتصال سرور غیرفعال هستند.");
    }
  }

  writeAccessButton.addEventListener("click", requestEitaaWriteAccess);
  document.getElementById("logout-button").addEventListener("click", logout);
  confirmAccountDeletion.addEventListener("change", () => {
    deleteAccountButton.disabled = !sessionToken || !confirmAccountDeletion.checked;
  });
  deleteAccountButton.addEventListener("click", deleteAccount);
  form.addEventListener("submit", createGroup);
  publicGroupSearchForm.addEventListener("submit", searchPublicGroups);
  loadMorePublicGroupsButton.addEventListener("click", loadMorePublicGroups);
  inviteAcceptForm.addEventListener("submit", acceptInvite);
  membershipRequestForm.addEventListener("submit", sendMembershipRequest);
  loadMembersForm.addEventListener("submit", loadGroupMembers);
  createInviteForm.addEventListener("submit", createInvite);
  document.getElementById("copy-account-id").addEventListener("click", () =>
    copyText(currentEitaaUserId, inviteAcceptMessage));
  document.getElementById("copy-group-id").addEventListener("click", () =>
    copyText(existingGroupId.textContent, createInviteMessage));
  document.getElementById("copy-invite-token").addEventListener("click", () =>
    copyText(issuedInviteToken.value, createInviteMessage));
  loadRequestsButton.addEventListener("click", () => loadPendingRequests(false));
  loadMoreRequestsButton.addEventListener("click", () => loadPendingRequests(true));
  loadBannedMembersButton.addEventListener("click", () => loadBannedMembers(false));
  loadRemovedMembersButton.addEventListener("click", () => loadRemovedMembers(false));
  loadMoreBannedMembersButton.addEventListener("click", () => loadBannedMembers(true));
  loadMoreRemovedMembersButton.addEventListener("click", () => loadRemovedMembers(true));
  unbanMemberForm.addEventListener("submit", async event => {
    event.preventDefault();
    const groupId = managedGroupIdInput.value.trim();
    const targetId = unbanMemberIdInput.value.trim();
    if (!groupId || !targetId) return;
    const succeeded = await performMemberAction(groupId, targetId, "unban");
    if (succeeded) unbanMemberIdInput.value = "";
  });

  authenticate().catch(function () {
    show("خطا در راه‌اندازی برنامک", "لطفاً برنامک را دوباره از داخل ایتا باز کنید.");
  });
})();
