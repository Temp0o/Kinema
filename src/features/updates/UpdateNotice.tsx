/** Small non-modal notice for a found, downloading or downloaded update. Never takes focus. */
import { Download, RotateCw, X } from 'lucide-react';
import { useUI } from '@/core/store/uiStore';
import { platform } from '@/platform';
import { Button } from '@/ui/primitives';
import { formatSize, noticeVisible, progressPercent, progressText } from './updateLogic';
import { hideNotice, restartAndUpdate, useUpdates } from './updates';
import './updates.css';

export function UpdateNotice() {
  const status = useUpdates((s) => s.status);
  const hidden = useUpdates((s) => s.hidden);
  const previewing = useUI((s) => s.previewOpen);
  if (previewing || !noticeVisible(status, hidden)) return null;
  const { phase, version } = status;
  const title = phase === 'ready' ? `Kinema ${version} is ready` : phase === 'downloading' ? `Downloading Kinema ${version}` : `Kinema ${version} is available`;
  return (
    <section className="k-update" aria-label="App update">
      <header>
        <strong role="status">{title}</strong>
        <button type="button" className="k-update__close" aria-label="Hide" onClick={hideNotice}>
          <X />
        </button>
      </header>
      <UpdateDetails />
      <footer>
        <UpdateActions onLater={hideNotice} />
      </footer>
    </section>
  );
}

/** What is going on with the update, in words and a progress bar (also used in Settings). */
export function UpdateDetails() {
  const status = useUpdates((s) => s.status);
  if (status.phase === 'available') {
    return (
      <p>
        {status.error && <span className="k-update__error">{status.error} </span>}
        {status.fullSize ? `Download: at most ${formatSize(status.fullSize)}, usually much less because unchanged parts are reused.` : 'You choose when to download it.'}
      </p>
    );
  }
  if (status.phase === 'downloading') {
    const percent = progressPercent(status);
    return (
      <>
        <div className="k-update__bar" role="progressbar" aria-label="Update download" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
          <span style={{ width: `${percent ?? 0}%` }} />
        </div>
        <p>{progressText(status)}</p>
      </>
    );
  }
  if (status.phase === 'ready') return <p>It is installed when you close Kinema, or right now with a restart. Your work is saved first.</p>;
  return null;
}

export function UpdateActions({ onLater }: { onLater?: () => void }) {
  const status = useUpdates((s) => s.status);
  if (status.phase === 'available') {
    return (
      <>
        {onLater && (
          <Button size="sm" variant="ghost" onClick={onLater}>
            Later
          </Button>
        )}
        <Button size="sm" variant="primary" icon={<Download />} onClick={() => void platform.updates.download()}>
          {status.error ? 'Try again' : 'Download'}
        </Button>
      </>
    );
  }
  if (status.phase === 'downloading') {
    return (
      <Button size="sm" variant="outline" onClick={() => void platform.updates.cancel()}>
        Cancel
      </Button>
    );
  }
  if (status.phase === 'ready') {
    return (
      <>
        {onLater && (
          <Button size="sm" variant="ghost" onClick={onLater}>
            When I close
          </Button>
        )}
        <Button size="sm" variant="primary" icon={<RotateCw />} onClick={() => void restartAndUpdate()}>
          Restart and update
        </Button>
      </>
    );
  }
  return null;
}
