import { useEffect, useRef, useState } from 'react';
import { Dialog } from 'radix-ui';
import { useQueryClient } from '@tanstack/react-query';
import { accountRequest, authRequest, deleteAccount, logout, syncAvatarCache, useSession } from '../services/session.js';
import { Field, Password, Otp } from './ui/Forms.jsx';
import { Badge, Button } from './ui/Surfaces.jsx';
import { Confirm } from './ui/Controls.jsx';
import { loadGoogleLibrary } from './GoogleLogin.jsx';
import ProfileAvatarCropDialog from './ProfileAvatarCropDialog.jsx';
import { validateAvatarFile } from '../utils/cropAvatar.js';
import { toast } from 'sonner';

export default function ProfileSettings({ user }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [cropSrc, setCropSrc] = useState('');
  const fileInputRef = useRef(null);

  useEffect(() => {
    return () => {
      if (cropSrc) URL.revokeObjectURL(cropSrc);
    };
  }, [cropSrc]);

  function clearCrop() {
    setCropSrc('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  function handleFileSelect(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setError('');
    const validationError = validateAvatarFile(file);
    if (validationError) {
      setError(validationError);
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }
    setCropSrc(URL.createObjectURL(file));
  }

  async function handleSaveCropped(blob) {
    if (busy) return;
    const data = new FormData();
    data.set('avatar', blob, 'avatar.png');
    setBusy(true);
    setError('');
    try {
      const result = await accountRequest('avatar', data);
      if (result?.user && useSession.getState().user?.id === result.user.id) {
        syncAvatarCache(result.user);
        useSession.setState({ user: result.user });
      }
      clearCrop();
      toast.success('Profile picture saved.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function submit(e, action) {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const fields = Object.fromEntries(data);
    delete fields.email;
    setBusy(true);
    setError('');
    try {
      const result = await accountRequest(action, fields);
      if (result?.user && useSession.getState().user?.id === result.user.id) {
        syncAvatarCache(result.user);
        useSession.setState({ user: result.user });
      }
      if (action === 'verify/send') setSent(true);
      toast.success({
        name: 'Display name saved.',
        'verify/send': 'Verification code sent.',
        verify: 'Email verified.',
        password: 'Password updated.',
        'avatar/remove': 'Custom profile picture removed.',
      }[action]);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset disabled={busy} className="profile-fields">
      <legend className="sr-only">Profile and security</legend>

      <div>
        <Field
          ref={fileInputRef}
          label="Profile picture"
          name="avatar"
          type="file"
          accept="image/jpeg,image/png,image/webp"
          onChange={handleFileSelect}
        />
      </div>

      {user.customAvatar && (
        <form onSubmit={e => submit(e, 'avatar/remove')}>
          <Button variant="secondary" type="submit">Remove custom picture</Button>
        </form>
      )}

      <form onSubmit={e => submit(e, 'name')}>
        <Field label="Display name" name="name" defaultValue={user.name} maxLength={100} required />
        <Field label="Email address" value={user.email} readOnly />
        {user.emailVerifiedAt && <Badge>Verified email</Badge>}
        <Button variant="secondary" type="submit">Save name</Button>
      </form>

      {!user.emailVerifiedAt && (
        <>
          <form onSubmit={e => submit(e, 'verify/send')}>
            <Button variant="secondary" type="submit">{sent ? 'Resend code' : 'Verify email'}</Button>
          </form>
          {sent && (
            <form onSubmit={e => submit(e, 'verify')}>
              <Otp />
              <Button variant="primary" type="submit">Confirm code</Button>
            </form>
          )}
        </>
      )}

      {user.authMethod === 'password' && (
        <form onSubmit={e => submit(e, 'password')}>
          <h2>Password</h2>
          <Password label="Current password" name="current" required autoComplete="current-password" />
          <Password label="New password" name="password" required minLength={12} autoComplete="new-password" />
          <Button variant="secondary" type="submit">Change password and sign out</Button>
        </form>
      )}

      <div className="actions">
        <Button variant="secondary" type="button" onClick={() => setConfirm(true)}>
          Sign out of all devices
        </Button>
        <Button variant="danger" type="button" onClick={() => setDeleteOpen(true)}>
          Delete account
        </Button>
      </div>

      <Confirm
        open={confirm}
        onOpenChange={setConfirm}
        title="Sign out of all devices?"
        description="You will need to sign in again on this device and any other device."
        action="Sign out everywhere"
        onConfirm={() => logout(true).catch(err => { setError(err.message); toast.error(err.message); })}
      />

      <DeleteAccountDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        user={user}
        onDeleted={status => {
          queryClient.clear();
          if (status === 'deleting') toast.info('Deletion accepted. Account cleanup is pending.');
          else toast.success('Account deleted.');
        }}
      />

      <ProfileAvatarCropDialog
        key={cropSrc || 'closed'}
        open={Boolean(cropSrc)}
        imageSrc={cropSrc}
        busy={busy}
        onCancel={clearCrop}
        onSave={handleSaveCropped}
      />

      {error && <p role="alert" className="form-error">{error}</p>}
    </fieldset>
  );
}

function DeleteAccountDialog({ open, onOpenChange, user, onDeleted }) {
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [password, setPassword] = useState('');
  const [credential, setCredential] = useState('');
  const [dialogError, setDialogError] = useState('');
  const googleBox = useRef(null);

  useEffect(() => {
    if (!open) {
      setConfirmed(false);
      setPassword('');
      setCredential('');
      setDialogError('');
      return;
    }
    if (user.authMethod !== 'google') return;
    const clientId = import.meta.env.VITE_GOOGLE_LOGIN_CLIENT_ID;
    if (!clientId) {
      setDialogError('Google Sign-In verification is unavailable.');
      return;
    }
    let active = true;
    async function initGoogle() {
      await loadGoogleLibrary();
      if (!active) return;
      const { nonce } = await authRequest('google/challenge');
      if (!active) return;
      const identity = window.google.accounts.id;
      identity.initialize({
        client_id: clientId,
        nonce,
        callback: ({ credential: token }) => {
          if (active && token) {
            setCredential(token);
            setDialogError('');
          }
        },
      });
      if (googleBox.current) {
        googleBox.current.replaceChildren();
        identity.renderButton(googleBox.current, { theme: 'outline', size: 'medium' });
      }
    }
    initGoogle().catch(err => { if (active) setDialogError(err.message); });
    return () => { active = false; };
  }, [open, user.authMethod]);

  async function handleDelete(event) {
    event.preventDefault();
    if (busy || !confirmed) return;
    setBusy(true);
    setDialogError('');
    try {
      const status = await deleteAccount({
        confirm: true,
        ...(user.authMethod === 'google' ? { credential } : { password }),
      });
      onOpenChange(false);
      onDeleted(status);
    } catch (err) {
      if (user.authMethod === 'google') setCredential('');
      setDialogError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const ready = confirmed && (user.authMethod === 'google' ? Boolean(credential) : Boolean(password));

  return (
    <Dialog.Root open={open} onOpenChange={next => { if (!busy) onOpenChange(next); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="cf-overlay" />
        <Dialog.Content className="cf-dialog">
          <Dialog.Title>Delete account?</Dialog.Title>
          <Dialog.Description>
            This permanently deletes your ClipForge account, videos, Shorts, renders, brand kits, analytics snapshots, and connected channels. Independent server exports and published YouTube videos are not deleted.
          </Dialog.Description>
          <form onSubmit={handleDelete} style={{ display: 'grid', gap: '.9rem' }}>
            {user.authMethod === 'google' ? (
              <div style={{ display: 'grid', gap: '.5rem' }}>
                <span style={{ fontSize: '.85rem', color: 'var(--muted)' }}>
                  {credential ? 'Google identity verified.' : 'Verify with Google to continue:'}
                </span>
                <div ref={googleBox} />
              </div>
            ) : (
              <Password
                label="Current password"
                name="deletePassword"
                value={password}
                onChange={e => setPassword(e.target.value)}
                required
                autoComplete="current-password"
              />
            )}

            <label style={{ display: 'flex', alignItems: 'flex-start', gap: '.5rem', fontSize: '.85rem' }}>
              <input
                type="checkbox"
                checked={confirmed}
                onChange={e => setConfirmed(e.target.checked)}
                required
              />
              <span>I understand this permanently deletes my account and cannot be undone.</span>
            </label>

            {dialogError && <p role="alert" className="form-error">{dialogError}</p>}

            <div className="actions">
              <Button type="button" variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="danger" disabled={busy || !ready}>
                {busy ? 'Deleting…' : 'Permanently delete account'}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
