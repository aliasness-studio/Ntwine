// Settings overlay (the small gear at the bottom of the rail): current
// library root, a re-pick button (persists + re-stats, no re-import), a re-run-import button, and
// the version with a Check for Updates button whose answer shows beneath it.
// App.tsx owns the open/closed boolean and renders this conditionally; this component owns
// everything inside the sheet itself.
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';
import styled from 'styled-components';
import {
  DRAG_CARD_STYLES,
  readDragCardStyle,
  writeDragCardStyle,
  type DragCardStyle,
} from '../dragCardStyle';
import { settingsUpdateStatus } from '../settingsUpdateStatus';
import { api } from '../stores/api';
import { useStores } from './StoreContext';

const Backdrop = styled.div`
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 100;
`;

const Sheet = styled.div`
  width: 420px;
  padding: 24px;
  border-radius: ${(p) => p.theme.radius.md};
  background: ${(p) => p.theme.color.bgPanel};
  border: 1px solid ${(p) => p.theme.color.border};
  display: flex;
  flex-direction: column;
  gap: 16px;
`;

const CloseButton = styled.button`
  align-self: flex-end;
  background: none;
  border: none;
  color: ${(p) => p.theme.color.textMuted};
  cursor: pointer;
  font-size: 12px;
  padding: 0;
`;

const Title = styled.h2`
  margin: 0;
  font-size: 16px;
`;

const FieldRow = styled.div`
  display: flex;
  flex-direction: column;
  gap: 6px;
`;

const FieldLabel = styled.div`
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: ${(p) => p.theme.color.textFaint};
`;

const FieldValue = styled.div`
  font-size: 13px;
  word-break: break-all;
`;

const ButtonRow = styled.div`
  display: flex;
  gap: 8px;
  margin-top: 8px;
`;

const Button = styled.button`
  padding: 8px 14px;
  border-radius: ${(p) => p.theme.radius.sm};
  border: 1px solid ${(p) => p.theme.color.border};
  background: ${(p) => p.theme.color.bgRail};
  color: ${(p) => p.theme.color.text};
  font-size: 12px;
  cursor: pointer;

  &:disabled {
    opacity: 0.5;
    cursor: default;
  }
`;

const StatusLine = styled.div`
  font-size: 12px;
  color: ${(p) => p.theme.color.textMuted};
`;

// A segmented picker rather than a dropdown: three short options that are worth seeing all at
// once, and the choice is visual, so a list you have to open hides two thirds of it. Same shape
// language as `Button` above (borrowed padding/radius/border) with the accent carrying "this is
// the one you're on", the way `FilterPanel`'s active tag chip already reads app-wide.
const ChoiceRow = styled.div`
  display: flex;
  gap: 6px;
`;

const ChoiceButton = styled.button<{ $active: boolean }>`
  padding: 6px 10px;
  border-radius: ${(p) => p.theme.radius.sm};
  border: 1px solid ${(p) => (p.$active ? p.theme.color.accent : p.theme.color.border)};
  background: ${(p) => (p.$active ? p.theme.color.bgRowSelected : p.theme.color.bgRail)};
  color: ${(p) => (p.$active ? p.theme.color.accentStrong : p.theme.color.textMuted)};
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;

  &:hover {
    color: ${(p) => p.theme.color.text};
  }
`;

const FieldHint = styled.div`
  font-size: 11px;
  color: ${(p) => p.theme.color.textFaint};
`;

// The version and its update button on one line, the button pushed to the right edge.
const VersionRow = styled.div`
  display: flex;
  align-items: center;
  gap: 12px;

  & > button {
    flex-shrink: 0;
    margin-left: auto;
  }
`;

// The live region for the update line. Always mounted (only its text changes) so each answer is
// announced, and one line tall even when empty so an answer arriving does not shift the sheet.
const UpdateStatus = styled(FieldHint)`
  min-height: 1.4em;
`;

// Human labels for the stored style ids. Kept beside the UI that shows them rather than in
// dragCardStyle.ts, which stays free of presentation so it can be tested with no DOM.
const DRAG_STYLE_LABELS: Record<DragCardStyle, string> = {
  card: 'Card',
  waveform: 'Waveform',
  'waveform-text': 'Waveform + name',
};

export interface SettingsSheetProps {
  onClose: () => void;
}

export const SettingsSheet = observer(function SettingsSheet({ onClose }: SettingsSheetProps) {
  const { library, importStore, userLayer, update } = useStores();
  const [root, setRoot] = useState<string | null>(null);
  const [loadingRoot, setLoadingRoot] = useState(true);
  const [repicking, setRepicking] = useState(false);
  // Lazy initializer, the same idiom App.tsx uses for `ntwine.filtersCollapsed`: read the stored
  // preference once on open rather than on every render. SampleRow re-reads storage at drag time,
  // so this state exists only to keep the picker's own highlight honest.
  const [dragStyle, setDragStyle] = useState<DragCardStyle>(() =>
    readDragCardStyle(window.localStorage),
  );

  useEffect(() => {
    let cancelled = false;
    void api.getState().then((state) => {
      if (cancelled) return;
      setRoot(state.libraryRoot);
      setLoadingRoot(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // See FirstRun.tsx's `importing` for the full rationale; same predicate, same fix.
  const reimporting = importStore.running;

  const handleRepick = async (): Promise<void> => {
    setRepicking(true);
    try {
      // Library root moved: pickLibraryRoot persists the new root and re-stats
      // (main.ts's ipc.ts handler) — it never re-imports.
      const newRoot = await api.pickLibraryRoot();
      if (newRoot !== null) {
        setRoot(newRoot);
        await library.init(); // refresh rows/packs against the just-updated `missing` flags.
        // library.init() alone never refreshed the LIBRARY rail's
        // favorites/collection counts, which went stale (present but wrong) the moment a re-pick
        // changed what's missing/found. userLayer.init() is fetchRail + loadUserTags — no
        // duplicate row query, since that's library.init()'s job above.
        await userLayer.init();
      }
    } catch (err) {
      console.error('SettingsSheet: pickLibraryRoot failed', err);
    } finally {
      setRepicking(false);
    }
  };

  const chooseDragStyle = (style: DragCardStyle): void => {
    writeDragCardStyle(window.localStorage, style);
    setDragStyle(style);
  };

  const handleReimport = async (): Promise<void> => {
    await importStore.run();
    if (importStore.phase !== 'error') {
      try {
        await library.init(); // refresh rows/packs/tags against whatever the re-import changed.
        // Same rail-staleness gap as handleRepick above — a
        // re-import can add/remove favorited or collected samples, which library.init() alone
        // never reflects in the rail's counts.
        await userLayer.init();
      } catch (err) {
        console.error('SettingsSheet: refreshing the library after re-import failed', err);
      }
    }
  };

  return (
    <Backdrop onClick={onClose}>
      <Sheet onClick={(e) => e.stopPropagation()}>
        <CloseButton type="button" onClick={onClose} aria-label="Close settings">
          Close ×
        </CloseButton>
        <Title>Settings</Title>
        <FieldRow>
          <FieldLabel>Library folder</FieldLabel>
          <FieldValue data-testid="settings-library-root">
            {loadingRoot ? 'Loading…' : (root ?? 'Unknown')}
          </FieldValue>
        </FieldRow>
        <ButtonRow>
          <Button type="button" disabled={repicking} onClick={() => void handleRepick()}>
            {repicking ? 'Picking…' : 'Re-pick folder'}
          </Button>
          <Button type="button" disabled={reimporting} onClick={() => void handleReimport()}>
            {reimporting ? 'Importing…' : 'Re-run import'}
          </Button>
        </ButtonRow>
        <FieldRow>
          <FieldLabel>Drag image</FieldLabel>
          <ChoiceRow role="group" aria-label="Drag image" data-testid="settings-drag-style">
            {DRAG_CARD_STYLES.map((style) => (
              <ChoiceButton
                key={style}
                type="button"
                $active={style === dragStyle}
                aria-pressed={style === dragStyle}
                data-testid={`drag-style-${style}`}
                onClick={() => chooseDragStyle(style)}
              >
                {DRAG_STYLE_LABELS[style]}
              </ChoiceButton>
            ))}
          </ChoiceRow>
          <FieldHint>What hangs off the cursor when you drag a sample into your DAW.</FieldHint>
        </FieldRow>
        <FieldRow>
          <FieldLabel>Version</FieldLabel>
          <VersionRow>
            <FieldValue data-testid="settings-version">{update.version ?? '…'}</FieldValue>
            <Button
              type="button"
              disabled={update.checking}
              onClick={() =>
                update
                  .checkForUpdates()
                  .catch((err) => console.error('SettingsSheet: checkForUpdates failed', err))
              }
            >
              Check for Updates
            </Button>
          </VersionRow>
          <UpdateStatus role="status" aria-live="polite" data-testid="settings-update-status">
            {settingsUpdateStatus(update.state, update.check, update.version)}
          </UpdateStatus>
        </FieldRow>
        {importStore.phase !== null && (
          <StatusLine>
            {importStore.phase}
            {importStore.total > 0 ? ` (${importStore.done}/${importStore.total})` : ''}
            {importStore.message ? ` — ${importStore.message}` : ''}
          </StatusLine>
        )}
      </Sheet>
    </Backdrop>
  );
});
