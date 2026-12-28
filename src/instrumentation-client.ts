import { reportBrowserError } from "@/lib/site-errors";

/* Errors nothing on the page caught (Admin → Site errors). The error pages report the ones they catch. */
window.addEventListener("error", (event) => reportBrowserError(event.error ?? event.message));
window.addEventListener("unhandledrejection", (event) => reportBrowserError(event.reason));
