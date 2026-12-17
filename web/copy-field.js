// Copy buttons for .copy-field boxes: copy the field's text and say so briefly.
document.querySelectorAll(".copy-field").forEach((box) => {
  const input = box.querySelector("input");
  const button = box.querySelector("button");
  input.addEventListener("focus", () => input.select());
  button.addEventListener("click", async () => {
    input.select();
    try {
      await navigator.clipboard.writeText(input.value);
    } catch {
      document.execCommand("copy"); // older browsers, or plain http pages
    }
    button.textContent = "Copied!";
    setTimeout(() => (button.textContent = "Copy"), 1500);
  });
});
