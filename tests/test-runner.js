import { runAllTests } from "./test-suite.js";

const rerunBtn = document.getElementById("rerunBtn");
const fileNotice = document.getElementById("fileNotice");
const summary = document.getElementById("summary");
const resultsEl = document.getElementById("results");

async function execute() {
  rerunBtn.disabled = true;
  resultsEl.textContent = "";
  summary.className = "summary";
  summary.textContent = "Tests laufen …";

  try {
    const report = await runAllTests();
    summary.textContent = `${report.passed}/${report.total} Tests bestanden`;
    summary.className = `summary ${report.failed === 0 ? "ok" : "err"}`;

    for (const item of report.results) {
      const li = document.createElement("li");
      li.className = item.ok ? "ok" : "err";

      const row = document.createElement("div");
      row.className = "row";

      const title = document.createElement("span");
      title.textContent = `${item.ok ? "PASS" : "FAIL"} · ${item.name}`;

      const time = document.createElement("span");
      time.className = "time";
      time.textContent = `${item.durationMs} ms`;

      row.appendChild(title);
      row.appendChild(time);
      li.appendChild(row);

      if (!item.ok && item.error) {
        const errEl = document.createElement("div");
        errEl.className = "error";
        errEl.textContent = item.error;
        li.appendChild(errEl);
      }
      resultsEl.appendChild(li);
    }
  } catch (err) {
    summary.className = "summary err";
    summary.textContent = `Testlauf abgebrochen: ${err?.message || String(err)}`;
  } finally {
    rerunBtn.disabled = false;
  }
}

rerunBtn.addEventListener("click", () => void execute());

if (location.protocol === "file:") {
  fileNotice.textContent =
    "Hinweis: ES-Module benötigen über file:// ggf. einen lokalen HTTP-Server. Starte im Projektordner: python3 -m http.server 8765 und öffne http://localhost:8765/tests/test-runner.html";
  fileNotice.classList.remove("hidden");
  summary.className = "summary err";
  summary.textContent = "Bitte über http://localhost starten.";
} else {
  void execute();
}
