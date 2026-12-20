/**
 * Notes backup: the encrypted notes file as it is stored (OMGS, useless without the notes passphrase), shared from the
 * phone with the system share sheet, and restore from such a file (picked or pasted). The format is the web app's and
 * the extension's, so a backup moves between the Omega website, the extension and this app in every direction.
 */
import { useEffect, useState } from 'react';
import { Platform, Share, View } from 'react-native';
import { useRouter } from 'expo-router';
import { File, Paths } from 'expo-file-system';
import { needsBackup } from '@omega/privacy';
import { installPhoneNotes } from '../../src/privacy/device';
import { cleanBackupText, notes, saveNotes, useNotes } from '../../src/privacy/notes';
import { space } from '../../src/theme';
import { Badge, Btn, Card, Field, Note, Row, Screen, Section, T, Toggle } from '../../src/ui';
import { Working } from '../../src/ui/walletKit';

const errText = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0]!.slice(0, 220) : String(e));
const frame = () => new Promise((r) => setTimeout(r, 40));

export default function NotesBackup() {
  const router = useRouter();
  useEffect(() => {
    installPhoneNotes();
    void notes.load();
  }, []);
  const state = useNotes();
  const [shared, setShared] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [pw, setPw] = useState('');
  const [replace, setReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [restored, setRestored] = useState(false);
  const c = state.status === 'unlocked' ? state.contents : null;
  // Anything but "no file" (also while the file is still being read) needs the explicit replace switch.
  const hasFile = state.status !== 'none';
  const backup = cleanBackupText(text);

  const share = async () => {
    setErr(null);
    try {
      const sealed = await notes.exportSealed();
      const f = new File(Paths.cache, `omega-notes-${new Date().toISOString().slice(0, 10)}.omgs`);
      if (f.exists) f.delete();
      f.create();
      f.writeSync(sealed);
      const r = await Share.share(Platform.OS === 'ios' ? { url: f.uri, title: 'Omega notes backup' } : { message: sealed, title: 'Omega notes backup' });
      if (r.action === Share.sharedAction) setShared(true);
    } catch (e) {
      setErr(errText(e));
    }
  };

  const pick = async () => {
    setErr(null);
    try {
      const r = await File.pickFileAsync({ mimeTypes: ['*/*'] });
      if (r.canceled) return;
      const t = await r.result.text();
      if (!cleanBackupText(t)) throw new Error('That file is not an Omega notes backup (.omgs).');
      setText(t);
    } catch (e) {
      setErr(errText(e));
    }
  };

  const restore = async () => {
    if (!backup) return;
    setBusy(true);
    setErr(null);
    await frame();
    try {
      await notes.restore(backup, pw);
      setRestored(true);
      setText('');
      setPw('');
    } catch (e) {
      setErr(/decrypt|tag|passphrase/i.test(errText(e)) ? 'That passphrase does not open this backup. Nothing was changed.' : errText(e));
    } finally {
      setBusy(false);
    }
  };

  if (busy) return <Screen title="Notes backup"><Working title="Opening the backup" line="Your passphrase is stretched on this phone (Argon2id). This takes a few seconds." /></Screen>;

  return (
    <Screen title="Notes backup" kicker="YOUR PRIVATE NOTES, ENCRYPTED">
      <Section label="BACK UP" n="01">
        <T role="bodySm">Your notes are the only way to take money out of the pools. The backup is the encrypted notes file itself: keep it somewhere safe (a password manager, a drive). Without your notes passphrase it is useless, and with it anyone can spend the notes.</T>
        {c ? (
          <>
            <Row label="Notes in the file" value={String(c.notes.length)} />
            <Row label="Last backup" value={c.backedUpAt ? new Date(c.backedUpAt).toLocaleString() : 'Never'} last />
            {needsBackup(c) ? <Badge tone="warn">CHANGED SINCE THE LAST BACKUP</Badge> : <Badge tone="good">BACKED UP</Badge>}
            <Btn label="Share the encrypted backup" icon="download" onPress={() => void share()} />
            {shared ? (
              <Btn
                kind="secondary"
                label="I saved it"
                icon="check"
                onPress={() =>
                  void saveNotes((x) => ({ ...x, backedUpAt: Date.now() + 1 }))
                    .then(() => setShared(false))
                    .catch((e: unknown) => setErr(errText(e)))
                }
              />
            ) : null}
          </>
        ) : (
          <Note tone="dotted">{state.status === 'none' ? 'There is no notes file on this phone yet.' : 'Unlock your notes on the Privacy tab to back them up.'}</Note>
        )}
      </Section>

      <Section label="RESTORE" n="02">
        <T role="bodySm">Open a backup made on this phone, on the Omega website or in the Omega extension. It replaces the notes file on this phone.</T>
        {restored ? <Note tone="good" title="Restored">Your notes are on this phone and unlocked.</Note> : null}
        <Btn kind="secondary" label="Choose a backup file" icon="doc" onPress={() => void pick()} />
        <Field label="Or paste the backup text" value={text} onChangeText={setText} autoCapitalize="none" autoCorrect={false} multiline numberOfLines={3} error={text && !backup ? 'This is not an Omega notes backup.' : null} />
        <Field label="Passphrase of that backup" secureTextEntry value={pw} onChangeText={setPw} mono={false} autoComplete="off" importantForAutofill="no" />
        {hasFile ? <Toggle label="Replace the notes file on this phone" hint="Back up the current notes first if they hold money that is not in the backup you restore." value={replace} onChange={setReplace} /> : null}
        {err ? <Note tone="bad">{err}</Note> : null}
        <View style={{ gap: space[2] }}>
          <Btn label="Restore" icon="unlock" disabled={!backup || pw.length < 10 || (hasFile && !replace)} onPress={() => void restore()} />
          {restored ? <Btn kind="quiet" label="Back to Privacy" onPress={() => router.back()} /> : null}
        </View>
      </Section>
    </Screen>
  );
}
