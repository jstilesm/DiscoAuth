// Read-only view of the plotter Pi's print queue, via /api/queue. Polls at the same rate as the
// kiosk at the plotter. Your own jobs get a Cancel button; everything else (approving,
// pausing, reordering) is done by a person at the plotter on the kiosk.

const POLL_MS = 1500;

const banner = document.getElementById("banner");
const updated = document.getElementById("updated");
const lists = {
  active: document.getElementById("active"),
  pending: document.getElementById("pending"),
  recent: document.getElementById("recent"),
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatTime(value) {
  if (value === null || value === undefined) return "";
  // plotq may store epoch seconds, epoch ms or an ISO string.
  const date =
    typeof value === "number" ? new Date(value < 1e12 ? value * 1000 : value) : new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function jobRow(job, { position, tag, tagClass, detail, cancellable }) {
  const row = el("li", `job${job.mine ? " mine" : ""}`);
  if (position !== undefined) row.append(el("span", "pos", String(position)));

  const what = el("div", "what");
  what.append(el("div", "name", job.name));
  const meta = el("div", "meta", `${job.user}${job.mine ? " - yours" : ""}`);
  if (detail) meta.append(el("span", "detail", detail));
  what.append(meta);
  row.append(what);

  if (tag) row.append(el("span", `tag ${tagClass ?? ""}`.trim(), tag));

  if (cancellable && job.mine) {
    const button = el("button", "danger", "Cancel");
    button.addEventListener("click", () => cancel(job, button));
    row.append(button);
  }
  return row;
}

function fill(list, rows, emptyText) {
  list.replaceChildren(...(rows.length ? rows : [el("li", "none", emptyText)]));
}

function showProblem(message) {
  banner.textContent = message;
  banner.hidden = false;
}

function render(queue) {
  banner.hidden = true;

  fill(
    lists.active,
    queue.active
      ? [
          jobRow(queue.active, {
            tag: queue.active.paused ? "paused" : "plotting",
            tagClass: "plotting",
            cancellable: true,
          }),
        ]
      : [],
    "Nothing is plotting.",
  );

  fill(
    lists.pending,
    queue.pending.map((job, i) => jobRow(job, { position: i + 1, cancellable: true })),
    "Nothing waiting.",
  );

  fill(
    lists.recent,
    queue.recent.map((job) =>
      jobRow(job, {
        tag: `${job.state}${job.finished ? ` ${formatTime(job.finished)}` : ""}`,
        tagClass: job.state,
        detail: job.message,
      }),
    ),
    "Nothing yet.",
  );

  updated.textContent = `Updated ${new Date().toLocaleTimeString()}`;
}

async function cancel(job, button) {
  if (!window.confirm(`Cancel "${job.name}"? If it is plotting, the pen is lifted and parked.`)) {
    return;
  }
  button.disabled = true;
  try {
    const res = await fetch("/api/plot/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: job.id }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    refresh();
  } catch (err) {
    button.disabled = false;
    showProblem(`Could not cancel: ${err.message}`);
  }
}

let timer = null;

async function refresh() {
  clearTimeout(timer);
  try {
    const res = await fetch("/api/queue", { cache: "no-store" });
    if (res.status === 401) {
      window.location.href = "/login";
      return;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    render(data);
  } catch (err) {
    showProblem(`Can't reach the plot queue: ${err.message}`);
  }
  // Don't poll a hidden tab; catch up as soon as it's visible again.
  if (!document.hidden) timer = setTimeout(refresh, POLL_MS);
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});

refresh();
