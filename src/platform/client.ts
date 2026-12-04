import {
  Copy,
  createElement,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide";

type PlatformUser = {
  sub: string;
  name: string;
  email?: string;
  picture?: string;
};

type PlatformApp = {
  id: string;
  name: string;
  siteKey: string;
  origins: string[];
  actions: string[];
  createdAt: string;
  ipBypasses: Array<{
    ip: string;
    createdAt: string;
    expiresAt: string;
  }>;
  secret?: string;
};

type RolloutStatus = {
  apiVersion: string;
  siteKey: string;
  mode: "off" | "shadow" | "challenge" | "enforce";
  source: "environment" | "override";
  environmentMode: "off" | "shadow" | "challenge" | "enforce";
  override: {
    mode: string;
    updatedBy: string;
    reason: string;
    expiresAt: number;
  } | null;
  latestChange: {
    mode: string;
    actor: string;
    reason: string;
    createdAt: number;
  } | null;
};

type SessionResponse =
  | { authenticated: false }
  | {
      authenticated: true;
      user: PlatformUser;
      csrf: string;
    };

const root = document.querySelector<HTMLElement>("#platform-root");
const accountName = document.querySelector<HTMLElement>("#account-name");
const logoutLink = document.querySelector<HTMLElement>("#logout-link");
const enabled = document.body.dataset.platformEnabled === "1";
const savedLanguage = localStorage.getItem("oxygenchallenge-language");
const detectedLanguage = (navigator.language || "zh").toLowerCase().startsWith("zh")
  ? "zh"
  : "en";
const language =
  savedLanguage === "zh" || savedLanguage === "en" ? savedLanguage : detectedLanguage;
document.documentElement.dataset.lang = language;
document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
const languageBanner = document.querySelector<HTMLElement>("#platform-language-banner");
languageBanner?.classList.remove("hidden");
document.body.classList.add("has-language-banner");
document.querySelectorAll<HTMLButtonElement>("[data-platform-language]").forEach((button) => {
  button.setAttribute(
    "aria-pressed",
    String(button.dataset.platformLanguage === language),
  );
  button.addEventListener("click", () => {
    const next = button.dataset.platformLanguage;
    if (next !== "zh" && next !== "en") {
      return;
    }
    localStorage.setItem("oxygenchallenge-language", next);
    location.reload();
  });
});
let csrf = "";
let currentIp = "";

function t(zh: string, en: string): string {
  return language === "en" ? en : zh;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en-US", {
        dateStyle: "short",
        timeStyle: "short",
      }).format(date);
}

function renderLogin(): void {
  if (!root) {
    return;
  }
  root.innerHTML = `
    <div class="login-view">
      <div class="login-copy">
        <h2>${t("使用 OxygenAccount 连接你的应用", "Connect an application with OxygenAccount")}</h2>
        <p>${t(
          "登录后可创建 OxygenChallenge 应用，管理允许的 origin、action、site key 与服务端 secret。",
          "Create OxygenChallenge applications and manage allowed origins, actions, site keys, and server secrets.",
        )}</p>
      </div>
      <div class="login-box">
        <div class="notice">${t(
          "OxygenAccount 会确认你的账户身份，OxygenChallenge 不会保存访问令牌。",
          "OxygenAccount confirms your identity. OxygenChallenge does not retain access tokens.",
        )}</div>
        ${
          enabled
            ? `<a class="button" href="/auth/login" style="margin-top:16px">${t("使用 OxygenAccount 登录", "Sign in with OxygenAccount")}</a>`
            : `<div class="notice error">${t("开放平台 OAuth 尚未配置。", "Open Platform OAuth is not configured.")}</div>`
        }
      </div>
    </div>`;
}

function appMarkup(app: PlatformApp): string {
  const bypasses = app.ipBypasses
    .map(
      (rule) => `
        <div class="bypass-rule">
          <span><code>${escapeHtml(rule.ip)}</code> · ${t("到期", "Expires")} ${escapeHtml(formatDate(rule.expiresAt))}</span>
          <button type="button" data-bypass-delete="${escapeHtml(rule.ip)}" data-id="${escapeHtml(app.id)}">${t("删除", "Remove")}</button>
        </div>`,
    )
    .join("");
  return `
    <article class="app-row" data-app-id="${escapeHtml(app.id)}">
      <div>
        <h3>${escapeHtml(app.name)}</h3>
        <code>${escapeHtml(app.siteKey)}</code>
        <div class="app-meta">${app.origins.map(escapeHtml).join(" · ")}</div>
        <div class="app-meta">actions: ${app.actions.map(escapeHtml).join(", ")}</div>
        <section class="bypass-panel">
          <div class="bypass-head">
            <strong>${t("开发 IP 免验证", "Development IP bypass")}</strong>
            <span>${t("仅用于开发与测试，最长 179 分钟", "Development and testing only, up to 179 minutes")}</span>
          </div>
          <form class="bypass-form" data-bypass-form data-id="${escapeHtml(app.id)}">
            <input name="ip" inputmode="decimal" autocomplete="off" required aria-label="${t("IP 地址", "IP address")}" placeholder="${t("例如 203.0.113.10", "For example 203.0.113.10")}" value="${escapeHtml(currentIp)}">
            <input name="durationMinutes" type="number" min="1" max="179" step="1" required aria-label="${t("有效分钟数", "Duration in minutes")}" value="60">
            <button class="button secondary" type="submit">${t("添加规则", "Add rule")}</button>
          </form>
          <div class="bypass-rules">${
            bypasses ||
            `<div class="bypass-rule"><span>${t("当前没有生效中的开发 IP 规则。", "No active development IP rules.")}</span></div>`
          }</div>
        </section>
        <section class="rollout-panel" data-rollout-panel data-id="${escapeHtml(app.id)}">
          <div class="rollout-head">
            <strong>${t("风险灰度", "Risk rollout")}</strong>
            <span data-rollout-status>${t("正在读取…", "Loading…")}</span>
          </div>
          <form class="rollout-form" data-rollout-form data-id="${escapeHtml(app.id)}">
            <select name="mode" aria-label="${t("灰度模式", "Rollout mode")}">
              <option value="shadow">shadow</option>
              <option value="challenge">challenge</option>
              <option value="enforce">enforce</option>
              <option value="off">off</option>
            </select>
            <input name="ttlSeconds" type="number" min="60" max="86400" step="1" value="600" aria-label="${t("有效秒数", "TTL seconds")}">
            <input name="reason" minlength="8" maxlength="500" required placeholder="${t("变更理由", "Change reason")}">
            <label class="rollout-confirm"><input name="confirm" type="checkbox"> ${t("确认高风险模式", "Confirm high-risk mode")}</label>
            <button class="button secondary" type="submit">${t("应用", "Apply")}</button>
          </form>
          <div class="rollout-actions">
            <button class="button secondary" type="button" data-rollout-reset data-id="${escapeHtml(app.id)}">${t("恢复环境默认", "Restore environment")}</button>
            <span data-rollout-meta></span>
          </div>
        </section>
      </div>
      <div class="app-actions">
        <button class="button secondary" data-copy-site="${escapeHtml(app.siteKey)}" type="button">${t("复制 site key", "Copy site key")}</button>
        <button class="button secondary" data-action="rotate" data-id="${escapeHtml(app.id)}" type="button">${t("轮换 secret", "Rotate secret")}</button>
        <button class="button danger" data-action="archive" data-id="${escapeHtml(app.id)}" type="button">${t("停用", "Disable")}</button>
      </div>
    </article>`;
}

function formatTimestamp(value: number | undefined): string {
  if (!value) {
    return "";
  }
  return new Intl.DateTimeFormat(language === "zh" ? "zh-CN" : "en-US", {
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(value));
}

function updateRolloutPanel(
  panel: HTMLElement,
  status: RolloutStatus,
): void {
  const statusLabel = panel.querySelector<HTMLElement>("[data-rollout-status]");
  const meta = panel.querySelector<HTMLElement>("[data-rollout-meta]");
  const form = panel.querySelector<HTMLFormElement>("[data-rollout-form]");
  if (statusLabel) {
    statusLabel.textContent = `${status.mode} · ${status.source}`;
  }
  if (form) {
    const mode = form.elements.namedItem("mode") as HTMLSelectElement | null;
    if (mode) {
      mode.value = status.mode;
    }
  }
  if (meta) {
    const detail = status.override
      ? `${t("覆盖至", "Override until")} ${formatTimestamp(status.override.expiresAt)} · ${status.override.updatedBy}`
      : `${t("环境默认", "Environment")} ${status.environmentMode}`;
    meta.textContent = detail;
  }
}

async function loadRolloutPanel(panel: HTMLElement): Promise<void> {
  const id = panel.dataset.id;
  if (!id) {
    return;
  }
  try {
    const response = await fetch(`/api/platform/apps/${encodeURIComponent(id)}/rollout`);
    if (!response.ok) {
      throw new Error(String(response.status));
    }
    updateRolloutPanel(panel, (await response.json()) as RolloutStatus);
  } catch {
    const status = panel.querySelector<HTMLElement>("[data-rollout-status]");
    if (status) {
      status.textContent = t("读取失败", "Unavailable");
    }
  }
}

function bindRolloutPanel(panel: HTMLElement): void {
  const form = panel.querySelector<HTMLFormElement>("[data-rollout-form]");
  const id = panel.dataset.id;
  if (!form || !id) {
    return;
  }
  const mode = form.elements.namedItem("mode") as HTMLSelectElement | null;
  const confirm = form.elements.namedItem("confirm") as HTMLInputElement | null;
  const syncConfirm = () => {
    if (!confirm || !mode) {
      return;
    }
    confirm.required = mode.value === "enforce" || mode.value === "off";
  };
  mode?.addEventListener("change", syncConfirm);
  syncConfirm();
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const statusLabel = panel.querySelector<HTMLElement>("[data-rollout-status]");
    try {
      const response = await fetch(`/api/platform/apps/${encodeURIComponent(id)}/rollout`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({
          mode: String(data.get("mode") ?? "shadow"),
          ttlSeconds: Number(data.get("ttlSeconds") ?? 600),
          reason: String(data.get("reason") ?? ""),
          confirm: data.get("confirm") === "on",
        }),
      });
      if (!response.ok) {
        throw new Error(String(response.status));
      }
      updateRolloutPanel(panel, (await response.json()) as RolloutStatus);
    } catch {
      if (statusLabel) {
        statusLabel.textContent = t("更新失败", "Update failed");
      }
    }
  });
  panel.querySelector<HTMLButtonElement>("[data-rollout-reset]")?.addEventListener("click", async () => {
    try {
      const response = await fetch(`/api/platform/apps/${encodeURIComponent(id)}/rollout`, {
        method: "DELETE",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": csrf,
        },
        body: JSON.stringify({
          reason: "Open Platform: restore environment default",
        }),
      });
      if (!response.ok) {
        throw new Error(String(response.status));
      }
      updateRolloutPanel(panel, (await response.json()) as RolloutStatus);
    } catch {
      const statusLabel = panel.querySelector<HTMLElement>("[data-rollout-status]");
      if (statusLabel) {
        statusLabel.textContent = t("恢复失败", "Restore failed");
      }
    }
  });
  void loadRolloutPanel(panel);
}

async function loadApps(): Promise<void> {
  if (!root) {
    return;
  }
  const response = await fetch("/api/platform/apps");
  if (!response.ok) {
    root.innerHTML = `<div class="notice error">${t("无法读取应用列表。", "Could not load applications.")}</div>`;
    return;
  }
  const body = (await response.json()) as { apps: PlatformApp[] };
  const list = body.apps.length
    ? body.apps.map(appMarkup).join("")
    : `<div class="notice">${t(
        "还没有应用。创建第一个应用后即可接入 captcha.oxygenai.top。",
        "No applications yet. Create one to start integrating captcha.oxygenai.top.",
      )}</div>`;
  const originCount = new Set(body.apps.flatMap((app) => app.origins)).size;
  const actionCount = new Set(body.apps.flatMap((app) => app.actions)).size;
  root.innerHTML = `
    <div class="metrics">
      <div class="metric"><span>${t("应用", "Applications")}</span><strong>${body.apps.length}</strong></div>
      <div class="metric"><span>${t("允许来源", "Allowed origins")}</span><strong>${originCount}</strong></div>
      <div class="metric"><span>${t("动作范围", "Action scopes")}</span><strong>${actionCount}</strong></div>
    </div>
    <div class="workspace-grid">
      <div class="workspace-main">
        <div class="section-heading">
          <div>
            <h2>${t("应用与凭据", "Applications and credentials")}</h2>
            <p>${t(
              "site key 用于浏览器嵌入；secret 仅保存在服务端，用于调用 siteverify。",
              "Use the site key in the browser. Keep the secret server-side and use it only with siteverify.",
            )}</p>
          </div>
        </div>
        <details class="create-panel" ${body.apps.length === 0 ? "open" : ""}>
          <summary>${t("创建新应用", "Create application")}</summary>
          <form id="create-app-form" class="form-grid">
            <div class="field full">
              <label for="app-name">${t("应用名称", "Application name")}</label>
              <input id="app-name" name="name" required minlength="2" maxlength="64" placeholder="${t("例如 OxygenAccount Signup", "For example OxygenAccount Signup")}">
            </div>
            <div class="field full">
              <label for="app-origins">${t("允许的 origin，每行一个", "Allowed origins, one per line")}</label>
              <textarea id="app-origins" name="origins" required placeholder="https://account.oxygenai.top"></textarea>
            </div>
            <div class="field full">
              <label for="app-actions">${t("动作，逗号分隔", "Actions, comma separated")}</label>
              <input id="app-actions" name="actions" required value="signup,login,submit">
            </div>
            <div class="field full">
              <button class="button" type="submit">${t("创建应用", "Create application")}</button>
            </div>
          </form>
        </details>
        <div id="platform-secret"></div>
        <div class="app-list">${list}</div>
      </div>
      <aside class="workspace-side">
        <section class="side-panel">
          <h3>${t("快速接入", "Quick integration")}</h3>
          <p>${t(
            "将组件放入表单。用户完成验证后，浏览器获得一次性 token。",
            "Place the component in a form. After verification, the browser receives a one-time token.",
          )}</p>
          <code>&lt;oxygen-challenge sitekey="..."&gt;&lt;/oxygen-challenge&gt;</code>
          <div class="side-links">
            <a href="/docs/platform" target="_blank" rel="noopener noreferrer">${t("开放平台文档", "Platform guide")}</a>
            <a href="/docs/embed" target="_blank" rel="noopener noreferrer">${t("嵌入文档", "Embed guide")}</a>
            <a href="/docs/integration" target="_blank" rel="noopener noreferrer">${t("服务端校验", "Server verification")}</a>
            <a href="/v1/meta" target="_blank" rel="noopener noreferrer">API Meta</a>
          </div>
        </section>
        <section class="side-panel">
          <h3>${t("凭据边界", "Credential boundary")}</h3>
          <p>${t(
            "不要在前端、日志或公开仓库中放置 secret。轮换后旧 secret 立即失效。",
            "Never put a secret in client code, logs, or public repositories. Rotation invalidates the old secret immediately.",
          )}</p>
        </section>
      </aside>
    </div>`;

  root.querySelectorAll<HTMLElement>("[data-rollout-panel]").forEach(
    bindRolloutPanel,
  );

  const decorate = (
    selector: string,
    icon: Parameters<typeof createElement>[0],
  ) => {
    root.querySelectorAll<HTMLElement>(selector).forEach((element) => {
      element.prepend(
        createElement(icon, {
          width: 16,
          height: 16,
          "stroke-width": 1.8,
          "aria-hidden": "true",
        }),
      );
    });
  };
  decorate("[data-copy-site]", Copy);
  decorate('[data-action="rotate"]', RefreshCw);
  decorate('[data-action="archive"]', Trash2);
  decorate("#create-app-form button[type=submit]", ShieldCheck);
  decorate(".side-links a", ExternalLink);

  root.querySelector<HTMLFormElement>("#create-app-form")?.addEventListener(
    "submit",
    async (event) => {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement;
      const data = new FormData(form);
      const origins = String(data.get("origins") ?? "")
        .split(/\r?\n/)
        .map((value) => value.trim())
        .filter(Boolean);
      const actions = String(data.get("actions") ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      const response = await fetch("/api/platform/apps", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": csrf,
        },
        body: JSON.stringify({
          name: String(data.get("name") ?? ""),
          origins,
          actions,
        }),
      });
      const body = (await response.json()) as PlatformApp & { error?: string };
      if (!response.ok) {
        showSecret(`${t("创建失败", "Create failed")}: ${body.error ?? "INVALID_APP"}`, true);
        return;
      }
      showSecret(
        `${t("应用已创建。Secret 只显示一次", "Application created. The secret is shown once")}:<br><code>${escapeHtml(body.secret ?? "")}</code>`,
        false,
      );
      await loadApps();
    },
  );

  root.querySelectorAll<HTMLButtonElement>("[data-copy-site]").forEach((button) => {
    button.addEventListener("click", async () => {
      const value = button.dataset.copySite;
      if (!value) {
        return;
      }
      try {
        await navigator.clipboard.writeText(value);
        showSecret(t("site key 已复制。", "Site key copied."), false);
      } catch {
        showSecret(t("复制失败，请手动选择。", "Copy failed. Select it manually."), true);
      }
    });
  });

  root.querySelectorAll<HTMLFormElement>("[data-bypass-form]").forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const id = form.dataset.id;
      if (!id) {
        return;
      }
      const data = new FormData(form);
      const ip = String(data.get("ip") ?? "").trim();
      const durationMinutes = Number.parseInt(
        String(data.get("durationMinutes") ?? "60"),
        10,
      );
      const response = await fetch(
        `/api/platform/apps/${encodeURIComponent(id)}/bypass`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": csrf,
          },
          body: JSON.stringify({ ip, durationMinutes }),
        },
      );
      const body = (await response.json()) as PlatformApp & { error?: string };
      if (!response.ok) {
        showSecret(
          `${t("免验证规则添加失败", "Could not add bypass rule")}: ${body.error ?? "INVALID_IP_BYPASS"}`,
          true,
        );
        return;
      }
      showSecret(
        t(
          `已为 ${ip} 添加开发免验证规则。`,
          `Development bypass added for ${ip}.`,
        ),
        false,
      );
      await loadApps();
    });
  });

  root.querySelectorAll<HTMLButtonElement>("[data-bypass-delete]").forEach((button) => {
    button.addEventListener("click", async () => {
      const id = button.dataset.id;
      const ip = button.dataset.bypassDelete;
      if (!id || !ip) {
        return;
      }
      button.disabled = true;
      const response = await fetch(
        `/api/platform/apps/${encodeURIComponent(id)}/bypass`,
        {
          method: "DELETE",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": csrf,
          },
          body: JSON.stringify({ ip }),
        },
      );
      const body = (await response.json()) as PlatformApp & { error?: string };
      if (!response.ok) {
        showSecret(
          `${t("免验证规则删除失败", "Could not remove bypass rule")}: ${body.error ?? "INVALID_IP_BYPASS"}`,
          true,
        );
        button.disabled = false;
        return;
      }
      showSecret(t(`已删除 ${ip} 的免验证规则。`, `Removed the bypass rule for ${ip}.`), false);
      await loadApps();
    });
  });

  root.querySelectorAll<HTMLButtonElement>("[data-action]").forEach((button) => {
    button.addEventListener("click", async () => {
      const id = button.dataset.id;
      const action = button.dataset.action;
      if (!id || !action) {
        return;
      }
      button.disabled = true;
      const response = await fetch(
        action === "rotate"
          ? `/api/platform/apps/${encodeURIComponent(id)}/rotate`
          : `/api/platform/apps/${encodeURIComponent(id)}`,
        {
          method: action === "rotate" ? "POST" : "DELETE",
          headers: { "X-CSRF-Token": csrf },
        },
      );
      const body = (await response.json()) as PlatformApp & { error?: string };
      if (!response.ok) {
        showSecret(`${t("操作失败", "Operation failed")}: ${body.error ?? "UNKNOWN"}`, true);
        button.disabled = false;
        return;
      }
      if (action === "rotate") {
        showSecret(
          `${t("Secret 已轮换，旧 secret 立即失效", "Secret rotated. The previous secret is now invalid")}:<br><code>${escapeHtml(body.secret ?? "")}</code>`,
          false,
        );
      } else {
        showSecret(t("应用已停用。", "Application disabled."), false);
      }
      await loadApps();
    });
  });
}

function showSecret(message: string, error: boolean): void {
  const target = document.querySelector<HTMLElement>("#platform-secret");
  if (!target) {
    return;
  }
  target.innerHTML = `<div class="secret${error ? " error" : ""}">${message}</div>`;
}

async function main(): Promise<void> {
  if (!root) {
    return;
  }
  const response = await fetch("/api/platform/session");
  const session = (await response.json()) as SessionResponse;
  if (!session.authenticated) {
    renderLogin();
    return;
  }
  csrf = session.csrf;
  try {
    const ipResponse = await fetch("/api/platform/ip");
    if (ipResponse.ok) {
      currentIp = ((await ipResponse.json()) as { ip?: string }).ip ?? "";
    }
  } catch {
    currentIp = "";
  }
  if (accountName) {
    accountName.classList.add("account-name");
    accountName.innerHTML = `${
      session.user.picture
        ? `<img class="account-avatar" src="${escapeHtml(session.user.picture)}" alt="">`
        : ""
    }<span>${escapeHtml(session.user.name)}</span>`;
  }
  logoutLink?.classList.remove("hidden");
  await loadApps();
}

void main();
