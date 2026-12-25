// An unpacked extension keeps its profile ID across updates. Only local builds
// use the original "token" key. Each hosted origin needs a separate pairing.
export async function loadIdentity(storage: typeof chrome.storage.local, wsOrigin: string) {
  const key = wsOrigin.startsWith('ws://127.0.0.1:') ? 'token' : 'token:' + wsOrigin;
  await storage.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  const { profile, [key]: token } = await storage.get(['profile', key]);
  const id = typeof profile === 'string' && profile ? profile : crypto.randomUUID();
  if (profile !== id) await storage.set({ profile: id });
  return {
    profile: id, token: typeof token === 'string' ? token : '',
    async remember(value: string) {
      this.token = value;
      if (value) await storage.set({ [key]: value });
      else await storage.remove(key);
    },
  };
}
