// Guide tabs on the home page: Loading the paper / The buttons / Loading the pens.
// Links to #loading-the-machine, #the-buttons or #loading-the-turnstile open that tab.
const tabs = [...document.querySelectorAll('.guide-tabs [role="tab"]')];

function select(tab, { focus = false } = {}) {
  for (const other of tabs) {
    const selected = other === tab;
    other.setAttribute("aria-selected", String(selected));
    other.tabIndex = selected ? 0 : -1;
    const panel = document.getElementById(other.getAttribute("aria-controls"));
    panel.hidden = !selected;
    // Don't leave a video playing in a tab you can't see.
    if (!selected) panel.querySelectorAll("video").forEach((v) => v.pause());
  }
  if (focus) tab.focus();
}

function tabForHash(hash) {
  return tabs.find((t) => `#${t.getAttribute("aria-controls")}` === hash);
}

for (const tab of tabs) {
  tab.addEventListener("click", () => {
    select(tab);
    history.replaceState(null, "", `#${tab.getAttribute("aria-controls")}`);
  });
  // Arrow keys move between tabs, as in the WAI-ARIA tabs pattern.
  tab.addEventListener("keydown", (event) => {
    const i = tabs.indexOf(tab);
    const next =
      event.key === "ArrowRight" ? tabs[(i + 1) % tabs.length]
      : event.key === "ArrowLeft" ? tabs[(i - 1 + tabs.length) % tabs.length]
      : event.key === "Home" ? tabs[0]
      : event.key === "End" ? tabs[tabs.length - 1]
      : null;
    if (!next) return;
    event.preventDefault();
    select(next, { focus: true });
  });
}

function openFromHash() {
  const tab = tabForHash(location.hash);
  if (!tab) return;
  select(tab);
  document.getElementById("guides").scrollIntoView();
}

window.addEventListener("hashchange", openFromHash);
openFromHash();
