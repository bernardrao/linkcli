import { Check, Copy, Trash2, Upload } from 'lucide-react';
import { useRef, useState, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useRemoteRunRunners, useRunnerRegistration } from '@/modules/remote-run';
import SettingsSection from '@/modules/settings/SettingsSection';
import { Badge, Button, Input } from '@/shared/ui';
import type { RemoteRunRegisteredRunner } from '@/shared/types';
import { copyTextToClipboard } from '@/shared/utils';

const ROLES = ['builder', 'tester'] as const;
// Where the deb package puts the runner scripts on this server.
const SCRIPTS_DIR = '/usr/share/linkcli/runner';

/** Single quotes for a POSIX shell, so the key's comment cannot break the command. */
const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-7 shrink-0 px-2 text-xs"
      onClick={async () => {
        if (await copyTextToClipboard(text)) {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }
      }}
    >
      {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      {label}
    </Button>
  );
}

function CommandLine({ text, copyLabel }: { text: string; copyLabel: string }) {
  return (
    <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-2">
      <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">{text}</code>
      <CopyButton text={text} label={copyLabel} />
    </div>
  );
}

// FileReader rather than Blob.text(): it works in every browser the page supports.
const readFileText = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result ?? ''));
  reader.onerror = () => reject(reader.error);
  reader.readAsText(file);
});

const hostOf = (destination: string) => destination.slice(destination.indexOf('@') + 1);

/**
 * Rendered by Settings for the "runners" tab: the server's runner key with
 * ready-to-copy install commands for the builder and tester roles, the runner
 * list, and adding a runner by pasting or uploading the line its install
 * script printed.
 */
export default function RunnersSettingsTab() {
  const { t } = useTranslation('settings');
  const { runners, defaultRunner } = useRemoteRunRunners();
  const { serverKey, serverKeyError, check, register, remove } = useRunnerRegistration();
  const [registration, setRegistration] = useState('');
  const [host, setHost] = useState('');
  const [preview, setPreview] = useState<RemoteRunRegisteredRunner | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const resetPreview = () => {
    setPreview(null);
    setError(null);
    setNotice(null);
  };

  const runCheck = async (text: string, hostOverride?: string) => {
    setBusy(true);
    resetPreview();
    const outcome = await check(text, hostOverride);
    setBusy(false);
    if (outcome.ok) {
      setPreview(outcome.value);
      setHost(hostOf(outcome.value.destination));
    } else {
      setError(outcome.error);
    }
  };

  const handleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    let text: string;
    try {
      text = await readFileText(file);
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : String(readError));
      return;
    }
    setRegistration(text.trim());
    await runCheck(text);
  };

  const handleAdd = async () => {
    if (!preview) return;
    setBusy(true);
    const outcome = await register(registration, host.trim() || undefined);
    setBusy(false);
    if (outcome.ok) {
      setNotice(t('runnersSettings.added', { name: outcome.value.name }));
      setPreview(null);
      setRegistration('');
      setHost('');
    } else {
      setError(outcome.error);
    }
  };

  const handleRemove = async (name: string) => {
    if (confirmRemove !== name) {
      setConfirmRemove(name);
      return;
    }
    setConfirmRemove(null);
    const outcome = await remove(name);
    if (!outcome.ok) setError(outcome.error);
  };

  return (
    <div className="space-y-8">
      <SettingsSection title={t('runnersSettings.serverKeyTitle')} description={t('runnersSettings.serverKeyDescription')}>
        {serverKeyError && <p className="text-sm text-red-700 dark:text-red-300">{serverKeyError}</p>}
        {!serverKey && !serverKeyError && <p className="text-sm text-muted-foreground">{t('runnersSettings.loading')}</p>}
        {serverKey && (
          <div className="space-y-3">
            <CommandLine text={serverKey.publicKey} copyLabel={t('runnersSettings.copy')} />
            <p className="text-sm text-muted-foreground">{t('runnersSettings.scriptsHint', { dir: SCRIPTS_DIR })}</p>
            {ROLES.map((role) => (
              <div key={role} className="space-y-1">
                <div className="text-sm font-medium text-foreground">{t(`runnersSettings.install.${role}`)}</div>
                <CommandLine text={`sudo sh install-${role}.sh --key ${shellQuote(serverKey.publicKey)}`} copyLabel={t('runnersSettings.copy')} />
              </div>
            ))}
            <p className="text-xs text-muted-foreground">{t('runnersSettings.installHint')}</p>
          </div>
        )}
      </SettingsSection>

      <SettingsSection title={t('runnersSettings.addTitle')} description={t('runnersSettings.addDescription')}>
        <div className="space-y-3">
          <textarea
            value={registration}
            onChange={(event) => {
              setRegistration(event.target.value);
              resetPreview();
            }}
            rows={3}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            placeholder="linkcli-runner:eyJ2Ijox…"
            aria-label={t('runnersSettings.registrationLabel')}
            className="w-full rounded-md border border-border bg-background px-3 py-2 font-mono text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          />
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" disabled={!registration.trim() || busy} onClick={() => runCheck(registration)}>
              {t('runnersSettings.check')}
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => fileInputRef.current?.click()}>
              <Upload className="h-4 w-4" />
              {t('runnersSettings.upload')}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".txt,text/plain"
              className="hidden"
              onChange={handleFile}
              data-testid="runner-registration-file"
            />
          </div>

          {error && <p className="text-sm text-red-700 dark:text-red-300">{error}</p>}
          {notice && <p className="text-sm text-emerald-700 dark:text-emerald-300">{notice}</p>}

          {preview && (
            <div className="space-y-3 rounded-lg border border-border p-3">
              <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-sm">
                <dt className="text-muted-foreground">{t('runnersSettings.fields.name')}</dt>
                <dd className="font-mono">{preview.name}</dd>
                <dt className="text-muted-foreground">{t('runnersSettings.fields.role')}</dt>
                <dd>{preview.role}</dd>
                <dt className="text-muted-foreground">{t('runnersSettings.fields.user')}</dt>
                <dd className="font-mono">{preview.destination.split('@')[0]}</dd>
                <dt className="text-muted-foreground">{t('runnersSettings.fields.root')}</dt>
                <dd className="font-mono">{preview.root}</dd>
                <dt className="text-muted-foreground">{t('runnersSettings.fields.hostKey')}</dt>
                <dd className="break-all font-mono text-xs">{preview.hostKey}</dd>
              </dl>
              <label className="block space-y-1">
                <span className="text-sm font-medium text-foreground">{t('runnersSettings.fields.host')}</span>
                <Input value={host} onChange={(event) => setHost(event.target.value)} className="h-9 font-mono text-sm" />
                <span className="block text-xs text-muted-foreground">{t('runnersSettings.hostHint')}</span>
              </label>
              <Button type="button" size="sm" disabled={busy || !host.trim()} onClick={handleAdd}>
                {t('runnersSettings.add')}
              </Button>
            </div>
          )}
        </div>
      </SettingsSection>

      <SettingsSection title={t('runnersSettings.listTitle')}>
        {runners.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('runnersSettings.none')}</p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {runners.map((runner) => (
              <li key={runner.name} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
                <span className="font-mono font-medium">{runner.name}</span>
                {runner.role && <Badge variant="secondary">{runner.role}</Badge>}
                {runner.name === defaultRunner && <Badge variant="outline">{t('runnersSettings.default')}</Badge>}
                <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{runner.destination}:{runner.root}</span>
                {runner.registeredAt ? (
                  <Button
                    type="button"
                    variant={confirmRemove === runner.name ? 'destructive' : 'ghost'}
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={() => handleRemove(runner.name)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {confirmRemove === runner.name ? t('runnersSettings.confirmRemove') : t('runnersSettings.remove')}
                  </Button>
                ) : (
                  <span className="text-xs text-muted-foreground">{t('runnersSettings.fromServerSettings')}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </SettingsSection>
    </div>
  );
}
