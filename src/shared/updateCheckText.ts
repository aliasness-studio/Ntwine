import type { UpdateCheck } from './ipcTypes';

// The wording for a manual update check, in one place because two surfaces show it: the message
// box a menu-triggered check ends in (src/main/appMenu.ts) and the inline status beside the
// Settings sheet's version. `message` is the sentence that answers the question; `detail` is the
// quieter line under it (a message box's detail text, a second sentence in Settings).

export interface UpdateCheckText {
  message: string;
  detail: string | null;
}

/** Null when there is nothing to say: before any manual check, and once an update was found or
 * was already in hand (`update`), where the update notice itself does the talking. `version` is
 * the running app's; null leaves it out. */
export function updateCheckText(check: UpdateCheck, version: string | null): UpdateCheckText | null {
  switch (check) {
    case 'checking':
      return { message: 'Checking for updates…', detail: null };
    case 'up-to-date':
      return {
        message: 'Ntwine is up to date.',
        detail: version === null ? null : `You have the latest version, ${version}.`,
      };
    case 'error':
      // No error text: offline and a feed outage read the same to the user, and the automatic
      // checks carry on regardless.
      return {
        message: "Couldn't check for updates.",
        detail: 'Ntwine will keep checking in the background.',
      };
    case 'unsupported':
      return { message: 'Updates are only available in the installed app.', detail: null };
    case 'none':
    case 'update':
      return null;
  }
}
