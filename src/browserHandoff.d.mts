export function createBrowserHandoffRunner(): <T>(
  target: string | { url: string; handoffId?: string | null },
  handoff: () => Promise<T>,
  explicitHandoffId?: string,
) => Promise<T | undefined>;

export function openUserInitiatedBrowserDownloadDialog<T>(
  activateWindow: () => Promise<unknown>,
  openDialog: () => Promise<T>,
): Promise<T>;
