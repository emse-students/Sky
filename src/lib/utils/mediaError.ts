import type { Attachment } from 'svelte/attachments';

/**
 * Runs `handler` when a media element (`<img>`) fails to load, WITHOUT an `onerror` attribute.
 *
 * Svelte 5 renders `onerror={...}` / `onload={...}` on such elements, in the server HTML, as the
 * inline attribute `onerror="this.__e=event"` (it replays an event that fired before hydration).
 * Sky's content security policy forbids inline event-handler attributes, so every page with one
 * logged `[CSP] would block: directive=script-src-attr` (production, 2026-12-30). An attachment
 * runs in the browser only and writes no attribute. A load that failed before the attachment ran
 * (`complete` with no pixels) is handled at once, which is what the replayed event was for.
 */
export function onMediaError(
  handler: (element: HTMLImageElement) => void
): Attachment<HTMLImageElement> {
  return (element) => {
    const run = () => handler(element);
    if (element.complete && element.naturalWidth === 0 && element.currentSrc !== '') run();
    element.addEventListener('error', run);
    return () => element.removeEventListener('error', run);
  };
}
