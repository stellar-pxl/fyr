// Keep formatRelativeTime and formatTickReadout in sync with src/templates/helpers.ts
// (verified by test/templates.test.ts) instead of serializing Worker functions with .toString().
export const CLIENT_SCRIPT = `(() => {
  function formatRelativeTime(checkedAtMs, nowMs) {
    if (checkedAtMs === null || !Number.isFinite(checkedAtMs)) return "PENDING FIRST RUN";
    const elapsedSec = Math.max(0, Math.floor((nowMs - checkedAtMs) / 1000));
    if (elapsedSec < 60) return "JUST NOW";
    if (elapsedSec < 3600) return Math.floor(elapsedSec / 60) + " MIN AGO";
    if (elapsedSec < 86400) return Math.floor(elapsedSec / 3600) + " HR AGO";
    return Math.floor(elapsedSec / 86400) + "D AGO";
  }

  function formatTickReadout(day) {
    if (day.totalChecks === 0) return day.label + " · NO DATA RECORDED";
    const pct =
      day.uptimePct !== null
        ? day.downChecks > 0 && day.uptimePct >= 99.95
          ? 99.9
          : day.uptimePct
        : null;
    const uptimePart = pct !== null ? pct.toFixed(1) + "% UP" : "";
    const latencyPart = day.avgLatencyMs !== null ? " · " + day.avgLatencyMs + " MS" : "";
    return day.label + " · " + uptimePart + " · " + day.upChecks + "/" + day.totalChecks + " CHECKS" + latencyPart;
  }

  const days = document.querySelector("[data-days]")?.dataset.days.split("|") || [];
  const mobile = days.length && matchMedia("(max-width: 640px)");

  function bindHistory(bar) {
    const input = bar.querySelector("input");
    const pointer = bar.querySelector(".pointer");
    const readout = document.getElementById("readout-" + bar.dataset.bar);
    if (!input || !pointer || !readout) return;

    const summary = readout.textContent;
    let samples;
    let statuses;
    let first = 0;
    let activeIndex = -1;
    let focused = false;

    function describe(index) {
      samples ??= JSON.parse(input.dataset.samples);
      const [upChecks, totalChecks, downChecks, uptimePct, avgLatencyMs] = samples[index] || [0, 0];
      return formatTickReadout({label: days[index], upChecks, totalChecks, downChecks, uptimePct, avgLatencyMs});
    }

    function show(index) {
      statuses ??= input.dataset.statuses.split(" ");
      const position = (index - first + 0.5) / (days.length - first);
      pointer.style.left = position * 100 + "%";
      pointer.className = "pointer visible " + statuses[index];
      readout.textContent = describe(index);
      readout.classList.add("active");
      activeIndex = index;
    }

    function clear() {
      pointer.className = "pointer";
      readout.textContent = summary;
      readout.classList.remove("active");
      activeIndex = -1;
    }

    function select() {
      const index = input.valueAsNumber - 1;
      show(index);
      input.setAttribute("aria-valuetext", readout.textContent);
    }

    function resize() {
      first = mobile.matches ? Math.max(0, days.length - 30) : 0;
      const value = input.valueAsNumber;
      input.min = first + 1;
      if (activeIndex >= 0) select();
      else if (value !== input.valueAsNumber) input.setAttribute("aria-valuetext", describe(first));
    }

    input.disabled = false;
    resize();
    mobile.addEventListener("change", resize);
    input.addEventListener("focus", () => { focused = true; select(); });
    input.addEventListener("blur", () => { focused = false; clear(); });
    input.addEventListener("input", select);
    input.addEventListener("click", select);
    input.addEventListener("keydown", event => {
      if (event.key === "Escape") clear();
    });
    input.addEventListener("pointerdown", event => {
      if (event.pointerType === "touch") input.focus({preventScroll: true});
    });
    input.addEventListener("pointermove", event => {
      if (event.buttons || event.pointerType === "touch") return;
      const width = input.clientWidth;
      if (!width) return;
      const offset = Math.floor(event.offsetX / width * (days.length - first));
      const index = Math.min(days.length - 1, first + Math.max(0, offset));
      if (index !== activeIndex) show(index);
    });
    input.addEventListener("pointerleave", event => {
      if (event.pointerType === "touch") return;
      if (focused && activeIndex >= 0) select();
      else clear();
    });
  }

  if (days.length) for (const bar of document.querySelectorAll("[data-bar]")) bindHistory(bar);

  const timestampEl = document.querySelector("[data-last-checked]");
  if (timestampEl?.dataset.lastChecked) {
    const checkedAtMs = Number(timestampEl.dataset.lastChecked);
    const cadence = timestampEl.dataset.cadence || "5";
    let timer;
    function updateAge() {
      clearTimeout(timer);
      if (document.hidden) return;
      const now = Date.now();
      timestampEl.textContent = \`LAST CHECKED: \${formatRelativeTime(checkedAtMs, now)} · \${cadence}M CADENCE\`;
      const age = Math.max(0, now - checkedAtMs);
      const unit = age < 3600000 ? 60000 : age < 86400000 ? 3600000 : 86400000;
      timer = setTimeout(updateAge, unit - age % unit);
    }
    document.addEventListener("visibilitychange", updateAge);
    updateAge();
  }
})();`;
