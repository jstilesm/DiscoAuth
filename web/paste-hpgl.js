// "Paste HP-GL" - send plotter commands someone wrote or exported elsewhere, without drawing.
// Used on the Drawing page (as a tab) and the Plot queue page. Self-contained: its own name
// field, preview and Send button, so it never mixes with the drawing on the canvas.
//
// Sending goes through the same /api/plot as drawings (pen sanitising, the queue, the operator
// check). We only read that stream until the job is queued: from there the Plot queue page is
// the place to follow it, and closing the stream doesn't cancel the job.

const PREVIEW_DELAY_MS = 400;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else node.setAttribute(key, value);
  }
  node.append(...children);
  return node;
}

/**
 * @param {HTMLElement} container
 * @param {{ onQueued?: (id: string) => void, queueLink?: boolean }} options
 */
export function mountPasteHpgl(container, options = {}) {
  const textarea = el("textarea", {
    class: "paste-input",
    rows: "7",
    spellcheck: "false",
    autocomplete: "off",
    placeholder: "IN;SP4;PU1000,1000;PD3000,1000,3000,3000,1000,3000,1000,1000;PU;",
    "aria-label": "HP-GL to send",
  });
  const fileInput = el("input", { type: "file", accept: ".hpgl,.plt,.hpg,.txt,text/plain", hidden: "" });
  const openButton = el("button", { type: "button", text: "Open .hpgl file" });
  const clearButton = el("button", { type: "button", text: "Clear" });
  const nameInput = el("input", {
    class: "plot-name",
    type: "text",
    maxlength: "80",
    placeholder: "Plot name",
    autocomplete: "off",
  });
  const sendButton = el("button", { type: "button", class: "send", text: "Send to plotter" });
  sendButton.disabled = true;
  const preview = el("div", { class: "preview-frame paste-preview" },
    el("p", { class: "empty", text: "Paste HP-GL to see what it draws." }));
  const info = el("p", { class: "paste-info", role: "status" });

  container.classList.add("paste-hpgl");
  container.append(
    textarea,
    el("div", { class: "tool-group" }, openButton, clearButton, fileInput),
    preview,
    info,
    el("label", { class: "plot-name-row" }, el("span", { text: "Plot name" }), nameInput),
    el("div", { class: "tool-group paste-send" }, sendButton),
  );

  let previewTimer = null;
  let previewRun = 0;
  let previewed = null; // { hpgl, segments } once the current text has a good preview
  let sending = false;

  function setInfo(message, tone = "") {
    info.className = `paste-info ${tone}`.trim();
    info.textContent = message;
  }

  function updateSend() {
    sendButton.disabled = sending || !previewed || previewed.segments === 0;
  }

  async function refreshPreview() {
    clearTimeout(previewTimer);
    const hpgl = textarea.value;
    const run = ++previewRun;
    previewed = null;
    updateSend();

    if (!hpgl.trim()) {
      preview.replaceChildren(el("p", { class: "empty", text: "Paste HP-GL to see what it draws." }));
      setInfo("");
      return;
    }

    try {
      const res = await fetch("/api/hpgl/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hpgl }),
      });
      const data = await res.json().catch(() => ({}));
      if (run !== previewRun) return; // the text changed while we waited
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);

      preview.innerHTML = data.svg;
      previewed = { hpgl, segments: data.segments };

      if (data.segments === 0) {
        setInfo(
          "Nothing in this would draw. Check it has pen-down moves (PD) with coordinates.",
          "error",
        );
      } else {
        const notes = [
          `${data.characters.toLocaleString()} characters, ${data.segments.toLocaleString()} lines`,
          data.pens.length ? `pen${data.pens.length > 1 ? "s" : ""} ${data.pens.join(", ")}` : "",
        ].filter(Boolean);
        if (data.estimate) notes.push(`about ${formatDuration(data.estimate.seconds)} to plot`);
        let message = notes.join(" - ") + ".";
        if (data.rewritten > 0) {
          message +=
            ` ${data.rewritten} pen selection${data.rewritten > 1 ? "s" : ""} named a broken` +
            ` slot (0-3) and will use pen 4 instead.`;
        }
        setInfo(message, data.rewritten > 0 ? "warn" : "");
      }
    } catch (err) {
      if (run !== previewRun) return;
      preview.replaceChildren(el("p", { class: "empty", text: "No preview." }));
      setInfo(`Couldn't preview: ${err.message}`, "error");
    }
    updateSend();
  }

  function schedulePreview() {
    clearTimeout(previewTimer);
    previewed = null;
    updateSend();
    previewTimer = setTimeout(refreshPreview, PREVIEW_DELAY_MS);
  }

  async function send() {
    if (sending || !previewed) return;
    const hpgl = previewed.hpgl;
    const name = nameInput.value.trim();
    const confirmed = window.confirm(
      `Add ${name ? `"${name}"` : "this HP-GL"} to the plot queue?\n\n` +
        `${hpgl.length.toLocaleString()} characters.\n` +
        `It starts once someone at the plotter checks the paper and pens and taps Print.`,
    );
    if (!confirmed) return;

    sending = true;
    updateSend();
    setInfo("Sending to the plot queue...");

    try {
      const res = await fetch("/api/plot", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hpgl, name }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }

      // Read events until the job is on the queue (or refused), then let go of the stream.
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffered = "";
      let outcome = null;
      while (!outcome) {
        const { done, value } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const event = JSON.parse(line);
          if (event.type === "queued" || event.type === "error") {
            outcome = event;
            break;
          }
        }
      }
      reader.cancel().catch(() => {});

      if (!outcome) throw new Error("The queue didn't confirm the job.");
      if (outcome.type === "error") throw new Error(outcome.message);

      setInfo(
        `Queued as ${outcome.id}. It starts once someone at the plotter taps Print` +
          (options.queueLink ? " - follow it on the Plot queue page." : "."),
        "done",
      );
      options.onQueued?.(outcome.id);
    } catch (err) {
      setInfo(`Send failed: ${err.message}`, "error");
    } finally {
      sending = false;
      updateSend();
    }
  }

  textarea.addEventListener("input", schedulePreview);
  clearButton.addEventListener("click", () => {
    textarea.value = "";
    refreshPreview();
    textarea.focus();
  });
  openButton.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      setInfo("That file is larger than the queue's 5 MB limit.", "error");
      return;
    }
    textarea.value = await file.text();
    if (!nameInput.value.trim()) nameInput.value = file.name;
    refreshPreview();
  });
  sendButton.addEventListener("click", send);

  return {
    /** Prefill the name field's hint, e.g. with the person's first name. */
    setNameHint(text) {
      nameInput.placeholder = text;
    },
  };
}

function formatDuration(seconds) {
  if (seconds < 90) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(Math.round(seconds % 60)).padStart(2, "0")}s`;
}
