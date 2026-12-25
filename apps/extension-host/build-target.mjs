// Resolve one endpoint before replacing any build output. An explicitly set
// but invalid hosted target must never produce a local extension.
export function buildTarget(slot, hostedOrigin) {
  if (hostedOrigin !== undefined) {
    if (slot !== undefined) throw new Error('Use WEBGPT_HOSTED_ORIGIN or --slot, not both.');
    const invalid = () => new Error('WEBGPT_HOSTED_ORIGIN must be a single HTTPS origin without credentials, path, query or fragment.');
    // Check the input before URL normalization can hide a path or credentials.
    if (!/^https:\/\/[a-zA-Z0-9.-]+(?::\d{1,5})?\/?$/.test(hostedOrigin)) throw invalid();
    const url = URL.parse(hostedOrigin);
    if (!url || url.port === '0' || !url.hostname.split('.').every(label =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw invalid();
    return { slot: 'hosted', name: 'WebGPT (Hosted)', wsOrigin: 'wss://' + url.host };
  }
  slot ??= 'dev';
  if (!['dev', 'qa'].includes(slot)) throw new Error('Use --slot dev or --slot qa');
  const port = slot === 'qa' ? 4480 : 4380;
  return { slot, name: slot === 'qa' ? 'WebGPT (QA)' : 'WebGPT (Dev)', port, wsOrigin: 'ws://127.0.0.1:' + port };
}
