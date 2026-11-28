import type { FileChooser, Page } from 'playwright-core';

import type { ActionFileChooser, PageState } from '../types.js';

const warnedPages = new WeakSet<Page>();

// Adapted from ego lite (MIT): src/page-model.ts
// The chooser is left unanswered: setFiles([]) would clear the input's selection.
export function watchUnarmedFileChooser(
  page: Page,
  state: PageState,
  action: string,
): { stop: () => ActionFileChooser[] } {
  const opened: ActionFileChooser[] = [];
  const listenerCount = (page as unknown as { listenerCount?: (event: string) => number }).listenerCount;
  if (
    state.armIdUpload !== 0 ||
    typeof page.on !== 'function' ||
    typeof listenerCount !== 'function' ||
    listenerCount.call(page, 'filechooser') > 0
  )
    return { stop: () => opened };
  const onChooser = (chooser: FileChooser): void => {
    opened.push({ multiple: chooser.isMultiple() });
    if (warnedPages.has(page)) return;
    warnedPages.add(page);
    console.warn(
      `[browserclaw] ${action} opened a file chooser with no upload armed; nothing was uploaded. Use page.upload(ref, paths) to click and upload in one call, or armFileUpload(paths) before the click.`,
    );
  };
  page.on('filechooser', onChooser);
  let stopped = false;
  return {
    stop: () => {
      if (!stopped) {
        stopped = true;
        page.off('filechooser', onChooser);
      }
      return opened;
    },
  };
}
