import { extensionApi } from "../lib/constants.js";
import { t } from "../lib/i18n.js";

export function hostOf(origin) {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export function addStatusButton(statusEl, label, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn btn-secondary status-action";
  button.textContent = label;
  button.addEventListener("click", onClick);
  statusEl.appendChild(button);
  return button;
}

export function showStatus(statusEl, message, isError, details = []) {
  statusEl.textContent = "";
  statusEl.className = `status-box ${isError ? "status-error" : "status-success"}`;

  const title = document.createElement("strong");
  title.textContent = message;
  statusEl.appendChild(title);

  if (details.length > 0) {
    const ul = document.createElement("ul");
    ul.className = "status-details";
    for (const line of details) {
      const li = document.createElement("li");
      li.textContent = line;
      ul.appendChild(li);
    }
    statusEl.appendChild(ul);
  }
}

export function clearStatus(statusEl) {
  statusEl.textContent = "";
  statusEl.className = "status-box hidden";
}

export function makePill(text, extraClass = "") {
  const pill = document.createElement("span");
  pill.className = `pill-badge${extraClass ? ` ${extraClass}` : ""}`;
  pill.textContent = text;
  return pill;
}

export function makePasswordRow(id, placeholder) {
  const row = document.createElement("div");
  row.className = "password-row";
  const input = document.createElement("input");
  input.id = id;
  input.type = "password";
  input.placeholder = placeholder;
  input.autocomplete = "new-password";
  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "btn btn-secondary";
  toggleBtn.textContent = t("commonShow", [], "Anzeigen");
  toggleBtn.addEventListener("click", () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    toggleBtn.textContent = show
      ? t("commonHide", [], "Verbergen")
      : t("commonShow", [], "Anzeigen");
  });
  row.appendChild(input);
  row.appendChild(toggleBtn);
  return { row, input };
}

export function makeLeakCheckbox(id, checked) {
  const label = document.createElement("label");
  label.className = "oauth-option";
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.id = id;
  checkbox.checked = checked;
  const text = document.createElement("span");
  text.textContent = t(
    "optionsLeakCheckbox",
    [],
    "Auch Leak-Check erlauben (zusätzlich E-Mail-Zugriff)"
  );
  label.appendChild(checkbox);
  label.appendChild(text);
  return { label, checkbox };
}

export async function notifyAuthOk(profileId) {
  try {
    await extensionApi().runtime.sendMessage({ type: "tarnpost:authOk", profileId });
  } catch {
    // background not reachable
  }
}
