/** "Updates" group of the Settings dialog. */
import { platform } from '@/platform';
import { Button, Switch } from '@/ui/primitives';
import pkg from '../../../package.json';
import { UpdateActions, UpdateDetails } from './UpdateNotice';
import { checkForUpdates, setAutoCheck, useUpdates } from './updates';

export function UpdateSettings() {
  const { phase, version } = useUpdates((s) => s.status);
  const autoCheck = useUpdates((s) => s.autoCheck);
  const found = phase === 'available' || phase === 'downloading' || phase === 'ready';
  return (
    <div className="k-settings__group">
      <h4>Updates</h4>
      <div className="k-settings__row">
        <span>
          Kinema {pkg.version}
          {phase === 'unsupported' && <small>This copy does not update itself. New versions are on the Releases page.</small>}
          {found && <small>Version {version} is available</small>}
        </span>
        {phase === 'unsupported' ? (
          <Button size="sm" variant="outline" onClick={() => void platform.updates.openReleasesPage()}>
            Open Releases page
          </Button>
        ) : found ? (
          <span className="k-update__actions">
            <UpdateActions />
          </span>
        ) : (
          <Button size="sm" variant="outline" disabled={phase === 'checking'} onClick={() => void checkForUpdates()}>
            {phase === 'checking' ? 'Checking…' : 'Check for updates'}
          </Button>
        )}
      </div>
      {found && (
        <div className="k-update__details">
          <UpdateDetails />
        </div>
      )}
      {phase !== 'unsupported' && (
        <div className="k-settings__row">
          <span>
            Check for updates automatically
            <small>Asks GitHub for the newest version. Nothing is downloaded until you say so.</small>
          </span>
          <Switch checked={autoCheck} onChange={setAutoCheck} ariaLabel="Check for updates automatically" />
        </div>
      )}
    </div>
  );
}
