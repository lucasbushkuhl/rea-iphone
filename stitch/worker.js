// Runs the digitizer off the main thread so the page stays responsive.
import { digitize } from "./engine.js";

self.onmessage = (e) => {
  const { id, image, options } = e.data;
  try {
    self.postMessage({ id, design: digitize(image, options) });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message ?? err) });
  }
};
